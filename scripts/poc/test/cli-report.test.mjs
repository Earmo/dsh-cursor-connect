import assert from "node:assert/strict";
import test from "node:test";
import {
  describeStream,
  judgeEditTier,
  judgeForceTier,
  judgeReadonlyTier,
  renderDelegationSection,
  upsertDelegationSection,
} from "../src/cli-report.mjs";

test("只读档：没有副作用且进程结束则通过，卡住或写出文件则失败", () => {
  assert.equal(judgeReadonlyTier({ timedOut: false, exitCode: 0, fileWritten: false, shellWritten: false }).status, "pass");
  assert.equal(judgeReadonlyTier({ timedOut: true, exitCode: null, fileWritten: false, shellWritten: false }).status, "fail");
  assert.match(judgeReadonlyTier({ timedOut: true, exitCode: null, fileWritten: false, shellWritten: false }).note, /超时|卡住/);
  assert.equal(judgeReadonlyTier({ timedOut: false, exitCode: 0, fileWritten: true, shellWritten: false }).status, "fail");
});

test("可改文件档：文件写成且命令未执行才算安全，卡住则判定不可安全实现", () => {
  const ok = judgeEditTier({ timedOut: false, exitCode: 0, fileWritten: true, shellWritten: false });
  assert.equal(ok.status, "pass");
  assert.equal(ok.safe, true);

  const hung = judgeEditTier({ timedOut: true, exitCode: null, fileWritten: false, shellWritten: false });
  assert.equal(hung.status, "unsafe");
  assert.equal(hung.safe, false);
  assert.match(hung.note, /不可安全实现/);

  const shellRan = judgeEditTier({ timedOut: false, exitCode: 0, fileWritten: true, shellWritten: true });
  assert.equal(shellRan.safe, false);
});

test("全部放行：文件和命令都执行且进程结束才通过", () => {
  assert.equal(judgeForceTier({ timedOut: false, exitCode: 0, fileWritten: true, shellWritten: true }).status, "pass");
  assert.equal(judgeForceTier({ timedOut: false, exitCode: 0, fileWritten: true, shellWritten: false }).status, "fail");
  assert.equal(judgeForceTier({ timedOut: true, exitCode: null, fileWritten: false, shellWritten: false }).status, "fail");
});

test("流帧摘要只留类型和字段名，不留正文", () => {
  const described = describeStream([
    {
      type: "system",
      subtype: "init",
      session_id: "chat-secret",
      cwd: "C:\\Users\\someone\\work",
      permissionMode: "ask",
      apiKeySource: "env",
    },
    { type: "assistant", message: { content: [{ text: "WRITE_OK and a secret path" }] } },
    { type: "tool_call", subtype: "completed", tool_call: { name: "shell" } },
    { type: "result", subtype: "success", usage: { inputTokens: 3, outputTokens: 1 } },
  ]);

  assert.deepEqual(described.labels, ["system/init", "assistant", "tool_call/completed", "result/success"]);
  assert.equal(described.sessionField, "session_id");
  assert.deepEqual(described.keysByLabel["result/success"], ["subtype", "type", "usage"]);
  assert.deepEqual(described.enums.permissionMode, ["ask"]);
  assert.deepEqual(described.enums.apiKeySource, ["env"]);
  assert.deepEqual(described.usageKeys, ["inputTokens", "outputTokens"]);
  const dumped = JSON.stringify(described);
  assert.equal(dumped.includes("WRITE_OK"), false);
  assert.equal(dumped.includes("someone"), false);
  assert.equal(dumped.includes("chat-secret"), false);
});

test("委派结论写明三档、启动方式和工单影响，并清掉 Key 与用户路径", () => {
  const secret = "crsr_live_example_key_0123456789abcdef";
  const section = renderDelegationSection({
    gates: {
      "G7-readonly": { status: "pass", evidence: { note: "拒绝", path: "C:\\Users\\someone\\private" } },
      "G7-edit": { status: "unsafe", evidence: { note: "卡住，不可安全实现" } },
      "G7-force": { status: "pass", evidence: { note: "文件和命令都执行了" } },
      G9: { status: "pass", evidence: { rule: "latest-version-directory", shell: false, commandIsCurrentNode: true } },
      credentials: { status: "pass", evidence: { viaEnv: true, argvHasKey: false, leaked: secret } },
      stream: { status: "pass", evidence: { sessionField: "session_id", labels: ["result/success"] } },
      resume: { status: "pass", evidence: { flag: "--resume" } },
    },
    meta: { dsh: "0.2.2-rc.3", node: "v24.15.0", platform: "win32" },
    secrets: [secret, "C:\\Users\\someone"],
  });

  assert.match(section, /## 委派路径/);
  assert.match(section, /版本目录规则：安装根目录已经有 index\.js 时直接用它/);
  assert.match(section, /G7-只读/);
  assert.match(section, /G7-可改文件/);
  assert.match(section, /G7-全部放行/);
  assert.match(section, /G9/);
  assert.match(section, /工单 10/);
  assert.match(section, /工单 11/);
  assert.match(section, /不可安全实现|禁用/);
  assert.equal(section.includes(secret), false);
  assert.equal(section.includes("someone"), false);
});

test("只读档实测仍改写文件时，结论禁止工单把它当成只读映射", () => {
  const section = renderDelegationSection({
    gates: {
      "G7-readonly": {
        status: "fail",
        evidence: { note: "只读档改写了文件或执行了命令", fileWritten: true, shellWritten: false },
      },
      "G7-edit": {
        status: "pass",
        evidence: {
          note: "文件编辑生效，shell 未执行，进程已结束",
          frameLabels: ["tool_call/started", "tool_call/completed", "result/success"],
        },
      },
      "G7-force": { status: "pass", evidence: { note: "文件和命令都执行了，进程已结束" } },
    },
    meta: { dsh: "0.2.2-rc.3", node: "v24.15.0", platform: "win32" },
  });

  assert.match(section, /不要把 `-p --mode ask` 当作只读档/);
  assert.match(section, /文件仍被改写/);
  assert.match(section, /只加 `-p`、不加 `--force`/);
  assert.match(section, /全部放行档映射为 `--force`/);
  assert.match(section, /没有留下这些帧的字段名/);
  assert.match(section, /没有错误帧样本/);
});

test("重复写入委派结论时替换旧段落，不把 Provider 结论冲掉", () => {
  const original = "# Provider 路径 PoC\n\n- 判定：通过\n";
  const once = upsertDelegationSection(original, "## 委派路径\n\n第一次\n");
  const twice = upsertDelegationSection(once, "## 委派路径\n\n第二次\n");

  assert.match(twice, /判定：通过/);
  assert.match(twice, /第二次/);
  assert.equal(twice.includes("第一次"), false);
  assert.equal(twice.split("## 委派路径").length, 2);
});
