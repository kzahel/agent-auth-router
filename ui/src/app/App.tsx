import { useEffect, useState, type ReactNode } from "react";
import type { CacheHealthProvider } from "../protocol/types.ts";
import { AccountsTab } from "../accounts/AccountsTab.tsx";
import { ConnectionsTab } from "../connections/ConnectionsTab.tsx";
import { PanelBoundary } from "../components/PanelBoundary.tsx";
import { ActionButton } from "../components/ActionButton.tsx";
import { DashboardTab } from "../dashboard/DashboardTab.tsx";
import { soonCount } from "../lib/resets.ts";
import { PoolsTab } from "../pools/PoolsTab.tsx";
import { LimitResetActionsProvider } from "../resets/LimitResetActions.tsx";
import { ResetsTab } from "../resets/ResetsTab.tsx";
import { SettingsTab, type TerminalPresentation } from "../settings/SettingsTab.tsx";
import ui from "../styles/ui.module.css";
import styles from "./app.module.css";
import { ConfirmProvider } from "./ConfirmDialog.tsx";
import { useApp, useRouterView } from "./context.tsx";
import { Tabs, type TabId } from "./Tabs.tsx";
import { useAction } from "./use-action.ts";
import { useLocalStorage } from "./use-local-storage.ts";

/**
 * One UI for both shells: the desktop relays the core's private socket, the
 * browser uses the web dashboard's WebSocket. `signedOut` carries why a
 * browser is not signed in.
 */
export function App({ signedOut, loginCommand = "aar dashboard url" }: { signedOut?: string | undefined; loginCommand?: string | undefined }) {
  const { native, router } = useApp();
  const { overview, access } = useRouterView();
  const readOnly = !native && access === "viewer";
  // `#pair` is the verification link a pairing device shows; it opens Connections.
  const [tab, setTab] = useState<TabId>(() => location.hash === "#pair" ? "integrations" : "dashboard");
  const openSettings = () => setTab("settings");
  // Opening an account from Resets scrolls Accounts to it; the count makes each request distinct.
  const [focusAccount, setFocusAccount] = useState<{ id: string; request: number }>();
  const openAccount = (id: string) => { setTab("accounts"); setFocusAccount(current => ({ id, request: (current?.request ?? 0) + 1 })); };
  const soon = soonCount(overview?.accounts ?? []);
  const [presentation, setPresentation] = useLocalStorage<TerminalPresentation>("terminal-presentation", stored => stored === "embedded" ? "embedded" : "external");
  const panel = (id: TabId, content: ReactNode) => (
    <section id={`panel-${id}`} role="tabpanel" aria-labelledby={`tab-${id}`} hidden={tab !== id}><PanelBoundary>{content}</PanelBoundary></section>
  );
  // Unbundled routers (run from source) have no version to show.
  const version = overview?.build?.source === "unbundled" ? "" : overview?.build?.version ?? "";
  return (
    <ConfirmProvider>
      <main>
        <header><h1>Agent Auth Router</h1></header>
        <StatusBanner />
        <CrashBanner readOnly={readOnly} />
        {signedOut === undefined && <CacheHealthBanner />}
        {signedOut !== undefined ? (
          <section id="signed-out" className={styles.signedOut}>
            <SignInGuide command={loginCommand} detail={signedOut} />
          </section>
        ) : (
          <div id="app-shell">
            {readOnly && <p className={styles.viewOnly}>View only · <button type="button" onClick={() => setTab("settings")}>Sign in to manage</button></p>}
            <Tabs selected={tab} onSelect={setTab} badges={soon ? { resets: { text: String(soon), label: `${soon} limit ${soon === 1 ? "reset expires" : "resets expire"} within a week` } } : {}} />
            <ErrorLine />
            {panel("dashboard", <DashboardTab visible={tab === "dashboard"} onAddAccount={() => setTab("accounts")} />)}
            <LimitResetActionsProvider>
              {panel("accounts", readOnly ? <SignInGuide command={loginCommand} manage /> : <AccountsTab presentation={presentation} focus={focusAccount} onOpenSettings={openSettings} />)}
              {panel("resets", readOnly ? <SignInGuide command={loginCommand} manage /> : <ResetsTab visible={tab === "resets"} onOpenAccount={openAccount} onOpenSettings={openSettings} />)}
            </LimitResetActionsProvider>
            {panel("pools", readOnly ? <SignInGuide command={loginCommand} manage /> : <PoolsTab />)}
            {panel("integrations", readOnly ? <SignInGuide command={loginCommand} manage /> : <ConnectionsTab />)}
            {panel("settings", readOnly ? <SignInGuide command={loginCommand} manage /> : <SettingsTab visible={tab === "settings"} presentation={presentation} onPresentation={setPresentation} onNavigate={setTab} />)}
          </div>
        )}
        <footer>
          {/* The desktop WebView would navigate itself; the shell opens the browser instead. */}
          <a id="project-link" href="https://github.com/kzahel/agent-auth-router" target="_blank" rel="noopener noreferrer"
            onClick={native ? (event) => { event.preventDefault(); native.openProject().catch((failure: unknown) => router.setError(failure)); } : undefined}>
            Agent Auth Router on GitHub
          </a>
          <span id="version">{version}</span>
        </footer>
      </main>
    </ConfirmProvider>
  );
}

function SignInGuide({ command, detail, manage }: { command: string; detail?: string; manage?: boolean }) {
  return (
    <div className={styles.signedOut}>
      <h2>{manage ? "Sign in to manage the router" : "Sign in to the dashboard"}</h2>
      {detail && <p id="signed-out-detail" className={ui.hint}>{detail}</p>}
      <p className={ui.hint}>Run this command in a terminal on the computer running the router:</p>
      <pre className={styles.loginCommand}><code>{command}</code></pre>
      <div><ActionButton action={() => navigator.clipboard.writeText(command)}>Copy command</ActionButton></div>
      <p className={ui.hint}>Open the link it prints in this browser to sign in. Each link signs in one browser. You can also use the sign-in link printed by <code>aar serve</code>.</p>
    </div>
  );
}

function StatusBanner() {
  const { router } = useApp();
  const { status } = useRouterView();
  const [pending, run] = useAction();
  return (
    <div id="status" className={styles.statusBanner} role="status" hidden={!status.message}>
      <span id="status-text">{status.message}</span>
      {status.startable && <button id="start-router" type="button" disabled={pending} onClick={() => void run(() => router.reload(true))}>Start router</button>}
    </div>
  );
}

/** The latest unacknowledged crash stays visible until the owner dismisses it. */
function CrashBanner({ readOnly }: { readOnly: boolean }) {
  const { api, native, router } = useApp();
  const { overview } = useRouterView();
  const [pending, run] = useAction();
  const crashes = overview?.crashes ?? [];
  const latest = crashes.at(-1);
  if (!latest) return null;
  const earlier = crashes.length - 1;
  return (
    <div id="crash" className={styles.crashBanner} role="alert">
      <div>
        <strong>The router crashed at {new Date(latest.at).toLocaleString()}</strong>
        {earlier > 0 && <span> (and {earlier} earlier {earlier === 1 ? "time" : "times"})</span>}
        <div id="crash-message" className={styles.crashDetail}>{latest.message}{latest.frame && <> · {latest.frame}</>}</div>
        <div className={styles.crashDetail}>{native ? <>Details: <code>crashes.json</code> in the router's state folder</> : <>Details: <code>aar logs --crashes</code></>}</div>
      </div>
      {!readOnly && <button id="dismiss-crash" type="button" disabled={pending} onClick={() => void run(async () => {
        await api("crashes/acknowledge", { id: latest.id });
        await router.reload();
      })}>Dismiss</button>}
    </div>
  );
}

function CacheHealthBanner() {
  const { client, router } = useApp();
  const { overview } = useRouterView();
  const report = overview?.cacheHealth;
  const available = report !== undefined;
  useEffect(() => {
    if (!available) return;
    const timer = setInterval(() => {
      if (client.connected && document.visibilityState !== "hidden") router.changed();
    }, 60_000);
    return () => clearInterval(timer);
  }, [available, client, router]);

  const affected = report?.providers.filter(({ status }) => status === "error" || status === "warning");
  if (!affected?.length) return null;
  const error = affected.some(({ status }) => status === "error");
  const percent = (rate: number) => `${(rate * 100).toFixed(1)}%`;
  const activePeriod = (windows: CacheHealthProvider["windows"], check: "warmStatus" | "usageTapStatus") =>
    windows["6h"][check] !== "insufficient_data" ? "6h" : windows["24h"][check] !== "insufficient_data" ? "24h" : null;
  return (
    <div id="cache-health" className={`${styles.cacheHealthBanner} ${error ? styles.cacheHealthError : ""}`} role={error ? "alert" : "status"}>
      <strong>Prompt cache health {error ? "error" : "warning"}</strong>
      {affected.map(({ provider, windows }) => {
        const warmPeriod = activePeriod(windows, "warmStatus");
        const warmWindow = warmPeriod ? windows[warmPeriod] : null;
        const warmAlert = warmWindow && (warmWindow.warmStatus === "warning" || warmWindow.warmStatus === "error");
        const usagePeriod = activePeriod(windows, "usageTapStatus");
        const usageWindow = usagePeriod ? windows[usagePeriod] : null;
        const usageAlert = usageWindow && (usageWindow.usageTapStatus === "warning" || usageWindow.usageTapStatus === "error");
        if (!warmAlert && !usageAlert) return null;
        return (
          <div key={provider} className={styles.cacheHealthDetail}>
            {provider}
            {warmAlert && warmWindow.warmHitRate !== null && warmWindow.invalidationRate !== null &&
              <> ({warmPeriod}) · {percent(warmWindow.warmHitRate)} warm hit rate · {percent(warmWindow.invalidationRate)} mid-session drops
                {warmWindow.accountSwitches > 0 && <> · {warmWindow.accountSwitches} account {warmWindow.accountSwitches === 1 ? "switch" : "switches"}</>}
              </>}
            {usageAlert &&
              <> {!warmAlert || usagePeriod !== warmPeriod ? `(${usagePeriod}) ` : ""}· {usageWindow.zeroTokenCompleted} of {usageWindow.completedInference} completed requests reported zero tokens</>}
          </div>
        );
      })}
      <div className={styles.cacheHealthDetail}>Run <code>aar doctor</code> for details.</div>
    </div>
  );
}

function ErrorLine() {
  const { error } = useRouterView();
  return <p id="error" className={styles.error} role="alert" hidden={!error}>{error}</p>;
}
