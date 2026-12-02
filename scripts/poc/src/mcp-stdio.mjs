// 本地 Content-Length 握手可用。
// SDK 运行时曾拒绝名为 poc 的 stdio 服务器，G3/G4 改用进程内 customTools。
import fs from "node:fs";

const releaseFile = process.env.POC_RELEASE_FILE;
if (!releaseFile) {
  process.stderr.write("missing POC_RELEASE_FILE\n");
  process.exit(1);
}

let buffer = Buffer.alloc(0);
const queue = [];
let pumping = false;

function writeMessage(message) {
  const json = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write(`Content-Length: ${json.length}\r\n\r\n`);
  process.stdout.write(json);
}

function takeMessages() {
  const messages = [];
  while (buffer.length > 0) {
    const asText = buffer.toString("utf8");
    if (asText.startsWith("{") || asText.startsWith("[")) {
      const newline = asText.indexOf("\n");
      if (newline === -1) break;
      const line = asText.slice(0, newline).trim();
      buffer = buffer.slice(Buffer.byteLength(asText.slice(0, newline + 1)));
      if (line) messages.push(JSON.parse(line));
      continue;
    }

    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) break;
    const header = buffer.slice(0, headerEnd).toString("utf8");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) {
      buffer = buffer.slice(headerEnd + 4);
      continue;
    }
    const length = Number(match[1]);
    const start = headerEnd + 4;
    if (buffer.length < start + length) break;
    messages.push(JSON.parse(buffer.slice(start, start + length).toString("utf8")));
    buffer = buffer.slice(start + length);
  }
  return messages;
}

async function waitForRelease() {
  const started = Date.now();
  while (Date.now() - started < 90_000) {
    if (fs.existsSync(releaseFile)) {
      const text = fs.readFileSync(releaseFile, "utf8").trim();
      if (text) return text;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return "";
}

async function handle(message) {
  if (!message || typeof message !== "object") return;
  if (message.method === "notifications/initialized" || message.method === "initialized") return;
  if (message.id === undefined) return;

  if (message.method === "initialize") {
    writeMessage({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "poc-hold", version: "0.0.0" },
      },
    });
    return;
  }

  if (message.method === "tools/list") {
    writeMessage({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: "hold",
            description:
              "Wait for an external result and return that text. Call this tool once, then repeat the returned text exactly.",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
    return;
  }

  if (message.method === "tools/call") {
    const text = await waitForRelease();
    writeMessage({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text: text || "timed-out-before-release" }],
        isError: text.length === 0,
      },
    });
    return;
  }

  if (message.method === "ping") {
    writeMessage({ jsonrpc: "2.0", id: message.id, result: {} });
    return;
  }

  writeMessage({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: "Method not found" },
  });
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length > 0) {
      const message = queue.shift();
      await handle(message);
    }
  } finally {
    pumping = false;
    if (queue.length > 0) void pump();
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  queue.push(...takeMessages());
  void pump();
});
