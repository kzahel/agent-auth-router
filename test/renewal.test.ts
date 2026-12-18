import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { CredentialCoordinator, CredentialUnavailable, ProviderTurnedOff, type AccountStatus } from "../src/coordinator.ts";
import { credentialReaderFor } from "../src/credentials.ts";
import { accountHelper, CLAUDE_CLI_ARGS, directProviderProblem, helperFor, probeClaudeCli, type HelperOutcome, type RenewalHelper } from "../src/helpers.ts";
import { helperEnv } from "../src/process.ts";
import type { AccountConfig, HelperConfig } from "../src/types.ts";
import { captureLogs, fakeJwt, FIXTURES, tempDir, writeClaudeCredentials, writeClearedClaudeCredentials, writeCodexAuth } from "./support.ts";

const nowSeconds = () => Math.floor(Date.now() / 1000);

function codexAccount(id: string, mode: string, extra: Partial<HelperConfig> = {}): AccountConfig {
  return {
    id,
    provider: "codex",
    home: tempDir(),
    helper: { kind: "codex-app-server", command: process.execPath, args: [join(FIXTURES, "fake-codex-app-server.ts"), mode], ...extra } as HelperConfig,
  };
}

function claudeAccount(id: string, mode: string, timeoutSeconds = 10): AccountConfig {
  return {
    id,
    provider: "claude",
    home: tempDir(),
    helper: { kind: "command", command: process.execPath, args: [join(FIXTURES, "fake-claude-renew.ts"), mode], timeoutSeconds },
  };
}

function coordinatorFor(account: AccountConfig, helper?: RenewalHelper, now?: () => number): CredentialCoordinator {
  return new CredentialCoordinator({
    account,
    read: credentialReaderFor(account.provider, account.home),
    helper: helper ?? accountHelper(account),
    helperContext: { workDir: tempDir("aar-cwd-") },
    ...(now ? { now } : {}),
  });
}

function rpcLog(home: string): Array<Record<string, unknown>> {
  return readFileSync(join(home, "rpc-log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

describe("credential coordinator", () => {
  test("a credential outside its renewal window is returned without running a helper", async () => {
    const account = codexAccount("fresh", "renew");
    writeCodexAuth(account.home, fakeJwt(nowSeconds() + 3600, "fresh"));
    const coordinator = coordinatorFor(account);
    const credential = await coordinator.credential();
    assert.equal(coordinator.status().helperRuns, 0);
    assert.equal(coordinator.status().state, "ready");
    assert.ok(credential.accessToken.length > 0);
  });

  const day = 86_400;
  for (const { name, lifetime, before, due, override } of [
    { name: "ten-day JWT opens the window at three days", lifetime: 10 * day, before: 4 * day, due: 3 * day },
    { name: "shorter lifetime uses 30%, rounded down", lifetime: 3_602, before: 1_081, due: 1_080 },
    { name: "longer lifetime is capped at three days", lifetime: 20 * day, before: 3 * day + 1, due: 3 * day },
    { name: "short lifetime keeps the five-minute floor", lifetime: 600, before: 301, due: 300 },
    { name: "missing iat keeps the five-minute default", lifetime: undefined, before: 301, due: 300 },
    { name: "explicit lead time overrides the JWT window", lifetime: 10 * day, before: 121, due: 120, override: 120 },
    { name: "an explicit zero waits for expiry", lifetime: 10 * day, before: 1, due: 0, override: 0 },
  ]) {
    test(`Codex renewal window: ${name}`, async () => {
      captureLogs();
      const expires = 1_900_000_000;
      const iat = lifetime === undefined ? undefined : expires - lifetime;
      const account = codexAccount("window", "unused");
      if (override !== undefined) account.renewBeforeSeconds = override;
      const original = fakeJwt(expires, "before", iat);
      const renewed = fakeJwt(expires + 10 * day, "after", expires);
      writeCodexAuth(account.home, original);
      let clock = (expires - before) * 1000;
      const coordinator = coordinatorFor(account, async () => {
        writeCodexAuth(account.home, renewed);
        return { outcome: "completed" };
      }, () => clock);
      const credential = await coordinator.credential();
      assert.equal(credential.accessToken, original);
      assert.equal(credential.expiresAt, expires * 1000);
      assert.equal(credential.issuedAt, iat === undefined ? undefined : iat * 1000);
      assert.equal(coordinator.status().helperRuns, 0);

      clock = (expires - due) * 1000;
      assert.equal((await coordinator.credential()).accessToken, renewed);
      assert.equal(coordinator.status().helperRuns, 1);
    });
  }

  test("Codex ignores non-finite issuance and timestamps at or after expiry", async () => {
    const account = codexAccount("bad-iat", "unused");
    const read = credentialReaderFor(account.provider, account.home);
    const expires = 1_900_000_000;
    for (const iat of [expires, expires + 1, 1e308]) {
      writeCodexAuth(account.home, fakeJwt(expires, "bad-iat", iat));
      const result = await read();
      assert.equal(result.status, "ok");
      assert.equal(result.credential.issuedAt, undefined);
    }
  });

  test("concurrent demand for a due credential runs one helper; another account stays independent", async () => {
    captureLogs();
    let running = 0;
    let maxRunning = 0;
    const slowHelper = (write: () => void): RenewalHelper => async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 100));
      write();
      running--;
      return { outcome: "completed" };
    };
    const a = codexAccount("acct-a", "unused");
    const b = codexAccount("acct-b", "unused");
    writeCodexAuth(a.home, fakeJwt(nowSeconds() + 60, "a-old"));
    writeCodexAuth(b.home, fakeJwt(nowSeconds() + 60, "b-old"));
    let aRuns = 0;
    let bRuns = 0;
    const ca = coordinatorFor(a, slowHelper(() => (aRuns++, writeCodexAuth(a.home, fakeJwt(nowSeconds() + 3600, "a-new")))));
    const cb = coordinatorFor(b, slowHelper(() => (bRuns++, writeCodexAuth(b.home, fakeJwt(nowSeconds() + 3600, "b-new")))));

    const results = await Promise.all([...Array.from({ length: 10 }, () => ca.credential()), ...Array.from({ length: 10 }, () => cb.credential())]);
    assert.equal(aRuns, 1);
    assert.equal(bRuns, 1);
    assert.equal(maxRunning, 2, "different accounts renew in parallel");
    assert.equal(new Set(results.slice(0, 10).map((c) => c.revision)).size, 1);
    assert.notEqual(results[0]!.revision, results[10]!.revision);
  });

  test("helper completion with an unchanged credential is a failure with bounded backoff", async () => {
    captureLogs();
    let clock = Date.now();
    let runs = 0;
    const account = codexAccount("unchanged", "unused");
    writeCodexAuth(account.home, fakeJwt(Math.floor(clock / 1000) - 10, "expired"));
    const coordinator = coordinatorFor(account, async () => (runs++, { outcome: "completed" }), () => clock);

    await assert.rejects(coordinator.credential(), (error: unknown) => error instanceof CredentialUnavailable && error.state === "unavailable");
    assert.match(coordinator.status().lastError ?? "", /unchanged/);
    for (let i = 0; i < 5; i++) await assert.rejects(coordinator.credential());
    assert.equal(runs, 1, "no helper reruns during backoff");
    assert.ok(coordinator.status().retryAfter);

    clock += 31_000;
    await assert.rejects(coordinator.credential());
    assert.equal(runs, 2, "retries after backoff elapses");
  });

  for (const clearVia of ["a sign-in status read", "an inference read", "endLogin"] as const) {
    test(`a usable Codex token keeps serving after login-required renewal and clears the warning via ${clearVia}`, async () => {
      captureLogs();
      const now = 1_900_000_000;
      const expiresAt = (now + 3 * day) * 1000;
      const account = codexAccount("due", "unused");
      const original = fakeJwt(expiresAt / 1000, "due", now - 7 * day);
      writeCodexAuth(account.home, original);
      const changes: AccountStatus["renewalWarning"][] = [];
      const coordinator = new CredentialCoordinator({
        account,
        read: credentialReaderFor(account.provider, account.home),
        helper: async () => ({ outcome: "login_required", detail: "refresh token revoked" }),
        helperContext: { workDir: tempDir("aar-cwd-") },
        now: () => now * 1000,
        onStatusChange: () => changes.push(coordinator.status().renewalWarning),
      });

      assert.equal((await coordinator.credential()).accessToken, original);
      const warning = { state: "login_required", detail: "refresh token revoked", expiresAt: new Date(expiresAt).toISOString() };
      assert.equal(coordinator.status().state, "ready");
      assert.deepEqual(coordinator.status().renewalWarning, warning);
      assert.deepEqual(changes, [warning]);
      assert.equal(coordinator.status().loginExpiresAt, warning.expiresAt);
      assert.deepEqual(await coordinator.signIn(), { state: "login_required", detail: warning.detail, expiresAt, loginExpiresAt: expiresAt });
      assert.equal((await coordinator.credential()).accessToken, original);
      assert.equal(coordinator.status().helperRuns, 1, "uses the existing backoff");
      assert.deepEqual(changes, [warning], "backoff leaves the warning intact");

      if (clearVia === "endLogin") {
        assert.equal(coordinator.beginLogin(), true);
        coordinator.endLogin();
      } else {
        const replacement = fakeJwt(now + 10 * day, "replacement", now);
        writeCodexAuth(account.home, replacement);
        if (clearVia === "an inference read") assert.equal((await coordinator.credential()).accessToken, replacement);
        else assert.equal((await coordinator.signIn()).state, "ready");
      }
      assert.equal(coordinator.status().renewalWarning, undefined);
      assert.equal(coordinator.status().loginExpiresAt, undefined);
      assert.deepEqual(changes, [warning, undefined]);
      assert.equal((await coordinator.signIn()).state, "ready");
    });
  }

  for (const transition of ["upstream rejection", "failed forced renewal"] as const) {
    test(`early renewal warning and deadline clear after ${transition}`, async () => {
      captureLogs();
      const now = 1_900_000_000;
      let clock = now * 1000;
      const account = codexAccount("rejected-early", "unused");
      const expiresAt = (now + 60) * 1000;
      writeCodexAuth(account.home, fakeJwt(expiresAt / 1000, "due"));
      const coordinator = coordinatorFor(account, async () => ({
        outcome: "login_required", detail: clock === now * 1000 ? "early login failure" : "forced login failure",
      }), () => clock);
      const credential = await coordinator.credential();
      assert.equal(coordinator.status().renewalWarning?.state, "login_required");
      assert.equal(coordinator.status().loginExpiresAt, new Date(expiresAt).toISOString());

      let detail = "upstream rejected the token";
      if (transition === "upstream rejection") {
        coordinator.markRejected(detail, credential);
      } else {
        clock += 30_000;
        assert.equal(await coordinator.recoverFromUnauthorized(credential), undefined);
        assert.equal(coordinator.status().helperRuns, 2);
        detail = "forced login failure";
      }
      assert.equal(coordinator.status().state, "login_required");
      assert.equal(coordinator.status().renewalWarning, undefined);
      assert.equal(coordinator.status().loginExpiresAt, undefined);
      assert.deepEqual(await coordinator.signIn(), { state: "login_required", expiresAt, loginExpiresAt: undefined, detail });
    });
  }

  for (const storeStatus of ["malformed", "unsupported"] as const) {
    test(`clears the early renewal warning when the credential store becomes ${storeStatus}`, async () => {
      captureLogs();
      const now = 1_900_000_000;
      const account = codexAccount("store-changed", "unused");
      writeCodexAuth(account.home, fakeJwt(now + 60, "due"));
      const coordinator = coordinatorFor(account, async () => ({ outcome: "login_required", detail: "early login failure" }), () => now * 1000);
      await coordinator.credential();
      assert.equal(coordinator.status().renewalWarning?.state, "login_required");

      if (storeStatus === "malformed") writeFileSync(join(account.home, "auth.json"), '{"tokens":{}}');
      else writeFileSync(join(account.home, "config.toml"), 'cli_auth_credentials_store = "keyring"');
      const signIn = await coordinator.signIn();
      assert.equal(signIn.state, "unusable");
      assert.equal(signIn.loginExpiresAt, undefined);
      assert.equal(coordinator.status().renewalWarning, undefined);
    });
  }

  test("early transient failure warns without a login deadline and clears after verified renewal", async () => {
    captureLogs();
    const now = 1_900_000_000;
    let clock = now * 1000;
    const account = codexAccount("transient", "unused");
    const expiresAt = (now + 3 * day) * 1000;
    const original = fakeJwt(expiresAt / 1000, "due", now - 7 * day);
    const replacement = fakeJwt(now + 10 * day, "replacement", now);
    writeCodexAuth(account.home, original);
    const changes: AccountStatus["renewalWarning"][] = [];
    const coordinator = new CredentialCoordinator({
      account,
      read: credentialReaderFor(account.provider, account.home),
      helper: async () => {
        if (clock === now * 1000) return { outcome: "failed", detail: "provider unavailable" };
        writeCodexAuth(account.home, replacement);
        return { outcome: "completed" };
      },
      helperContext: { workDir: tempDir("aar-cwd-") },
      now: () => clock,
      onStatusChange: () => changes.push(coordinator.status().renewalWarning),
    });

    assert.equal((await coordinator.credential()).accessToken, original);
    const warning = { state: "renewal_failed", detail: "provider unavailable", expiresAt: new Date(expiresAt).toISOString() };
    assert.equal(coordinator.status().state, "ready");
    assert.deepEqual(coordinator.status().renewalWarning, warning);
    assert.equal(coordinator.status().loginExpiresAt, undefined);
    assert.deepEqual(await coordinator.signIn(), { state: "renewal_failed", detail: warning.detail, expiresAt, loginExpiresAt: undefined });
    assert.deepEqual(changes, [warning]);

    clock += 30_000;
    assert.equal((await coordinator.credential()).accessToken, replacement);
    assert.equal(coordinator.status().renewalWarning, undefined);
    assert.ok(coordinator.status().lastRenewedAt);
    assert.equal((await coordinator.signIn()).state, "ready");
    assert.deepEqual(changes, [warning, undefined]);
  });

  test("an access token that expires after login-required renewal still needs sign-in", async () => {
    captureLogs();
    const now = 1_900_000_000;
    let clock = now * 1000;
    const account = codexAccount("expiring", "unused");
    const expiresAt = (now + 10) * 1000, detail = "refresh token revoked";
    writeCodexAuth(account.home, fakeJwt(expiresAt / 1000, "due"));
    const coordinator = coordinatorFor(account, async () => ({ outcome: "login_required", detail }), () => clock);
    await coordinator.credential();

    clock = expiresAt;
    assert.equal(coordinator.status().renewalWarning, undefined);
    assert.deepEqual(await coordinator.signIn(), { state: "login_required", expiresAt, loginExpiresAt: expiresAt, detail });
    clock = (now + 30) * 1000;
    assert.deepEqual(await coordinator.signIn(), { state: "login_required", expiresAt, loginExpiresAt: expiresAt, detail });
    await assert.rejects(coordinator.credential(), (error: unknown) => error instanceof CredentialUnavailable && error.state === "login_required");
    assert.equal(coordinator.status().helperRuns, 2);
    assert.equal(coordinator.status().renewalWarning, undefined);
    assert.equal(coordinator.status().loginExpiresAt, undefined, "failed expired renewal clears the earlier deadline");
  });

  test("an access token that expires during transient renewal backoff still reports the failure", async () => {
    captureLogs();
    const now = 1_900_000_000;
    let clock = now * 1000;
    const account = codexAccount("transient-expiry", "unused");
    const expiresAt = (now + 10) * 1000, detail = "provider unavailable";
    writeCodexAuth(account.home, fakeJwt(expiresAt / 1000, "due"));
    const coordinator = coordinatorFor(account, async () => ({ outcome: "failed", detail }), () => clock);
    await coordinator.credential();

    clock = expiresAt;
    assert.equal(coordinator.status().renewalWarning, undefined);
    assert.deepEqual(await coordinator.signIn(), { state: "renewal_failed", expiresAt, loginExpiresAt: undefined, detail });
    clock = (now + 30) * 1000;
    assert.equal((await coordinator.signIn()).state, "idle");
    assert.equal(coordinator.status().helperRuns, 1, "sign-in status never retries renewal");
  });

  test("early warning preserves an earlier saved login deadline", async () => {
    captureLogs();
    let clock = Date.now();
    const expiresAt = clock + 60_000, loginExpiresAt = clock + 30_000;
    const account: AccountConfig = { id: "earlier-login", provider: "claude", home: tempDir() };
    writeFileSync(join(account.home, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "synthetic", refreshToken: "synthetic-refresh", expiresAt, refreshTokenExpiresAt: loginExpiresAt },
    }));
    const coordinator = coordinatorFor(account, async () => ({ outcome: "login_required", detail: "sign in again" }), () => clock);
    await coordinator.credential();
    assert.equal(coordinator.status().loginExpiresAt, new Date(loginExpiresAt).toISOString());
    assert.equal((await coordinator.signIn()).loginExpiresAt, loginExpiresAt);
    assert.equal(coordinator.status().renewalWarning?.expiresAt, new Date(expiresAt).toISOString());

    clock = expiresAt;
    assert.equal(coordinator.status().renewalWarning, undefined);
    await assert.rejects(coordinator.credential(), CredentialUnavailable);
    assert.equal(coordinator.status().state, "login_required");
  });

  test("expired credential without a helper reports login required", async () => {
    const account: AccountConfig = { id: "nohelper", provider: "claude", home: tempDir(), helper: { kind: "none" } };
    writeClaudeCredentials(account.home, "old", Date.now() - 1000);
    const coordinator = coordinatorFor(account);
    await assert.rejects(coordinator.credential(), (error: unknown) => error instanceof CredentialUnavailable && error.state === "login_required");
  });

  test("a renewal past the login's lifetime that clears the store reports the expired login", async () => {
    captureLogs();
    const account: AccountConfig = { id: "lapsed", provider: "claude", home: tempDir() };
    const loginExpiresAt = Date.now() - 3_600_000;
    writeFileSync(join(account.home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "old", refreshToken: "SECRET-REFRESH", expiresAt: Date.now() - 1000, refreshTokenExpiresAt: loginExpiresAt } }));
    const coordinator = coordinatorFor(account, async (): Promise<HelperOutcome> => {
      writeClearedClaudeCredentials(account.home, loginExpiresAt);
      return { outcome: "completed" };
    });
    const expired = (error: unknown) => error instanceof CredentialUnavailable && error.state === "login_required" && /^login expired .* UTC; sign in again$/.test(error.message);
    await assert.rejects(coordinator.credential(), expired);
    assert.equal(coordinator.status().state, "login_required");
    assert.equal(coordinator.status().loginExpiresAt, new Date(loginExpiresAt).toISOString());
    assert.match(coordinator.status().lastError ?? "", /^login expired/);
    await assert.rejects(coordinator.credential(), expired);
    const signIn = await coordinator.signIn();
    assert.equal(signIn.state, "login_required");
    assert.match(signIn.detail ?? "", /^login expired/);
  });

  test("unenrolled account reports not_enrolled", async () => {
    const coordinator = coordinatorFor({ id: "empty", provider: "codex", home: tempDir() });
    await assert.rejects(coordinator.credential(), (error: unknown) => error instanceof CredentialUnavailable && error.state === "not_enrolled");
  });

  test("401 recovery reuses an externally replaced credential before running a helper", async () => {
    const account = codexAccount("replaced", "unused");
    writeCodexAuth(account.home, fakeJwt(nowSeconds() + 3600, "v1"));
    let runs = 0;
    const coordinator = coordinatorFor(account, async () => (runs++, { outcome: "completed" }));
    const v1 = await coordinator.credential();
    writeCodexAuth(account.home, fakeJwt(nowSeconds() + 3600, "v2"));
    const recovered = await coordinator.recoverFromUnauthorized(v1);
    assert.ok(recovered && recovered.revision !== v1.revision);
    assert.equal(runs, 0);
  });
});

describe("codex app-server helper", () => {
  test("cached account read then forced refresh renews and the reread credential is accepted", async () => {
    captureLogs();
    const account = codexAccount("codex-renew", "renew");
    writeCodexAuth(account.home, fakeJwt(nowSeconds() + 30, "old"));
    const coordinator = coordinatorFor(account);
    const before = await credentialReaderFor("codex", account.home)();
    const credential = await coordinator.credential();
    assert.ok(before.status === "ok");
    assert.notEqual(credential.revision, before.credential.revision);
    assert.ok((credential.expiresAt ?? 0) > Date.now() + 3000_000);
    assert.equal(coordinator.status().state, "ready");
    assert.ok(coordinator.status().lastRenewedAt);

    const methods = rpcLog(account.home).filter((entry) => "method" in entry || "id" in entry).map((entry) => entry.method);
    assert.deepEqual(methods, ["initialize", "initialized", "account/read", "account/read"]);
    const reads = rpcLog(account.home).filter((entry) => entry.method === "account/read");
    assert.deepEqual(reads.map((entry) => entry.params), [{ refreshToken: false }, { refreshToken: true }]);

    // Restart: a new coordinator reads the persisted credential without renewing.
    const restarted = coordinatorFor(account);
    assert.equal((await restarted.credential()).revision, credential.revision);
    assert.equal(restarted.status().helperRuns, 0);
  });

  test("helper environment excludes gateway overrides and runs in the neutral directory", async () => {
    const env = helperEnv("codex", "/profiles/x", {
      PATH: "/bin",
      HOME: "/home/u",
      OPENAI_BASE_URL: "http://127.0.0.1:8417/codex",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:8417/claude",
      ANTHROPIC_AUTH_TOKEN: "aar_x",
      CODEX_HOME: "/home/u/.codex",
      AAR_TOKEN: "aar_y",
    });
    assert.deepEqual(env, { PATH: "/bin", HOME: "/home/u", CODEX_HOME: "/profiles/x" });
    // agy 1.5.16 and later on macOS use the user's Keychain login without it.
    assert.equal(helperEnv("antigravity", "/profiles/a", { PATH: "/bin" }).AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");

    captureLogs();
    const account = codexAccount("codex-env", "renew");
    writeCodexAuth(account.home, fakeJwt(nowSeconds() + 30, "old"));
    const workDir = tempDir("aar-cwd-");
    process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:1/claude";
    try {
      const outcome = await helperFor(account.helper!)!({ account, workDir });
      assert.equal(outcome.outcome, "completed");
    } finally {
      delete process.env.ANTHROPIC_BASE_URL;
    }
    const first = rpcLog(account.home)[0] as { env: string[]; cwd: string };
    assert.ok(!first.env.includes("ANTHROPIC_BASE_URL"));
    assert.ok(first.env.includes("CODEX_HOME"));
    assert.ok(first.cwd.endsWith(workDir.split("/").pop()!));
  });

  test("logged-out profile maps to login_required", async () => {
    captureLogs();
    const account = codexAccount("codex-logged-out", "logged-out");
    writeCodexAuth(account.home, fakeJwt(nowSeconds() - 10, "old"));
    const coordinator = coordinatorFor(account);
    await assert.rejects(coordinator.credential(), (error: unknown) => error instanceof CredentialUnavailable && error.state === "login_required");
    const reads = rpcLog(account.home).filter((entry) => entry.method === "account/read");
    assert.deepEqual(reads.map((entry) => entry.params), [{ refreshToken: false }]);
  });

  test("null account after refresh is unavailable with backoff, not evidence of a missing login", async () => {
    captureLogs();
    const account = codexAccount("codex-refresh-failed", "refresh-failed");
    writeCodexAuth(account.home, fakeJwt(nowSeconds() - 10, "old"));
    const coordinator = coordinatorFor(account);
    await assert.rejects(coordinator.credential(), (error: unknown) => error instanceof CredentialUnavailable && error.state === "unavailable");
    assert.equal(coordinator.status().state, "unavailable");
    assert.match(coordinator.status().lastError ?? "", /no account after refresh/);
    assert.ok(coordinator.status().retryAfter);
    await assert.rejects(coordinator.credential());
    assert.equal(coordinator.status().helperRuns, 1);
  });

  test("failed refresh leaves a due but unexpired credential usable", async () => {
    captureLogs();
    const account = codexAccount("codex-refresh-fallback", "refresh-failed");
    writeCodexAuth(account.home, fakeJwt(nowSeconds() + 30, "old"));
    const before = await credentialReaderFor("codex", account.home)();
    const coordinator = coordinatorFor(account);
    const credential = await coordinator.credential();
    assert.ok(before.status === "ok");
    assert.equal(credential.revision, before.credential.revision);
    assert.equal(coordinator.status().state, "ready");
    assert.ok(coordinator.status().retryAfter);
    assert.equal((await coordinator.credential()).revision, credential.revision);
    assert.equal(coordinator.status().helperRuns, 1);
  });

  test("server-initiated requests are declined instead of hanging", async () => {
    captureLogs();
    const account = codexAccount("codex-server-request", "server-request");
    writeCodexAuth(account.home, fakeJwt(nowSeconds() + 30, "old"));
    const outcome = await helperFor(account.helper!)!({ account, workDir: tempDir() });
    assert.equal(outcome.outcome, "completed");
    assert.ok(rpcLog(account.home).some((entry) => entry.id === 900 && entry.error === true));
  });

  test("a hanging app-server is terminated at its deadline", async () => {
    const account = codexAccount("codex-hang", "hang", { timeoutSeconds: 1 });
    writeCodexAuth(account.home, fakeJwt(nowSeconds() + 30, "old"));
    const started = Date.now();
    const outcome = await helperFor(account.helper!)!({ account, workDir: tempDir() });
    assert.equal(outcome.outcome, "failed");
    assert.ok(Date.now() - started < 5000);
  });

  test("profile config that overrides the provider endpoint refuses to run the helper", async () => {
    const account = codexAccount("codex-override", "renew");
    writeFileSync(join(account.home, "config.toml"), 'model_provider = "aar"\n[model_providers.aar]\nbase_url = "http://127.0.0.1:8417/codex"\n');
    const outcome = await helperFor(account.helper!)!({ account, workDir: tempDir() });
    assert.equal(outcome.outcome, "failed");
    assert.ok(!existsSync(join(account.home, "rpc-log.jsonl")), "helper never started");
  });

  test("codex built-in openai provider is not an endpoint override", async () => {
    const account = codexAccount("codex-default-provider", "renew");
    writeFileSync(join(account.home, "config.toml"), 'model_provider = "openai" # default\n[model_providers.openai-patient]\nname = "OpenAI"\n');
    assert.equal(await directProviderProblem({ account, workDir: "/" }), undefined);
    writeFileSync(join(account.home, "config.toml"), 'model_provider = "openai-patient"\n');
    assert.match((await directProviderProblem({ account, workDir: "/" })) ?? "", /overrides the provider endpoint/);
  });

  test("claude settings env overrides are detected", async () => {
    const account = claudeAccount("claude-override", "renew");
    writeFileSync(join(account.home, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8417/claude" } }));
    assert.match((await directProviderProblem({ account, workDir: "/" })) ?? "", /ANTHROPIC_BASE_URL/);
  });
});

describe("command helper", () => {
  test("renew mode replaces the Claude credential and is verified by reread", async () => {
    captureLogs();
    const account = claudeAccount("claude-renew", "renew");
    writeClaudeCredentials(account.home, "old", Date.now() + 1000);
    const credential = await coordinatorFor(account).credential();
    assert.match(credential.accessToken, /^renewed-/);
  });

  test("a successful exit without persistence is not treated as renewal", async () => {
    const logs = captureLogs();
    const account = claudeAccount("claude-unchanged", "unchanged");
    writeClaudeCredentials(account.home, "old", Date.now() - 1000);
    const coordinator = coordinatorFor(account);
    await assert.rejects(coordinator.credential());
    assert.match(coordinator.status().lastError ?? "", /unchanged/);
    assert.ok(logs.some((line) => line.includes('"helper.failed"')));
  });

  test("helper stderr secrets do not reach logs", async () => {
    const logs = captureLogs();
    const account = claudeAccount("claude-fail", "fail");
    writeClaudeCredentials(account.home, "old", Date.now() - 1000);
    const coordinator = coordinatorFor(account);
    await assert.rejects(coordinator.credential());
    assert.ok(logs.length > 0);
    assert.ok(!logs.join("\n").includes("SECRET-LEAK"));
    assert.ok(!(coordinator.status().lastError ?? "").includes("SECRET-LEAK"));
  });

  test("timeout terminates the helper and its descendants", async () => {
    captureLogs();
    const account = claudeAccount("claude-hang", "hang-with-child", 1);
    writeClaudeCredentials(account.home, "old", Date.now() - 1000);
    const started = Date.now();
    const outcome = await helperFor(account.helper!)!({ account, workDir: tempDir() });
    assert.equal(outcome.outcome, "failed");
    assert.match((outcome as { detail: string }).detail, /timed out/);
    assert.ok(Date.now() - started < 5000);
    const childPid = Number(readFileSync(join(account.home, "child.pid"), "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.throws(() => process.kill(childPid, 0), "descendant process was terminated");
  });
});

function claudeCliAccount(id: string, mode: string, timeoutSeconds = 10): AccountConfig {
  return {
    id,
    provider: "claude",
    home: tempDir(),
    helper: { kind: "claude-cli", command: process.execPath, args: [join(FIXTURES, "fake-claude-cli.ts"), mode, ...CLAUDE_CLI_ARGS], timeoutSeconds },
  };
}

function cliLog(home: string): Array<Record<string, unknown>> {
  return readFileSync(join(home, "cli-log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

function writeClaudeWithoutRefresh(home: string, accessToken: string, expiresAt: number): void {
  writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } }));
}

describe("claude-cli helper", () => {
  test("Claude accounts default to the CLI helper; explicit none opts out", () => {
    assert.ok(accountHelper({ id: "c", provider: "claude", home: "/p" }));
    assert.equal(accountHelper({ id: "c", provider: "claude", home: "/p", helper: { kind: "none" } }), undefined);
    assert.equal(accountHelper({ id: "x", provider: "codex", home: "/p" }), undefined);
  });

  test("an expired access token is renewed by an isolated no-prompt CLI session and verified by reread", async () => {
    captureLogs();
    const account = claudeCliAccount("cli-renew", "renew");
    writeClaudeCredentials(account.home, "old", Date.now() - 1000);
    const workDir = tempDir("aar-cwd-");
    process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:1/claude";
    process.env.ANTHROPIC_AUTH_TOKEN = "aar_gateway";
    let credential;
    try {
      credential = await new CredentialCoordinator({
        account, read: credentialReaderFor("claude", account.home), helper: accountHelper(account), helperContext: { workDir },
      }).credential();
    } finally {
      delete process.env.ANTHROPIC_BASE_URL;
      delete process.env.ANTHROPIC_AUTH_TOKEN;
    }
    assert.match(credential.accessToken, /^renewed-/);
    const [start] = cliLog(account.home) as [{ argv: string[]; cwd: string; env: string[] }];
    assert.deepEqual(start.argv, [...CLAUDE_CLI_ARGS]);
    for (const flag of ["--input-format", "--no-session-persistence", "--strict-mcp-config", "--setting-sources=", "--tools"]) assert.ok(CLAUDE_CLI_ARGS.includes(flag), flag);
    assert.ok(start.env.includes("CLAUDE_CONFIG_DIR"));
    assert.ok(!start.env.includes("ANTHROPIC_BASE_URL") && !start.env.includes("ANTHROPIC_AUTH_TOKEN"));
    assert.ok(start.cwd.endsWith(workDir.split("/").pop()!));
    const sent = cliLog(account.home).filter((entry) => entry.event === "message").map((entry) => entry.subtype);
    assert.deepEqual(sent, ["initialize", "get_usage"], "control requests only; no user message");
  });

  test("a profile without a saved login maps to login_required without reading usage", async () => {
    captureLogs();
    const account = claudeCliAccount("cli-logged-out", "logged-out");
    writeClaudeCredentials(account.home, "old", Date.now() - 1000);
    const coordinator = coordinatorFor(account);
    await assert.rejects(coordinator.credential(), (error: unknown) => error instanceof CredentialUnavailable && error.state === "login_required");
    assert.equal((await coordinator.signIn()).state, "login_required");
    const sent = cliLog(account.home).filter((entry) => entry.event === "message").map((entry) => entry.subtype);
    assert.deepEqual(sent, ["initialize"]);
  });

  test("missing usage, rejected usage, non-subscription logins, oversized output and hangs fail without leaking", async () => {
    captureLogs();
    for (const mode of ["no-usage", "reject-usage", "api-key", "oversized", "hang"]) {
      const account = claudeCliAccount(`cli-${mode}`, mode, mode === "hang" ? 1 : 10);
      writeClaudeCredentials(account.home, "old", Date.now() - 1000);
      const started = Date.now();
      const outcome = await helperFor(account.helper!)!({ account, workDir: tempDir() });
      assert.equal(outcome.outcome, "failed", mode);
      assert.doesNotMatch(JSON.stringify(outcome), /SECRET/, mode);
      assert.ok(Date.now() - started < 8000, mode);
    }
  });

  test("CLI callback requests are declined instead of hanging", async () => {
    const account = claudeCliAccount("cli-callback", "callback");
    writeClaudeCredentials(account.home, "old", Date.now() + 3600_000);
    const probe = await probeClaudeCli({ account, workDir: tempDir() }, { command: process.execPath, args: [join(FIXTURES, "fake-claude-cli.ts"), "callback"] });
    assert.equal(probe.outcome, "completed");
  });

  test("concurrent probes of one profile share a single CLI process", async () => {
    const account = claudeCliAccount("cli-shared", "slow");
    writeClaudeCredentials(account.home, "old", Date.now() - 1000);
    const options = { command: process.execPath, args: [join(FIXTURES, "fake-claude-cli.ts"), "slow"] };
    const results = await Promise.all(Array.from({ length: 5 }, () => probeClaudeCli({ account, workDir: tempDir() }, options)));
    assert.ok(results.every((result) => result.outcome === "completed"));
    assert.equal(cliLog(account.home).filter((entry) => entry.event === "start").length, 1);
  });

  test("an early unchanged result never defers renewal past the credential's expiry", async () => {
    captureLogs();
    let clock = Date.now();
    let runs = 0;
    const account = codexAccount("early-unchanged", "unused");
    writeCodexAuth(account.home, fakeJwt(Math.floor(clock / 1000) + 10, "due"));
    const coordinator = coordinatorFor(account, async () => (runs++, { outcome: "completed" }), () => clock);
    assert.ok((await coordinator.credential()).accessToken, "due credential stays usable");
    assert.equal(runs, 1);
    clock += 5_000;
    await coordinator.credential();
    assert.equal(runs, 1, "backs off while the credential is still valid");
    clock += 6_000;
    await assert.rejects(coordinator.credential());
    assert.equal(runs, 2, "an expired credential gets a renewal attempt despite the 30s backoff");
  });
});

describe("sign-in state", () => {
  test("an expired access token with a refresh token and helper is idle, not signed out", async () => {
    const account = claudeCliAccount("state-idle", "renew");
    writeClaudeCredentials(account.home, "old", Date.now() - 1000);
    const coordinator = coordinatorFor(account);
    assert.equal((await coordinator.signIn()).state, "idle");
    assert.ok(!existsSync(join(account.home, "cli-log.jsonl")), "classification itself never runs the CLI");
    captureLogs();
    await coordinator.credential();
    assert.equal((await coordinator.signIn()).state, "ready");
  });

  test("expiry without a refresh token or a helper requires sign-in; missing credentials are signed out", async () => {
    const noRefresh = claudeCliAccount("state-no-refresh", "renew");
    writeClaudeWithoutRefresh(noRefresh.home, "old", Date.now() - 1000);
    assert.equal((await coordinatorFor(noRefresh).signIn()).state, "login_required");
    const noHelper: AccountConfig = { id: "state-no-helper", provider: "claude", home: tempDir(), helper: { kind: "none" } };
    writeClaudeCredentials(noHelper.home, "old", Date.now() - 1000);
    assert.equal((await coordinatorFor(noHelper).signIn()).state, "login_required");
    const fresh = claudeCliAccount("state-ready", "renew");
    writeClaudeCredentials(fresh.home, "current", Date.now() + 3600_000);
    assert.equal((await coordinatorFor(fresh).signIn()).state, "ready");
    const codex = codexAccount("state-signed-out", "renew");
    assert.equal((await coordinatorFor(codex).signIn()).state, "signed_out");
  });

  test("a failed renewal applies only to the credential it was attempted with", async () => {
    captureLogs();
    const account = claudeCliAccount("state-failed", "no-usage");
    writeClaudeCredentials(account.home, "old", Date.now() - 1000);
    const coordinator = coordinatorFor(account);
    await assert.rejects(coordinator.credential());
    const failed = await coordinator.signIn();
    assert.equal(failed.state, "renewal_failed");
    assert.match(failed.detail ?? "", /no subscription usage/);
    writeClaudeCredentials(account.home, "signed-in-again", Date.now() + 3600_000);
    assert.equal((await coordinator.signIn()).state, "ready");
  });

  test("an upstream rejection of the current credential requires sign-in until it changes", async () => {
    captureLogs();
    const account = claudeCliAccount("state-rejected", "renew");
    writeClaudeCredentials(account.home, "rejected", Date.now() + 3600_000);
    let clock = Date.now();
    let runs = 0;
    const coordinator = coordinatorFor(account, async () => {
      runs++;
      writeClaudeCredentials(account.home, `renewed-${runs}`, clock + 3600_000);
      return { outcome: "completed" };
    }, () => clock);
    const rejected = await coordinator.credential();
    coordinator.markRejected("synthetic rejection", rejected);
    assert.equal((await coordinator.signIn()).state, "login_required");
    assert.equal(await coordinator.recoverFromUnauthorized(rejected), undefined, "markRejected backs off immediate re-renewal of the same rejected revision");
    assert.equal(runs, 0);
    writeClaudeCredentials(account.home, "replacement", clock + 3600_000);
    assert.equal((await coordinator.signIn()).state, "ready");
    const replacement = await coordinator.credential();
    const recovered = await coordinator.recoverFromUnauthorized(replacement);
    assert.ok(recovered && recovered.revision !== replacement.revision, "a newly replaced credential is not suppressed by the earlier revision's backoff");
    assert.equal(runs, 1);
  });
});

test("a provider turned off while renewal prepares stops the helper at its spawn, with no attempt recorded", async () => {
  const account: AccountConfig = { id: "agy", provider: "claude", home: tempDir() };
  writeClaudeCredentials(account.home, "expired", Date.now() - 1000);
  let enabled = true, spawned = false;
  // As a command helper does: time passes between the coordinator's own check and the spawn.
  const helper: RenewalHelper = async (context) => {
    enabled = false;
    context.beforeSpawn?.();
    spawned = true;
    return { outcome: "completed" };
  };
  const coordinator = new CredentialCoordinator({ account, read: credentialReaderFor(account.provider, account.home), helper, helperContext: { workDir: tempDir("aar-cwd-") }, enabled: () => enabled });
  await assert.rejects(coordinator.credential(), ProviderTurnedOff);
  const { helperRuns, retryAfter, state } = coordinator.status();
  assert.deepEqual([spawned, helperRuns, retryAfter, state === "renewing"], [false, 0, undefined, false]);
});
