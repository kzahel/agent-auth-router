import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { EFFORT_LEVELS, type CatalogModel } from "./contract.ts";
import { CredentialUnavailable } from "./coordinator.ts";
import { credentialReaderFor } from "./credentials.ts";
import { directProviderProblem, type HelperContext } from "./helpers.ts";
import { providerExecutable } from "./platform.ts";
import { accountEnv, startBounded } from "./process.ts";
import type { QuotaWindow } from "./quotas.ts";

export interface AntigravityProbeOptions {
  antigravityCommand?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export class AntigravityProbeError extends Error {}

const WINDOW_MINUTES: Readonly<Record<string, number>> = { "5h": 300, weekly: 10_080 };
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const rows = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

async function startProbe(
  context: HelperContext, args: string[], options: AntigravityProbeOptions,
  signal: AbortSignal | undefined, cwd: string, maxBytes: number,
) {
  const problem = await directProviderProblem(context);
  if (problem) throw new AntigravityProbeError(problem);
  const { account } = context;
  const stored = await credentialReaderFor("antigravity", account.home, account.credentialStore)();
  if (stored.status !== "ok") throw new CredentialUnavailable("login_required", "credential unavailable; check official CLI login");
  context.beforeSpawn?.();
  if (signal?.aborted) throw new AntigravityProbeError("Antigravity read cancelled");

  const proc = startBounded({
    command: options.antigravityCommand ?? providerExecutable("antigravity"),
    args, cwd, env: { ...accountEnv(account, options.env ?? context.env), BROWSER: "/usr/bin/false" },
    timeoutMs: options.timeoutMs ?? 12_000, maxStderrBytes: 8192, killGraceMs: 100,
  });
  const stop = () => proc.terminate();
  signal?.addEventListener("abort", stop, { once: true });
  proc.child.stdin?.on("error", () => {});
  let size = 0;
  proc.child.stdout?.on("data", (chunk: Buffer) => { size += chunk.length; if (size > maxBytes) stop(); });
  const finish = async () => {
    const result = await proc.done;
    signal?.removeEventListener("abort", stop);
    if (signal?.aborted) throw new AntigravityProbeError("Antigravity read cancelled");
    if (size > maxBytes) throw new AntigravityProbeError("Antigravity CLI response exceeded size bound");
    if (result.timedOut) throw new AntigravityProbeError("Antigravity CLI timed out");
    if (result.code === 0) return;
    const detail = result.stderrTail;
    if (/verify your account|verification required/i.test(detail)) {
      throw new AntigravityProbeError("Google account verification required; open the official Antigravity CLI to verify");
    }
    if (/unexpected argument ["']?usage|unknown (?:command|subcommand).*usage/i.test(detail)) {
      throw new AntigravityProbeError("Update Antigravity to 1.5.22 or newer to read quota");
    }
    if (/please sign in|sign in with google/i.test(detail)) {
      throw new CredentialUnavailable("login_required", "sign in with Google through the official Antigravity CLI");
    }
    throw new AntigravityProbeError("Antigravity CLI could not read account metadata");
  };
  return { ...proc, finish, exceeded: () => size > maxBytes };
}

export function normalizeAntigravityQuotas(value: unknown): QuotaWindow[] {
  const root = record(value);
  const command = record(root?.command);
  if (root?.status !== "SUCCESS" || command?.name !== "usage") return [];
  const seen = new Set<string>();
  const windows: QuotaWindow[] = [];
  const buckets = rows(record(command.data)?.groups).flatMap(group => rows(record(group)?.buckets));
  for (const item of buckets.slice(0, 64)) {
    const bucket = record(item), id = bucket?.id, fraction = bucket?.remaining_fraction;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_.:-]{1,80}$/.test(id) || seen.has(id) || bucket?.disabled === true ||
        typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
    const reset = typeof bucket?.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
    const usedPercent = Math.round((1 - fraction) * 1000) / 10;
    seen.add(id);
    windows.push({
      bucket: id,
      windowMinutes: typeof bucket?.window === "string" ? WINDOW_MINUTES[bucket.window] ?? null : null,
      usedPercent,
      remainingPercent: Math.round((100 - usedPercent) * 10) / 10,
      resetsAt: reset > 0 ? new Date(reset).toISOString() : null,
    });
  }
  return windows;
}

export async function readAntigravityCliUsage(context: HelperContext, options: AntigravityProbeOptions, signal?: AbortSignal): Promise<QuotaWindow[]> {
  const proc = await startProbe(context, ["usage", "--json"], options, signal, context.workDir, 256 * 1024);
  const chunks: Buffer[] = [];
  proc.child.stdout?.on("data", (chunk: Buffer) => { if (!proc.exceeded()) chunks.push(chunk); });
  proc.child.stdin?.end();
  await proc.finish();
  try { return normalizeAntigravityQuotas(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
  catch { throw new AntigravityProbeError("Invalid Antigravity usage response"); }
}

function effortLabel(level: string, options: (Record<string, unknown> | undefined)[]): string {
  const nativeName = options.find(entry => entry?.value === level)?.name;
  return typeof nativeName === "string" ? nativeName.slice(0, 120) : level;
}

export function parseAntigravityCatalog(value: unknown): CatalogModel[] {
  const setup = record(value);
  const options = rows(setup?.configOptions).map(record);
  const option = (id: string) => options.find(row => row?.id === id || row?.category === id);
  const model = option("model"), thinking = option("thought_level");
  const available = new Set(rows(record(setup?.models)?.availableModels).map(row => record(row)?.modelId));
  const thinkingOptions = rows(thinking?.options).map(record);
  const seen = new Set<string>();
  return rows(model?.options).slice(0, 512).flatMap(value => {
    const row = record(value), id = row?.value;
    if (typeof id !== "string" || !id || id.length > 200 || seen.has(id)) return [];
    seen.add(id);
    const isCurrent = model?.currentValue === id;
    const levels = EFFORT_LEVELS.filter(level =>
      available.has(`${id}-${level}`) || (isCurrent && thinkingOptions.some(entry => entry?.value === level)));
    const defaultLevel = typeof thinking?.currentValue === "string" && isCurrent && levels.includes(thinking.currentValue)
      ? thinking.currentValue : undefined;
    return [{
      id,
      name: typeof row?.name === "string" && row.name.trim() ? row.name.trim().slice(0, 200) : id,
      supportsEffort: levels.length > 0,
      ...(levels.length ? {
        supportedReasoningEfforts: levels.map(reasoningEffort => ({
          reasoningEffort,
          description: effortLabel(reasoningEffort, isCurrent ? thinkingOptions : []),
        })),
        ...(defaultLevel ? { defaultReasoningEffort: defaultLevel } : {}),
      } : { supportsAdaptiveThinking: false as const }),
      capabilitySource: "provider" as const,
    }];
  });
}

export async function readAntigravityCatalog(context: HelperContext, options: AntigravityProbeOptions, signal: AbortSignal): Promise<CatalogModel[]> {
  const cwd = await mkdtemp(join(context.workDir, "agy-catalog-"));
  let sessionId: string | undefined;
  try {
    const proc = await startProbe(context, ["acp", "--disable-telemetry", "--log-file", join(cwd, "agy.log")], options, signal, cwd, 2 * 1024 * 1024);
    const send = (id: number, method: string, params: object) =>
      proc.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const lines = createInterface({ input: proc.child.stdout! });
    let models: CatalogModel[] = [];
    let expectedId = 1;
    lines.on("line", line => {
      if (proc.exceeded()) return;
      let message: Record<string, unknown> | undefined;
      try { message = record(JSON.parse(line)); } catch { return; }
      if (message?.id !== expectedId) return;
      const result = record(message.result);
      if (expectedId === 1 && result?.protocolVersion === 1) {
        expectedId = 2;
        send(2, "session/new", { cwd, mcpServers: [] });
        return;
      }
      if (expectedId === 2 && typeof result?.sessionId === "string" &&
          /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(result.sessionId)) {
        sessionId = result.sessionId;
        models = parseAntigravityCatalog(result);
      }
      expectedId = -1;
      proc.child.stdin?.end();
    });
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "agent-auth-router", version: "0.0.0" } });
    try { await proc.finish(); } finally { lines.close(); }
    if (!models.length) throw new AntigravityProbeError("Antigravity ACP did not return a model catalog");
    return models;
  } finally {
    try {
      if (sessionId) {
        // The official CLI persists the blank session even when no prompt is sent.
        const directory = join(context.account.home, ".gemini", "antigravity-cli");
        const base = join(directory, "conversations", sessionId);
        await Promise.all([
          ...[".db", ".db-wal", ".db-shm", ".db-journal"].map(suffix => rm(base + suffix, { force: true })),
          rm(join(directory, "brain", sessionId), { recursive: true, force: true }),
        ]);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
