import assert from "node:assert/strict";
import test from "node:test";
import { judgeProviderPath, redactText, renderPocDocument } from "../src/report.mjs";

test("G4 失败时 Provider 路径判定为降级", () => {
  const verdict = judgeProviderPath({
    G1: { status: "pass" },
    G2: { status: "pass" },
    G3: { status: "pass" },
    G4: { status: "fail" },
    G5: { status: "pass" },
    G6: { status: "pass" },
    G8: { status: "pass" },
  });

  assert.equal(verdict.outcome, "降级");
  assert.match(verdict.reason, /G4/);
});

test("G2 失败时 Provider 路径判定为降级", () => {
  const verdict = judgeProviderPath({
    G1: { status: "pass" },
    G2: { status: "fail" },
    G3: { status: "pass" },
    G4: { status: "pass" },
    G5: { status: "pass" },
    G6: { status: "pass" },
    G8: { status: "pass" },
  });

  assert.equal(verdict.outcome, "降级");
  assert.match(verdict.reason, /G2/);
});

test("G3 失败时 Provider 路径判定为降级", () => {
  const verdict = judgeProviderPath({
    G1: { status: "pass" },
    G2: { status: "pass" },
    G3: { status: "fail" },
    G4: { status: "pass" },
    G5: { status: "pass" },
    G6: { status: "pass" },
    G8: { status: "pass" },
  });

  assert.equal(verdict.outcome, "降级");
  assert.match(verdict.reason, /G3/);
});

test("闸门还没跑完时不能判定通过", () => {
  const verdict = judgeProviderPath({
    G1: { status: "blocked" },
  });

  assert.equal(verdict.outcome, "未完成");
});

test("结论文本去掉 API Key 和本机用户路径", () => {
  const secret = "crsr_live_example_key_0123456789abcdef";
  const raw = `key=${secret} path=C:\\Users\\someone\\AppData\\secret cwd=/home/someone/work`;
  const clean = redactText(raw, { secrets: [secret] });

  assert.equal(clean.includes(secret), false);
  assert.equal(clean.includes("someone"), false);
  assert.equal(clean.includes("/home/someone"), false);
});

test("JSON 转义后的本机路径也会被去掉", () => {
  const secret = "D:\\temp\\someone\\private";
  const raw = JSON.stringify({ path: secret });
  const clean = redactText(raw, { secrets: [secret] });

  assert.equal(clean.includes("someone"), false);
});

test("POC 文档写出判定，并清掉证据里的密钥和用户路径", () => {
  const secret = "crsr_live_example_key_0123456789abcdef";
  const gates = {
    G1: { status: "pass", evidence: { note: secret } },
    G2: { status: "pass", evidence: { path: "C:\\Users\\someone\\private" } },
    G3: { status: "pass", evidence: {} },
    G4: { status: "pass", evidence: {} },
    G5: { status: "pass", evidence: { mapping: "thinking 文本对应 reasoning_content" } },
    G6: { status: "pass", evidence: {} },
    G8: { status: "pass", evidence: {} },
  };
  const doc = renderPocDocument({
    gates,
    meta: { dsh: "0.2.2-rc.3", node: "v24.15.0", sdk: "1.4.1", platform: "win32" },
    secrets: [secret],
  });

  assert.match(doc, /判定：通过/);
  assert.match(doc, /## G1/);
  assert.match(doc, /## G8/);
  assert.match(doc, /reasoning_content/);
  assert.equal(doc.includes(secret), false);
  assert.equal(doc.includes("someone"), false);
});
