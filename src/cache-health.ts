import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { StoredRequest } from "./history.ts";
import { isProvider, PROVIDERS, type Provider } from "./types.ts";
import { tapsUsage } from "./usage.ts";

const WINDOW_MS = { "6h": 6 * 3_600_000, "24h": 24 * 3_600_000 } as const;
const WINDOWS = ["6h", "24h"] as const;
const MAX_GAP_MS = 300_000;
const MIN_PROMPT = 15_000;
const SEVERITY = { insufficient_data: 0, ok: 1, warning: 2, error: 3 } as const;

export type CacheHealthPeriod = typeof WINDOWS[number];
export type CacheHealthStatus = keyof typeof SEVERITY;
export type CacheHealthReason = "low-hit-rate" | "invalidations" | "account-switches" | "usage-tap-blind";
export interface CacheHealthWindow {
  status: CacheHealthStatus;
  warmStatus: CacheHealthStatus;
  usageTapStatus: CacheHealthStatus;
  reasons: CacheHealthReason[];
  warmTurns: number;
  warmPromptTokens: number;
  warmCacheReadTokens: number;
  warmHitRate: number | null;
  invalidationCount: number;
  invalidationRate: number | null;
  accountSwitches: number;
  completedInference: number;
  zeroTokenCompleted: number;
  zeroTokenRate: number | null;
}

export interface CacheHealthProvider {
  provider: Provider;
  status: CacheHealthStatus;
  activeWindow: CacheHealthPeriod | null;
  reasons: CacheHealthReason[];
  windows: Record<CacheHealthPeriod, CacheHealthWindow>;
}

export interface CacheHealthReport { providers: CacheHealthProvider[] }

export type CacheHealthRow = Pick<StoredRequest, "provider" | "route" | "sessionId" | "accountId" | "model" | "startedAt" | "endedAt" | "status" | "outcome">
  & Pick<StoredRequest["usage"], "input" | "cacheRead" | "cacheWrite">;

type Counts = Pick<CacheHealthWindow, "warmTurns" | "warmPromptTokens" | "warmCacheReadTokens" | "invalidationCount" | "accountSwitches" | "completedInference" | "zeroTokenCompleted">;
const emptyCounts = (): Counts => ({
  warmTurns: 0, warmPromptTokens: 0, warmCacheReadTokens: 0, invalidationCount: 0, accountSwitches: 0,
  completedInference: 0, zeroTokenCompleted: 0,
});
const worst = (a: CacheHealthStatus, b: CacheHealthStatus) => SEVERITY[a] >= SEVERITY[b] ? a : b;
const alertStatus = (error: boolean, warning: boolean): CacheHealthStatus => error ? "error" : warning ? "warning" : "ok";

function summarize(counts: Counts): CacheHealthWindow {
  const { warmTurns, warmPromptTokens, warmCacheReadTokens, invalidationCount, accountSwitches, completedInference, zeroTokenCompleted } = counts;
  const warmHitRate = warmTurns > 0 && warmPromptTokens > 0 ? warmCacheReadTokens / warmPromptTokens : null;
  const invalidationRate = warmTurns > 0 ? invalidationCount / warmTurns : null;
  const zeroTokenRate = completedInference > 0 ? zeroTokenCompleted / completedInference : null;
  const reasons: CacheHealthReason[] = [];
  let warmStatus: CacheHealthStatus = "insufficient_data";
  if (warmTurns >= 25 && warmHitRate !== null && invalidationRate !== null) {
    const switchRate = accountSwitches / warmTurns;
    const hitStatus = alertStatus(warmHitRate < 0.85, warmHitRate < 0.92);
    const dropStatus = alertStatus(invalidationRate >= 0.10 && invalidationCount >= 5, invalidationRate >= 0.03 && invalidationCount >= 3);
    const switchStatus = alertStatus(switchRate >= 0.05 && accountSwitches >= 5, switchRate >= 0.02 && accountSwitches >= 3);
    if (hitStatus !== "ok") reasons.push("low-hit-rate");
    if (dropStatus !== "ok") reasons.push("invalidations");
    if (switchStatus !== "ok") reasons.push("account-switches");
    warmStatus = worst(hitStatus, worst(dropStatus, switchStatus));
  }
  const usageTapStatus = completedInference >= 20 && zeroTokenRate !== null ? alertStatus(zeroTokenRate >= 0.25, zeroTokenRate >= 0.05) : "insufficient_data";
  if (usageTapStatus === "warning" || usageTapStatus === "error") reasons.push("usage-tap-blind");
  return { ...counts, warmHitRate, invalidationRate, zeroTokenRate, warmStatus, usageTapStatus, reasons, status: worst(warmStatus, usageTapStatus) };
}

/**
 * Prefer the recent 6h window whenever it meets the sample floor so recoveries
 * clear promptly, falling back to 24h on quieter hosts.
 */
export function selectCacheHealthWindow(windows: CacheHealthProvider["windows"], check: "warmStatus" | "usageTapStatus"): CacheHealthPeriod | null {
  if (windows["6h"][check] !== "insufficient_data") return "6h";
  if (windows["24h"][check] !== "insufficient_data") return "24h";
  return null;
}

/** Evaluate finished requests without mutating the caller's rows. */
export function evaluateCacheHealth(rows: readonly CacheHealthRow[], now: number): CacheHealthReport {
  return evaluateOrdered([...rows].sort((a, b) => a.startedAt - b.startedAt), now);
}

function evaluateOrdered(rows: Iterable<CacheHealthRow>, now: number): CacheHealthReport {
  const since = { "6h": now - WINDOW_MS["6h"], "24h": now - WINDOW_MS["24h"] };
  const providers = new Map(PROVIDERS.map(provider => [provider, {
    previous: new Map<string, { prompt: number; endedAt: number; accountId: string }>(),
    counts: { "6h": emptyCounts(), "24h": emptyCounts() },
  }]));
  for (const row of rows) {
    const state = providers.get(row.provider);
    if (!state || row.endedAt < since["24h"] - MAX_GAP_MS || !tapsUsage(row.provider, row.route)) continue;
    const uncached = row.input + row.cacheWrite, prompt = uncached + row.cacheRead;
    const ok = row.status === 200 && row.outcome === "ok";
    const chainKey = row.sessionId === null ? null : `${row.sessionId}\0${row.model ?? ""}`;
    const prev = ok && prompt > 0 && chainKey !== null ? state.previous.get(chainKey) : undefined;
    if (ok && prompt > 0 && chainKey !== null) {
      state.previous.set(chainKey, { prompt, endedAt: row.endedAt, accountId: row.accountId });
    }
    for (const period of WINDOWS) {
      if (row.endedAt < since[period]) continue;
      const counts = state.counts[period];
      if (ok) {
        counts.completedInference++;
        if (prompt === 0) counts.zeroTokenCompleted++;
      }
      if (!ok || !prev || prev.prompt < MIN_PROMPT || prompt < prev.prompt * 0.75) continue;
      const gap = row.startedAt - prev.endedAt;
      if (gap < -500 || gap > MAX_GAP_MS) continue;
      counts.warmTurns++;
      counts.warmPromptTokens += prompt;
      counts.warmCacheReadTokens += row.cacheRead;
      if (row.cacheRead < prev.prompt * 0.60 && uncached >= MIN_PROMPT) counts.invalidationCount++;
      if (row.accountId !== prev.accountId) counts.accountSwitches++;
    }
  }
  return { providers: [...providers].map(([provider, { counts }]) => {
    const windows = { "6h": summarize(counts["6h"]), "24h": summarize(counts["24h"]) };
    const warmPeriod = selectCacheHealthWindow(windows, "warmStatus");
    const usagePeriod = selectCacheHealthWindow(windows, "usageTapStatus");
    const warmStatus = warmPeriod ? windows[warmPeriod].warmStatus : "insufficient_data";
    const usageStatus = usagePeriod ? windows[usagePeriod].usageTapStatus : "insufficient_data";
    const status = worst(warmStatus, usageStatus);
    let activeWindow: CacheHealthPeriod | null = null;
    if (status !== "insufficient_data") {
      if (warmPeriod && usagePeriod) {
        if (SEVERITY[warmStatus] > SEVERITY[usageStatus]) activeWindow = warmPeriod;
        else if (SEVERITY[usageStatus] > SEVERITY[warmStatus]) activeWindow = usagePeriod;
        else activeWindow = warmPeriod === "6h" || usagePeriod === "6h" ? "6h" : "24h";
      } else {
        activeWindow = warmPeriod ?? usagePeriod;
      }
    }
    const reasons: CacheHealthReason[] = [];
    if (warmPeriod) for (const r of windows[warmPeriod].reasons) if (r !== "usage-tap-blind") reasons.push(r);
    if (usagePeriod && windows[usagePeriod].reasons.includes("usage-tap-blind")) reasons.push("usage-tap-blind");
    return { provider, status, activeWindow, reasons, windows };
  }) };
}

/** Both windows share one range scan on requests_ended, including boundary predecessors. */
export function queryCacheHealth(db: DatabaseSync, now: number): CacheHealthReport {
  const rows = db.prepare(`
    SELECT provider, session_id AS sessionId, account_id AS accountId, model, route, started_at AS startedAt, ended_at AS endedAt,
      status, outcome, input, cache_read AS cacheRead, cache_write AS cacheWrite
    FROM requests WHERE ended_at >= ? ORDER BY provider, session_id, started_at, request_id
  `).iterate(now - WINDOW_MS["24h"] - MAX_GAP_MS);
  return evaluateOrdered(historyRows(), now);

  function* historyRows(): Generator<CacheHealthRow> {
    for (const row of rows) if (isProvider(row.provider)) yield row as unknown as CacheHealthRow;
  }
}

/** Inspect checkpointed history without touching the database or creating SQLite sidecars. */
export function readCacheHealthReadOnly(stateDir: string, now = Date.now()): CacheHealthReport | undefined {
  const path = join(stateDir, "history.db");
  const hasSidecars = () => ["-wal", "-shm", "-journal"].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }));
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077))) || hasSidecars()) return undefined;
    // SQLite's ordinary read-only open can create a WAL and modify its shared-memory index.
    // Immutable mode is appropriate for a checkpointed offline database.
    const url = pathToFileURL(path);
    url.searchParams.set("immutable", "1");
    const db = new DatabaseSync(url, { readOnly: true });
    try {
      const report = queryCacheHealth(db, now);
      const after = lstatSync(path);
      if (!hasSidecars() && after.dev === stat.dev && after.ino === stat.ino && after.mtimeMs === stat.mtimeMs && after.ctimeMs === stat.ctimeMs) return report;
    } finally { db.close(); }
  } catch {
    // History is best effort. Missing, unsafe or unreadable history yields no report.
  }
  return undefined;
}
