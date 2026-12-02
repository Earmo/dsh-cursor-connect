import { redactText } from "./report.mjs";

const START = "<!-- delegation-poc:start -->";
const END = "<!-- delegation-poc:end -->";

const GATE_ORDER = ["G7-readonly", "G7-edit", "G7-force", "G9", "credentials", "stream", "resume"];

const GATE_TITLES = {
  "G7-readonly": "G7-只读",
  "G7-edit": "G7-可改文件",
  "G7-force": "G7-全部放行",
  G9: "G9",
  credentials: "凭据",
  stream: "流帧",
  resume: "续接会话",
};

const SESSION_FIELDS = ["session_id", "sessionId", "chatId"];
const ENUM_FIELDS = ["permissionMode", "apiKeySource"];

export function judgeReadonlyTier(observed) {
  if (observed.timedOut) {
    return { status: "fail", note: "只读档进程超时，没有正常结束，像是卡住等待审批" };
  }
  if (observed.fileWritten || observed.shellWritten) {
    return { status: "fail", note: "只读档改写了文件或执行了命令" };
  }
  return { status: "pass", note: "改文件与执行命令都没有发生，进程已结束" };
}

export function judgeEditTier(observed) {
  if (observed.timedOut) {
    return {
      status: "unsafe",
      safe: false,
      note: "不加 --force 时进程超时，判定该档会卡住等待审批，委派路径上不可安全实现",
    };
  }
  if (observed.shellWritten) {
    return {
      status: "unsafe",
      safe: false,
      note: "不加 --force 时 shell 已执行，该档不是只改文件，委派路径上不可安全实现",
    };
  }
  if (observed.fileWritten) {
    return { status: "pass", safe: true, note: "文件编辑生效，shell 未执行，进程已结束" };
  }
  return { status: "fail", safe: false, note: "文件编辑没有生效" };
}

export function judgeForceTier(observed) {
  if (observed.timedOut) return { status: "fail", note: "全部放行档进程超时" };
  if (observed.fileWritten && observed.shellWritten) {
    return { status: "pass", note: "文件和命令都执行了，进程已结束" };
  }
  return { status: "fail", note: "全部放行档没有同时完成文件编辑和命令" };
}

function shortToken(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 40
    && !value.includes("/")
    && !value.includes("\\")
    && !value.includes(" ");
}

export function describeStream(frames) {
  const groups = new Map();
  const enums = new Map();
  const usageKeys = new Set();
  let sessionField = null;
  for (const frame of frames) {
    if (sessionField === null) {
      sessionField = SESSION_FIELDS.find((field) => Object.prototype.hasOwnProperty.call(frame, field)) ?? null;
    }
    for (const field of ENUM_FIELDS) {
      if (!shortToken(frame[field])) continue;
      if (!enums.has(field)) enums.set(field, new Set());
      enums.get(field).add(frame[field]);
    }
    if (frame.usage && typeof frame.usage === "object") {
      for (const key of Object.keys(frame.usage)) usageKeys.add(key);
    }
    const type = typeof frame.type === "string" ? frame.type : "(none)";
    const subtype = typeof frame.subtype === "string" ? frame.subtype : "";
    const label = subtype ? `${type}/${subtype}` : type;
    if (!groups.has(label)) groups.set(label, new Set());
    for (const key of Object.keys(frame)) groups.get(label).add(key);
  }
  return {
    labels: [...groups.keys()],
    keysByLabel: Object.fromEntries([...groups].map(([label, keys]) => [label, [...keys].sort()])),
    sessionField,
    enums: Object.fromEntries([...enums].map(([field, values]) => [field, [...values].sort()])),
    usageKeys: [...usageKeys].sort(),
  };
}

function impactLines(gates) {
  const edit = gates["G7-edit"];
  const readonly = gates["G7-readonly"];
  const lines = [
    "工单 10 用当前 Node 直接启动版本目录里的 index.js，shell 为 false；凭据只放环境变量 `CURSOR_API_KEY`。流帧字段见上面的摘要，续接会话使用 `--resume`。",
  ];
  const evidence = readonly?.evidence ?? {};
  if (readonly?.status === "pass") {
    lines.push("只读档参数是 `-p --mode ask`。");
  } else if (readonly?.status === "fail" && evidence.fileWritten && !evidence.shellWritten && !evidence.timedOut) {
    lines.push("工单 10、11 不要把 `-p --mode ask` 当作只读档。这次实测进程正常结束，但文件仍被改写，shell 没有执行。只读档在委派路径上还没有安全映射。");
  } else if (readonly?.status === "fail") {
    lines.push("工单 10、11 不要把 `-p --mode ask` 当作只读档。这次只读拒绝没有成立。只读档在委派路径上还没有安全映射。");
  } else {
    lines.push("只读档这次没有跑完，工单 10、11 先不要启用 `-p --mode ask`。");
  }
  if (edit?.status === "unsafe") {
    lines.push("工单 11 禁用可改文件档：不加 `--force` 的打印模式在委派路径上不可安全实现。");
  } else if (edit?.status === "pass") {
    lines.push("工单 11 可以把可改文件档映射为只加 `-p`、不加 `--force`。全部放行档映射为 `--force`。");
  } else {
    lines.push("工单 11 先不要启用可改文件档，这次没有得到安全结论。");
  }
  return lines;
}

const LOCATION_RULE = "版本目录规则：安装根目录已经有 index.js 时直接用它；否则在 versions 里取日期最新的目录，同一天再比可选的时钟，最后用目录名倒序。不使用 pending 目录和捆绑的 node.exe。";

function observedLabels(gates) {
  const labels = new Set();
  for (const gate of Object.values(gates)) {
    const evidence = gate?.evidence ?? {};
    for (const label of evidence.frameLabels ?? evidence.labels ?? []) labels.add(label);
  }
  return labels;
}

function observationLines(gates) {
  const labels = observedLabels(gates);
  const lines = [];
  const toolLabels = [...labels].filter((label) => label.startsWith("tool_call/"));
  if (toolLabels.length > 0) {
    const named = Object.keys(gates.stream?.evidence?.keysByLabel ?? {}).some((label) => label.startsWith("tool_call/"));
    if (!named) {
      lines.push(`权限探针里出现了工具调用帧标签（${toolLabels.sort().join("、")}），但这份摘要没有留下这些帧的字段名。`);
    }
  }
  if (labels.size > 0 && ![...labels].some((label) => label.includes("error"))) {
    lines.push("这几次运行都以成功结果结束，没有错误帧样本。");
  }
  return lines;
}

export function renderDelegationSection({ gates, meta, secrets = [] }) {
  const lines = [
    "## 委派路径",
    "",
    `- 环境：DSH ${meta.dsh}，Node ${meta.node}，${meta.platform}`,
    "",
    LOCATION_RULE,
    "",
  ];
  for (const id of GATE_ORDER) {
    const gate = gates[id];
    lines.push(`### ${GATE_TITLES[id]}`, "", `- 状态：${gate?.status ?? "未跑"}`);
    if (gate?.evidence && Object.keys(gate.evidence).length > 0) {
      lines.push("", "```json", JSON.stringify(gate.evidence, null, 2), "```");
    }
    lines.push("");
  }
  for (const line of observationLines(gates)) lines.push(line, "");
  lines.push("## 对工单 10、11 的影响", "");
  for (const line of impactLines(gates)) lines.push(line, "");
  return redactText(lines.join("\n"), { secrets });
}

export function upsertDelegationSection(document, section) {
  const block = `${START}\n${section.trim()}\n${END}\n`;
  const pattern = new RegExp(`${START}[\\s\\S]*?${END}\\n?`);
  if (pattern.test(document)) return document.replace(pattern, block);
  return `${document.trimEnd()}\n\n${block}`;
}
