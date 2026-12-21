import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { UseLimitResetResult } from "../protocol/types.ts";
import { account, fakeApp, overview } from "../test/fake-app.tsx";
import { AccountCard } from "./AccountCard.tsx";

const props = { login: undefined, presentation: "external" as const, onEditNickname: () => {}, onRemove: async () => {} };
const observedAt = "2026-12-10T22:00:00.000Z";
const grantedQuota = {
  observedAt, limitResets: { observedAt, available: 1, resets: [
    { id: "credit", label: "Usage credit", available: 1, total: 1, expiresAt: null, usableNow: true },
  ] },
};

describe("AccountCard", () => {
  it("shows quota windows, with no bar value when the remaining share is unknown", async () => {
    const app = await fakeApp();
    app.render(<AccountCard {...props} account={account("work", { windows: [
      { bucket: "primary", windowMinutes: 300, usedPercent: 32, remainingPercent: 68, resetsAt: null, scope: "all" },
      { bucket: "secondary", windowMinutes: null, usedPercent: null, remainingPercent: null, resetsAt: null, scope: "all" },
    ] })} />);
    expect(screen.getByText("primary · 68% left")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "primary remaining" }).getAttribute("value")).toBe("68");
    expect(screen.getByRole("progressbar", { name: "secondary remaining" }).getAttribute("value")).toBeNull();
    expect(screen.getAllByText("Reset time unknown · scope: all", { selector: "small" })).toHaveLength(2);
  });

  it("lists the shortest quota window first", async () => {
    const app = await fakeApp();
    const window = (bucket: string, windowMinutes: number) => ({ bucket, windowMinutes, usedPercent: 10, remainingPercent: 90, resetsAt: null, scope: "gemini" });
    app.render(<AccountCard {...props} account={account("agy", { provider: "antigravity", windows: [
      window("3p-weekly", 10_080), window("gemini-weekly", 10_080), window("gemini-5h", 300),
    ] })} />);
    expect(screen.getAllByRole("progressbar").map(bar => bar.getAttribute("aria-label")))
      .toEqual(["gemini-5h remaining", "gemini-weekly remaining", "3p-weekly remaining"]);
  });

  it("shows limit resets with their expiry, an unknown read's reason, and nothing when not read", async () => {
    const app = await fakeApp({ overview: () => overview({ limitResetsEnabled: true }) });
    await app.router.reload();
    const expires = "2026-12-10T22:00:00.000Z";
    const { unmount } = app.render(<AccountCard {...props} account={account("work", { quota: { observedAt: expires, limitResets: { observedAt: expires, available: 3, resets: [
      { label: "Full reset", available: 1, total: 1, expiresAt: expires, usableNow: true },
      { label: "Fable reset", available: 2, total: 2, expiresAt: null, usableNow: false },
    ] } } })} />);
    expect(screen.getByText("Limit resets · 3 available")).toBeTruthy();
    expect(screen.getByText(`Full reset · expires ${new Date(expires).toLocaleString()}`)).toBeTruthy();
    expect(screen.getByText("Fable reset · 2 of 2 left · no expiry reported · not usable now")).toBeTruthy();
    unmount();
    const failed = app.render(<AccountCard {...props} account={account("work", { quota: { observedAt: expires, limitResets: { observedAt: expires, available: null, resets: [], error: "limit-reset read not offered by the provider" } } })} />);
    expect(screen.getByText("Limit resets unknown: limit-reset read not offered by the provider")).toBeTruthy();
    failed.unmount();
    app.render(<AccountCard {...props} account={account("work", { quota: { observedAt: expires } })} />);
    expect(screen.queryByTestId("limit-resets")).toBeNull();
  });

  it("uses a reset inline after confirmation and keeps the result if the grant list disappears", async () => {
    const app = await fakeApp({
      overview: () => overview({ limitResetsEnabled: true }),
      "accounts/use-limit-reset": () => ({
        accountId: "work", provider: "codex", outcome: "reset", message: "Reset used.", quotaRefreshed: true,
      } satisfies UseLimitResetResult),
    });
    await app.router.reload();
    const work = account("work", { nickname: "Work profile", quota: grantedQuota });
    const view = app.render(<AccountCard {...props} account={work} />);
    await userEvent.click(within(screen.getByTestId("limit-resets")).getByRole("button", { name: "Use reset" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(/Usage credit.*Work profile \(Codex\).*Usage is unknown/);
    expect(app.called("accounts/use-limit-reset")).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole("button", { name: "Use reset" }));
    expect(app.called("accounts/use-limit-reset").map(call => call.body)).toEqual([
      { id: "work", resetId: "credit", idempotencyKey: expect.any(String) },
    ]);
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Success.*Reset used\./));
    view.rerender(<AccountCard {...props} account={{ ...work, quota: { observedAt } }} />);
    expect(screen.queryByTestId("limit-resets")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Reset used.");
  });

  it("gates Claude reset use on opt-in and offers a path to Settings", async () => {
    const app = await fakeApp({ overview: () => overview({ limitResetsEnabled: true }) });
    await app.router.reload();
    const work = account("work", { provider: "claude", quota: grantedQuota });
    const onOpenSettings = vi.fn();
    const view = app.render(<AccountCard {...props} account={work} onOpenSettings={onOpenSettings} />);
    const button = screen.getByRole("button", { name: "Use reset" });
    expect(button).toHaveProperty("disabled", true);
    await userEvent.click(button);
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Enable in Settings" }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
    view.rerender(<AccountCard {...props} account={work} claudeLimitResetRedeem onOpenSettings={onOpenSettings} />);
    expect(button).toHaveProperty("disabled", false);
    expect(screen.queryByRole("button", { name: "Enable in Settings" })).toBeNull();
  });

  it("keeps grant details visible on a viewer's card without a redemption action", async () => {
    const app = await fakeApp({ overview: () => overview({ limitResetsEnabled: true }) }, { access: "viewer" });
    await app.router.reload();
    app.render(<AccountCard {...props} account={account("work", { quota: grantedQuota })} />);
    expect(screen.getByText("Usage credit · no expiry reported")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use reset" })).toBeNull();
  });

  it.each([false, undefined])("shows no redemption action when the overview flag is %s", async (limitResetsEnabled) => {
    const app = await fakeApp({ overview: () => overview({ limitResetsEnabled }) });
    await app.router.reload();
    app.render(<AccountCard {...props} account={account("work", { quota: grantedQuota })} />);
    expect(screen.getByText("Usage credit · no expiry reported")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use reset" })).toBeNull();
  });

  it("says whether a Codex account's credits would be spent, and lets the owner block them", async () => {
    const app = await fakeApp();
    const credits = { hasCredits: true, unlimited: false, balance: "58833.27", spendControlReached: false };
    app.render(<AccountCard {...props} account={account("personal", { provider: "codex", creditUse: "on-request", quota: { observedAt: "2026-12-08T21:00:00.000Z", ordinaryUsageAllowed: false, credits } })} />);
    expect(screen.getByText("Credits: 58833.27 · sessions that allow credits will spend them")).toBeTruthy();
    await userEvent.click(screen.getByText("More"));
    await userEvent.click(screen.getByRole("button", { name: "Block credits" }));
    await waitFor(() => expect(app.called("accounts/set-credit-use").map(c => c.body)).toEqual([{ id: "personal", revision: 1, allowCredits: false }]));
  });

  it("folds More after one of its actions is chosen", async () => {
    const app = await fakeApp();
    const onEditNickname = vi.fn();
    const { container } = app.render(<AccountCard {...props} onEditNickname={onEditNickname} account={account("work")} />);
    const more = container.querySelector("details")!;
    await userEvent.click(screen.getByText("More"));
    expect(more.open).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Edit nickname" }));
    expect(onEditNickname).toHaveBeenCalled();
    expect(more.open).toBe(false);
  });

  it("asks before disabling, and does nothing when cancelled", async () => {
    const app = await fakeApp();
    app.render(<AccountCard {...props} account={account("work", { bindingCount: 2 })} />);
    await userEvent.click(screen.getByText("More"));
    await userEvent.click(screen.getByRole("button", { name: "Disable" }));
    expect(screen.getByText(/Disable work\? 2 session pins reference this account/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(app.called("accounts/set-enabled")).toHaveLength(0);
    await userEvent.click(screen.getByText("More"));
    await userEvent.click(screen.getByRole("button", { name: "Disable" }));
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(app.called("accounts/set-enabled")).toEqual([{ operation: "accounts/set-enabled", body: { id: "work", revision: 1, enabled: false } }]));
  });

  it("shows the official login command in a browser, and opens the terminal on the desktop", async () => {
    const web = await fakeApp({ "accounts/login-command": () => ({ command: "CODEX_HOME=/profiles/work codex login" }) });
    const { unmount } = web.render(<AccountCard {...props} account={account("work")} />);
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByText("CODEX_HOME=/profiles/work codex login")).tagName).toBe("PRE");
    unmount();
    const terminalLogin = vi.fn(async () => ({}));
    const desktop = await fakeApp({}, { native: { terminalLogin } });
    desktop.render(<AccountCard {...props} presentation="embedded" account={account("work")} />);
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(terminalLogin).toHaveBeenCalledWith("work", "embedded"));
    expect(desktop.called("accounts/login-command")).toHaveLength(0);
  });

  it("warns as the login's fixed lifetime ends, and says when it has expired", async () => {
    const app = await fakeApp();
    const day = 86_400_000, at = (ms: number) => new Date(ms).toISOString();
    const { unmount } = app.render(<AccountCard {...props} account={account("work", { loginExpiresAt: at(Date.now() + 20 * day) })} />);
    expect(screen.getByText(/^Login expires /).textContent).not.toMatch(/sign in/);
    unmount();
    const soon = app.render(<AccountCard {...props} account={account("work", { loginExpiresAt: at(Date.now() + 2 * day) })} />);
    expect(screen.getByText(/^Login expires .* · sign in again before then$/)).toBeTruthy();
    soon.unmount();
    app.render(<AccountCard {...props} account={account("work", { loginExpiresAt: at(Date.now() - day) })} />);
    expect(screen.getByText(/^Login expired .* · sign in again$/)).toBeTruthy();
  });

  it.each([
    ["login_required", /Automatic renewal needs a new login.*Sign in again/],
    ["renewal_failed", /Automatic renewal failed.*Refresh usage to retry/],
  ] as const)("shows one urgent renewal notice for %s and hides it for retired accounts", async (state, message) => {
    const app = await fakeApp();
    const expiresAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const work = account("work", { provider: "codex", loginExpiresAt: expiresAt, renewalWarning: { state, expiresAt } });
    const { rerender } = app.render(<AccountCard {...props} account={work} />);
    const notices = screen.getAllByRole("status");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.textContent).toMatch(message);
    expect(notices[0]!.textContent).toContain(new Date(expiresAt).toLocaleString());
    expect(screen.queryByText(/^Login expires /)).toBeNull();

    rerender(<AccountCard {...props} account={{ ...work, retired: true }} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/^Login expires /)).toBeNull();
  });

  it("keeps Remove for retired accounts, without More", async () => {
    const app = await fakeApp();
    app.render(<AccountCard {...props} account={account("old", { retired: true, enabled: false })} />);
    expect(screen.getByText("Retired · credential profile retained")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(screen.queryByText("More")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });
});
