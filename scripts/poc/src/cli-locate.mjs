import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const VERSION_DIR = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/;

/**
 * 把版本目录名排成可比较的日期和时钟。
 *
 * 启动器脚本只比较 YYYYMMDD，同一天的两份目录谁被选中不稳定。
 * 这里在日期之后再比较可选的 HH-MM-SS，最后用目录名倒序打破平局，
 * 这样版本目录增加时结果是确定的。
 */
export function versionRank(name) {
  const match = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-(\d{2})-(\d{2})-(\d{2}))?-[a-f0-9]+$/.exec(name);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  return {
    dateKey: Number(`${year}${month.padStart(2, "0")}${day.padStart(2, "0")}`),
    clockKey: Number(`${hour ?? "00"}${minute ?? "00"}${second ?? "00"}`),
    name,
  };
}

function compareVersions(left, right) {
  const a = versionRank(left);
  const b = versionRank(right);
  if (a.dateKey !== b.dateKey) return b.dateKey - a.dateKey;
  if (a.clockKey !== b.clockKey) return b.clockKey - a.clockKey;
  if (a.name === b.name) return 0;
  return a.name < b.name ? 1 : -1;
}

function isInstallRoot(dir) {
  return existsSync(join(dir, "index.js")) || existsSync(join(dir, "versions"));
}

function rootFromPathEntry(entry) {
  if (/(?:^|[\\/])(?:agent|cursor-agent)\.(?:cmd|ps1|exe)$/i.test(entry)) return dirname(entry);
  return entry;
}

export function resolveCursorAgentRoot({ localAppData, pathEntries = [] } = {}) {
  const candidates = [];
  if (localAppData) candidates.push(join(localAppData, "cursor-agent"));
  for (const entry of pathEntries) candidates.push(rootFromPathEntry(entry));
  return candidates.find((candidate) => isInstallRoot(candidate)) ?? null;
}

export function locateCursorCliEntry(rootDir) {
  const besideLauncher = join(rootDir, "index.js");
  if (existsSync(besideLauncher)) {
    return { entry: besideLauncher, versionName: null, rule: "launcher-directory" };
  }

  const versionsDir = join(rootDir, "versions");
  if (!existsSync(versionsDir)) {
    throw new Error("Cursor CLI version directory not found");
  }

  const names = readdirSync(versionsDir).filter((name) => {
    const full = join(versionsDir, name);
    return statSync(full).isDirectory() && VERSION_DIR.test(name) && existsSync(join(full, "index.js"));
  });
  if (names.length === 0) throw new Error("No Cursor CLI version directory with index.js");
  names.sort(compareVersions);
  const versionName = names[0];
  return {
    entry: join(versionsDir, versionName, "index.js"),
    versionName,
    rule: "latest-version-directory",
  };
}

export function printArgs({ tier, prompt, model, resume } = {}) {
  const args = ["-p", "--output-format", "stream-json", "--stream-partial-output"];
  if (tier === "readonly") args.push("--mode", "ask");
  else if (tier === "force") args.push("--force");
  else if (tier !== "edit") throw new Error(`unknown tier ${tier}`);
  if (model) args.push("--model", model);
  if (resume) args.push("--resume", resume);
  args.push(prompt);
  return args;
}

export function launchCursorCli({ entry, args, apiKey }) {
  if (args.includes("--api-key") || (apiKey && args.includes(apiKey))) {
    throw new Error("Cursor API key must not be passed as an argument");
  }
  return {
    command: process.execPath,
    args: [entry, ...args],
    shell: false,
    env: { CURSOR_API_KEY: apiKey },
  };
}
