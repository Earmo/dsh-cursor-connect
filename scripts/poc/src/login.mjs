import { Cursor } from "@cursor/sdk";

const existing = await Cursor.auth.status();
if (existing.status === "logged-in") {
  console.log(JSON.stringify({ status: "logged-in", expiresAt: existing.apiKeyExpiresAtMs ?? null }));
  process.exit(0);
}

const result = await Cursor.auth.login({
  apiKeyName: "dsh-cursor-connect-poc",
  openBrowser: true,
  onLoginUrl(url) {
    console.log("OPEN_LOGIN_URL");
    console.log(url);
  },
});

console.log(JSON.stringify({
  status: "logged-in",
  keyLength: result.apiKey?.length ?? 0,
  expiresAt: result.apiKeyExpiresAtMs,
}));
