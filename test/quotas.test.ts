import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { CredentialCoordinator } from "../src/coordinator.ts";
import { credentialReaderFor } from "../src/credentials.ts";
import { accountHelper } from "../src/helpers.ts";
import { readClaudeOrganization } from "../src/credentials.ts";
import { claudePlanCapacityUnits, cliVersion, consumeClaudeLimitReset, consumeCodexLimitReset, fetchAccountQuotas, LimitResetUseError, type LimitResetRequest, normalizeClaudeLimitResets, normalizeClaudeProbeMeta, normalizeClaudeQuotas, normalizeCodexLimitResets, readAccountQuotas, normalizeCodexQuotas, normalizeResponseHeaderMeta, normalizeResponseHeaderQuotas } from "../src/quotas.ts";
import type { AccountConfig } from "../src/types.ts";
import { captureLogs, fakeJwt, FIXTURES, tempDir, writeClaudeCredentials, writeCodexAuth } from "./support.ts";

function profile(provider: "claude" | "codex"): AccountConfig {
  return { id: `synthetic-${provider}`, provider, home: tempDir() };
}
const fakeCodex = (mode = "ok", timeoutMs = 2000) => ({ codexCommand: process.execPath,
  codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), mode], timeoutMs });

test("Codex normalization supports multiple and legacy buckets, seconds, zero and unknown values", () => {
  assert.deepEqual(normalizeCodexQuotas({ rateLimits: { limitId: "codex", primary: {
    usedPercent: 0, windowDurationMins: 300, resetsAt: 1791000000,
  }, secondary: { usedPercent: null, windowDurationMins: null, resetsAt: null } } }), [
    { bucket: "codex:primary", windowMinutes: 300, usedPercent: 0, remainingPercent: 100, resetsAt: new Date(1791000000000).toISOString() },
    { bucket: "codex:secondary", windowMinutes: null, usedPercent: null, remainingPercent: null, resetsAt: null },
  ]);
  assert.deepEqual(normalizeCodexQuotas({ rateLimitsByLimitId: { "bad/email@example.com": { primary: { usedPercent: 1 } } } }), []);
});

test("Claude usage percentages are not header fractions; absent buckets and invalid values stay unknown", () => {
  assert.deepEqual(normalizeClaudeQuotas({ five_hour: { utilization: 0.5, resets_at: "2026-10-03T05:00:00Z" },
    seven_day: { utilization: 104, resets_at: null }, seven_day_opus: null,
    seven_day_sonnet: { utilization: "20", resets_at: "invalid" },
    extra_usage: { secret: "SECRET" }, email: "SECRET-email" }), [
    { bucket: "five_hour", windowMinutes: 300, usedPercent: 0.5, remainingPercent: 99.5, resetsAt: "2026-10-03T05:00:00.000Z" },
    { bucket: "seven_day", windowMinutes: 10080, usedPercent: 104, remainingPercent: 0, resetsAt: null },
    { bucket: "seven_day_sonnet", windowMinutes: 10080, usedPercent: null, remainingPercent: null, resetsAt: null },
  ]);
  assert.deepEqual(normalizeClaudeQuotas(null), []);
});

test("Claude reports one Fable weekly window from the usage summary or active display meter", () => {
  const reset = "2026-11-29T01:23:45.000Z";
  const model = { display_name: "Fable" };
  const summary = { ...model, utilization: 100, resets_at: reset };
  const meter = { kind: "weekly_scoped", is_active: true, scope: { model }, percent: 100, resets_at: reset };
  const expected = [{ bucket: "seven_day_fable", windowMinutes: 10080, usedPercent: 100, remainingPercent: 0, resetsAt: reset }];
  assert.deepEqual(normalizeClaudeQuotas({ model_scoped: [summary], limits: [meter] }), expected);
  assert.deepEqual(normalizeClaudeQuotas({ model_scoped: [null, { ...summary, utilization: "unknown" }], limits: [meter] }), expected);
  assert.deepEqual(normalizeClaudeQuotas({ model_scoped: [{ ...summary, display_name: "Mythos" }], limits: [{ ...meter, is_active: false }] }), []);
});

test("Claude usage prefers utilization_precise and percent_precise when present", () => {
  const reset = "2026-12-17T12:00:00.000Z";
  assert.deepEqual(normalizeClaudeQuotas({
    five_hour: { utilization: 21, utilization_precise: 20.4, resets_at: reset },
    seven_day: { utilization: 3, utilization_precise: 2.1, resets_at: reset },
    model_scoped: [{ display_name: "Fable", utilization: 46, utilization_precise: 45.9, resets_at: reset }],
  }), [
    { bucket: "five_hour", windowMinutes: 300, usedPercent: 20.4, remainingPercent: 79.6, resetsAt: reset },
    { bucket: "seven_day", windowMinutes: 10080, usedPercent: 2.1, remainingPercent: 97.9, resetsAt: reset },
    { bucket: "seven_day_fable", windowMinutes: 10080, usedPercent: 45.9, remainingPercent: 54.1, resetsAt: reset },
  ]);
  assert.deepEqual(normalizeClaudeQuotas({
    limits: [{ kind: "weekly_scoped", is_active: true, scope: { model: { display_name: "Fable" } }, percent: 46, percent_precise: 45.9, resets_at: reset }],
  }), [
    { bucket: "seven_day_fable", windowMinutes: 10080, usedPercent: 45.9, remainingPercent: 54.1, resetsAt: reset },
  ]);
});

test("Claude plan tier capacity, probe active limit, and response header metadata are normalized safely", async () => {
  assert.equal(claudePlanCapacityUnits("default_claude_ai"), 0.05);
  assert.equal(claudePlanCapacityUnits("default_claude_max_5x"), 0.25);
  assert.equal(claudePlanCapacityUnits("default_claude_max_20x"), 1);
  assert.equal(claudePlanCapacityUnits("unknown_tier"), undefined);
  assert.equal(claudePlanCapacityUnits(undefined), undefined);

  assert.deepEqual(normalizeClaudeProbeMeta({
    limits: [
      { kind: "session", is_active: false },
      { kind: "weekly_all", is_active: true },
    ],
  }), { activeLimitKind: "weekly_all" });
  assert.equal(normalizeClaudeProbeMeta({ limits: [{ kind: "session", is_active: false }] }), undefined);

  assert.deepEqual(normalizeResponseHeaderMeta("claude", {
    "anthropic-ratelimit-unified-status": "allowed_warning",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-fallback-percentage": "0.5",
    "anthropic-ratelimit-unified-5h-status": "allowed_warning",
    "anthropic-ratelimit-unified-7d-status": "allowed",
  }), {
    status: "allowed_warning",
    representativeClaim: "five_hour",
    fallbackPercentage: 0.5,
    windowStatuses: { five_hour: "allowed_warning", seven_day: "allowed" },
  });
  assert.equal(normalizeResponseHeaderMeta("claude", { "anthropic-ratelimit-unified-status": "bad value with spaces" }), undefined);
  assert.equal(normalizeResponseHeaderMeta("codex", { "anthropic-ratelimit-unified-status": "allowed" }), undefined);

  const account = profile("claude");
  writeClaudeCredentials(account.home, "synthetic-claude-token", Date.now() + 3600_000, {
    subscriptionType: "team",
    rateLimitTier: "default_claude_max_5x",
  });
  const read = await readAccountQuotas(account, tempDir(), {
    claudeCommand: process.execPath,
    claudeArgs: [join(FIXTURES, "fake-claude-cli.ts"), "ok"],
  });
  assert.equal(read.status, "ok");
  assert.equal(read.planType, "team");
  assert.equal(read.rateLimitTier, "default_claude_max_5x");
  assert.equal(read.planCapacityUnits, 0.25);
});

test("Claude paid overage credits are not a quota window, whether disabled or in use", () => {
  const five = { utilization: 0, resets_at: null };
  for (const extra of [{ is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
    { is_enabled: true, monthly_limit: 5000, used_credits: 2500, utilization: 50 }])
    assert.deepEqual(normalizeClaudeQuotas({ five_hour: five, extra_usage: extra }).map(w => w.bucket), ["five_hour"]);
  assert.deepEqual(normalizeClaudeQuotas({ five_hour: five, seven_day_future: { utilization: null } }).map(w => w.bucket),
    ["five_hour", "seven_day_future"], "other unrecognized buckets stay visible and block as unknown scope");
});

test("Codex quota reader uses isolated official protocol without forced refresh or inference", async () => {
  const account = profile("codex");
  const cwd = tempDir();
  const snapshot = await fetchAccountQuotas(account, cwd, { ...fakeCodex(), env: { ...process.env,
    OPENAI_BASE_URL: "SECRET-base", OPENAI_API_KEY: "SECRET-key", CLAUDE_CONFIG_DIR: "SECRET-home", ANTHROPIC_AUTH_TOKEN: "SECRET-token" } });
  assert.equal(snapshot.status, "ok");
  assert.equal(snapshot.windows.length, 3);
  assert.equal(snapshot.windows[2]!.remainingPercent, 0);
  assert.doesNotMatch(JSON.stringify(snapshot), /SECRET/);
  assert.deepEqual(JSON.parse(readFileSync(join(account.home, "process.json"), "utf8")), { cwd: realpathSync(cwd), home: account.home });
  const requests = readFileSync(join(account.home, "requests.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(requests.map((request) => request.method), ["initialize", "initialized", "account/rateLimits/read"]);
});

test("Codex reader declines server token requests and continues quota RPC", async () => {
  const account = profile("codex");
  const snapshot = await fetchAccountQuotas(account, tempDir(), fakeCodex("server-request"));
  assert.equal(snapshot.status, "ok");
  assert.equal(snapshot.windows[0]!.usedPercent, 50);
  assert.doesNotMatch(JSON.stringify(snapshot), /SECRET/);
});

test("Codex reader bounds timeout, output and malformed protocol without leaking errors", async () => {
  for (const mode of ["hang", "oversized", "malformed", "error"]) {
    const snapshot = await fetchAccountQuotas(profile("codex"), tempDir(), fakeCodex(mode, mode === "hang" ? 300 : 2000));
    assert.equal(snapshot.status, "unavailable", mode);
    assert.doesNotMatch(JSON.stringify(snapshot), /SECRET/, mode);
    assert.deepEqual(snapshot.windows, []);
  }
});

test("Codex reader keeps a complete read when the app-server is slow to exit", async () => {
  const snapshot = await fetchAccountQuotas(profile("codex"), tempDir(), fakeCodex("slow-exit", 10_000));
  assert.equal(snapshot.status, "ok");
  assert.equal(snapshot.windows[0]!.usedPercent, 25);
});

test("Codex app-server crash reports its scrubbed last stderr line", async () => {
  const logs = captureLogs();
  const account = profile("codex");
  const snapshot = await fetchAccountQuotas(account, tempDir(), fakeCodex("exit-stderr"));
  assert.equal(snapshot.status, "unavailable");
  assert.equal(snapshot.error, "app-server quota process failed (exit 3): Error: state db locked at [path] Bearer [redacted]");
  assert.doesNotMatch(JSON.stringify(snapshot), /SECRET|\/tmp|\/home/);
  assert.ok(logs.some(l => l.includes("quota.codex_read_failed") && !l.includes("SECRET")));
});

test("Codex quota reader refuses endpoint overrides before spawning", async () => {
  const account = profile("codex");
  writeFileSync(join(account.home, "config.toml"), 'model_provider = "router"\n');
  const snapshot = await fetchAccountQuotas(account, tempDir(), fakeCodex());
  assert.equal(snapshot.error, "profile overrides the provider endpoint");
  assert.throws(() => readFileSync(join(account.home, "process.json")));
});

const fakeClaude = (mode = "ok", timeoutMs = 5000) => ({ claudeCommand: process.execPath,
  claudeArgs: [join(FIXTURES, "fake-claude-cli.ts"), mode], timeoutMs });
const cliStarts = (home: string) => {
  try { return readFileSync(join(home, "cli-log.jsonl"), "utf8").trim().split("\n").filter(line => JSON.parse(line).event === "start").length; }
  catch { return 0; }
};

test("Claude usage comes from an isolated official CLI session without a prompt", async () => {
  const account = profile("claude");
  writeClaudeCredentials(account.home, "SECRET-access", Date.now() + 100000);
  const snapshot = await fetchAccountQuotas(account, tempDir(), { ...fakeClaude(), env: { ...process.env,
    ANTHROPIC_BASE_URL: "SECRET-base", ANTHROPIC_AUTH_TOKEN: "SECRET-token" } });
  assert.equal(snapshot.status, "ok");
  assert.deepEqual(snapshot.windows.map(w => [w.bucket, w.remainingPercent]), [["five_hour", 80], ["seven_day", 55]],
    "null buckets and paid overage are not windows");
  assert.ok(Date.parse(snapshot.windows[0]!.resetsAt!) > Date.now(), "offset reset times normalize to ISO");
  assert.doesNotMatch(JSON.stringify(snapshot), /SECRET/);
  const log = readFileSync(join(account.home, "cli-log.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(!log[0].env.includes("ANTHROPIC_BASE_URL") && !log[0].env.includes("ANTHROPIC_AUTH_TOKEN"));
  assert.deepEqual(log.filter(entry => entry.event === "message").map(entry => entry.subtype), ["initialize", "get_usage"]);
});

test("an expired Claude access token is renewed by the CLI while reading usage", async () => {
  const account = profile("claude");
  writeClaudeCredentials(account.home, "SECRET-expired", Date.now() - 1000);
  const snapshot = await fetchAccountQuotas(account, tempDir(), fakeClaude("renew"));
  assert.equal(snapshot.status, "ok");
  assert.match(readFileSync(join(account.home, ".credentials.json"), "utf8"), /renewed-/);
});

test("Claude CLI usage failures are bounded and sanitized", async () => {
  for (const mode of ["logged-out", "no-usage", "reject-usage", "oversized", "hang"]) {
    const account = profile("claude");
    writeClaudeCredentials(account.home, "SECRET-access", Date.now() + 100000);
    const snapshot = await fetchAccountQuotas(account, tempDir(), fakeClaude(mode, mode === "hang" ? 500 : 5000));
    assert.equal(snapshot.status, "unavailable", mode);
    assert.deepEqual(snapshot.windows, [], mode);
    assert.doesNotMatch(JSON.stringify(snapshot), /SECRET/, mode);
  }
});

test("the Claude usage read also returns the CLI's own model rows, bounded", async () => {
  const account = profile("claude");
  writeClaudeCredentials(account.home, "SECRET-access", Date.now() + 100000);
  const read = await readAccountQuotas(account, tempDir(), fakeClaude());
  assert.equal(read.status, "ok");
  assert.deepEqual(read.cliModels?.map(m => [m.value, m.resolvedModel ?? null]), [
    ["default", "claude-opus-fixture-2"], ["sonnet", "claude-sonnet-fixture-2"], ["haiku", "claude-haiku-fixture-1"], ["opusplan", null]]);
  assert.equal(read.cliModels?.[1]?.description, "Sonnet Fixture 2 for everyday tasks");
  assert.deepEqual(read.cliModels?.[1]?.supportedEffortLevels, ["low", "medium", "high", "max"]);
  assert.equal("cliModels" in await fetchAccountQuotas(account, tempDir(), fakeClaude()), false, "quota snapshots stay quota-only");

  for (const mode of ["no-usage", "reject-usage"]) {
    const failed = await readAccountQuotas(account, tempDir(), fakeClaude(mode));
    assert.equal(failed.status, "unavailable", mode);
    assert.equal(failed.cliModels?.length, 4, `${mode}: rows survive a failed usage read`);
  }
  assert.equal((await readAccountQuotas(account, tempDir(), fakeClaude("logged-out"))).cliModels, undefined, "a signed-out CLI's rows are not the account's");

  const odd = await readAccountQuotas(account, tempDir(), fakeClaude("odd-models"));
  assert.equal(odd.cliModels?.length, 61, "64-row bound applied before malformed rows are dropped");
  assert.ok(odd.cliModels!.every(m => m.displayName.length <= 200 && (m.description?.length ?? 0) <= 300 && m.value.length <= 200));
  assert.deepEqual(odd.cliModels![0]!.supportedEffortLevels, ["high"]);
  assert.doesNotMatch(JSON.stringify(odd), /SECRET/);
});

test("Claude quota reader refuses endpoint overrides before spawning", async () => {
  const account = profile("claude");
  writeClaudeCredentials(account.home, "SECRET-access", Date.now() + 100000);
  writeFileSync(join(account.home, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" } }));
  const snapshot = await fetchAccountQuotas(account, tempDir(), fakeClaude());
  assert.match(snapshot.error ?? "", /ANTHROPIC_BASE_URL/);
  assert.equal(cliStarts(account.home), 0);
});

test("Disabled and signed-out profiles never start a quota process", async () => {
  const account = profile("claude");
  assert.equal((await fetchAccountQuotas(account, tempDir(), fakeClaude())).status, "unavailable");
  writeClaudeCredentials(account.home, "SECRET-access", Date.now() + 100000);
  assert.equal((await fetchAccountQuotas({ ...account, enabled: false }, tempDir(), fakeClaude())).error, "account disabled");
  assert.equal(cliStarts(account.home), 0);
});


test("unknown Claude quota windows retain evidence instead of disappearing", () => {
  assert.deepEqual(normalizeClaudeQuotas({ new_model_window: { utilization: 100, resets_at: "2026-10-10T00:00:00Z" } }), [
    { bucket: "new_model_window", windowMinutes: null, usedPercent: 100, remainingPercent: 0, resetsAt: "2026-10-10T00:00:00.000Z" },
  ]);
});

test("response headers yield shared windows: Claude fractions and epoch resets, Codex percentages and relative resets", () => {
  const now = Date.parse("2026-10-05T13:47:34Z");
  assert.deepEqual(normalizeResponseHeaderQuotas("claude", {
    "anthropic-ratelimit-unified-5h-utilization": "0.02", "anthropic-ratelimit-unified-5h-reset": "1791214800",
    "anthropic-ratelimit-unified-7d-utilization": ["0.0", "1.0"], "anthropic-ratelimit-unified-7d-reset": "not-a-time",
    "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-overage-utilization": "0.9", "set-cookie": "SECRET",
  }, now), [
    { bucket: "five_hour", windowMinutes: 300, usedPercent: 2, remainingPercent: 98, resetsAt: "2026-10-05T15:40:00.000Z" },
    { bucket: "seven_day", windowMinutes: 10080, usedPercent: 100, remainingPercent: 0, resetsAt: null },
  ]);
  // Absent, oversized, control-character and non-numeric values report nothing rather than a guess.
  assert.deepEqual(normalizeResponseHeaderQuotas("claude", { "anthropic-ratelimit-unified-5h-utilization": "0.5\r\nx: y" }, now), []);
  assert.deepEqual(normalizeResponseHeaderQuotas("claude", { "anthropic-ratelimit-unified-5h-utilization": "1e3" }, now), []);
  assert.deepEqual(normalizeResponseHeaderQuotas("claude", { "x-codex-primary-used-percent": "40" }, now), []);
  assert.deepEqual(normalizeResponseHeaderQuotas("codex", {
    "x-codex-primary-used-percent": "40", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-after-seconds": "90",
    "x-codex-secondary-used-percent": "12.5", "x-codex-secondary-reset-at": "1791579600",
    "x-codex-additional-bengalfox-primary-used-percent": "99",
  }, now), [
    { bucket: "codex:primary", windowMinutes: 300, usedPercent: 40, remainingPercent: 60, resetsAt: "2026-10-05T13:49:04.000Z" },
    { bucket: "codex:secondary", windowMinutes: null, usedPercent: 12.5, remainingPercent: 87.5, resetsAt: "2026-10-09T21:00:00.000Z" },
  ]);
});

test("percentages are rounded to a tenth so fraction scaling leaves no float noise", () => {
  // Unrounded, 0.57 gives 56.99999999999999 used and 0.333 gives 66.69999999999999 remaining.
  assert.deepEqual(normalizeResponseHeaderQuotas("claude", {
    "anthropic-ratelimit-unified-5h-utilization": "0.57", "anthropic-ratelimit-unified-7d-utilization": "0.333",
  }).map(w => [w.usedPercent, w.remainingPercent]), [[57, 43], [33.3, 66.7]]);
  assert.deepEqual(normalizeClaudeQuotas({ five_hour: { utilization: 12.3456, resets_at: null } })
    .map(w => [w.usedPercent, w.remainingPercent]), [[12.3, 87.7]]);
});

test("Codex limit resets: available credits merge by title and expiry; redeemed and malformed rows are skipped", () => {
  const at = "2026-11-16T00:00:00.000Z";
  const resets = normalizeCodexLimitResets({ rateLimitResetCredits: { availableCount: 4, credits: [
    { id: "a", status: "available", grantedAt: 1, expiresAt: 1795000000, title: "Reset" },
    { id: "b", status: "available", grantedAt: 1, expiresAt: 1795000000, title: "Reset" },
    { id: "c", status: "redeemed", grantedAt: 1, expiresAt: 1795000000, title: "Reset" },
    { id: "d", status: "available", grantedAt: 1, expiresAt: null, title: "x".repeat(200) },
    "junk", null,
  ] } }, at);
  assert.deepEqual(resets, { observedAt: at, available: 4, resets: [
    { id: "a", label: "Reset", available: 2, total: null, expiresAt: new Date(1795000000 * 1000).toISOString(), usableNow: null },
    { id: "d", label: null, available: 1, total: null, expiresAt: null, usableNow: null },
  ] }, "the reported count is kept even when the list is capped");
  assert.equal(normalizeCodexLimitResets({ rateLimitResetCredits: { availableCount: 0, credits: null } }, at).available, 0);
  for (const missing of [{}, null, "text", { rateLimitResetCredits: [] }]) {
    assert.deepEqual(normalizeCodexLimitResets(missing, at), { observedAt: at, available: null, resets: [], error: "Codex did not report limit resets" });
  }
});

test("Claude limit resets: grants with resets left, their expiry and usability; anything unexpected is ignored", () => {
  const at = "2026-11-16T00:00:00.000Z";
  const resets = normalizeClaudeLimitResets({ five_hour: { utilization: 1 }, cedar_ember: { eligible: true, grants: [
    { id: "g1", label: "Full reset", resets_total: 1, resets_left: 1, ends_at: "2026-12-10T22:00:00Z", usable_now: true, paused: false },
    { id: "g2", label: "Fable reset", resets_total: 2, resets_left: 2, ends_at: "2027-03-09T07:59:00Z", usable_now: true, paused: true },
    { id: "g3", label: "Spent", resets_total: 1, resets_left: 0, ends_at: "2027-01-01T00:00:00Z" },
    { id: "g4", resets_left: -1 }, { id: "g5", resets_left: "2" }, 7,
  ] } }, at);
  assert.deepEqual(resets, { observedAt: at, available: 3, resets: [
    { id: "g1", label: "Full reset", available: 1, total: 1, expiresAt: "2026-12-10T22:00:00.000Z", usableNow: true },
    { id: "g2", label: "Fable reset", available: 2, total: 2, expiresAt: "2027-03-09T07:59:00.000Z", usableNow: false },
  ] });
  assert.deepEqual(normalizeClaudeLimitResets({ cedar_ember: { eligible: true, grants: "nope" } }, at), { observedAt: at, available: 0, resets: [] });
  assert.deepEqual(normalizeClaudeLimitResets({ cedar_ember: { eligible: false, ineligible_reason: "surface", grants: [] } }, at),
    { observedAt: at, available: null, resets: [], error: "Claude does not report limit resets to the router (ineligible: surface)" },
    "ineligible is unknown, not zero");
  assert.equal(normalizeClaudeLimitResets({ cedar_ember: { eligible: false, ineligible_reason: "Weird <b>" } }, at).error, "Claude does not report limit resets to the router");
  for (const missing of [{}, null, { cedar_ember: null }, { cedar_ember: [] }]) {
    assert.equal(normalizeClaudeLimitResets(missing, at).error, "Claude did not report limit resets");
  }
});

test("Codex limit resets come from the same usage read, only when the setting is on", async () => {
  const off = await fetchAccountQuotas(profile("codex"), tempDir(), fakeCodex("resets"));
  assert.equal(off.limitResets, undefined);
  const account = profile("codex");
  const on = await fetchAccountQuotas(account, tempDir(), { ...fakeCodex("resets"), limitResets: true });
  assert.equal(on.status, "ok");
  assert.equal(on.limitResets?.available, 2);
  assert.deepEqual(on.limitResets?.resets.map(r => [r.id, r.label, r.available]), [["credit-1", "Usage reset", 2]], "a merged row keeps its first credit's id");
  assert.doesNotMatch(JSON.stringify(on), /SECRET/);
  const methods = readFileSync(join(account.home, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(methods.find(m => m.method === "account/rateLimits/read").params, {}, "no extra request or changed parameters");
  const plain = await fetchAccountQuotas(profile("codex"), tempDir(), { ...fakeCodex(), limitResets: true });
  assert.equal(plain.status, "ok", "an app-server without reset credits still reads quota");
  assert.equal(plain.limitResets?.error, "Codex did not report limit resets");
});

const fakeVersion = (output = "2.1.322 (Claude Code)") => ({ claudeVersionCommand: process.execPath, claudeVersionArgs: [join(FIXTURES, "fake-version.ts"), output] });

async function resetServer(t: { after(fn: () => unknown): void }, respond: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const seen: { url: string | undefined; authorization: string | undefined; userAgent: string | undefined }[] = [];
  const server = http.createServer((req, res) => { seen.push({ url: req.url, authorization: req.headers.authorization, userAgent: req.headers["user-agent"] }); respond(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

test("Claude limit resets are a separate read with the renewed token, only when the setting is on", async (t) => {
  const { origin, seen } = await resetServer(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ cedar_ember: { eligible: true, grants: [{ id: "grant-1", label: "Full reset", resets_total: 1, resets_left: 1, ends_at: "2026-12-10T22:00:00Z", usable_now: true }] } }));
  });
  const account = profile("claude");
  writeClaudeCredentials(account.home, "SECRET-expired", Date.now() - 1000);
  const off = await fetchAccountQuotas(account, tempDir(), { ...fakeClaude("renew"), ...fakeVersion(), claudeOrigin: origin });
  assert.equal(off.limitResets, undefined);
  assert.equal(seen.length, 0, "no limit-reset read while the setting is off");
  const on = await fetchAccountQuotas(account, tempDir(), { ...fakeClaude("renew"), ...fakeVersion(), claudeOrigin: origin, limitResets: true });
  assert.equal(on.status, "ok");
  assert.deepEqual(on.limitResets?.resets, [{ id: "grant-1", label: "Full reset", available: 1, total: 1, expiresAt: "2026-12-10T22:00:00.000Z", usableNow: true }]);
  assert.equal(seen[0]?.url, "/api/oauth/usage?cedar_ember=1&skip_spend=1");
  assert.match(seen[0]?.authorization ?? "", /^Bearer renewed-/, "read after the CLI renewed the token");
  assert.equal(seen[0]?.userAgent, "claude-cli/2.1.322 (external, cli)", "Claude lists grants only to its interactive CLI");
  assert.doesNotMatch(JSON.stringify(on), /SECRET/);
});

test("a failed or vanished Claude limit-reset read never fails the quota read", async (t) => {
  const cases: [string, (req: http.IncomingMessage, res: http.ServerResponse) => void, RegExp][] = [
    ["gone", (_q, res) => { res.writeHead(404); res.end("SECRET-body"); }, /not offered/],
    ["denied", (_q, res) => { res.writeHead(401); res.end(); }, /denied/],
    ["not json", (_q, res) => { res.writeHead(200); res.end("SECRET-<html>"); }, /not valid JSON/],
    ["no block", (_q, res) => { res.writeHead(200); res.end(JSON.stringify({ five_hour: null })); }, /did not report/],
    ["oversized", (_q, res) => { res.writeHead(200); res.end("x".repeat(300 * 1024)); }, /size bound/],
    ["hang", () => {}, /timed out/],
    ["reset", (req) => { req.socket.destroy(); }, /failed/],
  ];
  for (const [name, respond, error] of cases) {
    const { origin } = await resetServer(t, respond);
    const account = profile("claude");
    writeClaudeCredentials(account.home, "SECRET-access", Date.now() + 100000);
    const snapshot = await fetchAccountQuotas(account, tempDir(), { ...fakeClaude("ok", name === "hang" ? 400 : 5000), ...fakeVersion(), claudeOrigin: origin, limitResets: true });
    assert.equal(snapshot.status, "ok", name);
    assert.equal(snapshot.windows.length, 2, name);
    assert.equal(snapshot.limitResets?.available, null, name);
    assert.match(snapshot.limitResets?.error ?? "", error, name);
    assert.doesNotMatch(JSON.stringify(snapshot), /SECRET/, name);
  }
  const account = profile("claude");
  writeClaudeCredentials(account.home, "SECRET-access", Date.now() + 100000);
  const refused = await fetchAccountQuotas(account, tempDir(), { ...fakeClaude(), ...fakeVersion(), claudeOrigin: "http://example.com", limitResets: true });
  assert.equal(refused.status, "ok");
  assert.equal(refused.limitResets?.error, "invalid limit-reset endpoint", "plain http only to loopback");
});

test("the installed CLI's version is read once per binary; failures and odd output stay unknown and retry later", async (t) => {
  const { origin, seen } = await resetServer(t, (_req, res) => { res.end("{}"); });
  const account = profile("claude");
  writeClaudeCredentials(account.home, "SECRET-access", Date.now() + 100000);
  const noVersion = await fetchAccountQuotas(account, tempDir(), { ...fakeClaude(), ...fakeVersion("fail"), claudeOrigin: origin, limitResets: true });
  assert.equal(noVersion.status, "ok");
  assert.equal(noVersion.limitResets?.error, "could not read the installed Claude CLI version");
  assert.equal(seen.length, 0, "no read without the CLI's User-Agent");

  const script = join(FIXTURES, "fake-version.ts"), dir = tempDir();
  const runs = (file: string) => { try { return readFileSync(file, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
  const counted = join(dir, "ok"), now = Date.now();
  assert.equal(await cliVersion(process.execPath, [script, "2.1.330 (Claude Code)", counted], now), "2.1.330");
  assert.equal(await cliVersion(process.execPath, [script, "2.1.330 (Claude Code)", counted], now + 86_400_000), "2.1.330");
  assert.equal(runs(counted), 1, "cached for the same binary");
  const together = join(dir, "together");
  const shared = await Promise.all([1, 2, 3].map(() => cliVersion(process.execPath, [script, "2.1.331", together], now)));
  assert.deepEqual(shared, ["2.1.331", "2.1.331", "2.1.331"]);
  assert.equal(runs(together), 1, "concurrent reads share one run");
  const failing = join(dir, "fail");
  assert.equal(await cliVersion(process.execPath, [script, "fail", failing], now), null);
  assert.equal(await cliVersion(process.execPath, [script, "fail", failing], now + 1000), null);
  assert.equal(runs(failing), 1, "a failure is not rerun at once");
  assert.equal(await cliVersion(process.execPath, [script, "fail", failing], now + 5 * 60_000), null);
  assert.equal(runs(failing), 2, "and is retried after five minutes");
  for (const odd of ["Claude Code", "v2.1.330", "2.1.330; rm -rf /", ""]) {
    assert.equal(await cliVersion(process.execPath, [script, odd]), null, JSON.stringify(odd));
  }
});

test("Codex quota read with coordinator renews expired or 401-rejected tokens once, and ignores non-auth failures", async () => {
  captureLogs();
  const makeAccount = (id: string, helperMode = "renew"): AccountConfig => ({
    id,
    provider: "codex",
    home: tempDir(),
    helper: { kind: "codex-app-server", command: process.execPath, args: [join(FIXTURES, "fake-codex-app-server.ts"), helperMode] },
  });
  const makeCoordinator = (account: AccountConfig) => new CredentialCoordinator({
    account,
    read: credentialReaderFor("codex", account.home),
    helper: accountHelper(account),
    helperContext: { workDir: tempDir("aar-cwd-") },
  });

  // 1. Locally expired token is proactively renewed before the quota probe runs.
  const expired = makeAccount("codex-expired");
  writeCodexAuth(expired.home, fakeJwt(Math.floor(Date.now() / 1000) - 60, "expired"));
  const expiredCoord = makeCoordinator(expired);
  const expiredSnap = await fetchAccountQuotas(expired, tempDir(), { ...fakeCodex("auth-file"), coordinator: expiredCoord });
  assert.equal(expiredSnap.status, "ok");
  assert.equal(expiredSnap.planType, "pro");
  assert.equal(expiredCoord.status().helperRuns, 1);

  // 2. Locally unexpired token rejected with 401 (RPC error OR stderr) triggers one renewal and succeeds on retry.
  for (const mode of ["auth-file", "auth-stderr"] as const) {
    const account = makeAccount(`codex-${mode}`);
    writeCodexAuth(account.home, fakeJwt(Math.floor(Date.now() / 1000) + 3600, "stale"));
    const coordinator = makeCoordinator(account);
    const snap = await fetchAccountQuotas(account, tempDir(), { ...fakeCodex(mode), coordinator });
    assert.equal(snap.status, "ok", mode);
    assert.equal(snap.planType, "pro", mode);
    assert.equal(coordinator.status().helperRuns, 1, mode);
  }

  // 3. Non-auth RPC error (including bare "line 401") does NOT trigger renewal and never leaks provider error text or JWT fragments.
  const logs = captureLogs();
  for (const mode of ["error", "line-401"] as const) {
    const nonAuth = makeAccount(`codex-non-auth-${mode}`);
    writeCodexAuth(nonAuth.home, fakeJwt(Math.floor(Date.now() / 1000) + 3600, "fresh"));
    const nonAuthCoord = makeCoordinator(nonAuth);
    const failedSnap = await fetchAccountQuotas(nonAuth, tempDir(), { ...fakeCodex(mode), coordinator: nonAuthCoord });
    assert.equal(failedSnap.status, "unavailable", mode);
    assert.equal(nonAuthCoord.status().helperRuns, 0, mode);
    assert.notEqual(nonAuthCoord.status().state, "login_required", mode);
    assert.doesNotMatch(JSON.stringify(failedSnap), /SECRET/, mode);
  }
  assert.doesNotMatch(logs.join("\n"), /SECRETJWTFRAGMENTTAIL/, "JWT at stderr slice boundary is redacted before slicing");
});

test("limit-reset ids: only bounded identifier ids are kept; merged rows keep an available id; Claude's next grant fills a lone row", () => {
  const at = "2026-11-16T00:00:00.000Z";
  const credit = (id: unknown) => ({ id, status: "available", grantedAt: 1, expiresAt: 1795000000, title: "Reset" });
  for (const bad of ["", "../etc", "a b", "a/b", "x".repeat(161), "-lead", 7, null, "a\u0000b", "ünïcode"]) {
    assert.equal(normalizeCodexLimitResets({ rateLimitResetCredits: { availableCount: 1, credits: [credit(bad)] } }, at).resets[0]?.id, null, JSON.stringify(bad));
  }
  assert.equal(normalizeCodexLimitResets({ rateLimitResetCredits: { availableCount: 1, credits: [credit("rlrc_01J:x=y+z@v-1.2")] } }, at).resets[0]?.id, "rlrc_01J:x=y+z@v-1.2");
  const merged = normalizeCodexLimitResets({ rateLimitResetCredits: { availableCount: 3, credits: [
    { ...credit("used"), status: "redeemed" }, credit(null), credit("second"), credit("third"),
  ] } }, at);
  assert.deepEqual(merged.resets.map(r => [r.id, r.available]), [["second", 3]], "an unusable or id-less credit never names the row");

  const claude = (block: object) => normalizeClaudeLimitResets({ cedar_ember: { eligible: true, ...block } }, at);
  const grant = { label: "Full reset", resets_total: 2, resets_left: 2, ends_at: "2026-12-10T22:00:00Z", usable_now: true };
  assert.equal(claude({ grants: [{ ...grant, grant_id: "g-alias" }] }).resets[0]?.id, "g-alias", "grant_id is read when id is absent");
  assert.equal(claude({ next_grant_id: "g-next", grants: [grant] }).resets[0]?.id, "g-next", "the block's next grant names a lone id-less row");
  assert.deepEqual(claude({ next_grant_id: "g-next", grants: [grant, { ...grant, label: "Fable reset" }] }).resets.map(r => r.id), [null, null],
    "which of several rows is next is not guessed");
  assert.equal(claude({ next_grant_id: "../x", grants: [grant] }).resets[0]?.id, null);
  assert.equal(claude({ next_grant_id: "g-next", grants: [{ ...grant, id: "g-own" }] }).resets[0]?.id, "g-own", "a grant's own id wins");
});

const consumes = (home: string) => readFileSync(join(home, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  .filter(m => m.method === "account/rateLimitResetCredit/consume");

test("Codex consume: each outcome maps, creditId only when chosen, and the idempotency key is passed through", async () => {
  captureLogs();
  const cases: [string, string][] = [["consume-reset", "reset"], ["consume-nothingToReset", "nothing_to_reset"], ["consume-noCredit", "no_credit"],
    ["consume-alreadyRedeemed", "already_redeemed"], ["consume-mystery", "unconfirmed"], ["consume-crash-after", "reset"]];
  for (const [mode, outcome] of cases) {
    const account = profile("codex");
    const result = await consumeCodexLimitReset(account, tempDir(), fakeCodex(mode), { idempotencyKey: "key-12345678", resetId: "credit-1" });
    assert.equal(result.outcome, outcome, mode);
    assert.deepEqual(consumes(account.home).map(m => m.params), [{ idempotencyKey: "key-12345678", creditId: "credit-1" }], mode);
  }
  const account = profile("codex");
  await consumeCodexLimitReset(account, tempDir(), fakeCodex("consume-reset"), { idempotencyKey: "key-12345678" });
  assert.deepEqual(consumes(account.home).map(m => m.params), [{ idempotencyKey: "key-12345678" }], "without a creditId Codex picks the next credit");
  const methods = readFileSync(join(account.home, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line).method);
  assert.deepEqual(methods, ["initialize", "initialized", "account/rateLimitResetCredit/consume"], "no other request");
  const env = JSON.parse(readFileSync(join(account.home, "process.json"), "utf8"));
  assert.equal(env.home, account.home, "the profile's own CODEX_HOME");
});

test("Codex consume failures: refusals and lost answers are distinguished, nothing is retried and no provider text leaks", async () => {
  const logs = captureLogs();
  const refused = async (mode: string, status: number, message: RegExp, timeoutMs = 2000) => {
    const account = profile("codex");
    await assert.rejects(consumeCodexLimitReset(account, tempDir(), fakeCodex(mode, timeoutMs), { idempotencyKey: "key-12345678" }), (error: unknown) => {
      assert.ok(error instanceof LimitResetUseError, mode);
      assert.equal(error.status, status, mode);
      assert.match(error.message, message, mode);
      assert.doesNotMatch(error.message, /SECRET/, mode);
      return true;
    });
    return account;
  };
  const once = await refused("consume-error", 502, /refused the reset request/);
  assert.equal(consumes(once.home).length, 1, "not retried");
  await refused("consume-invalid-params", 502, /refused the reset request/);
  await refused("consume-unknown-method", 502, /update Codex/);
  await refused("consume-401", 409, /renew or sign in/);
  // An internal or server error after the call was sent may follow a spent credit: unconfirmed, never a refusal.
  for (const [mode, timeoutMs] of [["consume-internal", 2000], ["consume-server-error", 2000], ["consume-hang", 600], ["consume-crash", 2000]] as const) {
    const account = profile("codex");
    const result = await consumeCodexLimitReset(account, tempDir(), fakeCodex(mode, timeoutMs), { idempotencyKey: "key-12345678" });
    assert.equal(result.outcome, "unconfirmed", mode);
    assert.doesNotMatch(result.message, /SECRET/, mode);
    assert.equal(consumes(account.home).length, 1, mode);
  }
  const overridden = profile("codex");
  writeFileSync(join(overridden.home, "config.toml"), 'openai_base_url = "http://127.0.0.1:9/v1"\n');
  await assert.rejects(consumeCodexLimitReset(overridden, tempDir(), fakeCodex("consume-reset"), { idempotencyKey: "key-12345678" }),
    (error: unknown) => error instanceof LimitResetUseError && error.status === 409 && /not sent/.test(error.message));
  assert.throws(() => readFileSync(join(overridden.home, "requests.jsonl")), "an overridden profile never starts the app-server");
  assert.doesNotMatch(logs.join("\n"), /SECRET/, "redemption logs are metadata only: no provider text or stderr");
  assert.match(logs.join("\n"), /limit_reset\.codex_failed/);
});

const ORG = "0f8fad5b-d9cb-469f-a165-70867728950e";
const KEY = "6f1c2a3e-4b5d-4c6e-8f70-819a2b3c4d5e";
function claudeProfile(organization: string | null = ORG, expiresAt = Date.now() + 3600_000): AccountConfig {
  const account = profile("claude");
  writeClaudeCredentials(account.home, "SECRET-access", expiresAt);
  if (organization !== null) writeFileSync(join(account.home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: organization, emailAddress: "SECRET-email" }, projects: {} }));
  return account;
}
async function claimServer(t: { after(fn: () => unknown): void }, respond: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) {
  const seen: { method: string | undefined; url: string | undefined; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body }); respond(req, res, body); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const json = (status: number, value: unknown) => (_req: http.IncomingMessage, res: http.ServerResponse) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

test("Claude claim: one POST to the organization's reset_rate_limits with the CLI's headers, the grant and the request id", async t => {
  const logs = captureLogs();
  const responseBody = JSON.stringify({ status: "ok", "SECRET-key": "SECRET-body" });
  const { origin, seen } = await claimServer(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "request-id": "req_fixture1234", "set-cookie": "SECRET-cookie" });
    res.end(responseBody);
  });
  const account = claudeProfile(ORG.toUpperCase());
  const result = await consumeClaudeLimitReset(account, tempDir(), { ...fakeClaude(), ...fakeVersion(), claudeOrigin: origin }, { idempotencyKey: KEY, resetId: "grant-1" });
  assert.deepEqual(result, { outcome: "reset", message: "Claude reset the account's usage limits" });
  assert.equal(seen.length, 1);
  const [claim] = seen;
  assert.equal(claim?.method, "POST");
  assert.equal(claim?.url, `/api/organizations/${ORG}/reset_rate_limits`);
  assert.deepEqual(JSON.parse(claim!.body), { grant_id: "grant-1", request_id: KEY });
  assert.equal(claim?.headers.authorization, "Bearer SECRET-access");
  assert.equal(claim?.headers["user-agent"], "claude-cli/2.1.322 (external, cli)");
  assert.equal(claim?.headers["content-type"], "application/json");
  assert.equal(claim?.headers.accept, "application/json");
  assert.equal(claim?.headers["anthropic-beta"], "oauth-2025-04-20");
  assert.equal(claim?.headers["anthropic-version"], "2023-06-01");
  assert.doesNotMatch(logs.join("\n"), /SECRET|grant-1|0f8fad5b/, "logs keep only approved metadata");
  const events = logs.map(line => JSON.parse(line)).filter(event => event.event.startsWith("limit_reset.claude"));
  assert.deepEqual(events.map(event => event.event), ["limit_reset.claude_request", "limit_reset.claude"]);
  assert.ok(events.every(event => event.requestId === KEY));
  const [requestLog, responseLog] = events;
  assert.equal(requestLog.requestBytes, Buffer.byteLength(claim!.body));
  assert.equal(requestLog.bodyFields, "grant_id,request_id");
  assert.equal(responseLog.status, 200);
  assert.equal(responseLog.providerRequestId, "req_fixture1234");
  assert.equal(responseLog.responseBytes, Buffer.byteLength(responseBody));
  assert.equal(responseLog.contentType, "json");
  assert.equal(responseLog.bodyKind, "object");
  assert.equal(responseLog.fields, "status");
  assert.equal(responseLog.fieldCount, 2);
  assert.equal(responseLog.outcome, "reset");
  assert.throws(() => readFileSync(join(account.home, "cli-log.jsonl")), "a current token needs no CLI run");
});

test("Claude claim maps Claude's refusal codes, and failures after sending are unconfirmed rather than errors", async t => {
  const logs = captureLogs();
  const outcomes: [string, (req: http.IncomingMessage, res: http.ServerResponse) => void, string][] = [
    ["in-band unconfirmed", json(200, { status: "reset_unconfirmed" }), "unconfirmed"],
    ["stamp", json(409, { error: { type: "conflict", code: "stamp_indeterminate" } }), "unconfirmed"],
    ["not next", (_q, res) => {
      res.writeHead(409, { "request-id": "SECRET-header" });
      res.end(JSON.stringify({ error: { type: "invalid_request_error", code: "not_next_grant", message: "SECRET-body" } }));
    }, "not_usable"],
    ["unknown", json(404, { error: { code: "unknown_grant" } }), "no_credit"],
    ["no grant", json(400, { code: "no_grant" }), "no_credit"],
    ["needs limit", json(409, { reason: "needs_limit" }), "nothing_to_reset"],
    ["blocked", json(409, { error: { code: "blocked_seven_day" } }), "not_usable"],
    ["experiment", json(403, { error: { code: "other_experiment" } }), "not_usable"],
    ["already", json(409, { error: { code: "already_redeemed" } }), "already_redeemed"],
    ["5xx", json(503, { error: { message: "SECRET-body" } }), "unconfirmed"],
    ["unreadable", (_q, res) => { res.writeHead(200); res.end("SECRET-<html>"); }, "unconfirmed"],
    ["in-band error", json(200, { error: { message: "SECRET-body" } }), "unconfirmed"],
    ["empty object", json(200, {}), "unconfirmed"],
    ["null", json(200, null), "unconfirmed"],
    ["primitive", json(200, "ok"), "unconfirmed"],
    ["array", json(200, [{ ok: true }]), "unconfirmed"],
    ["unknown status", json(200, { status: "pending" }), "unconfirmed"],
    ["unknown field", json(200, { granted: 1 }), "unconfirmed"],
    ["ok false", json(200, { ok: false, status: "ok" }), "unconfirmed"],
    ["ok true", json(200, { ok: true }), "reset"],
    ["reset true", json(201, { reset: true }), "reset"],
    ["succeeded", json(200, { status: "succeeded", grant_id: "grant-1" }), "reset"],
    ["outcome reset", json(200, { outcome: "reset" }), "reset"],
    ["dropped", (req) => { req.socket.destroy(); }, "unconfirmed"],
    ["oversized", (_q, res) => { res.writeHead(200); res.end("x".repeat(300 * 1024)); }, "unconfirmed"],
    ["hang", () => {}, "unconfirmed"],
  ];
  for (const [name, respond, outcome] of outcomes) {
    const { origin, seen } = await claimServer(t, respond);
    const result = await consumeClaudeLimitReset(claudeProfile(), tempDir(), { ...fakeClaude(), ...fakeVersion(), claudeOrigin: origin, ...(name === "hang" ? { timeoutMs: 300 } : {}) },
      { idempotencyKey: KEY, resetId: "grant-1" });
    assert.equal(result.outcome, outcome, name);
    assert.doesNotMatch(result.message, /SECRET/, name);
    assert.equal(seen.length, 1, `${name}: never retried`);
  }
  const errors: [string, (req: http.IncomingMessage, res: http.ServerResponse) => void, number, RegExp][] = [
    ["grant required", json(400, { error: { type: "invalid_request_error", code: "grant_id_required" } }), 502, /needs a grant id/],
    ["redirect", (_q, res) => { res.writeHead(302, { location: "https://example.com/elsewhere" }); res.end(); }, 502, /redirected .*not followed/],
    ["denied", json(401, { error: { type: "authentication_error", message: "SECRET-body" } }), 409, /renew or sign in/],
    ["not offered", json(404, {}), 502, /does not offer/],
    ["rate limited", json(429, {}), 429, /rate limited/],
    ["other 4xx", json(422, { error: { code: "Weird <b>" } }), 502, /HTTP 422\)$/],
    ["unrecognized code", json(409, { error: { code: "SECRET_unlisted_code" } }), 502, /^Claude refused the reset request \(HTTP 409\)$/],
    ["unrecognized 403", json(403, { error: { code: "SECRET_surface" } }), 409, /HTTP 403\); renew/],
  ];
  for (const [name, respond, status, message] of errors) {
    const { origin } = await claimServer(t, respond);
    await assert.rejects(consumeClaudeLimitReset(claudeProfile(), tempDir(), { ...fakeClaude(), ...fakeVersion(), claudeOrigin: origin }, { idempotencyKey: KEY, resetId: "grant-1" }),
      (error: unknown) => error instanceof LimitResetUseError && error.status === status && message.test(error.message) && !/SECRET/.test(error.message), name);
  }
  const closed = http.createServer();
  await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve));
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>(resolve => closed.close(() => resolve()));
  await assert.rejects(consumeClaudeLimitReset(claudeProfile(), tempDir(), { ...fakeClaude(), ...fakeVersion(), claudeOrigin: `http://127.0.0.1:${port}` }, { idempotencyKey: KEY, resetId: "grant-1" }),
    (error: unknown) => error instanceof LimitResetUseError && error.status === 502 && /no reset was used/.test(error.message), "never connected: certainly not used");
  await assert.rejects(consumeClaudeLimitReset(claudeProfile(), tempDir(), { ...fakeClaude(), ...fakeVersion(), claudeOrigin: "http://example.com" }, { idempotencyKey: KEY, resetId: "grant-1" }),
    (error: unknown) => error instanceof LimitResetUseError && /invalid Claude endpoint/.test(error.message), "plain http only to loopback");
  assert.doesNotMatch(logs.join("\n"), /SECRET/);
  const replies = logs.map(line => JSON.parse(line)).filter(event => event.event === "limit_reset.claude");
  assert.ok(replies.some(event => event.code === "not_next_grant" && event.errorType === "invalid_request_error"
    && event.outcome === "not_usable" && event.status === 409));
  assert.ok(replies.some(event => event.failure === "oversized" && event.connected && event.status === 200 && event.responseBytes > 256 * 1024));
});

test("Claude claim prerequisites: UUID key, organization, CLI version, and a current token renewed only by the official CLI", async t => {
  const { origin, seen } = await claimServer(t, (req, res) => {
    if (req.method === "GET") json(200, { cedar_ember: { eligible: true, next_grant_id: "grant-next", grants: [{ id: "grant-a", resets_left: 1, usable_now: true }] } })(req, res);
    else json(200, { ok: true })(req, res);
  });
  const options = { ...fakeClaude("renew"), ...fakeVersion(), claudeOrigin: origin };
  const reject = (account: AccountConfig, status: number, message: RegExp, request: LimitResetRequest = { idempotencyKey: KEY, resetId: "grant-1" }, extra = {}) =>
    assert.rejects(consumeClaudeLimitReset(account, tempDir(), { ...options, ...extra }, request),
      (error: unknown) => error instanceof LimitResetUseError && error.status === status && message.test(error.message));
  await reject(claudeProfile(), 400, /UUID/, { idempotencyKey: "not-a-uuid-key", resetId: "grant-1" });
  await reject(claudeProfile(null), 409, /no organization/);
  await reject(claudeProfile("SECRET-not-a-uuid"), 409, /no organization/);
  await reject(claudeProfile(), 409, /CLI version/, undefined, fakeVersion("fail"));
  assert.equal(seen.length, 0, "nothing sent without every prerequisite");

  // An expired token is renewed by the CLI's usage read first; the claim then carries the renewed token.
  const expired = claudeProfile(ORG, Date.now() - 1000);
  assert.equal((await consumeClaudeLimitReset(expired, tempDir(), options, { idempotencyKey: KEY, resetId: "grant-1" })).outcome, "reset");
  assert.match(seen.at(-1)?.headers.authorization ?? "", /^Bearer renewed-/);
  // A CLI that cannot renew leaves the token expired; nothing is sent.
  const stale = claudeProfile(ORG, Date.now() - 1000);
  const before = seen.length;
  await reject(stale, 409, /did not renew/, undefined, fakeClaude("ok"));
  assert.equal(seen.length, before);

  // A grant must be named: rereading Claude's next grant on a retry could switch grants.
  const before2 = seen.length;
  await reject(claudeProfile(), 400, /requires a grant id/, { idempotencyKey: KEY });
  assert.equal(seen.length, before2, "no grant list read and no claim");
});

test("the provider is asked only if the owner's recheck still allows it, after any wait", async t => {
  const stop = () => { throw new LimitResetUseError(403, "Enable Show limit resets in Settings first"); };
  const codex = profile("codex");
  await assert.rejects(consumeCodexLimitReset(codex, tempDir(), fakeCodex("consume-reset"), { idempotencyKey: "key-12345678", beforeSend: stop }),
    (error: unknown) => error instanceof LimitResetUseError && error.status === 403);
  const methods = readFileSync(join(codex.home, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line).method);
  assert.deepEqual(methods, ["initialize", "initialized"], "the consume call is never written");

  const { origin, seen } = await claimServer(t, json(200, { ok: true }));
  await assert.rejects(consumeClaudeLimitReset(claudeProfile(ORG, Date.now() - 1000), tempDir(), { ...fakeClaude("renew"), ...fakeVersion(), claudeOrigin: origin },
    { idempotencyKey: KEY, resetId: "grant-1", beforeSend: stop }), (error: unknown) => error instanceof LimitResetUseError && error.status === 403);
  assert.equal(seen.length, 0, "rechecked after the renewal, before the POST");
});

test("Claude's claim runs under the account's auth lock, with the organization read after renewal", async t => {
  const { origin, seen } = await claimServer(t, json(200, { ok: true }));
  const account = claudeProfile(null, Date.now() - 1000);
  const order: string[] = [];
  const coordinator = { withProfileProbe: async (run: (context: unknown, signal: AbortSignal) => Promise<unknown>) => {
    order.push("lock");
    // The renewal writes the organization too: a new login's config arrives with its token.
    writeFileSync(join(account.home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: ORG } }));
    try { return await run({ account, workDir: tempDir() }, new AbortController().signal); } finally { order.push("unlock"); }
  } };
  const result = await consumeClaudeLimitReset(account, tempDir(), { ...fakeClaude("renew"), ...fakeVersion(), claudeOrigin: origin, coordinator: coordinator as never },
    { idempotencyKey: KEY, resetId: "grant-1", beforeSend: () => order.push("send") });
  assert.equal(result.outcome, "reset");
  assert.deepEqual(order, ["lock", "send", "unlock"], "renewal, recheck and POST all inside the lock");
  assert.match(seen[0]?.headers.authorization ?? "", /^Bearer renewed-/);
  assert.equal(seen[0]?.url, `/api/organizations/${ORG}/reset_rate_limits`);
});

test("the Claude organization: ~/.claude.json for the normal profile, <home>/.claude.json for a dedicated one, regular bounded files only", { skip: process.platform === "win32" }, async () => {
  const user = tempDir(), other = "11111111-2222-4333-8444-555555555555";
  const write = (path: string, organizationUuid: string) => writeFileSync(path, JSON.stringify({ oauthAccount: { organizationUuid, emailAddress: "SECRET" } }));
  const normal = join(user, ".claude"); mkdirSync(normal);
  write(join(user, ".claude.json"), ORG);
  write(join(normal, ".claude.json"), other);
  assert.equal(await readClaudeOrganization({ home: normal }, user), ORG, "a terminal-used normal profile keeps its config beside ~/.claude");
  assert.equal(await readClaudeOrganization({ home: `${normal}/` }, user), ORG, "however the home is spelled");
  writeFileSync(join(user, ".claude.json"), JSON.stringify({ projects: {} }));
  assert.equal(await readClaudeOrganization({ home: normal }, user), other, "falls back to the profile folder's own file");

  const dedicated = join(user, "profiles", "work"); mkdirSync(dedicated, { recursive: true });
  write(join(user, ".claude.json"), ORG);
  assert.equal(await readClaudeOrganization({ home: dedicated }, user), undefined, "a dedicated profile never reads the user's file");
  write(join(dedicated, ".claude.json"), other);
  assert.equal(await readClaudeOrganization({ home: dedicated }, user), other);
  write(join(dedicated, ".claude.json"), "not-a-uuid");
  assert.equal(await readClaudeOrganization({ home: dedicated }, user), undefined);

  // A FIFO is never waited on, and an oversized file is not read.
  const fifo = join(user, "fifo-home"); mkdirSync(fifo);
  execFileSync("mkfifo", [join(fifo, ".claude.json")]);
  const started = Date.now();
  assert.equal(await readClaudeOrganization({ home: fifo }, user), undefined);
  assert.ok(Date.now() - started < 1000, "returns at once");
  const big = join(user, "big-home"); mkdirSync(big);
  write(join(big, ".claude.json"), other);
  truncateSync(join(big, ".claude.json"), 16 * 1024 * 1024 + 1);
  assert.equal(await readClaudeOrganization({ home: big }, user), undefined);
  const linked = join(user, "linked-home"); mkdirSync(linked);
  symlinkSync(join(dedicated, ".claude.json"), join(linked, ".claude.json"));
  write(join(dedicated, ".claude.json"), other);
  assert.equal(await readClaudeOrganization({ home: linked }, user), other, "a symlinked config is still a regular file");
});
