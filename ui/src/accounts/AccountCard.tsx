import { useRef, useState, type ReactNode } from "react";
import { useConfirm } from "../app/ConfirmDialog.tsx";
import { useApp, useRouterView } from "../app/context.tsx";
import { ActionButton } from "../components/ActionButton.tsx";
import { FABLE_QUOTA_BUCKET, quotaLabel, quotaVisible, sortQuotaWindows } from "../lib/quota.ts";
import type { Account, LimitResets, LoginStatus, ProviderCredits } from "../protocol/types.ts";
import { ExpiryBadge } from "../resets/ExpiryBadge.tsx";
import { LimitResetFeedback, UseResetButton } from "../resets/LimitResetActions.tsx";
import { useNow } from "../resets/use-now.ts";
import type { TerminalPresentation } from "../settings/SettingsTab.tsx";
import ui from "../styles/ui.module.css";
import styles from "./accounts.module.css";

// An expired access token is not a lost login; only a failed renewal or a
// missing refresh token needs the user to sign in again.
const SIGN_IN_LABELS: Record<string, string> = {
  ready: "Signed in",
  idle: "Signed in · access token renews on next use",
  renewing: "Renewing through the official CLI",
  renewal_failed: "Renewal failed — refresh usage to retry, or sign in again",
  login_required: "Sign in again",
  signed_out: "Not signed in",
  unusable: "Stored credentials unreadable",
};

const LOGIN_WARNING_MS = 3 * 86_400_000;

/** A login lasts a fixed time from sign-in; renewals do not extend it. */
function loginNotice(loginExpiresAt: string | null | undefined, now = Date.now()): { text: string; urgent: boolean } | undefined {
  const ends = loginExpiresAt ? Date.parse(loginExpiresAt) : NaN;
  if (!Number.isFinite(ends)) return undefined;
  const when = new Date(ends).toLocaleString();
  if (ends <= now) return { text: `Login expired ${when} · sign in again`, urgent: true };
  if (ends - now <= LOGIN_WARNING_MS) return { text: `Login expires ${when} · sign in again before then`, urgent: true };
  return { text: `Login expires ${when}`, urgent: false };
}

/** Granted limit resets: how many are left and when each kind expires. */
function LimitResetList({ account, resets: r, canUseResets, claudeLimitResetRedeem, onOpenSettings }: {
  account: Account;
  resets: LimitResets;
  canUseResets: boolean;
  claudeLimitResetRedeem: boolean | undefined;
  onOpenSettings: (() => void) | undefined;
}) {
  const now = useNow();
  if (r.error) return <p className={ui.hint} data-testid="limit-resets">{`Limit resets unknown: ${r.error}`}</p>;
  return (
    <div className={styles.resets} data-testid="limit-resets">
      <span>{`Limit resets · ${r.available ?? "unknown"} available`}</span>
      {r.resets.map((reset, i) => (
        <div key={reset.id ? `grant-${reset.id}` : i} className={styles.reset}>
          <ExpiryBadge expiresAt={reset.expiresAt} now={now} />
          <small>{[
            `${reset.label ?? "Reset"}${reset.available > 1 || (reset.total ?? 0) > 1 ? ` · ${reset.available}${reset.total ? ` of ${reset.total}` : ""} left` : ""}`,
            reset.expiresAt ? `expires ${new Date(reset.expiresAt).toLocaleString()}` : "no expiry reported",
            ...(reset.usableNow === false ? ["not usable now"] : []),
          ].join(" · ")}</small>
          {canUseResets && <UseResetButton reset={{ ...reset, account }} now={now} claudeLimitResetRedeem={claudeLimitResetRedeem} onOpenSettings={onOpenSettings} />}
        </div>
      ))}
    </div>
  );
}

/**
 * One enrolled account: its quota windows and actions. Sign in, Refresh
 * usage and Cancel sign-in stay in view; the rest sit under More.
 */
export function AccountCard({ account: a, login, presentation, showFableQuota, claudeLimitResetRedeem, onOpenSettings, onEditNickname, onRemove }: {
  account: Account;
  login: { status: string } | undefined;
  presentation: TerminalPresentation;
  showFableQuota?: boolean | undefined;
  claudeLimitResetRedeem?: boolean | undefined;
  onOpenSettings?: (() => void) | undefined;
  onEditNickname(): void;
  onRemove(): Promise<void>;
}) {
  const { api, native, router } = useApp();
  const { access, overview } = useRouterView();
  const readOnly = !native && access === "viewer";
  const confirm = useConfirm();
  const [command, setCommand] = useState<string>();
  const [notes, setNotes] = useState<ReactNode[]>([]);
  const more = useRef<HTMLDetailsElement>(null);
  const windows = sortQuotaWindows(a.windows.filter(w => quotaVisible(w.bucket, showFableQuota)));
  const warning = a.retired ? undefined : a.renewalWarning;
  const notice = a.retired || warning ? undefined : loginNotice(a.loginExpiresAt);

  const signIn = async () => {
    if (native) {
      await native.terminalLogin(a.id, presentation);
      await router.reload();
      return;
    }
    // A browser cannot open a terminal on the router's machine: show the official command.
    setCommand((await api<{ command: string }>("accounts/login-command", { id: a.id })).command);
  };
  const checkSignIn = async () => {
    const s = await api<LoginStatus>("accounts/login-status", { id: a.id });
    setNotes(notes => [...notes,
      <p key={notes.length} className={ui.hint}>{`${SIGN_IN_LABELS[s.signIn] ?? `Sign-in: ${s.signIn}`}${s.detail ? ` (${s.detail})` : ""} · sign-in ${s.loginStatus}`}</p>,
      ...(s.canOpenLogin ? [<ActionButton key={`${notes.length}-open`} action={() => api("accounts/open-login", { id: a.id })}>Open sign-in page</ActionButton>] : [])]);
  };
  const setEnabled = async () => {
    if (a.enabled && !await confirm(`Disable ${a.id}? ${a.bindingCount ?? 0} session pins reference this account. New requests on its session pins will be blocked. Accepted streams may finish. Credentials will be kept.`)) return;
    await api("accounts/set-enabled", { id: a.id, revision: a.revision, enabled: !a.enabled });
    await router.reload();
  };
  const setCreditUse = async () => {
    await api("accounts/set-credit-use", { id: a.id, revision: a.revision, allowCredits: a.creditUse === "blocked" });
    await router.reload();
  };
  const remove = <ActionButton danger action={onRemove}>Remove</ActionButton>;
  const cancelSignIn = login?.status === "running" && (
    <ActionButton action={async () => { await api("accounts/cancel-login", { id: a.id }); await router.reload(); }}>Cancel sign-in</ActionButton>
  );

  return (
    <article id={`account-${a.id}`} tabIndex={-1} className={`${ui.card} ${styles.target}`}>
      <h3 className={ui.profilePath}>{a.home ?? a.id}</h3>
      {a.nickname && <p className={styles.nickname}>{a.nickname}</p>}
      <span className={ui.badge}>{`${a.provider} · ${a.retired ? "retired" : a.enabled ? "enabled" : "disabled"} · usage ${a.freshness}`}</span>
      {windows.map(w => {
        const label = w.bucket === FABLE_QUOTA_BUCKET ? quotaLabel(w) : w.bucket;
        return (
          <div key={w.bucket} className={styles.quota}>
            <span>{`${label} · ${w.remainingPercent == null ? "Remaining unknown" : `${w.remainingPercent}% left`}`}</span>
            <progress max={100} value={w.remainingPercent ?? undefined} aria-label={`${label} remaining`} />
            <small>{`${w.resetsAt ? `Resets ${new Date(w.resetsAt).toLocaleString()}` : "Reset time unknown"} · scope: ${w.scope}`}</small>
          </div>
        );
      })}
      {!windows.length && <p className={ui.hint}>Quota not checked</p>}
      {a.quota?.credits && <p className={ui.hint}>{creditsText(a.quota.credits, a.quota.ordinaryUsageAllowed, a.creditUse)}</p>}
      {a.quota?.limitResets && <LimitResetList account={a} resets={a.quota.limitResets} canUseResets={!readOnly && overview?.limitResetsEnabled !== false}
        claudeLimitResetRedeem={claudeLimitResetRedeem} onOpenSettings={onOpenSettings} />}
      {!readOnly && <LimitResetFeedback accountId={a.id} showEmpty={!!a.quota?.limitResets?.resets.length} />}
      {(a.error || a.blocked) && <p className={ui.unknown}>{a.blocked ?? a.error}</p>}
      {warning && <p className={ui.unknown} role="status">
        {warning.state === "login_required"
          ? `Automatic renewal needs a new login. Sign in again by ${new Date(a.loginExpiresAt ?? warning.expiresAt).toLocaleString()} to keep this account available.`
          : `Automatic renewal failed. Access expires on ${new Date(warning.expiresAt).toLocaleString()}. Refresh usage to retry.`}
      </p>}
      {notice && <p className={notice.urgent ? ui.unknown : ui.hint}>{notice.text}</p>}
      {login && <p className={ui.hint}>{`Sign-in: ${login.status}`}</p>}
      {command && (
        <div className={styles.loginCommand}>
          <p className={ui.hint}>Run this in a terminal on the router's machine, then choose Check sign-in:</p>
          <pre>{command}</pre>
          <ActionButton action={() => navigator.clipboard.writeText(command)}>Copy command</ActionButton>
        </div>
      )}
      <div className={ui.actions}>
        {a.retired ? (
          <>
            <span className={ui.hint}>Retired · credential profile retained</span>
            {remove}
            {cancelSignIn}
          </>
        ) : (
          <>
            <ActionButton action={signIn}>Sign in</ActionButton>
            <ActionButton action={async () => { await api("accounts/refresh", { id: a.id }); await router.reload(); }}>Refresh usage</ActionButton>
            {cancelSignIn}
            <details ref={more} className={styles.more}>
              <summary>More</summary>
              {/* Choosing one of these actions folds the group again. */}
              <div className={ui.actions} onClick={(event) => { if (event.target instanceof HTMLButtonElement && more.current) more.current.open = false; }}>
                <ActionButton action={checkSignIn}>Check sign-in</ActionButton>
                <ActionButton action={onEditNickname}>Edit nickname</ActionButton>
                {a.provider === "codex" && <ActionButton action={setCreditUse}>{a.creditUse === "blocked" ? "Allow credits on request" : "Block credits"}</ActionButton>}
                <ActionButton danger={a.enabled} action={setEnabled}>{a.enabled ? "Disable" : "Enable"}</ActionButton>
                {remove}
              </div>
            </details>
          </>
        )}
      </div>
      {notes}
    </article>
  );
}

/** Credits spend real money, so the line says when a session would draw on them. */
export function creditsText(credits: ProviderCredits, ordinaryUsageAllowed: boolean | undefined, creditUse: Account["creditUse"]): string {
  const amount = credits.unlimited ? "unlimited" : credits.balance ?? "balance not reported";
  if (credits.spendControlReached) return `Credits: ${amount} · spend control reached`;
  if (!credits.hasCredits && !credits.unlimited) return "Credits: none";
  if (creditUse === "blocked") return `Credits: ${amount} · blocked for pool sessions`;
  return `Credits: ${amount} · ${ordinaryUsageAllowed === false ? "sessions that allow credits will spend them" : "used only after included usage runs out, for sessions that allow it"}`;
}
