import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { CacheHealthProvider, CacheHealthWindow, UseLimitResetResult } from "../protocol/types.ts";
import { account, fakeApp, overview } from "../test/fake-app.tsx";
import { App } from "./App.tsx";
import styles from "./app.module.css";

const snapshots = {
  live: () => ({ at: Date.now(), scopes: {} }),
  requests: () => ({ requests: [] }),
  activity: () => ({ accounts: {} }),
};
const resetGrant = { id: "credit", label: "Full reset", available: 1, total: 1, expiresAt: null, usableNow: true };
const observedAt = "2026-12-10T22:00:00.000Z";

describe("dashboard access", () => {
  it("shows the login command when the whole dashboard requires sign-in", async () => {
    const app = await fakeApp();
    const callsBeforeRender = app.calls.length;
    app.render(<App signedOut="This browser is not signed in." loginCommand="aar --state '/server/state' dashboard url" />);
    expect(screen.getByRole("heading", { name: "Sign in to the dashboard" })).toBeTruthy();
    expect(screen.getByText("aar --state '/server/state' dashboard url")).toBeTruthy();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(app.calls).toHaveLength(callsBeforeRender);
  });

  it("lets viewers use the dashboard and gates every management tab without mounting its controls", async () => {
    const work = account("work", { provider: "claude", quota: {
      observedAt, limitResets: { observedAt, available: 1, resets: [resetGrant] },
    } });
    const app = await fakeApp({ overview: () => overview({
      accounts: [work], limitResetsEnabled: true, claudeLimitResetRedeem: true,
    }) }, { access: "viewer", snapshots });
    await app.router.reload();
    app.render(<App loginCommand="aar --state '/server/state' dashboard url" />);
    expect(screen.getByText(/View only/)).toBeTruthy();
    expect(screen.getByRole("combobox")).toBeTruthy();
    for (const name of ["Accounts", "Resets", "Pools", "Connections", "Settings"]) {
      await userEvent.click(screen.getByRole("tab", { name }));
      const panel = within(screen.getByRole("tabpanel"));
      expect(panel.getByRole("heading", { name: "Sign in to manage the router" })).toBeTruthy();
      expect(panel.getByText("aar --state '/server/state' dashboard url")).toBeTruthy();
      expect(panel.getAllByRole("button")).toEqual([panel.getByRole("button", { name: "Copy command" })]);
    }
    expect(screen.queryByText("Use reset")).toBeNull();
    expect(screen.queryByText("Allow using Claude limit resets")).toBeNull();
    expect(app.calls.every(c => ["overview", "sessions/recent", "history/cost"].includes(c.operation))).toBe(true);
    await userEvent.click(screen.getByRole("tab", { name: "Dashboard" }));
    expect(screen.getByRole("combobox")).toBeTruthy();
  });

  for (const desktop of [false, true]) {
    it(`${desktop ? "Tauri" : "signed-in web"} owners can open management tabs`, async () => {
      const app = await fakeApp({}, { ...(desktop ? { native: {} } : {}), snapshots });
      await app.router.reload();
      app.render(<App />);
      expect(screen.queryByText(/View only/)).toBeNull();
      await userEvent.click(screen.getByRole("tab", { name: "Accounts" }));
      await userEvent.click(screen.getByText("Add account", { selector: "summary" }));
      expect(screen.getByRole("button", { name: "Add account" })).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "Sign in to manage the router" })).toBeNull();
    });
  }
});

describe("crash banner", () => {
  const crash = (id: string, at: string) => ({ id, at, kind: "exception" as const, code: "ERR_STREAM_UNABLE_TO_PIPE",
    message: "Error [ERR_STREAM_UNABLE_TO_PIPE]: Cannot pipe to a closed or destroyed stream", frame: "at done (~/aar/src/server.ts:266:9)" });

  it("shows the latest unacknowledged crash until the owner dismisses it", async () => {
    let crashes = [crash("a", "2026-10-25T15:10:00.000Z"), crash("b", "2026-10-25T15:18:24.000Z")];
    const app = await fakeApp({ overview: () => overview({ crashes }), "crashes/acknowledge": () => { crashes = []; return { acknowledged: true }; } }, { snapshots });
    await app.router.reload();
    app.render(<App />);
    const banner = screen.getByText(/The router crashed/).closest("#crash")!;
    expect(banner.textContent).toMatch(/The router crashed at .*\(and 1 earlier time\)/);
    expect(banner.textContent).toContain("Cannot pipe to a closed or destroyed stream · at done (~/aar/src/server.ts:266:9)");
    expect(banner.textContent).toContain("aar logs --crashes");
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(app.called("crashes/acknowledge").map(c => c.body)).toEqual([{ id: "b" }]);
    expect(screen.queryByText(/The router crashed/)).toBeNull();
  });

  it("shows crashes to viewers without a dismiss control", async () => {
    const app = await fakeApp({ overview: () => overview({ crashes: [crash("a", "2026-10-25T15:18:24.000Z")] }) }, { access: "viewer", snapshots });
    await app.router.reload();
    app.render(<App />);
    expect(screen.getByText(/The router crashed/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });

  it("shows nothing without crashes", async () => {
    const app = await fakeApp({}, { snapshots });
    await app.router.reload();
    app.render(<App />);
    expect(screen.queryByText(/The router crashed/)).toBeNull();
  });
});

describe("prompt cache health banner", () => {
  const healthy: CacheHealthWindow = {
    status: "ok", warmStatus: "ok", usageTapStatus: "ok", reasons: [],
    warmTurns: 30, warmPromptTokens: 600_000, warmCacheReadTokens: 594_000, warmHitRate: 0.99,
    invalidationCount: 0, invalidationRate: 0, accountSwitches: 0,
    completedInference: 31, zeroTokenCompleted: 0, zeroTokenRate: 0,
  };
  const degraded: CacheHealthWindow = {
    ...healthy, status: "warning", warmStatus: "warning", reasons: ["low-hit-rate", "invalidations"],
    warmCacheReadTokens: 540_000, warmHitRate: 0.90, invalidationCount: 3, invalidationRate: 0.10,
  };
  const blind: CacheHealthWindow = {
    ...healthy, status: "error", warmStatus: "insufficient_data", usageTapStatus: "error", reasons: ["usage-tap-blind"],
    warmTurns: 0, warmPromptTokens: 0, warmCacheReadTokens: 0, warmHitRate: null, invalidationRate: null,
    completedInference: 40, zeroTokenCompleted: 24, zeroTokenRate: 0.60,
  };
  const insufficient: CacheHealthWindow = {
    ...healthy, status: "insufficient_data", warmStatus: "insufficient_data", usageTapStatus: "insufficient_data", reasons: [],
    warmTurns: 0, warmPromptTokens: 0, warmCacheReadTokens: 0, warmHitRate: null, invalidationRate: null,
    completedInference: 0, zeroTokenCompleted: 0, zeroTokenRate: null,
  };
  const claude: CacheHealthProvider = {
    provider: "claude", status: "warning", activeWindow: "24h", reasons: degraded.reasons, windows: { "6h": insufficient, "24h": degraded },
  };

  async function renderWithHealth(providers: CacheHealthProvider[]) {
    const app = await fakeApp({ overview: () => overview({ cacheHealth: { providers } }) }, { snapshots });
    await app.router.reload();
    app.render(<App />);
  }

  it("is hidden when prompt cache health is ok or insufficient_data", async () => {
    await renderWithHealth([
      { ...claude, status: "ok", activeWindow: "6h", reasons: [], windows: { "6h": healthy, "24h": healthy } },
      { provider: "codex", status: "insufficient_data", activeWindow: null, reasons: [], windows: { "6h": insufficient, "24h": insufficient } },
    ]);
    expect(screen.queryByText(/Prompt cache health/)).toBeNull();
  });

  it("shows and clears new alerts while the dashboard stays open", async () => {
    vi.useFakeTimers();
    try {
      let providers: CacheHealthProvider[] = [];
      const app = await fakeApp({ overview: () => overview({ cacheHealth: { providers } }) }, { snapshots });
      await app.router.reload();
      const view = app.render(<App />);
      expect(screen.queryByText(/Prompt cache health/)).toBeNull();

      providers = [claude];
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(screen.getByText("Prompt cache health warning")).toBeTruthy();

      providers = [];
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(screen.queryByText(/Prompt cache health/)).toBeNull();
      view.unmount();
    } finally { vi.useRealTimers(); }
  });

  it("shows warning severity with role=status, the active window and the warm-cache metrics", async () => {
    await renderWithHealth([claude]);
    const banner = screen.getByText("Prompt cache health warning").closest('[role="status"]')!;
    expect(banner.classList.contains(styles.cacheHealthBanner!)).toBe(true);
    expect(banner.classList.contains(styles.cacheHealthError!)).toBe(false);
    expect(banner.textContent).toContain("claude (24h) · 90.0% warm hit rate · 10.0% mid-session drops");
    expect(within(banner as HTMLElement).getByText("aar doctor")).toBeTruthy();
  });

  it("uses error severity and shows the usage-tap count alongside another affected provider", async () => {
    await renderWithHealth([claude, { provider: "codex", status: "error", activeWindow: "6h", reasons: blind.reasons, windows: { "6h": blind, "24h": blind } }]);
    const banner = screen.getByText("Prompt cache health error").closest('[role="alert"]')!;
    expect(banner.classList.contains(styles.cacheHealthError!)).toBe(true);
    expect(banner.textContent).toContain("codex (6h) · 24 of 40 completed requests reported zero tokens");
    expect(banner.textContent).toContain("claude (24h)");
  });
});

describe("Fable quota display", () => {
  it("hides and restores the Fable meter even when a live snapshot includes it", async () => {
    const at = Date.now();
    const windows = [
      { bucket: "five_hour", windowMinutes: 300, usedPercent: 20, remainingPercent: 80, resetsAt: null, scope: "all" },
      { bucket: "seven_day", windowMinutes: 10080, usedPercent: 45, remainingPercent: 55, resetsAt: null, scope: "all" },
      { bucket: "seven_day_fable", windowMinutes: 10080, usedPercent: 100, remainingPercent: 0, resetsAt: null, scope: "fable" },
    ];
    let showFableQuota = true;
    const app = await fakeApp({
      overview: () => overview({ showFableQuota, accounts: [account("work", { provider: "claude", windows })] }),
      "settings/show-fable-quota": body => ({ enabled: showFableQuota = body.enabled === true }),
    }, { snapshots: { ...snapshots, live: () => ({ at, scopes: {}, quotaAt: { work: at }, quota: { work: windows } }) } });
    await app.router.reload();
    app.render(<App />);
    const navigate = (name: string) => userEvent.click(screen.getByRole("tab", { name }));
    const panel = () => within(screen.getByRole("tabpanel"));
    const setting = () => panel().getByRole<HTMLInputElement>("checkbox", { name: "Show Fable weekly quota" });
    expect(panel().getByRole("meter", { name: "7d Fable" }).getAttribute("aria-valuenow")).toBe("100");

    await navigate("Settings");
    expect(setting().checked).toBe(true);
    await userEvent.click(setting());
    await navigate("Dashboard");
    expect(panel().queryByRole("meter", { name: "7d Fable" })).toBeNull();
    expect(panel().getAllByRole("meter").map(m => m.getAttribute("aria-label"))).toEqual(["5h", "7d all"]);
    await navigate("Accounts");
    expect(panel().queryByRole("progressbar", { name: "7d Fable remaining" })).toBeNull();

    await navigate("Settings");
    expect(setting().checked).toBe(false);
    await userEvent.click(setting());
    await navigate("Accounts");
    expect(panel().getByRole("progressbar", { name: "7d Fable remaining" }).getAttribute("value")).toBe("0");
  });
});

describe("limit resets", () => {
  it("badges resets expiring within a week, and opens an account from the Resets tab", async () => {
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString(), later = new Date(Date.now() + 40 * 86_400_000).toISOString();
    const resets = (expiresAt: string, available = 1) => ({ observedAt: soon, available, resets: [{ label: "Full reset", available, total: available, expiresAt, usableNow: true }] });
    const app = await fakeApp({ overview: () => overview({ limitResetsEnabled: true, accounts: [
      account("work", { nickname: "Work", provider: "claude", quota: { observedAt: soon, limitResets: resets(soon, 2) } }),
      account("home", { quota: { observedAt: soon, limitResets: resets(later) } }),
    ] }) }, { snapshots });
    await app.router.reload();
    app.render(<App />);
    await userEvent.click(screen.getByRole("tab", { name: "Resets 2 limit resets expire within a week" }));
    await userEvent.click(within(screen.getByRole("tabpanel")).getByRole("button", { name: "Work · claude" }));
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Accounts");
    expect(document.activeElement?.id).toBe("account-work");
  });

  it("wires Claude opt-in and shares pending redemption, feedback and refreshed usage across tabs", async () => {
    let optIn = false, redeemed = false;
    let complete!: (result: UseLimitResetResult) => void;
    const result = new Promise<UseLimitResetResult>(resolve => { complete = resolve; });
    const app = await fakeApp({
      overview: () => overview({
        limitResetsEnabled: true, claudeLimitResetRedeem: optIn, showFableQuota: false,
        accounts: [account("work", {
          provider: "claude",
          windows: [
            { bucket: "five_hour", windowMinutes: 300, usedPercent: redeemed ? 0 : 93,
              remainingPercent: redeemed ? 100 : 7, resetsAt: null, scope: "all" },
            { bucket: "seven_day_fable", windowMinutes: 10080, usedPercent: 100, remainingPercent: 0, resetsAt: null, scope: "fable" },
          ],
          quota: { observedAt, limitResets: { observedAt, available: redeemed ? 0 : 1, resets: redeemed ? [] : [resetGrant] } },
        })],
      }),
      "settings/limit-resets": () => ({ enabled: true }),
      "settings/claude-limit-reset-redeem": ({ enabled }) => {
        if (typeof enabled === "boolean") optIn = enabled;
        return { enabled: optIn };
      },
      "accounts/use-limit-reset": () => result,
    }, { snapshots });
    await app.router.reload();
    app.render(<App />);
    const navigate = (name: string) => userEvent.click(screen.getByRole("tab", { name }));
    const panel = () => within(screen.getByRole("tabpanel"));

    await navigate("Accounts");
    expect(panel().getByRole("button", { name: "Use reset" })).toHaveProperty("disabled", true);
    await userEvent.click(panel().getByRole("button", { name: "Enable in Settings" }));
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Settings");
    await userEvent.click(panel().getByRole("checkbox", { name: "Allow using Claude limit resets" }));
    expect(app.router.view.overview?.claudeLimitResetRedeem).toBe(true);

    await navigate("Resets");
    await userEvent.click(panel().getByRole("button", { name: "Use reset" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(/93% used/)).toBeTruthy();
    expect(dialog.queryByText(/Fable/)).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "Use reset" }));
    await navigate("Accounts");
    expect(panel().getByRole("button", { name: "Using reset…" })).toHaveProperty("disabled", true);
    expect(app.called("accounts/use-limit-reset")).toHaveLength(1);

    await act(async () => {
      redeemed = true;
      complete({ accountId: "work", provider: "claude", outcome: "reset", message: "Claude usage reset.", quotaRefreshed: true });
    });
    expect(panel().getByRole("progressbar", { name: "five_hour remaining" })).toHaveProperty("value", 100);
    expect(panel().queryByRole("button", { name: "Use reset" })).toBeNull();
    expect(panel().getByText(/Claude usage reset\./).closest('[role="status"]')).toBeTruthy();
    await navigate("Resets");
    expect(panel().getByText("No unused limit resets.")).toBeTruthy();
    expect(panel().getByRole("status").textContent).toMatch(/Success.*Claude usage reset\./);
  });
});
