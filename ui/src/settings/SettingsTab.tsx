import { useCallback, useEffect, useRef, useState } from "react";
import { useConfirm } from "../app/ConfirmDialog.tsx";
import { useApp, useRouterView } from "../app/context.tsx";
import { useAction } from "../app/use-action.ts";
import { ActionButton } from "../components/ActionButton.tsx";
import { errorText } from "../lib/format.ts";
import type { RequestCompression } from "../protocol/types.ts";
import ui from "../styles/ui.module.css";
import styles from "./settings.module.css";
import { Diagnostics } from "./Diagnostics.tsx";
import type { TabId } from "../app/Tabs.tsx";

export type TerminalPresentation = "external" | "embedded";
const RETENTION = [["7", "7 days"], ["30", "30 days"], ["90", "90 days"], ["365", "1 year"], ["forever", "Forever"]];

export function SettingsTab({ visible, presentation, onPresentation, onNavigate }: {
  visible: boolean;
  presentation: TerminalPresentation;
  onPresentation(value: TerminalPresentation): void;
  onNavigate(tab: TabId): void;
}) {
  const { native, web } = useApp();
  return (
    <div className={styles.settings}>
      <HistorySettings visible={visible} />
      <CompressionSettings visible={visible} />
      <QuotaDisplaySettings />
      <LimitResetSettings visible={visible} />
      <AntigravitySettings visible={visible} />
      <Diagnostics onNavigate={onNavigate} />
      {native && <AppSettings presentation={presentation} onPresentation={onPresentation} />}
      {web && (
        <div className={styles.group}>
          <h3>This browser</h3>
          <div className={styles.row}><span>Signed in to this router</span><ActionButton id="logout" action={async () => { await web.logout(); location.reload(); }}>Log out</ActionButton></div>
        </div>
      )}
      <RouterSettings />
    </div>
  );
}

function QuotaDisplaySettings() {
  const { api, router } = useApp();
  const { overview } = useRouterView();
  const [pending, run] = useAction();
  const [desired, setDesired] = useState<boolean>();
  const enabled = overview?.showFableQuota;
  return (
    <div className={styles.group}>
      <h3>Quota display</h3>
      <label className={styles.row}>Show Fable weekly quota
        <input type="checkbox" checked={desired ?? enabled ?? true} disabled={enabled === undefined || pending}
          aria-describedby="fable-quota-hint" onChange={(event) => {
            const enabled = event.target.checked;
            setDesired(enabled);
            void run(async () => {
              try {
                await api("settings/show-fable-quota", { enabled });
                await router.reload();
              } finally {
                setDesired(undefined);
              }
            });
          }} />
      </label>
      <p id="fable-quota-hint" className={ui.hint}>Show the Fable meter alongside the 5-hour and all-models weekly meters when Claude reports it.</p>
    </div>
  );
}

// History retention is stored by the router, so the CLI, web and desktop share it.
function HistorySettings({ visible }: { visible: boolean }) {
  const { api } = useApp();
  const [setting, setSetting] = useState<{ value: string; stored: boolean }>();
  const [status, setStatus] = useState("");
  // After a refused change, loading puts the stored value back and keeps the reason in view.
  const load = useCallback(async (report = true) => {
    try {
      const { stored, retentionDays } = await api<{ stored: boolean; retentionDays: number | null }>("history/settings");
      setSetting({ value: retentionDays === null ? "forever" : String(retentionDays), stored });
      if (report) setStatus(stored ? "" : "History is not stored: the router could not open its database.");
    } catch (failure) { setStatus(errorText(failure)); }
  }, [api]);
  useEffect(() => { if (visible) void load(); }, [visible, load]);
  // A retention set elsewhere (CLI or an older version) stays selectable.
  const custom = setting && !RETENTION.some(([value]) => value === setting.value) ? [[setting.value, `${setting.value} days`]] : [];
  return (
    <div className={styles.group}>
      <h3>History</h3>
      <label className={styles.row}>Keep history
        <select id="retention" value={setting?.value ?? "30"} disabled={setting?.stored === false} onChange={async (event) => {
          const value = event.target.value;
          setSetting(current => ({ stored: current?.stored ?? true, value }));
          try {
            await api("history/set-retention", { retentionDays: value === "forever" ? null : Number(value) });
            setStatus("");
          } catch (failure) { setStatus(errorText(failure)); void load(false); }
        }}>
          {[...custom, ...RETENTION].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <p className={ui.hint}>Charts, requests, sessions and the event log. Older data is deleted daily.</p>
      <p id="retention-status" className={`${ui.hint} ${styles.note}`} role="status">{status}</p>
    </div>
  );
}

// Request compression per provider; off sends bodies upstream as received.
function CompressionSettings({ visible }: { visible: boolean }) {
  const { api } = useApp();
  const [compression, setCompression] = useState<RequestCompression>({ claude: "off", codex: "off" });
  const [status, setStatus] = useState("");
  const load = useCallback(async (report = true) => {
    try {
      const { requestCompression } = await api<{ requestCompression: RequestCompression }>("settings/request-compression");
      setCompression({ claude: requestCompression.claude, codex: requestCompression.codex });
      if (report) setStatus("");
    } catch (failure) { setStatus(errorText(failure)); }
  }, [api]);
  useEffect(() => { if (visible) void load(); }, [visible, load]);
  const choose = (provider: "claude" | "codex", options: [string, string][]) => (
    <label className={styles.row}>{provider === "claude" ? "Claude" : "Codex"}
      <select id={`compress-${provider}`} value={compression[provider]} onChange={async (event) => {
        const value = event.target.value;
        setCompression(current => ({ ...current, [provider]: value }));
        try {
          await api("settings/request-compression", { provider, value });
          setStatus("");
        } catch (failure) { setStatus(errorText(failure)); void load(false); }
      }}>
        {options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
  );
  return (
    <div className={styles.group}>
      <h3>Requests to providers</h3>
      {choose("claude", [["off", "Pass through"], ["gzip", "Compress with gzip"]])}
      {choose("codex", [["off", "Pass through"], ["zstd", "Compress with zstd"]])}
      <p className={ui.hint}>Pass through sends each request as the client sent it. Compressing shrinks uploads about 2–4×.</p>
      <p id="compression-status" className={`${ui.hint} ${styles.note}`} role="status">{status}</p>
    </div>
  );
}

const RESET_SETTINGS = {
  show: "settings/limit-resets",
  claude: "settings/claude-limit-reset-redeem",
} as const;

function LimitResetSettings({ visible }: { visible: boolean }) {
  const { api, router } = useApp();
  const [enabled, setEnabled] = useState<Partial<Record<keyof typeof RESET_SETTINGS, boolean>>>({});
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!visible || saving.current) return;
    let active = true;
    setLoading(true);
    void Promise.allSettled([
      api<{ enabled: boolean }>(RESET_SETTINGS.show, {}),
      api<{ enabled: boolean }>(RESET_SETTINGS.claude, {}),
    ]).then(([show, claude]) => {
      if (!active) return;
      setEnabled({
        show: show.status === "fulfilled" ? show.value.enabled : undefined,
        claude: claude.status === "fulfilled" ? claude.value.enabled : undefined,
      });
      const failure = [show, claude].find(result => result.status === "rejected");
      setStatus(failure ? errorText(failure.reason) : "");
      setLoading(false);
    });
    return () => { active = false; };
  }, [visible, api]);

  const change = async (setting: keyof typeof RESET_SETTINGS, desired: boolean) => {
    if (saving.current) return;
    const previous = enabled[setting];
    const update = (value: boolean | undefined) => setEnabled(current => ({ ...current, [setting]: value }));
    saving.current = true;
    setPending(true);
    update(desired);
    try {
      try {
        const saved = await api<{ enabled: boolean }>(RESET_SETTINGS[setting], { enabled: desired });
        update(saved.enabled);
        setStatus(setting === "show" && saved.enabled ? "Resets appear on each account after its next usage check." : "");
      } catch (failure) {
        update(previous);
        throw failure;
      }
      await router.reload();
    } catch (failure) {
      setStatus(errorText(failure));
    } finally {
      saving.current = false;
      setPending(false);
    }
  };

  return (
    <div className={styles.group}>
      <h3>Limit resets</h3>
      <label className={styles.row}>Show limit resets
        <input id="limit-resets" type="checkbox" checked={enabled.show ?? false} disabled={loading || pending || enabled.show === undefined}
          aria-describedby="limit-resets-hint" onChange={(event) => void change("show", event.target.checked)} />
      </label>
      <p id="limit-resets-hint" className={ui.hint}>Usage checks show available resets and when they expire. With Show limit resets on, you can use Codex credits through the official Codex app-server.</p>
      <label className={styles.row}>Allow using Claude limit resets
        <input id="claude-limit-reset-redeem" type="checkbox" checked={enabled.claude ?? false}
          disabled={loading || pending || !enabled.show || enabled.claude === undefined}
          aria-describedby="claude-limit-reset-redeem-hint" onChange={(event) => void change("claude", event.target.checked)} />
      </label>
      <p id="claude-limit-reset-redeem-hint" className={ui.hint}>The Claude opt-in is inactive until Show limit resets is on. Claude redemption uses an undocumented endpoint that may change or stop working.</p>
      <p id="limit-resets-status" className={`${ui.hint} ${styles.note}`} role="status">{status}</p>
    </div>
  );
}

function AntigravitySettings({ visible }: { visible: boolean }) {
  const { api, native, router } = useApp();
  const [enabled, setEnabled] = useState(false);
  const [retryNotFound, setRetryNotFound] = useState(true);
  // The box cannot be clicked before the stored value is known, or while a change is being saved.
  const [pending, setPending] = useState(true);
  const [retryPending, setRetryPending] = useState(true);
  const [status, setStatus] = useState("");
  const load = useCallback(async (report = true) => {
    try {
      const [experimental, retry] = await Promise.all([
        api<{ providers: { antigravity: boolean } }>("settings/experimental-providers"),
        api<{ enabled?: boolean }>("settings/retry-antigravity-not-found"),
      ]);
      setEnabled(experimental.providers?.antigravity === true);
      setRetryNotFound(retry.enabled !== false);
      setPending(false);
      setRetryPending(false);
      if (report) setStatus("");
    } catch (failure) { setStatus(errorText(failure)); }
  }, [api]);
  useEffect(() => { if (visible) void load(); }, [visible, load]);
  return (
    <div className={styles.group}>
      <h3>Antigravity</h3>
      <label className={styles.row}>Enable Antigravity routing
        <input id="experimental-antigravity" type="checkbox" checked={enabled} disabled={pending} aria-describedby="antigravity-routing-description" onChange={async (event) => {
          const desired = event.target.checked;
          setEnabled(desired);
          setPending(true);
          try {
            setEnabled((await api<{ providers: { antigravity: boolean } }>("settings/experimental-providers", { provider: "antigravity", enabled: desired })).providers.antigravity);
            setPending(false);
            setStatus(desired ? "Antigravity accounts and pools are offered to the apps they are granted to." : "Antigravity routing is off. Accounts, pools, grants and session pins are kept.");
            await router.reload();
          } catch (failure) { setStatus(errorText(failure)); void load(false); }
        }} />
      </label>
      <p id="antigravity-routing-description" className={ui.hint}>
        Use a personal Google account with the official Antigravity CLI. Routed sessions use AAR as their endpoint.{" "}
        {/* The desktop WebView would navigate itself; the shell opens the browser instead. */}
        <a href="https://antigravity.google/terms" target="_blank" rel="noopener noreferrer"
          onClick={native ? (event) => { event.preventDefault(); native.openAntigravityTerms().catch((failure: unknown) => router.setError(failure)); } : undefined}>
          Google's Antigravity terms
        </a> apply.
      </p>
      <p className={ui.hint}>Routing starts off. Paired apps can use the Antigravity accounts and pools you grant them.</p>
      <label className={styles.row}>Retry transient 404s (temporary)
        <input id="retry-antigravity-not-found" type="checkbox" checked={retryNotFound} disabled={retryPending} aria-describedby="antigravity-retry-404-description" onChange={async (event) => {
          const desired = event.target.checked;
          setRetryNotFound(desired);
          setRetryPending(true);
          try {
            setRetryNotFound((await api<{ enabled: boolean }>("settings/retry-antigravity-not-found", { enabled: desired })).enabled);
            setRetryPending(false);
            setStatus("");
          } catch (failure) { setStatus(errorText(failure)); void load(false); }
        }} />
      </label>
      <p id="antigravity-retry-404-description" className={ui.hint}>Temporary workaround (on by default): retries Antigravity inference up to twice on a fresh connection when Google returns transient HTTP 404 &ldquo;Requested entity was not found.&rdquo; errors.</p>
      <p id="experimental-status" className={`${ui.hint} ${styles.note}`} role="status">{status}</p>
    </div>
  );
}

/** Desktop only: sign-in terminal, launch at login and updates. */
function AppSettings({ presentation, onPresentation }: { presentation: TerminalPresentation; onPresentation(value: TerminalPresentation): void }) {
  const { native, router } = useApp();
  const confirm = useConfirm();
  const [startup, setStartup] = useState(false);
  const [update, setUpdate] = useState<string>();
  const [status, setStatus] = useState("");
  const [checking, runCheck] = useAction();
  const job = useRef<Promise<void> | undefined>(undefined);
  const checkUpdate = useCallback(() => (job.current ??= (async () => {
    const result = await native!.checkUpdate();
    setUpdate(result.version);
    setStatus(result.version
      ? `Version ${result.version} is available. Install when your requests and sign-ins have finished.`
      : "You have the latest published version.");
  })().finally(() => { job.current = undefined; })), [native]);
  useEffect(() => {
    native!.startup(null).then(setStartup, (failure: unknown) => router.setError(failure));
    const first = setTimeout(() => { checkUpdate().catch(() => setStatus("Update check unavailable. You can try again manually.")); }, 5000);
    const daily = setInterval(() => { checkUpdate().catch(() => {}); }, 24 * 60 * 60 * 1000);
    return () => { clearTimeout(first); clearInterval(daily); };
  }, [native, router, checkUpdate]);
  return (
    <div className={styles.group}>
      <h3>App</h3>
      <label className={styles.row}>Sign-in terminal
        <select id="terminal-presentation" value={presentation} onChange={(event) => onPresentation(event.target.value as TerminalPresentation)}>
          <option value="external">Terminal.app</option>
          <option value="embedded">Built-in terminal</option>
        </select>
      </label>
      <label className={styles.row}>Launch at login
        <input id="startup" type="checkbox" checked={startup} onChange={(event) => {
          const desired = event.target.checked;
          setStartup(desired);
          void router.run(async () => {
            try { setStartup(await native!.startup(desired)); }
            catch (failure) { setStartup(!desired); throw failure; }
          });
        }} />
      </label>
      <div className={styles.row}>
        <span>Updates</span>
        <span className={ui.actions}>
          <button id="check-update" type="button" disabled={checking} onClick={() => void runCheck(checkUpdate)}>Check for updates</button>
          <ActionButton id="install-update" hidden={!update} action={async () => {
            if (!update) return;
            if (!await confirm(`Install ${update} and relaunch? The router must be idle.`, "Install & relaunch")) return;
            setStatus(`Downloading and installing ${update}… The app will relaunch when finished.`);
            try { await native!.installUpdate(update); }
            catch (failure) { setStatus(`Update failed: ${String(failure)}`); throw failure; }
          }}>Install update &amp; relaunch</ActionButton>
        </span>
      </div>
      <p id="update-status" className={styles.updateStatus} role="status">{status}</p>
      <p className={ui.hint}>Closing the window keeps the router running in the menu bar; Quit stops it.</p>
    </div>
  );
}

function RouterSettings() {
  const { api, native, router } = useApp();
  const confirm = useConfirm();
  return (
    <div className={styles.group}>
      <h3>Router</h3>
      <div className={styles.row}>
        <span>Stop routing</span>
        <ActionButton id="stop" danger action={async () => {
          const overview = router.view.overview;
          if (!overview || !await confirm("Stop the router? Idle sessions will be unable to send requests until it is started again. Active requests or sign-ins prevent stopping.")) return;
          router.stoppedByOwner = true;
          try { await api("stop", { routerId: overview.routerId }); }
          catch (failure) { router.stoppedByOwner = false; throw failure; }
          router.setStatus(native ? "Router stopped." : "Router stopped. Start it again with aar serve.", true);
        }}>Stop router</ActionButton>
      </div>
      <p className={ui.hint}>{native ? "Start router in the status bar starts it again." : <>Start it again with <code>aar serve</code>.</>}</p>
    </div>
  );
}
