import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Account, LimitReset, UseLimitResetResult } from "../protocol/types.ts";
import { account, fakeApp, overview } from "../test/fake-app.tsx";
import { ResetsTab } from "./ResetsTab.tsx";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const after = (ms: number) => new Date(Date.now() + ms).toISOString();
const resets = (rows: [string, string | null][], error?: string) => ({ observedAt: after(0), available: error ? null : rows.length,
  resets: rows.map(([label, expiresAt]) => ({ label, available: 1, total: 1, expiresAt, usableNow: true })), ...(error ? { error } : {}) });
const grant = (change: Partial<LimitReset> = {}): LimitReset => ({
  id: "grant-1", label: "Full reset", available: 1, total: 1, expiresAt: after(2 * DAY), usableNow: true, ...change,
});
const withResets = (grants: LimitReset[], change: Partial<Account> = {}) => account("work", {
  nickname: "Work",
  quota: { observedAt: after(0), limitResets: { observedAt: after(0), available: grants.length, resets: grants } },
  ...change,
});
const renderResets = (app: Awaited<ReturnType<typeof fakeApp>>, onOpenSettings = vi.fn()) =>
  app.render(<ResetsTab visible onOpenAccount={() => {}} onOpenSettings={onOpenSettings} />);
const useReset = () => screen.getByRole("button", { name: "Use reset" });
const confirmReset = () => within(screen.getByRole("dialog")).getByRole("button", { name: "Use reset" });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe("ResetsTab", () => {
  it("groups resets by how soon they expire, colors them, and opens an account", async () => {
    const app = await fakeApp({ overview: () => overview({ limitResetsEnabled: true, accounts: [
      account("work", { nickname: "Work", provider: "claude", quota: { observedAt: after(0), limitResets: resets([["Fable reset", after(10 * DAY)], ["Full reset", after(5.5 * HOUR)]]) } }),
      account("codex", { quota: { observedAt: after(0), limitResets: resets([["Full reset", after(3 * DAY + HOUR)], ["Spare", after(70 * DAY)]]) } }),
      account("broken", { provider: "claude", quota: { observedAt: after(0), limitResets: resets([], "limit-reset read denied") } }),
    ] }) });
    await app.router.reload();
    const onOpenAccount = vi.fn();
    app.render(<ResetsTab visible onOpenAccount={onOpenAccount} onOpenSettings={() => {}} />);
    expect(screen.getAllByRole("heading").map(h => h.textContent)).toEqual(["Under a day 1", "Under a week 1", "Under two weeks 1", "Later 1", "Not known"]);
    const rows = screen.getAllByRole("listitem");
    expect(rows.map(r => r.getAttribute("data-urgency"))).toEqual(["day", "week", "fortnight", "later"]);
    expect(within(rows[0]!).getByText("in 5 hours").getAttribute("data-urgency")).toBe("day");
    expect(within(rows[1]!).getByText("in 3 days")).toBeTruthy();
    expect(within(rows[3]!).getByText("in 2 months")).toBeTruthy();
    await userEvent.click(within(rows[0]!).getByRole("button", { name: "Work · claude" }));
    expect(onOpenAccount).toHaveBeenLastCalledWith("work");
    expect(screen.getByText(": limit-reset read denied")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "broken" }));
    expect(onOpenAccount).toHaveBeenLastCalledWith("broken");
  });

  it("points to Settings when no resets have been read", async () => {
    const app = await fakeApp({ overview: () => overview({ accounts: [account("work")] }) });
    await app.router.reload();
    const onOpenSettings = vi.fn();
    app.render(<ResetsTab visible onOpenAccount={() => {}} onOpenSettings={onOpenSettings} />);
    expect(screen.getByText(/No limit resets have been read/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onOpenSettings).toHaveBeenCalled();
  });

  it("confirms which Codex credit to spend, locks its account while pending, and reloads the remaining grants", async () => {
    const first = grant();
    let grants = [first, grant({ id: "grant-2", label: "Spare" })];
    const usage = (percent: number, bucket: string, windowMinutes: number) => ({
      bucket, windowMinutes, usedPercent: percent, remainingPercent: 100 - percent, resetsAt: null, scope: "all",
    });
    let complete!: (result: UseLimitResetResult) => void;
    const reply = new Promise<UseLimitResetResult>(resolve => { complete = resolve; });
    const app = await fakeApp({
      overview: () => overview({
        limitResetsEnabled: true,
        accounts: [withResets(grants, { windows: [usage(12, "codex:primary", 300), usage(42, "codex:secondary", 10080)] })],
      }),
      "accounts/use-limit-reset": () => reply,
    });
    await app.router.reload();
    renderResets(app);
    const overviewCalls = app.called("overview").length;

    await userEvent.click(within(screen.getAllByRole("listitem")[0]!).getByRole("button", { name: "Use reset" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Full reset");
    expect(dialog.textContent).toContain("Work (Codex)");
    expect(dialog.textContent).toContain(new Date(first.expiresAt!).toLocaleString());
    expect(dialog.textContent).toContain("42% used (7d)");
    expect(dialog.textContent).toMatch(/saving the credit.*closer to a limit/);
    expect(dialog.textContent).toContain("consumes one credit immediately and cannot be undone");
    expect(app.called("accounts/use-limit-reset")).toHaveLength(0);

    await userEvent.click(confirmReset());
    expect(app.called("accounts/use-limit-reset").map(call => call.body)).toEqual([
      { id: "work", resetId: "grant-1", idempotencyKey: expect.stringMatching(uuid) },
    ]);
    for (const button of screen.getAllByRole("button", { name: "Using reset…" })) {
      expect(button).toHaveProperty("disabled", true);
      expect(button.getAttribute("aria-busy")).toBe("true");
    }
    expect(screen.getAllByRole("button", { name: "Using reset…" })).toHaveLength(2);

    grants = [grants[1]!];
    await act(async () => complete({ accountId: "work", provider: "codex", outcome: "reset", message: "Usage reset.", quotaRefreshed: true }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Success.*Usage reset\./));
    await waitFor(() => expect(screen.queryByText("Full reset")).toBeNull());
    expect(useReset()).toHaveProperty("disabled", false);
    expect(app.called("overview")).toHaveLength(overviewCalls + 1);
  });

  it("does not send a request when confirmation is cancelled", async () => {
    const app = await fakeApp({
      overview: () => overview({ limitResetsEnabled: true, accounts: [withResets([grant({ expiresAt: null })])] }),
    });
    await app.router.reload();
    renderResets(app);
    await userEvent.click(useReset());
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(/no expiry reported.*Usage is unknown/);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(app.called("accounts/use-limit-reset")).toHaveLength(0);
    expect(useReset()).toHaveProperty("disabled", false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("explains Claude opt-in on the row and allows confirmation once enabled", async () => {
    let optIn = false;
    const app = await fakeApp({
      overview: () => overview({
        limitResetsEnabled: true, claudeLimitResetRedeem: optIn, accounts: [withResets([grant()], { provider: "claude" })],
      }),
    });
    await app.router.reload();
    const onOpenSettings = vi.fn();
    renderResets(app, onOpenSettings);
    expect(useReset()).toHaveProperty("disabled", true);
    await userEvent.click(useReset());
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Enable in Settings" }));
    expect(onOpenSettings).toHaveBeenCalledOnce();

    optIn = true;
    await act(() => app.router.reload());
    expect(useReset()).toHaveProperty("disabled", false);
    expect(screen.queryByRole("button", { name: "Enable in Settings" })).toBeNull();
    await userEvent.click(useReset());
    expect(screen.getByRole("dialog").textContent).toContain("Work (Claude)");
  });

  it("requires a Claude grant ID but lets Codex choose a credit", async () => {
    const claudeGrants = [
      grant({ label: "Missing ID", id: undefined }),
      grant({ label: "Null ID", id: null }),
      grant({ label: "Empty ID", id: "" }),
      grant({ label: "Blank ID", id: " " }),
    ];
    const app = await fakeApp({
      overview: () => overview({
        limitResetsEnabled: true,
        claudeLimitResetRedeem: true,
        accounts: [
          withResets(claudeGrants, { id: "claude", provider: "claude" }),
          withResets([grant({ label: "Codex credit", id: undefined })], { id: "codex" }),
        ],
      }),
      "accounts/use-limit-reset": () => ({
        accountId: "codex", provider: "codex", outcome: "reset", message: "Codex usage reset.", quotaRefreshed: true,
      } satisfies UseLimitResetResult),
    });
    await app.router.reload();
    renderResets(app);
    const row = (label: string) => within(screen.getByText(label).closest("li")!);
    for (const { label } of claudeGrants) {
      const claudeRow = row(label!);
      const button = claudeRow.getByRole("button", { name: "Use reset" });
      expect(button).toHaveProperty("disabled", true);
      expect(claudeRow.getByText("Refresh usage before using this reset")).toBeTruthy();
      await userEvent.click(button);
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(app.called("accounts/use-limit-reset")).toHaveLength(0);

    await userEvent.click(row("Codex credit").getByRole("button", { name: "Use reset" }));
    await userEvent.click(confirmReset());
    expect(app.called("accounts/use-limit-reset").map(call => call.body)).toEqual([
      { id: "codex", idempotencyKey: expect.stringMatching(uuid) },
    ]);
  });

  it("disables controls for disabled accounts and unusable or expired grants, and omits controls for retired and unsupported accounts", async () => {
    const app = await fakeApp({ overview: () => overview({ limitResetsEnabled: true, accounts: [
      withResets([grant({ usableNow: false }), grant({ id: "expired", expiresAt: after(-DAY) })]),
      withResets([grant()], { id: "disabled", enabled: false }),
      withResets([grant()], { id: "retired", retired: true }),
      withResets([grant()], { id: "other", provider: "antigravity" }),
    ] }) });
    await app.router.reload();
    renderResets(app);
    const buttons = screen.getAllByRole("button", { name: "Use reset" });
    expect(buttons.map(button => button.title)).toEqual(["This reset has expired", "Not usable right now", "Enable this account first"]);
    for (const button of buttons) {
      expect(button).toHaveProperty("disabled", true);
      await userEvent.click(button);
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(app.called("accounts/use-limit-reset")).toHaveLength(0);
  });

  it.each([
    ["nothing_to_reset", "Warning", "Nothing needed a reset."],
    ["no_credit", "Warning", "No credit remained."],
    ["not_usable", "Warning", "The grant could not be used."],
    ["unconfirmed", "Warning", "The provider did not confirm the reset."],
    ["already_redeemed", "Success", "This credit was already redeemed."],
    ["error", "Error", "The provider refused the request."],
  ] as const)("reports %s accessibly and reloads the overview", async (outcome, kind, message) => {
    const app = await fakeApp({
      overview: () => overview({ limitResetsEnabled: true, accounts: [withResets([grant({ id: null })])] }),
      "accounts/use-limit-reset": () => {
        if (outcome === "error") throw new Error(message);
        return { accountId: "work", provider: "codex", outcome, message, quotaRefreshed: false } satisfies UseLimitResetResult;
      },
    });
    await app.router.reload();
    const overviewCalls = app.called("overview").length;
    renderResets(app);
    await userEvent.click(useReset());
    await userEvent.click(confirmReset());

    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(`${kind} · Work (Codex) · ${message}`));
    expect(app.called("accounts/use-limit-reset").map(call => call.body)).toEqual([
      { id: "work", idempotencyKey: expect.stringMatching(uuid) },
    ]);
    expect(app.called("overview")).toHaveLength(overviewCalls + 1);
    expect(useReset()).toHaveProperty("disabled", false);
  });

  it.each(["a rejected request", "an unconfirmed result"])("reuses the grant's UUID after %s and clears it after success", async (uncertainOutcome) => {
    let submitted = 0;
    const app = await fakeApp({
      overview: () => overview({ limitResetsEnabled: true, accounts: [
        withResets([grant(), grant({ id: "grant-2", label: "Spare" })]),
      ] }),
      "accounts/use-limit-reset": ({ resetId }) => {
        if (resetId === "grant-1" && submitted++ === 0) {
          if (uncertainOutcome === "a rejected request") throw new Error("Request failed after submission.");
          return { accountId: "work", provider: "codex", outcome: "unconfirmed", message: "Reset unconfirmed.", quotaRefreshed: false } satisfies UseLimitResetResult;
        }
        return { accountId: "work", provider: "codex", outcome: "reset", message: "Reset used.", quotaRefreshed: false } satisfies UseLimitResetResult;
      },
    });
    await app.router.reload();
    renderResets(app);
    const grantButton = (label: string) =>
      within(screen.getByText(label).closest("li")!).getByRole("button", { name: "Use reset" });
    for (const label of ["Full reset", "Spare", "Full reset", "Full reset"]) {
      await userEvent.click(grantButton(label));
      await userEvent.click(confirmReset());
      await waitFor(() => expect(grantButton(label)).toHaveProperty("disabled", false));
    }

    const bodies = app.called("accounts/use-limit-reset").map(call => call.body);
    expect(bodies.map(body => body.resetId)).toEqual(["grant-1", "grant-2", "grant-1", "grant-1"]);
    const keys = bodies.map(body => body.idempotencyKey);
    expect(keys).toEqual(Array.from({ length: 4 }, () => expect.stringMatching(uuid)));
    expect(keys[2]).toBe(keys[0]);
    expect(new Set(keys).size).toBe(3);
  });

  it("uses fresh UUIDs on explicit repeat attempts where randomUUID is unavailable", async () => {
    const app = await fakeApp({
      overview: () => overview({ limitResetsEnabled: true, accounts: [withResets([grant()])] }),
      "accounts/use-limit-reset": () => ({
        accountId: "work", provider: "codex", outcome: "nothing_to_reset", message: "No change.", quotaRefreshed: true,
      } satisfies UseLimitResetResult),
    });
    await app.router.reload();
    renderResets(app);
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await userEvent.click(useReset());
        await userEvent.click(confirmReset());
        await waitFor(() => expect(useReset()).toHaveProperty("disabled", false));
      }
      const keys = app.called("accounts/use-limit-reset").map(call => call.body.idempotencyKey);
      expect(keys).toEqual([expect.stringMatching(uuid), expect.stringMatching(uuid)]);
      expect(new Set(keys).size).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows no redemption or opt-in controls to a browser viewer even with grant data", async () => {
    const app = await fakeApp({
      overview: () => overview({
        limitResetsEnabled: true,
        accounts: [withResets([grant()]), withResets([grant()], { id: "claude", provider: "claude" })],
      }),
    }, { access: "viewer" });
    await app.router.reload();
    renderResets(app);
    expect(screen.getAllByText("Full reset")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Use reset" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Enable in Settings" })).toBeNull();
    expect(app.called("accounts/use-limit-reset")).toHaveLength(0);
  });

  it.each([false, undefined])("keeps grant details visible without offering redemption when the overview flag is %s", async (limitResetsEnabled) => {
    const app = await fakeApp({
      overview: () => overview({ limitResetsEnabled, accounts: [withResets([grant()])] }),
    });
    await app.router.reload();
    renderResets(app);
    expect(screen.getByText("Full reset")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use reset" })).toBeNull();
  });
});
