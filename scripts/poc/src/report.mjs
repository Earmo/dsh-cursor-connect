const DEGRADE_GATES = ["G2", "G3", "G4"];
export const REQUIRED_GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G8"];

export function judgeProviderPath(gates) {
  const failed = DEGRADE_GATES.filter((id) => gates[id]?.status === "fail");
  if (failed.length > 0) {
    return {
      outcome: "降级",
      reason: `${failed.join("、")} 未通过，Provider 路径降级为只提供委派路径`,
    };
  }

  const pending = REQUIRED_GATES.filter((id) => gates[id]?.status !== "pass");
  if (pending.length > 0) {
    return {
      outcome: "未完成",
      reason: `${pending.join("、")} 尚未通过`,
    };
  }

  return {
    outcome: "通过",
    reason: "G1、G2、G3、G4、G5、G6、G8 均通过",
  };
}

export function redactText(text, { secrets = [] } = {}) {
  let clean = String(text);
  const variants = [];
  for (const secret of secrets) {
    if (!secret) continue;
    variants.push(secret);
    if (secret.includes("\\")) variants.push(secret.replaceAll("\\", "\\\\"));
  }
  variants.sort((left, right) => right.length - left.length);
  for (const secret of variants) {
    clean = clean.replaceAll(secret, "<redacted>");
  }
  clean = clean.replace(/[A-Za-z]:\\+Users\\+[^\\/\s"]+/g, "<user-home>");
  clean = clean.replace(/\/(?:home|Users)\/[^/\s]+/g, "<user-home>");
  clean = clean.replace(/\b(?:crsr|cursor|sk)_[A-Za-z0-9_-]{8,}/g, "<redacted>");
  return clean;
}

function readingNotes(gates) {
  const notes = [];
  const directoryAdd = gates.G8?.evidence?.directoryAdd;
  const tarballAdd = gates.G8?.evidence?.tarballAdd;
  if (directoryAdd && directoryAdd.transitiveDependenciesInstalled === false && tarballAdd?.win32PackagePresent) {
    notes.push(
      "把本地目录交给 `dsh plugin add` 会记成 link，不安装传递依赖，因此没有 Windows 原生包。把同一个最小包装成 tarball 再安装后，`@cursor/sdk` 与 `@cursor/sdk-win32-x64` 都在，并且 SDK 能加载。",
    );
  }
  if (gates.G2?.evidence?.sawSystem === false && gates.G2.evidence.canaryLeaked === false) {
    notes.push(
      "G2 的流里没有 system.tools 清单。判定依据是：本地 agent 只配置了 mcp、空的设置来源，回复中没有原生工具调用，金丝文件内容也没有出现。",
    );
  }
  const pendingMs = gates.G3?.evidence?.timeoutSignal?.elapsedMsAfterHold;
  if (gates.G3?.evidence?.transport === "customTools" && typeof pendingMs === "number") {
    notes.push(
      `G3/G4 走 SDK 进程内 customTools。挂起约 ${Math.round(pendingMs / 1000)} 秒时状态仍是 RUNNING，没有 SDK 超时错误；脚本取消该 run 后，用新 agent 带上外部结果续答。此前登记的 stdio 服务器名 poc 被运行时拒绝。`,
    );
  }
  const models = gates.G6?.evidence?.models;
  if (Array.isArray(models) && models.length > 0) {
    const overhead = models
      .map((model) => `${model.modelId} 输入 ${model.usage?.inputTokens ?? "未知"} token，首字 ${model.firstTextMs ?? "未知"} ms`)
      .join("；");
    notes.push(`G6 使用固定短句。${overhead}。`);
  }
  return notes;
}

export function renderPocDocument({ gates, meta, secrets = [] }) {
  const verdict = judgeProviderPath(gates);
  const lines = [
    "# Provider 路径 PoC",
    "",
    `- 判定：${verdict.outcome}`,
    `- 理由：${verdict.reason}`,
    `- 环境：DSH ${meta.dsh}，Node ${meta.node}，${meta.platform}，@cursor/sdk ${meta.sdk}`,
    "",
  ];

  for (const id of REQUIRED_GATES) {
    const gate = gates[id];
    lines.push(`## ${id}`, "", `- 状态：${gate?.status ?? "未跑"}`);
    if (gate?.evidence && Object.keys(gate.evidence).length > 0) {
      lines.push("", "```json", JSON.stringify(gate.evidence, null, 2), "```");
    }
    lines.push("");
  }

  const mapping = gates.G5?.evidence?.mapping;
  if (mapping) {
    lines.push("## 映射建议", "", mapping, "");
  }

  const notes = readingNotes(gates);
  if (notes.length > 0) {
    lines.push("## 读数", "");
    for (const note of notes) lines.push(`- ${note}`);
    lines.push("");
  }

  lines.push("## 对后续工单的影响", "");
  if (verdict.outcome === "降级") {
    lines.push("G2、G3、G4 中有闸门未通过。工单 05–09 改为只保留委派路径，不实施 Provider 内核。");
  } else if (verdict.outcome === "通过") {
    lines.push("Provider 路径闸门通过。工单 05–09 按原阻塞关系实施。");
  } else {
    lines.push("闸门未完成。不改写工单 05–09。");
  }
  lines.push("");

  return redactText(lines.join("\n"), { secrets });
}
