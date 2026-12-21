// Version-specific, read-only readers for provider-owned credential stores.
//
// The formats below are source observations, not supported interfaces:
// - Codex file storage: `$CODEX_HOME/auth.json` with `tokens.access_token`
//   and `tokens.account_id` (openai/codex codex-rs/login, see docs/sources.md).
// - Claude Code file storage: `$CLAUDE_CONFIG_DIR/.credentials.json` with
//   `claudeAiOauth.accessToken`, `claudeAiOauth.expiresAt` and
//   `claudeAiOauth.refreshTokenExpiresAt` (epoch ms).
//   On macOS an explicit claude-keychain enrollment reads only the derived
//   profile-specific entry (Claude Code 2.1.280 observation).
// - Claude Code's organization: `oauthAccount.organizationUuid` in
//   `$CLAUDE_CONFIG_DIR/.claude.json`, or `~/.claude.json` for the normal
//   `~/.claude` profile (Claude Code 2.1.353 observation).
//
// Readers never write, repair or truncate the store, and never return
// refresh tokens; they report only whether one is present.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { homedir, userInfo } from "node:os";
import { helperEnv, startBounded } from "./process.ts";
import type { AccountConfig, Provider, UpstreamCredential } from "./types.ts";

export type ReadResult =
  | { status: "ok"; credential: UpstreamCredential }
  | { status: "missing"; reason: string }
  /** The store exists but its login was cleared, typically after the login expired. */
  | { status: "signed_out"; reason: string; loginExpiresAt?: number }
  | { status: "unsupported"; reason: string }
  | { status: "malformed"; reason: string };

export type CredentialReader = () => Promise<ReadResult>;

export function credentialReaderFor(provider: Provider, home: string, store?: AccountConfig["credentialStore"]): CredentialReader {
  if (store === "claude-keychain" || store === "claude-keychain-default") {
    if (provider !== "claude") return async () => ({ status: "unsupported", reason: "Keychain store requires Claude" });
    return () => readClaudeKeychain(home, { defaultProfile: store === "claude-keychain-default" });
  }
  if (provider === "antigravity") return () => readAntigravityFile(home);
  return provider === "codex" ? () => readCodexFile(home) : () => readClaudeFile(home);
}

const REPLACEMENT_RETRY_MS = 50;

type JsonResult = { status: "json"; value: unknown } | Exclude<ReadResult, { status: "ok" }>;

async function readJson(path: string): Promise<JsonResult> {
  for (let attempt = 0; ; attempt++) {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "missing", reason: "credential file not found" };
      }
      return { status: "malformed", reason: `credential file unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})` };
    }
    try {
      return { status: "json", value: JSON.parse(text) };
    } catch {
      // A writer that replaces the file non-atomically can expose a partial
      // document briefly. Retry once before reporting malformed state.
      if (attempt >= 1) return { status: "malformed", reason: "credential file is not valid JSON" };
      await new Promise((resolve) => setTimeout(resolve, REPLACEMENT_RETRY_MS));
    }
  }
}

function revisionOf(accessToken: string): string {
  return createHash("sha256").update(accessToken).digest("base64url");
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

async function readAntigravityFile(home: string): Promise<ReadResult> {
  const result = await readJson(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"));
  if (result.status !== "json") return result;
  const stored = record(result.value);
  if (stored?.auth_method !== "consumer") return { status: "unsupported", reason: "Antigravity requires a file-backed personal Google login" };
  const token = record(stored.token);
  const accessToken = token?.access_token;
  const expiresAt = typeof token?.expiry === "string" ? Date.parse(token.expiry) : NaN;
  if (typeof accessToken !== "string" || !/^[!-~]+$/.test(accessToken) || accessToken.startsWith("aar_") || !Number.isFinite(expiresAt)) {
    return { status: "malformed", reason: "Antigravity credential lacks an access token or expiry" };
  }
  return { status: "ok", credential: { accessToken, expiresAt, accountId: undefined, revision: revisionOf(accessToken), refreshable: typeof token?.refresh_token === "string" && !!token.refresh_token } };
}

/** Reads JWT timestamps for scheduling only; no signature check. */
function jwtTiming(token: string): { expiresAt: number | undefined; issuedAt?: number } {
  const payload = token.split(".")[1];
  if (!payload) return { expiresAt: undefined };
  try {
    const claims = record(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    const expiresAt = typeof claims?.exp === "number" ? claims.exp * 1000 : NaN;
    if (!Number.isFinite(expiresAt)) return { expiresAt: undefined };
    const issuedAt = typeof claims?.iat === "number" ? claims.iat * 1000 : NaN;
    return { expiresAt, ...(Number.isFinite(issuedAt) && issuedAt < expiresAt ? { issuedAt } : {}) };
  } catch {
    return { expiresAt: undefined };
  }
}

export function jwtExpiryMs(token: string): number | undefined {
  return jwtTiming(token).expiresAt;
}

export async function readCodexFile(home: string): Promise<ReadResult> {
  if (await codexUsesNonFileStore(home)) return { status: "unsupported", reason: "profile uses a non-file Codex credential store; keep its configuration and use a dedicated file-backed profile instead" };
  const parsed = await readJson(join(home, "auth.json"));
  if (parsed.status !== "json") return parsed;
  const tokens = record(record(parsed.value)?.tokens);
  if (!tokens) {
    return { status: "unsupported", reason: "profile has no ChatGPT tokens (API-key or other auth mode)" };
  }
  const accessToken = tokens.access_token;
  if (typeof accessToken !== "string" || !accessToken) {
    return { status: "malformed", reason: "ChatGPT access token absent" };
  }
  const accountId = typeof tokens.account_id === "string" && tokens.account_id ? tokens.account_id : undefined;
  return {
    status: "ok",
    credential: { accessToken, ...jwtTiming(accessToken), accountId, revision: revisionOf(accessToken),
      refreshable: typeof tokens.refresh_token === "string" && tokens.refresh_token.length > 0 },
  };
}

async function codexUsesNonFileStore(home: string): Promise<boolean> {
  try {
    const config = await readFile(join(home, "config.toml"), "utf8");
    const match = /^\s*cli_auth_credentials_store\s*=\s*["']([^"']+)["']/m.exec(config);
    return match !== null && match[1] !== "file";
  } catch {
    return false;
  }
}

export async function readClaudeFile(home: string): Promise<ReadResult> {
  const parsed = await readJson(join(home, ".credentials.json"));
  if (parsed.status !== "json") {
    if (parsed.status === "missing" && process.platform === "darwin") {
      return { status: "unsupported", reason: "no credential file; enroll the profile with claude-keychain storage if needed" };
    }
    return parsed;
  }
  return claudeCredential(parsed.value);
}

/** Within this long of `loginExpiresAt`, owners are told to sign in again (Claude Code warns at three days too). */
export const LOGIN_EXPIRY_WARNING_MS = 3 * 86_400_000;

/** Why a stored login no longer works, for owner-facing surfaces. */
export function loginEndedReason(loginExpiresAt: number | undefined, now = Date.now()): string {
  return loginExpiresAt !== undefined && loginExpiresAt <= now
    ? `login expired ${new Date(loginExpiresAt).toISOString().slice(0, 16).replace("T", " ")} UTC; sign in again`
    : "the official CLI cleared this login; sign in again";
}

function positiveMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
function planIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return /^[a-z0-9_.-]{1,64}$/.test(trimmed) ? trimmed : undefined;
}

function claudeCredential(value: unknown): ReadResult {
  const oauth = record(record(value)?.claudeAiOauth);
  if (!oauth) return { status: "unsupported", reason: "profile has no Claude subscription OAuth credential" };
  const accessToken = oauth.accessToken;
  const loginExpiresAt = positiveMs(oauth.refreshTokenExpiresAt);
  const refreshable = typeof oauth.refreshToken === "string" && oauth.refreshToken.length > 0;
  // A refresh past the login's lifetime makes the CLI blank both tokens and
  // zero expiresAt while keeping the account metadata (Claude Code 2.1.3xx).
  if (accessToken === "" && !refreshable) {
    return { status: "signed_out", reason: loginEndedReason(loginExpiresAt), ...(loginExpiresAt !== undefined ? { loginExpiresAt } : {}) };
  }
  if (typeof accessToken !== "string" || !accessToken) {
    return { status: "malformed", reason: "Claude access token absent" };
  }
  const subscriptionType = planIdentifier(oauth.subscriptionType);
  const rateLimitTier = planIdentifier(oauth.rateLimitTier);
  return {
    status: "ok",
    credential: { accessToken, expiresAt: positiveMs(oauth.expiresAt), accountId: undefined, revision: revisionOf(accessToken),
      refreshable, ...(loginExpiresAt !== undefined ? { loginExpiresAt } : {}),
      ...(subscriptionType ? { subscriptionType } : {}),
      ...(rateLimitTier ? { rateLimitTier } : {}) },
  };
}

/** Claude Code's global config can hold years of project history; larger files are not read. */
const MAX_CLAUDE_CONFIG_BYTES = 16 * 1024 * 1024;

/**
 * The Claude organization a profile's login belongs to: Claude Code keeps it
 * as `oauthAccount.organizationUuid` in its global config. A dedicated
 * profile (`CLAUDE_CONFIG_DIR=<home>`) keeps it in `<home>/.claude.json`.
 * The normal `~/.claude` profile, file-backed or Keychain, is used from a
 * terminal without `CLAUDE_CONFIG_DIR`, so its config is `~/.claude.json`;
 * `~/.claude/.claude.json` is read only when that file has none (Claude Code
 * 2.1.353 observation). Not a credential, and the same on every platform:
 * the macOS Keychain holds only the OAuth tokens. Only the UUID is returned.
 */
export async function readClaudeOrganization(account: Pick<AccountConfig, "home">, userHome = homedir()): Promise<string | undefined> {
  const normal = resolve(account.home) === resolve(join(userHome, ".claude"));
  for (const path of normal ? [join(userHome, ".claude.json"), join(account.home, ".claude.json")] : [join(account.home, ".claude.json")]) {
    const text = await readBoundedRegularFile(path, MAX_CLAUDE_CONFIG_BYTES);
    if (text === undefined) continue;
    let value: unknown;
    try { value = JSON.parse(text); } catch { continue; }
    const uuid = record(record(value)?.oauthAccount)?.organizationUuid;
    if (typeof uuid === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid)) return uuid.toLowerCase();
  }
  return undefined;
}

/**
 * A regular file's text, read through one descriptor: opened without
 * blocking (a FIFO cannot stall it), checked to be a regular file within
 * `maxBytes`, and read no further than its size then: a file that grows
 * meanwhile is refused rather than read past the bound. Undefined otherwise.
 */
async function readBoundedRegularFile(path: string, maxBytes: number): Promise<string | undefined> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return undefined;
    // One byte past the size seen: reading it means the file grew, and it is refused.
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return length > info.size ? undefined : buffer.subarray(0, length).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** No unsuffixed/default-service fallback and no Keychain enumeration. */
export function claudeKeychainService(home: string): string {
  if (!isAbsolute(home)) throw new Error("Keychain profile home must be absolute");
  const suffix = createHash("sha256").update(home.normalize("NFC")).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${suffix}`;
}

/** defaultProfile is explicit enrollment; process overrides are synthetic fixtures only. */
export interface KeychainReadOptions {
  defaultProfile?: boolean;
  platform?: NodeJS.Platform;
  username?: string;
  command?: string;
  cwd?: string;
  args?: string[];
  timeoutMs?: number;
}

export async function readClaudeKeychain(home: string, options: KeychainReadOptions = {}): Promise<ReadResult> {
  if ((options.platform ?? process.platform) !== "darwin") {
    return { status: "unsupported", reason: "Claude Keychain storage requires macOS" };
  }
  let service: string;
  try {
    if (options.defaultProfile && home !== join(homedir(), ".claude")) throw new Error("wrong default profile");
    service = options.defaultProfile ? "Claude Code-credentials" : claudeKeychainService(home);
  }
  catch { return { status: "malformed", reason: "Keychain profile home must be absolute" }; }
  const username = options.username ?? userInfo().username;
  if (!/^[a-zA-Z0-9._-]+$/.test(username)) {
    return { status: "unsupported", reason: "OS username is unsupported by this Keychain reader" };
  }
  const proc = startBounded({
    command: options.command ?? "/usr/bin/security",
    args: [...(options.args ?? []), "find-generic-password", "-a", username, "-w", "-s", service],
    env: helperEnv("claude", home),
    cwd: options.cwd ?? home,
    timeoutMs: options.timeoutMs ?? 5_000,
    killGraceMs: 100,
    maxStderrBytes: 0,
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let oversized = false;
  proc.child.stdout?.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > 64 * 1024) { oversized = true; proc.terminate(); return; }
    chunks.push(chunk);
  });
  proc.child.stdin?.on("error", () => {});
  proc.child.stdin?.end();
  const result = await proc.done;
  if (oversized) return { status: "malformed", reason: "Keychain credential exceeds size bound" };
  if (result.timedOut) return { status: "malformed", reason: "Keychain read timed out" };
  if (result.code === 44) return { status: "missing", reason: "profile-specific Keychain credential not found" };
  if (result.code !== 0 || result.signal) return { status: "malformed", reason: "profile-specific Keychain credential unreadable" };
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return { status: "malformed", reason: "Keychain credential is not valid JSON" }; }
  return claudeCredential(value);
}
