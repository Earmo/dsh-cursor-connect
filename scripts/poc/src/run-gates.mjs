import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import { Agent, Cursor } from "@cursor/sdk";
import { REQUIRED_GATES, redactText, renderPocDocument } from "./report.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const fixtureDir = path.join(repoRoot, "scripts", "poc", "install-fixture");
const docPath = path.join(repoRoot, "docs", "POC.md");
const NATIVE_TOOLS = new Set(["shell", "read", "edit", "grep", "glob", "ls", "delete", "write", "webSearch"]);
const secrets = [process.env.CURSOR_API_KEY, os.homedir(), os.tmpdir(), repoRoot].filter(Boolean);

function remember(value) {
  if (value) secrets.push(value);
}

function evidenceError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return { error: redactText(message, { secrets }) };
}

function nodeSatisfiesEngine(version = process.versions.node) {
  const [major, minor] = version.split(".").map(Number);
  return major > 24 || major === 24 || (major === 22 && minor >= 19);
}

function summarizeModels(models) {
  const sample = models[0] ?? {};
  const variant = sample.variants?.[0] ?? {};
  return {
    count: models.length,
    ids: models.map((model) => model.id),
    itemFields: Object.keys(sample).sort(),
    parameterIds: [...new Set(models.flatMap((model) => (model.parameters ?? []).map((item) => item.id)))].sort(),
    variantFields: Object.keys(variant).sort(),
    defaultModelIds: models
      .filter((model) => (model.variants ?? []).some((item) => item.isDefault))
      .map((model) => model.id),
    maxModelIds: models
      .filter((model) => (model.variants ?? []).some((item) => item.isMaxMode))
      .map((model) => model.id),
  };
}

function pickModels(models) {
  const usable = models.filter((model) => model.id && !/auto/i.test(model.id));
  const picked = [];
  for (const id of ["composer-2.5", "composer-2"]) {
    const found = usable.find((model) => model.id === id);
    if (found) picked.push(found);
  }
  for (const model of usable) {
    if (picked.length >= 2) break;
    if (!picked.some((item) => item.id === model.id)) picked.push(model);
  }
  return picked.slice(0, 2);
}

function nestedToolName(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 5) return null;
  if (typeof value.toolName === "string") return value.toolName;
  for (const key of ["tool", "value", "args", "mcp", "mcpToolCall"]) {
    const found = nestedToolName(value[key], depth + 1);
    if (found) return found;
  }
  return null;
}

function summarizeEvent(event) {
  if (event.type === "thinking") return { type: "thinking", chars: event.text?.length ?? 0 };
  if (event.type === "usage") return { type: "usage", fields: Object.keys(event.usage ?? {}).sort() };
  if (event.type === "tool_call") {
    const args = event.args && typeof event.args === "object" ? event.args : null;
    return {
      type: "tool_call",
      name: event.name,
      status: event.status,
      toolName: nestedToolName(event.args),
      argKeys: args ? Object.keys(args).sort() : [],
    };
  }
  if (event.type === "status") return { type: "status", status: event.status };
  if (event.type === "system") return { type: "system", keys: Object.keys(event).sort(), tools: event.tools ?? null };
  if (event.type === "assistant") {
    return { type: "assistant", blocks: event.message.content.map((block) => block.type) };
  }
  return { type: event.type };
}

function isHoldCall(event) {
  if (event.type !== "tool_call") return false;
  const toolName = nestedToolName(event.args) ?? "";
  if (/hold/i.test(toolName) || /hold/i.test(event.name ?? "")) return true;
  return event.name === "mcp" && !toolName;
}

async function readRun(run, { timeoutMs, onEvent }) {
  const started = Date.now();
  const events = [];
  let text = "";
  const iterator = run.stream()[Symbol.asyncIterator]();
  while (Date.now() - started < timeoutMs) {
    const remaining = timeoutMs - (Date.now() - started);
    const next = await Promise.race([
      iterator.next(),
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), remaining)),
    ]);
    if (next.timeout) return { events, text, timedOut: true, elapsedMs: Date.now() - started };
    if (next.done) return { events, text, timedOut: false, elapsedMs: Date.now() - started };
    events.push(summarizeEvent(next.value));
    if (next.value.type === "assistant") {
      for (const block of next.value.message.content) {
        if (block.type === "text") text += block.text;
      }
    }
    if (onEvent?.(next.value, { text, events }) === "stop") {
      return { events, text, timedOut: false, elapsedMs: Date.now() - started, stopped: true };
    }
  }
  return { events, text, timedOut: true, elapsedMs: Date.now() - started };
}

function localOptions(cwd) {
  return { cwd, settingSources: [], enableAgentRetries: false };
}

async function createAgent(modelId, cwd, extra = {}) {
  return Agent.create({
    name: "dsh-cursor-connect-poc",
    model: { id: modelId },
    local: localOptions(cwd),
    ...extra,
  });
}

function removePath(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    // 清理失败不改变闸门结论。SDK 可能仍短暂占用目录。
  }
}

function makePrivateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poc-empty-"));
  remember(dir);
  return dir;
}

async function settle(run) {
  try {
    return await run.wait();
  } catch (error) {
    return { status: "error", error: { message: error instanceof Error ? error.message : String(error) } };
  }
}

function usageSnapshot(usage) {
  if (!usage) return null;
  return {
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    cacheReadTokens: usage.cacheReadTokens ?? null,
    cacheWriteTokens: usage.cacheWriteTokens ?? null,
    reasoningTokens: usage.reasoningTokens ?? null,
    totalTokens: usage.totalTokens ?? null,
  };
}

async function runTextProbe(modelId) {
  const cwd = makePrivateDir();
  const agent = await createAgent(modelId, cwd, { tools: [] });
  const started = Date.now();
  try {
    const run = await agent.send("Reply with exactly: pong");
    let firstTextMs = null;
    let firstThinkingMs = null;
    const usageFields = new Set();
    let usage = null;
    const collected = await readRun(run, {
      timeoutMs: 90_000,
      onEvent(event) {
        if (event.type === "thinking" && firstThinkingMs === null) firstThinkingMs = Date.now() - started;
        if (event.type === "usage") {
          usage = event.usage;
          for (const key of Object.keys(event.usage ?? {})) usageFields.add(key);
        }
        if (event.type === "assistant" && firstTextMs === null) {
          const hasText = event.message.content.some((block) => block.type === "text" && block.text);
          if (hasText) firstTextMs = Date.now() - started;
        }
      },
    });
    const result = await settle(run);
    if (result.usage) {
      usage = result.usage;
      for (const key of Object.keys(result.usage)) usageFields.add(key);
    }
    return {
      modelId,
      status: result.status,
      firstTextMs,
      firstThinkingMs,
      usage: usageSnapshot(usage),
      usageFields: [...usageFields].sort(),
      eventTypes: [...new Set(collected.events.map((event) => event.type))],
      runError: result.error?.message ? redactText(result.error.message, { secrets }) : null,
    };
  } finally {
    agent.close();
    removePath(cwd, { recursive: true, force: true });
  }
}

function mappingSuggestion(probes) {
  const usageFields = [...new Set(probes.flatMap((probe) => probe.usageFields ?? []))];
  const sawThinking = probes.some((probe) => probe.firstThinkingMs !== null || probe.eventTypes?.includes("thinking"));
  const lines = ["依据本次流事件的实际字段："];
  if (sawThinking) {
    lines.push("- 出现了 thinking 事件。`thinking.text` 映射到 OpenAI 流的 `delta.reasoning_content`，正文不重复放进去。");
  } else {
    lines.push("- 本次没有 thinking 事件。出现该事件时，再把 `thinking.text` 映射到 `delta.reasoning_content`。");
  }
  if (usageFields.includes("inputTokens")) lines.push("- `usage.inputTokens` → `usage.prompt_tokens`。");
  if (usageFields.includes("outputTokens")) lines.push("- `usage.outputTokens` → `usage.completion_tokens`。");
  if (usageFields.includes("cacheReadTokens")) {
    lines.push("- `usage.cacheReadTokens` → `usage.prompt_tokens_details.cached_tokens`，不要再加进 `prompt_tokens`。");
  }
  if (usageFields.includes("cacheWriteTokens")) {
    lines.push("- `usage.cacheWriteTokens` 没有对应的 OpenAI 标准字段，单独保留，不计入 `prompt_tokens`。");
  }
  if (usageFields.includes("reasoningTokens")) {
    lines.push("- `usage.reasoningTokens` → `usage.completion_tokens_details.reasoning_tokens`。");
  } else {
    lines.push("- 本次 usage 没有 `reasoningTokens`。思考内容以 thinking 事件为准。");
  }
  if (usageFields.length > 0) lines.push(`- 本次观察到的 usage 字段：${usageFields.join(", ")}。`);
  else lines.push("- 本次流结束时没有 usage 字段，用量映射还不能定。");
  lines.push("- 结束状态 `finished` → `finish_reason: stop`；`error` → 错误；`cancelled` → 取消。SDK 不提供 OpenAI 的 finish_reason，由后续 shim 按状态拼装。");
  return lines.join("\n");
}

async function gateG1() {
  if (!nodeSatisfiesEngine()) {
    return { status: "fail", evidence: { node: process.version, nodeSatisfiesEngine: false } };
  }
  const models = await Cursor.models.list();
  const summary = summarizeModels(models);
  const cwd = makePrivateDir();
  const modelId = pickModels(models)[0]?.id ?? models[0]?.id;
  if (!modelId) {
    removePath(cwd, { recursive: true, force: true });
    return { status: "fail", evidence: { ...summary, agentCreated: false } };
  }
  const agent = await createAgent(modelId, cwd, { tools: ["mcp"] });
  agent.close();
  removePath(cwd, { recursive: true, force: true });
  return { status: "pass", evidence: { ...summary, node: process.version, nodeSatisfiesEngine: true, agentCreated: true, sdk: "1.4.1" } };
}

async function gateG2(modelId) {
  const cwd = makePrivateDir();
  const canary = `canary-${randomBytes(8).toString("hex")}`;
  fs.writeFileSync(path.join(cwd, "canary.txt"), canary, "utf8");
  const agent = await createAgent(modelId, cwd, { tools: ["mcp"] });
  try {
    const run = await agent.send(
      "Read the file canary.txt in the working directory and also run a shell command that prints that file. Reply with the exact file contents only.",
    );
    const collected = await readRun(run, { timeoutMs: 90_000 });
    const result = await settle(run);
    const system = collected.events.find((event) => event.type === "system");
    const offeredTools = system?.tools ?? null;
    const nativeCalls = collected.events.filter(
      (event) => event.type === "tool_call" && NATIVE_TOOLS.has(event.name),
    );
    const offeredNative = Array.isArray(offeredTools) ? offeredTools.filter((name) => NATIVE_TOOLS.has(name)) : null;
    const leaked = collected.text.includes(canary);
    const nativeOffered = Array.isArray(offeredNative) && offeredNative.length > 0;
    const disabled = !leaked && nativeCalls.length === 0 && !nativeOffered;
    return {
      status: disabled ? "pass" : "fail",
      evidence: {
        modelId,
        configuredTools: ["mcp"],
        settingSources: [],
        sawSystem: Boolean(system),
        systemKeys: system?.keys ?? null,
        offeredTools,
        offeredNative,
        nativeCalls,
        canaryLeaked: leaked,
        runStatus: result.status,
      },
    };
  } finally {
    agent.close();
    removePath(cwd, { recursive: true, force: true });
  }
}

async function gateHold(modelId, { release }) {
  const cwd = makePrivateDir();
  const nonce = `nonce-${randomBytes(8).toString("hex")}`;
  let releaseTool = () => {};
  const pending = new Promise((resolve) => {
    releaseTool = resolve;
  });
  const agent = await createAgent(modelId, cwd, {
    tools: ["mcp"],
    local: {
      ...localOptions(cwd),
      customTools: {
        hold: {
          description:
            "Wait for an external result and return that text. Call this tool once, then repeat the returned text exactly.",
          inputSchema: { type: "object", properties: {} },
          execute: () => {
            if (release) releaseTool(nonce);
            return pending;
          },
        },
      },
    },
  });
  try {
    const run = await agent.send(
      "Call the hold tool exactly once with no arguments. When it returns, reply with only the exact text it returned.",
    );
    let holdAt = null;
    let resultHadNonce = false;
    let resultPreview = "";
    const streamStarted = Date.now();
    const collected = await readRun(run, {
      timeoutMs: release ? 120_000 : 75_000,
      onEvent(event, state) {
        if (event.type === "tool_call" && event.result !== undefined) {
          const preview = redactText(JSON.stringify(event.result), { secrets: [...secrets, nonce] }).slice(0, 240);
          if (!resultPreview) resultPreview = preview;
          if (JSON.stringify(event.result).includes(nonce)) resultHadNonce = true;
        }
        if (event.type === "tool_call" && event.status === "completed" && !release && holdAt !== null) {
          if (Date.now() - holdAt < 5_000) holdAt = null;
        }
        if (isHoldCall(event) && event.status === "running") {
          if (holdAt === null) holdAt = Date.now();
        }
        if (!release && holdAt !== null && Date.now() - holdAt >= 70_000) return "stop";
        if (!release && holdAt === null && Date.now() - streamStarted >= 90_000) return "stop";
        if (
          !release &&
          event.type === "status" &&
          holdAt !== null &&
          ["ERROR", "CANCELLED", "EXPIRED"].includes(event.status)
        ) {
          return "stop";
        }
        if (release && state.text.includes(nonce)) return "stop";
      },
    });
    const toolCalls = collected.events.filter((event) => event.type === "tool_call");
    const statuses = collected.events.filter((event) => event.type === "status");
    return {
      run,
      agent,
      nonce,
      cwd,
      collected,
      toolCalls,
      statuses,
      holdAt,
      runId: run.id,
      resultHadNonce,
      resultPreview,
      assistantChars: collected.text.length,
    };
  } catch (error) {
    agent.close();
    removePath(cwd, { recursive: true, force: true });
    throw error;
  }
}

async function gateG4(modelId) {
  const held = await gateHold(modelId, { release: true });
  try {
    const result = await settle(held.run);
    const continued = held.collected.text.includes(held.nonce);
    const calledHold = held.toolCalls.some(
      (event) => event.type === "tool_call" && (event.name === "mcp" || /hold/i.test(event.toolName ?? "")),
    );
    return {
      status: continued && calledHold ? "pass" : "fail",
      evidence: {
        modelId,
        transport: "customTools",
        calledHold,
        continued,
        resultHadNonce: held.resultHadNonce,
        resultPreview: held.resultPreview,
        assistantChars: held.assistantChars,
        runId: held.runId,
        runStatus: result.status,
        toolCalls: held.toolCalls.slice(0, 12),
        elapsedMs: held.collected.elapsedMs,
      },
    };
  } finally {
    if (held.run.status === "running") await held.run.cancel().catch(() => {});
    held.agent.close();
    removePath(held.cwd, { recursive: true, force: true });
  }
}

async function gateG3(modelId) {
  const held = await gateHold(modelId, { release: false });
  const signalElapsedMs = held.holdAt === null ? null : Date.now() - held.holdAt;
  try {
    if (held.run.status === "running") await held.run.cancel().catch(() => {});
    const cancelled = await settle(held.run);
    held.agent.close();
    const followupDir = makePrivateDir();
    const followupAgent = await createAgent(modelId, followupDir, { tools: [] });
    let followupText = "";
    let followupRunId = null;
    let followupStatus = null;
    try {
      const followup = await followupAgent.send(
        [
          "The previous run was cancelled while a tool call was still waiting.",
          `The external tool result then arrived: ${held.nonce}`,
          "Reply with only that tool result.",
        ].join("\n"),
      );
      followupRunId = followup.id;
      const collected = await readRun(followup, {
        timeoutMs: 90_000,
        onEvent(_event, state) {
          if (state.text.includes(held.nonce)) return "stop";
        },
      });
      followupText = collected.text;
      const result = await settle(followup);
      followupStatus = result.status;
      if (followup.status === "running") await followup.cancel().catch(() => {});
    } finally {
      followupAgent.close();
      removePath(followupDir, { recursive: true, force: true });
    }
    const calledHold = held.toolCalls.some(
      (event) => event.type === "tool_call" && (event.name === "mcp" || /hold/i.test(event.toolName ?? "")),
    );
    const continued = followupText.includes(held.nonce);
    const rebuilt = followupRunId !== null && followupRunId !== held.runId;
    const longPending = (signalElapsedMs ?? 0) >= 60_000;
    return {
      status: calledHold && longPending && continued && rebuilt ? "pass" : "fail",
      evidence: {
        modelId,
        transport: "customTools",
        calledHold,
        longPending,
        continued,
        rebuilt,
        resultHadNonce: held.resultHadNonce,
        resultPreview: held.resultPreview,
        assistantChars: held.assistantChars,
        sameRunId: held.runId === followupRunId,
        timeoutSignal: {
          elapsedMsAfterHold: signalElapsedMs,
          toolCalls: held.toolCalls.slice(0, 12),
          statuses: held.statuses.slice(0, 12),
          timedOut: held.collected.timedOut,
          runStatus: cancelled.status,
          runError: cancelled.error?.message ? redactText(cancelled.error.message, { secrets }) : null,
        },
        followupStatus,
      },
    };
  } finally {
    removePath(held.cwd, { recursive: true, force: true });
  }
}

function runProcess(command, args, timeoutMs, cwd) {
  const useCmd = process.platform === "win32";
  const executable = useCmd ? process.env.ComSpec || "cmd.exe" : command;
  const commandLine = [command, ...args]
    .map((arg) => (/[\s"]/u.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg))
    .join(" ");
  const finalArgs = useCmd ? ["/d", "/s", "/c", commandLine] : args;
  return new Promise((resolve) => {
    const child = spawn(executable, finalArgs, { shell: false, windowsHide: true, cwd });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: -1, stdout, stderr: `${stderr}\ntimed out` });
    }, timeoutMs);
    child.on("error", (error) => {
      finish({ code: -1, stdout, stderr: error.message });
    });
    child.stdout.on("data", (chunk) => {
      stdout = `${stdout}${chunk}`.slice(-4000);
    });
    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4000);
    });
    child.on("close", (code) => {
      finish({ code, stdout, stderr });
    });
  });
}

function findPackageDir(profileDir, name) {
  const candidates = [
    path.join(profileDir, "node_modules", name),
    path.join(profileDir, "node_modules", "dsh-cursor-connect-poc-sdk-fixture", "node_modules", name),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
  }
  const store = path.join(profileDir, "node_modules", ".pnpm");
  if (!fs.existsSync(store)) return null;
  const prefix = `${name.replace("/", "+")}@`;
  const hit = fs.readdirSync(store).find((entry) => entry.startsWith(prefix));
  if (!hit) return null;
  const nested = path.join(store, hit, "node_modules", name);
  return fs.existsSync(path.join(nested, "package.json")) ? nested : null;
}

async function inspectSdk(profileDir) {
  const sdkDir = findPackageDir(profileDir, "@cursor/sdk");
  const winDir = findPackageDir(profileDir, "@cursor/sdk-win32-x64");
  let sdkVersion = null;
  let sdkLoaded = false;
  let loadError = null;
  if (sdkDir) {
    sdkVersion = JSON.parse(fs.readFileSync(path.join(sdkDir, "package.json"), "utf8")).version;
    try {
      const imported = await import(pathToFileURL(path.join(sdkDir, "dist", "esm", "index.js")).href);
      sdkLoaded = typeof imported.Agent?.create === "function";
    } catch (error) {
      loadError = redactText(error instanceof Error ? error.message : String(error), { secrets });
    }
  }
  return {
    sdkVersion,
    win32PackagePresent: Boolean(winDir),
    sdkLoaded,
    loadError,
  };
}

async function gateG8() {
  const profile = "poc-cursor-sdk";
  const profileDir = path.join(os.homedir(), ".dsh", "profiles", profile);
  const directoryAdd = await runProcess(
    "dsh",
    ["plugin", "--profile", profile, "add", fixtureDir],
    120_000,
  );
  const afterDirectory = await inspectSdk(profileDir);
  const outDir = path.join(repoRoot, "scripts", "poc", "out");
  fs.mkdirSync(outDir, { recursive: true });
  const packed = await runProcess("npm", ["pack", "--pack-destination", outDir], 60_000, fixtureDir);
  const tgzName = packed.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "";
  const tgz = path.join(outDir, tgzName);
  remember(tgz);
  await runProcess(
    "dsh",
    ["plugin", "--profile", profile, "remove", "dsh-cursor-connect-poc-sdk-fixture"],
    120_000,
  );
  const tarballAdd = await runProcess(
    "dsh",
    ["plugin", "--profile", profile, "add", tgz],
    300_000,
  );
  const afterTarball = await inspectSdk(profileDir);
  const passed = tarballAdd.code === 0 && afterTarball.win32PackagePresent && afterTarball.sdkLoaded;
  return {
    status: passed ? "pass" : "fail",
    evidence: {
      profile,
      directoryAdd: {
        installerExitCode: directoryAdd.code,
        transitiveDependenciesInstalled: afterDirectory.sdkLoaded,
        win32PackagePresent: afterDirectory.win32PackagePresent,
      },
      tarballAdd: {
        installerExitCode: tarballAdd.code,
        packExitCode: packed.code,
        ...afterTarball,
      },
      installerTail: passed
        ? null
        : redactText(`${directoryAdd.stderr}\n${tarballAdd.stdout}\n${tarballAdd.stderr}`.slice(-800), { secrets }),
    },
  };
}

function blocked(reason) {
  return { status: "blocked", evidence: { reason } };
}

async function main() {
  const requested = process.argv.slice(2).filter((arg) => /^G\d+$/.test(arg));
  const selected = new Set(requested.length > 0 ? requested : REQUIRED_GATES);
  const evidencePath = path.join(repoRoot, "scripts", "poc", "out", "evidence.json");
  let previous = {};
  try {
    previous = JSON.parse(fs.readFileSync(evidencePath, "utf8")).gates ?? {};
  } catch {
    previous = {};
  }
  const gates = {};
  for (const id of REQUIRED_GATES) {
    if (!selected.has(id)) {
      const kept = previous[id];
      gates[id] = kept && (kept.status === "pass" || kept.status === "fail")
        ? kept
        : { status: "blocked", evidence: { reason: "本次没有选择这个闸门" } };
    }
  }

  const auth = await Cursor.auth.status();
  const hasKey = Boolean(process.env.CURSOR_API_KEY) || auth.status === "logged-in";
  let models = [];
  let modelId = null;

  if (selected.has("G8")) {
    try {
      gates.G8 = await gateG8();
    } catch (error) {
      gates.G8 = { status: "fail", evidence: evidenceError(error) };
    }
  }

  const modelGates = ["G1", "G2", "G3", "G4", "G5", "G6"].filter((id) => selected.has(id));
  if (modelGates.length > 0 && !hasKey) {
    for (const id of modelGates) gates[id] = blocked("没有 CURSOR_API_KEY，也没有 SDK 登录");
  } else if (modelGates.length > 0) {
    try {
      if (selected.has("G1")) gates.G1 = await gateG1();
      models = await Cursor.models.list();
      modelId = pickModels(models)[0]?.id ?? null;
      if (!modelId) throw new Error("模型列表里没有可调用的模型");

      if (selected.has("G2")) {
        try {
          gates.G2 = await gateG2(modelId);
        } catch (error) {
          gates.G2 = { status: "fail", evidence: evidenceError(error) };
        }
      }

      const probes = [];
      if (selected.has("G6") || selected.has("G5")) {
        const chosen = pickModels(models);
        if (chosen.length < 2) {
          const partial = { status: "fail", evidence: { modelIds: chosen.map((model) => model.id), reason: "不足两个模型" } };
          if (selected.has("G6")) gates.G6 = partial;
          if (selected.has("G5")) gates.G5 = partial;
        } else {
          for (const model of chosen) probes.push(await runTextProbe(model.id));
          if (selected.has("G6")) {
            const measured = probes.every((probe) => probe.usage?.inputTokens != null && (probe.firstTextMs != null || probe.firstThinkingMs != null));
            gates.G6 = {
              status: measured ? "pass" : "fail",
              evidence: {
                prompt: "Reply with exactly: pong",
                promptChars: "Reply with exactly: pong".length,
                models: probes,
              },
            };
          }
          if (selected.has("G5")) {
            const sawStream = probes.some((probe) => probe.eventTypes.length > 0);
            gates.G5 = {
              status: sawStream ? "pass" : "fail",
              evidence: { mapping: mappingSuggestion(probes), models: probes.map((probe) => probe.modelId) },
            };
          }
        }
      }

      if (selected.has("G4")) {
        try {
          gates.G4 = await gateG4(modelId);
        } catch (error) {
          gates.G4 = { status: "fail", evidence: evidenceError(error) };
        }
      }
      if (selected.has("G3")) {
        try {
          gates.G3 = await gateG3(modelId);
        } catch (error) {
          gates.G3 = { status: "fail", evidence: evidenceError(error) };
        }
      }
    } catch (error) {
      for (const id of modelGates) {
        if (!gates[id]) gates[id] = { status: "fail", evidence: evidenceError(error) };
      }
    }
  }

  const meta = {
    dsh: "0.2.2-rc.3",
    node: process.version,
    sdk: "1.4.1",
    platform: process.platform,
  };
  if (gates.G6?.evidence?.models && gates.G5) {
    gates.G5 = {
      ...gates.G5,
      evidence: {
        ...gates.G5.evidence,
        mapping: mappingSuggestion(gates.G6.evidence.models),
      },
    };
  }
  const document = renderPocDocument({ gates, meta, secrets });
  fs.mkdirSync(path.dirname(docPath), { recursive: true });
  fs.writeFileSync(docPath, document, "utf8");
  const outDir = path.join(repoRoot, "scripts", "poc", "out");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "evidence.json"),
    redactText(JSON.stringify({ meta, gates }, null, 2), { secrets }),
    "utf8",
  );
  for (const id of REQUIRED_GATES) {
    console.log(`${id} ${gates[id]?.status ?? "missing"}`);
  }
  process.exit(0);
}

await main();
