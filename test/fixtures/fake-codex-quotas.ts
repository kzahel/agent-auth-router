import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = process.env.CODEX_HOME!;
const mode = process.argv[2] ?? "ok";
writeFileSync(join(home, "process.json"), JSON.stringify({ cwd: process.cwd(), home,
  base: process.env.OPENAI_BASE_URL, key: process.env.OPENAI_API_KEY,
  claude: process.env.CLAUDE_CONFIG_DIR, token: process.env.ANTHROPIC_AUTH_TOKEN }));
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const request = JSON.parse(line);
  appendFileSync(join(home, "requests.jsonl"), line + "\n");
  if (request.method === "initialize") send({ id: request.id, result: {} });
  // Synthetic `account/rateLimitResetCredit/consume`; the outcome comes from the mode.
  if (request.method === "account/rateLimitResetCredit/consume") {
    const outcome = /^consume-(reset|nothingToReset|noCredit|alreadyRedeemed|mystery)$/.exec(mode)?.[1] ?? (mode === "resets" ? "reset" : undefined);
    if (outcome) {
      if (outcome === "reset") writeFileSync(join(home, "consumed"), String(request.params?.creditId ?? "any"));
      send({ id: request.id, result: { outcome } });
      return;
    }
    if (mode === "consume-hang") return;
    if (mode === "consume-error") { send({ id: request.id, error: { code: -32600, message: "SECRET-consume-error" } }); return; }
    if (mode === "consume-invalid-params") { send({ id: request.id, error: { code: -32602, message: "SECRET-invalid params" } }); return; }
    if (mode === "consume-unknown-method") { send({ id: request.id, error: { code: -32601, message: "method not found" } }); return; }
    // Codex's own upstream consume request failed or timed out: the credit may have been spent.
    if (mode === "consume-internal") { send({ id: request.id, error: { code: -32603, message: "SECRET-upstream consume request timed out" } }); return; }
    if (mode === "consume-server-error") { process.stderr.write("SECRET-stderr-detail\n"); send({ id: request.id, error: { code: -32000, message: "SECRET-backend returned 502" } }); return; }
    if (mode === "consume-401") { send({ id: request.id, error: { code: -32000, message: "unexpected status 401 Unauthorized: token_expired" } }); return; }
    if (mode === "consume-crash-after") { send({ id: request.id, result: { outcome: "reset" } }); process.exit(7); }
    if (mode === "consume-crash") { process.stderr.write("panic: SECRET-crash\n"); process.exit(9); }
  }
  if (request.method === "account/rateLimits/read") {
    if (mode === "hang") return;
    if (mode === "oversized") { process.stdout.write("x".repeat(300 * 1024)); return; }
    if (mode === "malformed") { process.stdout.write("SECRET-invalid-json\n"); return; }
    if (mode === "error") { process.stderr.write("SECRET-stderr"); send({ id: request.id, error: { message: "SECRET-provider-error" } }); return; }
    if (mode === "line-401") {
      const jwt = `eyJhbGciOiJub25lIn0.${"a".repeat(260)}.SECRETJWTFRAGMENTTAIL`;
      process.stderr.write(`prefix ${jwt} ${"z".repeat(220)} configuration error at line 401\n`);
      send({ id: request.id, error: { message: "configuration error at line 401" } });
      return;
    }
    if (mode === "always-401") {
      send({ id: request.id, error: { code: -32000, message: "unexpected status 401 Unauthorized: token_expired" } });
      return;
    }
    if (mode === "auth-file" || mode === "auth-stderr") {
      let renewed = false;
      try {
        const auth = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
        const payload = String(auth?.tokens?.access_token ?? "").split(".")[1] ?? "";
        renewed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))?.nonce === "renewed";
      } catch {}
      if (!renewed) {
        if (mode === "auth-stderr") {
          process.stderr.write("authorized: Your authentication token has expired, auth error: 401, auth error code: token_expired\n");
          send({ id: request.id, error: { message: "failed" } });
        } else {
          send({ id: request.id, error: { code: -32000, message: "unexpected status 401 Unauthorized: token_expired" } });
        }
        return;
      }
      send({ id: request.id, result: { ordinaryUsageAllowed: true, rateLimits: { limitId: "codex", planType: "pro",
        primary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } } });
      return;
    }
    if (mode === "server-request") { send({ id: "server", method: "account/chatgptAuthTokens/refresh", params: { token: "SECRET-server" } }); return; }
    if (mode === "allowed-at-limit" || mode === "denied-with-headroom") {
      send({
        id: request.id, result: {
          ordinaryUsageAllowed: mode === "allowed-at-limit", rateLimits: {
            limitId: "codex", planType: "pro", primary: {
              usedPercent: mode === "allowed-at-limit" ? 100 : 10,
              windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400
            },
          }
        }
      });
      return;
    }
    if (mode === "credits" || mode === "credits-spend-control") {
      send({ id: request.id, result: { ordinaryUsageAllowed: false, rateLimits: {
        limitId: "codex", planType: "pro", rateLimitReachedType: "rate_limit_reached", spendControlReached: mode === "credits-spend-control",
        primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
        credits: { hasCredits: true, unlimited: false, balance: "58833.2743975000" },
      } } });
      return;
    }
    // After a synthetic reset, the short window is empty and one credit is gone.
    const consumed = existsSync(join(home, "consumed"));
    send({ id: request.id, result: { email: "SECRET-email", token: "SECRET-token", rateLimitsByLimitId: {
      codex: { primary: { usedPercent: consumed ? 0 : 25, windowDurationMins: 300, resetsAt: 1791000000 },
        secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: null } },
      codex_other: { primary: { usedPercent: 101, windowDurationMins: null, resetsAt: null } },
    }, ...(mode === "resets" ? { rateLimitResetCredits: { availableCount: consumed ? 1 : 2, credits: [
      ...(consumed ? [] : [{ id: "credit-1", resetType: "codexRateLimits", status: "available", grantedAt: 1790000000, expiresAt: 1795000000, title: "Usage reset" }]),
      { id: "credit-2", resetType: "codexRateLimits", status: "available", grantedAt: 1790000000, expiresAt: 1795000000, title: "Usage reset" },
    ] } } : {}) } });
  }
  if (request.id === "server" && request.error?.code === -32601) send({ id: 2, result: { rateLimits: {
    limitId: "codex", primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: null },
  } } });
});
rl.on("close", () => {
  if (mode === "hang") setInterval(() => {}, 1000);
  // Answers, then is slow to exit after its input closes.
  if (mode === "slow-exit") setTimeout(() => {}, 5000);
  if (mode === "exit-stderr") {
    process.stderr.write(`noise\nError: state db locked at ${home}/state_5.sqlite Bearer SECRET-bearer\n`);
    process.exit(3);
  }
});
