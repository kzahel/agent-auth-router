import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { PoolEvidence, eligibility, rankCandidates, selectionEvidence, selectionReason, withCeiling, QUOTA_FRESH_MS } from "../src/pools.ts";
import { readAccountQuotas, codexPlanCapacityUnits, remainingCapacityUnits } from "../src/quotas.ts";
import { FIXTURES, tempDir } from "./support.ts";

test("Codex admission uses explicit ordinary-usage permission, not display percentage", async () => {
  for (const mode of ["allowed-at-limit", "denied-with-headroom"]) {
    const account = { id: "fixture", provider: "codex" as const, home: tempDir() };
    const evidence = new PoolEvidence(async () => [{ id: "model", name: "Model" }],
      () => readAccountQuotas(account, tempDir(), {
        codexCommand: process.execPath,
        codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), mode]
      }));
    const observation = await evidence.refresh(account.id);
    assert.equal(observation.quota?.status, "ok");
    assert.equal(eligibility("codex", true, "model", observation, true),
      mode === "allowed-at-limit" ? "eligible" : "exhausted");
    if (mode === "allowed-at-limit") {
      assert.equal(eligibility("codex", true, "model", withCeiling(observation, { weeklyPercent: 90 }), true), "exhausted",
        "provider permission cannot bypass the owner's usage ceiling");
      const now = Date.now();
      const stale = { ...observation, quota: { ...observation.quota!, ordinaryUsageObservedAt: new Date(now - QUOTA_FRESH_MS).toISOString() } };
      assert.equal(eligibility("codex", true, "model", stale, true, now), "quota-stale");
      evidence.observe(account.id, "codex", { "x-codex-primary-used-percent": "100" }, now + 1000);
      assert.equal(evidence.get(account.id).quota?.ordinaryUsageObservedAt, observation.quota?.ordinaryUsageObservedAt);
      assert.equal(evidence.get(account.id).quota?.planCapacityUnits, 1);
      evidence.reject(account.id, 429);
      assert.equal(eligibility("codex", true, "model", evidence.get(account.id), true), "cooldown");
    }
  }
});

test("capacity uses included allowance and preserves unknown amounts", () => {
  assert.deepEqual(["plus", "prolite", "pro", "promax", "business"].map(codexPlanCapacityUnits), [0.05, 0.5, 1, undefined, undefined]);
  const w = { bucket: "codex:primary", windowMinutes: 10080, usedPercent: 50, remainingPercent: 50, resetsAt: null };
  const q = { accountId: "a", provider: "codex" as const, observedAt: new Date().toISOString(), status: "ok" as const, windows: [w], planCapacityUnits: 0.5 };
  assert.equal(remainingCapacityUnits(q, w), 0.25);
  const { planCapacityUnits: _capacity, ...unknownPlan } = q;
  assert.equal(remainingCapacityUnits(unknownPlan, w), null);
  assert.equal(remainingCapacityUnits({ ...q, ordinaryUsageAllowed: true }, { ...w, remainingPercent: 0 }), null);
});

test("Codex credits admit an exhausted account only with the session's consent and the owner's leave", async () => {
  const read = async (mode: string) => {
    const account = { id: "fixture", provider: "codex" as const, home: tempDir() };
    const evidence = new PoolEvidence(async () => [{ id: "model", name: "Model" }],
      () => readAccountQuotas(account, tempDir(), { codexCommand: process.execPath, codexArgs: [join(FIXTURES, "fake-codex-quotas.ts"), mode] }));
    return { evidence, observation: await evidence.refresh(account.id) };
  };
  const { evidence, observation } = await read("credits");
  assert.deepEqual(observation.quota?.credits, { hasCredits: true, unlimited: false, balance: "58833.2743975000", spendControlReached: false });
  const now = Date.now();
  assert.equal(eligibility("codex", true, "model", observation, true, now), "credits-required");
  assert.equal(eligibility("codex", true, "model", observation, false, now), "credits-required", "Manual cannot spend credits without consent either");
  assert.equal(eligibility("codex", true, "model", observation, true, now, { allow: true }), "eligible");
  assert.equal(eligibility("codex", true, "model", observation, true, now, { allow: true, ownerBlocked: true }), "credits-blocked");
  assert.equal(eligibility("codex", true, "model", withCeiling(observation, { weeklyPercent: 90 }), true, now, { allow: true }), "exhausted",
    "credits cannot bypass the owner's usage ceiling");
  const stale = { ...observation, quota: { ...observation.quota!, ordinaryUsageObservedAt: new Date(now - QUOTA_FRESH_MS).toISOString() } };
  assert.equal(eligibility("codex", true, "model", stale, true, now, { allow: true }), "quota-stale", "spending credits needs a current read");
  evidence.observe("fixture", "codex", { "x-codex-primary-used-percent": "100" }, now + 1000);
  assert.equal(evidence.get("fixture").quota?.ordinaryUsageObservedAt, observation.quota?.ordinaryUsageObservedAt,
    "passive headers keep the credit read's time, so they cannot extend it");
  assert.equal(evidence.get("fixture").quota?.credits?.balance, "58833.2743975000");
  const aged = new PoolEvidence(async () => [{ id: "model", name: "Model" }], async () => ({ ...stale.quota, observedAt: new Date().toISOString() }));
  await aged.refresh("fixture");
  assert.equal(aged.needsRefresh("codex", "model", "fixture", Date.now(), { allow: true }), true, "admission rereads stale credits for a consenting session");
  assert.equal(aged.needsRefresh("codex", "model", "fixture"), true, "an expired refusal is reread too, so recovered usage is noticed");
  const reported = { ...observation.quota!.windows[0]! };
  evidence.observe("fixture", "codex", { "x-codex-primary-used-percent": "100" }, Date.now());
  assert.equal(evidence.get("fixture").quota?.windows.find(w => w.bucket === "codex:primary")?.windowMinutes, reported.windowMinutes,
    "a header without the window length keeps the probed one, so the weekly ceiling still applies");
  const modelLimit = { ...observation, quota: { ...observation.quota!, windows: [...observation.quota!.windows,
    { bucket: "codex_model:primary", windowMinutes: 300, usedPercent: 100, remainingPercent: 0, resetsAt: null }] } };
  assert.equal(eligibility("codex", true, "model", modelLimit, false, now, { allow: true }), "exhausted",
    "credits stand in for the general allowance only, never another exhausted window");
  assert.equal(eligibility("codex", true, "model", modelLimit, false, now), "exhausted", "and no consent is asked for");

  const permitted = new PoolEvidence(async () => [{ id: "model", name: "Model" }], async () => ({ ...observation.quota!, ordinaryUsageAllowed: true, observedAt: new Date().toISOString(), ordinaryUsageObservedAt: new Date().toISOString() }));
  await permitted.refresh("fixture");
  assert.equal(permitted.needsRefresh("codex", "model", "fixture"), false);
  permitted.observe("fixture", "codex", { "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "10080" }, Date.now() + 10);
  assert.equal(permitted.needsRefresh("codex", "model", "fixture", Date.now() + 20), true,
    "a header showing the allowance used up after a permitted read calls for a new read");
  assert.equal(eligibility("codex", true, "model", permitted.get("fixture"), true, Date.now() + 20), "quota-stale",
    "and admits nothing on that permission until the new read, even during refresh backoff");
  const failedRead = { ...observation, error: "Quota refresh unavailable: app-server quota read failed" };
  assert.equal(eligibility("codex", true, "model", failedRead, true, now), "quota-unknown", "consent is not asked for when it would not admit");

  const stopped = await read("credits-spend-control");
  assert.equal(stopped.observation.quota?.credits?.spendControlReached, true);
  assert.equal(eligibility("codex", true, "model", stopped.observation, true, Date.now(), { allow: true }), "exhausted");

  const plan = selectionEvidence("codex", { ...observation, quota: { ...observation.quota!, ordinaryUsageAllowed: true, windows: [{ bucket: "codex:primary", windowMinutes: 10080, usedPercent: 99, remainingPercent: 1, resetsAt: null }] } }, "model", 0, now);
  const paid = selectionEvidence("codex", observation, "model", 0, now);
  assert.equal(paid.creditsRequired, true);
  assert.deepEqual(rankCandidates("most-remaining", [{ accountId: "paid", evidence: paid }, { accountId: "plan", evidence: plan }]).map(c => c.accountId), ["plan", "paid"],
    "an account with included usage left outranks one that would spend credits");
  assert.match(selectionReason("weekly-pace", paid), /spends Codex credits \(balance 58833\.2743975000\)/);
});
