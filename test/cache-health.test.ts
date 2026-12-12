import assert from "node:assert/strict";
import { chmodSync, lstatSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { evaluateCacheHealth, readCacheHealthReadOnly, type CacheHealthRow } from "../src/cache-health.ts";
import { HistoryStore } from "../src/history.ts";
import { ANTIGRAVITY_INFERENCE_ROUTE } from "../src/providers.ts";
import { tempDir } from "./support.ts";

const NOW = 3_000_000_000_000;
const HOUR = 3_600_000;
const row = (startedAt: number, fields: Partial<CacheHealthRow> = {}): CacheHealthRow => ({
  startedAt, endedAt: startedAt + 500, provider: "claude", route: "/v1/messages", accountId: "account-a", sessionId: "session-a",
  model: "claude-opus-5-5", status: 200, outcome: "ok", input: 1_000, cacheRead: 19_000, cacheWrite: 0, ...fields,
});
const provider = (rows: CacheHealthRow[], name: CacheHealthRow["provider"] = "claude") =>
  evaluateCacheHealth(rows, NOW).providers.find(entry => entry.provider === name)!;

test("warm turns use the immediately previous inference in the same provider and session", () => {
  const start = NOW - HOUR;
  const rows = [
    row(start),
    row(start + 600, { provider: "codex", route: "/responses", input: 1, cacheRead: 0 }),
    row(start + 700, { route: "/v1/messages/count_tokens", cacheRead: 0, input: 0 }),
    row(start + 800, { sessionId: "other", cacheRead: 0, input: 0 }),
    // Failed and zero-token turns must not break the warm chain for the next successful turn.
    row(start + 900, { status: 429, outcome: "error", input: 0, cacheRead: 0 }),
    // Interleaved helper/subagent model in the same session must not compare against the primary model.
    row(start + 950, { model: "claude-haiku-5-5", input: 20_000, cacheRead: 0 }),
    row(start + 1_000, { input: 14_000, cacheRead: 0, cacheWrite: 1_000, accountId: "account-b" }),
    row(start + 2_000, { input: 14_000, cacheRead: 0 }),
    row(start + 3_000),
    row(start + 4_000, { input: 0, cacheRead: 0 }),
    row(start + 5_000),
    row(start + 6_000, { sessionId: null }),
    row(start + 7_000, { sessionId: null }),
    row(start + 300_000 + 5_500),
    row(start + 600_001 + 6_000),
  ];
  const result = provider(rows.toReversed()).windows["6h"];
  // Turns counted: +1000 (15k, invalidation + switch), +2000 (14k, switch), +5000 (20k, prior was +3000 because +4000 had 0 prompt), +305500 (20k, gap=300s).
  assert.equal(result.warmTurns, 4);
  assert.equal(result.warmPromptTokens, 69_000);
  assert.equal(result.warmCacheReadTokens, 38_000);
  assert.equal(result.warmHitRate, 38_000 / 69_000);
  assert.equal(result.invalidationCount, 1);
  assert.equal(result.invalidationRate, 1 / 4);
  assert.equal(result.accountSwitches, 2);
  assert.equal(result.warmStatus, "insufficient_data");
  assert.deepEqual(result.reasons, []);
});

test("warm eligibility and invalidation honor exact prompt, overlap and drop thresholds", () => {
  const start = NOW - HOUR;
  const pair = (sessionId: string, gap: number, prevPrompt: number, cacheRead: number, uncached: number) => [
    row(start, { sessionId, endedAt: start + 1_000, input: prevPrompt, cacheRead: 0 }),
    row(start + 1_000 + gap, { sessionId, input: uncached, cacheRead }),
  ];
  const rows = [
    ...pair("overlap-ok", -500, 15_000, 9_000, 15_000),
    ...pair("too-much-overlap", -501, 15_000, 0, 20_000),
    ...pair("small-prior", 0, 14_999, 0, 20_000),
    ...pair("exact-three-quarters", 0, 40_000, 15_000, 15_000),
    ...pair("just-under-three-quarters", 0, 40_000, 15_000, 14_999),
    ...pair("uncached-too-small", 0, 20_000, 11_999, 14_999),
  ];
  const result = provider(rows).windows["6h"];
  assert.equal(result.warmTurns, 3);
  assert.equal(result.invalidationCount, 1);
});

test("short and long window floors, predecessor lookback and severity ties", () => {
  const start = NOW - 24 * HOUR;
  const older = Array.from({ length: 26 }, (_, i) => row(start + i * 1_000, { input: 4_000, cacheRead: 16_000 }));
  older.unshift(row(start - 300_500));
  const result = provider(older);
  assert.equal(result.status, "error");
  assert.equal(result.activeWindow, "24h");
  assert.equal(result.windows["24h"].warmTurns, 26);
  assert.equal(result.windows["24h"].completedInference, 26);
  assert.equal(result.windows["6h"].status, "insufficient_data");
  assert.equal(result.windows["6h"].warmHitRate, null);
  assert.equal(result.windows["6h"].invalidationRate, null);
  assert.equal(result.windows["6h"].zeroTokenRate, null);

  const recent = Array.from({ length: 26 }, (_, i) => row(NOW - 6 * HOUR + i * 1_000, { input: 1_600, cacheRead: 18_400 }));
  assert.equal(provider(recent).status, "ok");
  // Once 6h meets the sample floor and recovers to ok, it clears an older 24h error/warning.
  const recovered = provider([...older, ...recent]);
  assert.equal(recovered.status, "ok");
  assert.equal(recovered.activeWindow, "6h");
  assert.deepEqual(recovered.reasons, []);
  assert.equal(recovered.windows["6h"].warmHitRate, 0.92);
  assert.equal(recovered.windows["24h"].warmStatus, "warning");
  assert.equal(provider([...older, ...recent.map(r => ({ ...r, input: 4_000, cacheRead: 16_000 }))]).activeWindow, "6h");

  const shortBoundary = provider([row(NOW - 6 * HOUR - 300_500), row(NOW - 6 * HOUR, { endedAt: NOW - 6 * HOUR })]);
  assert.equal(shortBoundary.windows["6h"].warmTurns, 1);
  assert.equal(shortBoundary.windows["6h"].completedInference, 1);

  const empty = provider([]);
  assert.equal(empty.status, "insufficient_data");
  assert.equal(empty.activeWindow, null);
  assert.deepEqual(empty.reasons, []);
});

test("warm-cache status uses token-weighted hit rate with a 25-turn floor", () => {
  for (const [warmTurns, hitTokens, status] of [
    [24, 16_000, "insufficient_data"],
    [25, 16_999, "error"],
    [25, 17_000, "warning"],
    [25, 18_399, "warning"],
    [25, 18_400, "ok"],
  ] as const) {
    const rows = Array.from({ length: warmTurns + 1 }, (_, i) =>
      row(NOW - HOUR + i * 1_000, { input: 20_000 - hitTokens, cacheRead: hitTokens }));
    const result = provider(rows);
    assert.equal(result.windows["6h"].warmStatus, status);
    assert.equal(result.status, status === "insufficient_data" ? "ok" : status);
    assert.deepEqual(result.reasons, status === "warning" || status === "error" ? ["low-hit-rate"] : []);
  }
  const result = provider([row(NOW - 3_000), row(NOW - 2_000), row(NOW - 1_000, { input: 50_000, cacheRead: 50_000 })]).windows["6h"];
  assert.equal(result.warmHitRate, 69_000 / 120_000);
});

test("invalidations and account switches require both a count and a rate", () => {
  const cases = [
    { turns: 25, drops: 2, switches: 2, status: "ok", reasons: [] },
    { turns: 25, drops: 3, switches: 3, status: "warning", reasons: ["invalidations", "account-switches"] },
    { turns: 50, drops: 5, switches: 5, status: "error", reasons: ["invalidations", "account-switches"] },
    { turns: 51, drops: 5, switches: 0, status: "warning", reasons: ["invalidations"] },
    { turns: 100, drops: 0, switches: 5, status: "error", reasons: ["account-switches"] },
    { turns: 101, drops: 0, switches: 5, status: "warning", reasons: ["account-switches"] },
    { turns: 150, drops: 0, switches: 3, status: "warning", reasons: ["account-switches"] },
    { turns: 151, drops: 3, switches: 3, status: "ok", reasons: [] },
    { turns: 100, drops: 3, switches: 0, status: "warning", reasons: ["invalidations"] },
    { turns: 101, drops: 3, switches: 0, status: "ok", reasons: [] },
  ];
  for (const { turns, drops, switches, status, reasons } of cases) {
    const rows = Array.from({ length: turns + 1 }, (_, i) => {
      const cacheRead = i > 0 && i <= drops ? 59_000 : 100_000;
      return row(NOW - HOUR + i * 1_000, { cacheRead, input: 100_000 - cacheRead, accountId: String(Math.min(i, switches) % 2) });
    });
    const result = provider(rows);
    assert.equal(result.status, status);
    assert.deepEqual(result.reasons, reasons);
    assert.equal(result.windows["6h"].invalidationCount, drops);
    assert.equal(result.windows["6h"].accountSwitches, switches);
  }
});

test("usage-tap blindness counts successful inference with or without sessions, for every provider", () => {
  const rows: CacheHealthRow[] = [];
  for (const [name, route, count, blanks, expected] of [
    ["claude", "/v1/messages", 20, 1, "warning"],
    ["codex", "/responses/compact", 20, 5, "error"],
    ["antigravity", ANTIGRAVITY_INFERENCE_ROUTE, 19, 19, "insufficient_data"],
  ] as const) {
    const start = NOW - HOUR;
    const seed = row(start, { provider: name, route, input: 0, cacheRead: 0, sessionId: null });
    rows.push(...Array.from({ length: count }, (_, i) => ({ ...seed, endedAt: start + i, cacheWrite: i < blanks ? 0 : 1 })));
    rows.push({ ...seed, status: 201 }, { ...seed, status: null }, { ...seed, outcome: "error" }, { ...seed, outcome: "client_closed" });
    rows.push({ ...seed, route: "/models" });
    const result = provider(rows, name);
    assert.equal(result.status, expected);
    assert.equal(result.windows["6h"].completedInference, count);
    assert.equal(result.windows["6h"].zeroTokenCompleted, blanks);
    assert.equal(result.windows["6h"].zeroTokenRate, blanks / count);
    assert.deepEqual(result.reasons, expected === "insufficient_data" ? [] : ["usage-tap-blind"]);
  }

  for (const [count, blanks, expected] of [[21, 1, "ok"], [20, 4, "warning"], [20, 5, "error"]] as const) {
    const rows = Array.from({ length: count }, (_, i) =>
      row(NOW - HOUR, { provider: "codex", route: "/responses", sessionId: null, input: i < blanks ? 0 : 1, cacheRead: 0 }));
    assert.equal(provider(rows, "codex").status, expected);
  }
});

test("indexed SQLite history and the read-only reader agree with pure evaluation", () => {
  const dir = tempDir("history #%");
  const path = join(dir, "history.db");
  assert.equal(readCacheHealthReadOnly(dir, NOW), undefined);
  assert.deepEqual(readdirSync(dir), []);

  const start = NOW - 24 * HOUR;
  const rows = [row(start - 300_501), row(start - 300_500), row(start, { accountId: "account-b" }),
    row(NOW - 1_000, { provider: "codex", route: "/responses", sessionId: null, input: 0, cacheRead: 0 })];
  const history = new HistoryStore(path);
  try {
    for (const [i, r] of rows.entries()) history.putRequest({
      ...r, requestId: String(i), client: "fixture", poolId: null, bindingId: null, bytesUp: 0, bytesDown: 0,
      usage: { input: r.input, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, output: 20, reasoning: 0, cacheWrite1h: 0, webSearches: 0 },
      estimated: false, cacheSplit: false, speed: null, inferenceGeo: null, serviceTier: null,
    }, { cost: null, flags: 0, low: null });
    assert.deepEqual(history.cacheHealth(NOW), evaluateCacheHealth(rows, NOW));
    assert.equal(history.cacheHealth(NOW).providers[0]?.windows["24h"].warmTurns, 1);
    assert.equal(history.cacheHealth(NOW).providers[1]?.windows["24h"].zeroTokenCompleted, 1, "output tokens do not mask a missing prompt tap");
    assert.equal(readCacheHealthReadOnly(dir, NOW), undefined, "the offline reader leaves live SQLite files alone");
  } finally { history.close(); }

  const before = readFileSync(path);
  const stat = lstatSync(path);
  assert.deepEqual(readCacheHealthReadOnly(dir, NOW), evaluateCacheHealth(rows, NOW));
  assert.deepEqual(readdirSync(dir), ["history.db"]);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(lstatSync(path).mtimeMs, stat.mtimeMs);
  assert.equal(lstatSync(path).mode, stat.mode);
});

test("offline history declines linked, insecure or unreadable databases without repair", { skip: process.platform === "win32" }, () => {
  const dir = tempDir(), path = join(dir, "history.db");
  const history = new HistoryStore(path);
  history.close();
  chmodSync(path, 0o644);
  assert.equal(readCacheHealthReadOnly(dir), undefined);
  assert.equal(lstatSync(path).mode & 0o777, 0o644);
  chmodSync(path, 0o600);
  const alias = tempDir();
  symlinkSync(path, join(alias, "history.db"));
  assert.equal(readCacheHealthReadOnly(alias), undefined);
  writeFileSync(path, "fixture-corrupt-db", { mode: 0o600 });
  assert.equal(readCacheHealthReadOnly(dir), undefined);
  assert.equal(readFileSync(path, "utf8"), "fixture-corrupt-db");
  assert.deepEqual(readdirSync(dir), ["history.db"]);
});
