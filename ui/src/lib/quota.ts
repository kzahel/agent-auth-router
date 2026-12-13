import type { QuotaWindow } from "../protocol/types.ts";

// Matches the router's DISPLAY_QUOTA_STALE_MS: an open dashboard has it
// reprobe readings this old, so older ones are drawn as last known.
export const QUOTA_STALE_MS = 2 * 60_000;

export const FABLE_QUOTA_BUCKET = "seven_day_fable";

export function quotaVisible(bucket: string, showFableQuota: boolean | undefined): boolean {
  return showFableQuota !== false || bucket !== FABLE_QUOTA_BUCKET;
}

/** The account-wide windows each provider reports; others are model-scoped or third-party. */
const GENERAL_BUCKETS = /^(?:five_hour|seven_day|codex:(?:primary|secondary)|gemini-(?:5h|weekly))$/;
const bucketRank = (bucket: string) => GENERAL_BUCKETS.test(bucket) ? 0 : bucket.startsWith("3p-") ? 2 : 1;

/**
 * Shortest window first, so the one that runs out soonest leads; windows of
 * unknown length last. Equal lengths put the account-wide window before
 * model-scoped and third-party ones (`seven_day` before `seven_day_fable`,
 * `gemini-weekly` before `3p-weekly`), then sort by name.
 */
export function sortQuotaWindows<T extends { bucket: string; windowMinutes?: number | null }>(windows: readonly T[]): T[] {
  const minutes = (w: T) => w.windowMinutes ?? Infinity;
  return [...windows].sort((a, b) => minutes(a) - minutes(b) || bucketRank(a.bucket) - bucketRank(b.bucket) || a.bucket.localeCompare(b.bucket));
}

/** Compact labels for quota meters and the account's quota chart. */
export function quotaLabel(w: Pick<QuotaWindow, "bucket"> & { windowMinutes?: number | null }): string {
  if (w.bucket === FABLE_QUOTA_BUCKET) return "7d Fable";
  if (w.bucket === "seven_day") return "7d all";
  if (w.bucket === "gemini-5h") return "5h";
  if (w.bucket === "gemini-weekly") return "7d";
  const name = w.bucket
    .replace(/^codex:/, "")
    .replace(/^five_hour/, "5h")
    .replace(/^seven_day/, "7d")
    .replace(/-wtu-/, "-")
    .replace(/-weekly$/, " 7d")
    .replace(/-5h$/, " 5h")
    .replaceAll("_", " ");
  const m = w.windowMinutes;
  if (!/^(primary|secondary)$/.test(name) || !m) return name;
  return m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${m}m`;
}

/** How much of the window has passed, in percent; null when unknown. */
export function elapsedPercent(w: QuotaWindow, now = Date.now()): number | null {
  if (!w.windowMinutes || !w.resetsAt) return null;
  const elapsed = 1 - (Date.parse(w.resetsAt) - now) / (w.windowMinutes * 60_000);
  return elapsed >= 0 && elapsed <= 1 ? elapsed * 100 : null;
}

export const tenth = (value: number) => Math.round(value * 10) / 10;
