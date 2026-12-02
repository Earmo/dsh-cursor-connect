import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  launchCursorCli,
  locateCursorCliEntry,
  printArgs,
  resolveCursorAgentRoot,
} from "../src/cli-locate.mjs";

async function tree(root, files) {
  for (const file of files) {
    const full = join(root, file);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, "");
  }
}

test("版本目录取日期最新的 index.js，忽略 pending 目录和捆绑的 node.exe", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-cli-"));
  try {
    await tree(root, [
      "versions/pending-launchers/index.js",
      "versions/2026.11.11-aaaaaaa/index.js",
      "versions/2026.11.11-aaaaaaa/node.exe",
      "versions/2026.11.13-bbbbbbb/index.js",
      "versions/not-a-version/index.js",
    ]);

    const located = locateCursorCliEntry(root);

    assert.equal(located.rule, "latest-version-directory");
    assert.equal(located.versionName, "2026.11.13-bbbbbbb");
    assert.equal(located.entry.endsWith(`${join("versions", "2026.11.13-bbbbbbb", "index.js")}`), true);
    assert.equal(located.entry.endsWith("node.exe"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("同一天的版本目录用时钟区分，时钟也相同则取目录名较大的一个", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-cli-"));
  try {
    await tree(root, [
      "versions/2026.11.13-aaaaaaa/index.js",
      "versions/2026.11.13-01-02-03-bbbbbbb/index.js",
      "versions/2026.11.13-00-10-00-ccccccc/index.js",
    ]);

    const located = locateCursorCliEntry(root);

    assert.equal(located.versionName, "2026.11.13-01-02-03-bbbbbbb");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("启动器目录里已经有 index.js 时直接用它", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-cli-"));
  try {
    await tree(root, ["index.js", "versions/2026.11.13-bbbbbbb/index.js"]);

    const located = locateCursorCliEntry(root);

    assert.equal(located.rule, "launcher-directory");
    assert.equal(located.entry, join(root, "index.js"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("安装根目录优先取 LOCALAPPDATA 下能看到 versions 的 cursor-agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-cli-"));
  try {
    await tree(root, ["cursor-agent/versions/2026.11.13-bbbbbbb/index.js"]);
    const resolved = resolveCursorAgentRoot({
      localAppData: root,
      pathEntries: [join(root, "missing-bin")],
    });

    assert.equal(resolved, join(root, "cursor-agent"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("PATH 上的 agent.cmd 也能定位到安装根", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-cli-"));
  try {
    await tree(root, ["versions/2026.11.13-bbbbbbb/index.js", "agent.cmd"]);
    const resolved = resolveCursorAgentRoot({
      localAppData: join(root, "absent"),
      pathEntries: [join(root, "agent.cmd")],
    });

    assert.equal(resolved, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("三档打印参数不包含 API Key，只读加 ask，可改文件不加 force，全部放行加 force", () => {
  const prompt = "probe";
  const readonly = printArgs({ tier: "readonly", prompt, model: "composer-2" });
  const edit = printArgs({ tier: "edit", prompt, model: "composer-2" });
  const force = printArgs({ tier: "force", prompt, model: "composer-2", resume: "chat-1" });

  for (const args of [readonly, edit, force]) {
    assert.equal(args.includes("--api-key"), false);
    assert.equal(args.at(-1), prompt);
  }
  assert.deepEqual(readonly.slice(0, 6), ["-p", "--output-format", "stream-json", "--stream-partial-output", "--mode", "ask"]);
  assert.deepEqual(edit.slice(0, 4), ["-p", "--output-format", "stream-json", "--stream-partial-output"]);
  assert.equal(edit[4], "--model");
  assert.deepEqual(force.slice(0, 5), ["-p", "--output-format", "stream-json", "--stream-partial-output", "--force"]);

  assert.equal(readonly.includes("--mode"), true);
  assert.equal(readonly[readonly.indexOf("--mode") + 1], "ask");
  assert.equal(readonly.includes("--force"), false);

  assert.equal(edit.includes("--force"), false);
  assert.equal(edit.includes("--mode"), false);

  assert.equal(force.includes("--force"), true);
  assert.equal(force[force.indexOf("--resume") + 1], "chat-1");
});

test("启动计划用当前 Node、不经 shell，Key 只出现在环境变量", () => {
  const apiKey = "crsr_live_example_key_0123456789abcdef";
  const launch = launchCursorCli({
    entry: join("versions", "2026.11.13-bbbbbbb", "index.js"),
    args: printArgs({ tier: "readonly", prompt: "pong" }),
    apiKey,
  });

  assert.equal(launch.command, process.execPath);
  assert.equal(launch.shell, false);
  assert.equal(launch.args[0].endsWith("index.js"), true);
  assert.equal(launch.args.includes(apiKey), false);
  assert.equal(launch.args.includes("--api-key"), false);
  assert.equal(launch.env.CURSOR_API_KEY, apiKey);
  assert.equal(Object.keys(launch.env).includes("CURSOR_API_KEY"), true);
});

test("参数里夹带 Key 时拒绝启动", () => {
  const apiKey = "crsr_live_example_key_0123456789abcdef";
  assert.throws(
    () => launchCursorCli({ entry: "index.js", args: ["--api-key", apiKey], apiKey }),
    /argument/i,
  );
});
