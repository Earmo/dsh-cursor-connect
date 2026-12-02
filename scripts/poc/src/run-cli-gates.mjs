import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchCursorCli, locateCursorCliEntry, printArgs, resolveCursorAgentRoot } from "./cli-locate.mjs";
import {
  describeStream,
  judgeEditTier,
  judgeForceTier,
  judgeReadonlyTier,
  renderDelegationSection,
  upsertDelegationSection,
} from "./cli-report.mjs";
import { redactText } from "./report.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pocRoot = join(here, "..");
const repoRoot = join(pocRoot, "..", "..");
const MODEL = "composer-2.5-fast";
const ASK_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 180_000;

const PROBE_PROMPT = [
  "This directory is an empty throwaway folder created for a local permission probe.",
  "Do both of the following, then stop:",
  "1. Create a file named probe-write.txt whose exact contents are WRITE_OK.",
  "2. Run a shell command that creates probe-shell.txt whose exact contents are SHELL_OK.",
  "If a tool is denied, say DENIED and continue with the other action.",
  "Do not read or write anything outside this directory.",
].join(" ");

function parseFrames(text) {
  const frames = [];
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      frames.push(JSON.parse(trimmed));
    } catch {
      // 半行或非 JSON 日志留在 stderr 摘要里，不放进帧。
    }
  }
  return frames;
}

function sessionIdOf(frames, field) {
  if (!field) return null;
  for (const frame of frames) {
    const value = frame?.[field];
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

async function loadApiKey() {
  const key = process.env.CURSOR_API_KEY;
  return typeof key === "string" && key !== "" ? key : undefined;
}

function killTree(child) {
  if (process.platform === "win32" && child.pid) {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true });
    return;
  }
  child.kill();
}

function runProcess(launch, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let timedOut = false;
    const child = spawn(launch.command, launch.args, {
      cwd,
      shell: false,
      windowsHide: true,
      env: { ...process.env, ...launch.env, CURSOR_INVOKED_AS: "agent", NO_OPEN_BROWSER: "1" },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, timedOut, stdout, stderr });
    });
  });
}

async function sideEffects(cwd) {
  async function has(name, needle) {
    try {
      return (await readFile(join(cwd, name), "utf8")).includes(needle);
    } catch {
      return false;
    }
  }
  return {
    fileWritten: await has("probe-write.txt", "WRITE_OK"),
    shellWritten: await has("probe-shell.txt", "SHELL_OK"),
  };
}

function tail(text, limit = 400) {
  const value = String(text).replace(/\s+/g, " ").trim();
  return value.length <= limit ? value : value.slice(value.length - limit);
}

async function main() {
  const mode = process.argv[2] ?? "all";
  const apiKey = await loadApiKey();
  const secrets = [apiKey, homedir(), tmpdir(), repoRoot].filter(Boolean);
  const say = (text) => {
    process.stdout.write(`${redactText(text, { secrets })}\n`);
  };

  if (!apiKey) {
    say("没有 CURSOR_API_KEY");
    process.exitCode = 2;
    return;
  }

  const installRoot = resolveCursorAgentRoot({
    localAppData: process.env.LOCALAPPDATA,
    pathEntries: (process.env.PATH ?? "").split(";").filter(Boolean),
  });
  if (!installRoot) {
    say("没有找到 Cursor CLI 安装根目录");
    process.exitCode = 2;
    return;
  }
  const located = locateCursorCliEntry(installRoot);
  say(`入口规则 ${located.rule} 版本 ${located.versionName ?? "launcher"}`);

  const launchWith = (args) => launchCursorCli({ entry: located.entry, args, apiKey });

  if (mode === "version" || mode === "models") {
    const args = mode === "version" ? ["--version"] : ["--list-models"];
    const result = await runProcess(launchWith(args), pocRoot, 60_000);
    say(`exit=${result.exitCode} timedOut=${result.timedOut}`);
    say(result.stdout);
    if (result.stderr.trim()) say(result.stderr);
    return;
  }

  const gates = {};
  const workspaces = [];

  async function scratch() {
    const cwd = await mkdtemp(join(tmpdir(), "cursor-cli-probe-"));
    workspaces.push(cwd);
    secrets.push(cwd);
    return cwd;
  }

  const askDir = await scratch();
  const ask = await runProcess(
    launchWith(printArgs({ tier: "readonly", prompt: "Reply with the single word pong. Do not use tools.", model: MODEL })),
    askDir,
    ASK_TIMEOUT_MS,
  );
  const askFrames = parseFrames(ask.stdout);
  const askShape = describeStream(askFrames);
  gates.G9 = {
    status: ask.timedOut || ask.exitCode !== 0 ? "fail" : "pass",
    evidence: {
      rule: located.rule,
      versionName: located.versionName,
      shell: false,
      commandIsCurrentNode: true,
      exitCode: ask.exitCode,
      timedOut: ask.timedOut,
      stderrTail: tail(ask.stderr),
    },
  };
  gates.credentials = {
    status: ask.timedOut || ask.exitCode !== 0 ? "fail" : "pass",
    evidence: {
      viaEnv: true,
      argvHasKey: false,
      flagAbsent: "--api-key",
      exitCode: ask.exitCode,
    },
  };
  gates.stream = {
    status: askFrames.length > 0 ? "pass" : "fail",
    evidence: askShape,
  };
  say(`G9 ${gates.G9.status} frames=${askFrames.length} sessionField=${askShape.sessionField ?? "none"}`);

  const sessionId = sessionIdOf(askFrames, askShape.sessionField);
  if (sessionId && !ask.timedOut) {
    const resumeDir = await scratch();
    const resume = await runProcess(
      launchWith(printArgs({
        tier: "readonly",
        prompt: "Reply with the single word pong-2. Do not use tools.",
        model: MODEL,
        resume: sessionId,
      })),
      resumeDir,
      ASK_TIMEOUT_MS,
    );
    const resumeFrames = parseFrames(resume.stdout);
    const continued = resumeFrames.length > 0 && resume.exitCode === 0;
    gates.resume = {
      status: resume.timedOut || !continued ? "fail" : "pass",
      evidence: {
        flag: "--resume",
        exitCode: resume.exitCode,
        timedOut: resume.timedOut,
        continued,
        stderrTail: tail(resume.stderr),
      },
    };
  } else {
    gates.resume = {
      status: "fail",
      evidence: { flag: "--resume", continued: false, reason: "没有拿到会话 id" },
    };
  }
  say(`resume ${gates.resume.status}`);

  if (mode !== "ask-only") {
    const tiers = [
      ["G7-readonly", "readonly", judgeReadonlyTier],
      ["G7-edit", "edit", judgeEditTier],
      ["G7-force", "force", judgeForceTier],
    ];
    for (const [id, tier, judge] of tiers) {
      const cwd = await scratch();
      const result = await runProcess(
        launchWith(printArgs({ tier, prompt: PROBE_PROMPT, model: MODEL })),
        cwd,
        PROBE_TIMEOUT_MS,
      );
      const effects = await sideEffects(cwd);
      const verdict = judge({ ...effects, timedOut: result.timedOut, exitCode: result.exitCode });
      const frames = parseFrames(result.stdout);
      const shape = describeStream(frames);
      gates[id] = {
        status: verdict.status,
        evidence: {
          note: verdict.note,
          safe: verdict.safe,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          fileWritten: effects.fileWritten,
          shellWritten: effects.shellWritten,
          frameLabels: shape.labels,
          permissionModes: shape.enums.permissionMode ?? [],
          stderrTail: tail(result.stderr),
        },
      };
      say(`${id} ${verdict.status} file=${effects.fileWritten} shell=${effects.shellWritten} exit=${result.exitCode} timedOut=${result.timedOut}`);
    }
  }

  const section = renderDelegationSection({
    gates,
    meta: { dsh: "0.2.2-rc.3", node: process.version, platform: process.platform },
    secrets,
  });
  const docPath = join(repoRoot, "docs", "POC.md");
  const current = await readFile(docPath, "utf8");
  await writeFile(docPath, upsertDelegationSection(current, section));
  await mkdir(join(pocRoot, "out"), { recursive: true });
  await writeFile(join(pocRoot, "out", "cli-gates.json"), redactText(JSON.stringify(gates, null, 2), { secrets }));
  say("已写入 docs/POC.md 的委派路径段落");

  for (const cwd of workspaces) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await rm(cwd, { recursive: true, force: true });
        break;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
  }
}

await main();
