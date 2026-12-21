import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import { useConfirm } from "../app/ConfirmDialog.tsx";
import { useApp } from "../app/context.tsx";
import { errorText } from "../lib/format.ts";
import { quotaLabel, quotaVisible, tenth } from "../lib/quota.ts";
import { accountName, resetUrgency, type AccountReset } from "../lib/resets.ts";
import type { Account, LimitResetOutcome, UseLimitResetResult } from "../protocol/types.ts";
import styles from "./resets.module.css";

type Feedback = { kind: "Success" | "Warning" | "Error"; account: string; message: string };
type Attempt = { busy: boolean; feedback?: Feedback };
const DEFINITE_OUTCOMES = new Set<LimitResetOutcome>(["reset", "already_redeemed", "no_credit", "nothing_to_reset", "not_usable"]);
const ResetActions = createContext<{
  attempts: ReadonlyMap<string, Attempt>;
  redeem(reset: AccountReset): Promise<void>;
} | null>(null);

function useResetActions() {
  const actions = useContext(ResetActions);
  if (!actions) throw new Error("Limit reset actions require LimitResetActionsProvider");
  return actions;
}

const REFRESH_USAGE = "Refresh usage before using this reset";

function needsClaudeGrantId({ account, id }: AccountReset): boolean {
  return account.provider === "claude" && (typeof id !== "string" || id.trim() === "");
}

function usageSummary(account: Account, showFableQuota: boolean | undefined): string {
  let peak: { percent: number; label: string } | undefined;
  for (const window of account.windows) {
    if (!quotaVisible(window.bucket, showFableQuota)) continue;
    const used = window.usedPercent ?? (window.remainingPercent == null ? null : 100 - window.remainingPercent);
    if (used != null && Number.isFinite(used) && (!peak || used > peak.percent)) {
      peak = { percent: used, label: quotaLabel(window) };
    }
  }
  if (!peak) return "Usage is unknown. Check usage before spending a credit.";
  const reported = account.freshness === "fresh" ? "Highest reported usage" : "Highest last known usage";
  const percent = tenth(peak.percent);
  const summary = `${reported} is ${percent}% used (${peak.label}).`;
  return percent < 80 ? `${summary} Usage is below 80%. Consider saving the credit until you are closer to a limit.` : summary;
}

function attemptId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // randomUUID requires a secure context. getRandomValues also works on HTTP.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Both tabs share one pending attempt per account and retain its result across overview refreshes. */
export function LimitResetActionsProvider({ children }: { children: ReactNode }) {
  const { api, native, router } = useApp();
  const confirm = useConfirm();
  const active = useRef(new Set<string>());
  const retryKeys = useRef(new Map<string, string>());
  const [attempts, setAttempts] = useState(new Map<string, Attempt>());

  const redeem = async (reset: AccountReset) => {
    const { account, id: resetId, label, expiresAt } = reset;
    const { id, provider } = account;
    const canManage = () => !!native || router.view.access === "owner";
    if (!canManage() || active.current.has(id) || needsClaudeGrantId(reset)) return;

    const name = `${accountName(account)} (${provider === "claude" ? "Claude" : "Codex"})`;
    const expiry = expiresAt ? `expires ${new Date(expiresAt).toLocaleString()}` : "no expiry reported";
    active.current.add(id);
    try {
      const usage = usageSummary(account, router.view.overview?.showFableQuota);
      const question = `Use “${label ?? "Reset"}” for ${name} (${expiry})? ${usage} Using a reset consumes one credit immediately and cannot be undone.`;
      if (!await confirm(question, "Use reset") || !canManage()) return;

      const update = (attempt: Attempt) => setAttempts(previous => new Map(previous).set(id, attempt));
      update({ busy: true });
      let feedback: Feedback;
      try {
        // Codex can choose a credit, so retries without an ID are scoped to that account's default selection.
        const target = JSON.stringify([id, resetId || null]);
        const idempotencyKey = retryKeys.current.get(target) ?? attemptId();
        retryKeys.current.set(target, idempotencyKey);
        const result = await api<UseLimitResetResult>("accounts/use-limit-reset", {
          id, ...(resetId ? { resetId } : {}), idempotencyKey,
        });
        if (DEFINITE_OUTCOMES.has(result.outcome)) retryKeys.current.delete(target);
        const kind = result.outcome === "reset" || result.outcome === "already_redeemed" ? "Success" : "Warning";
        feedback = { kind, account: name, message: result.message };
      } catch (failure) {
        feedback = { kind: "Error", account: name, message: errorText(failure) };
      }
      update({ busy: true, feedback });
      try { await router.reload(); } catch { /* RouterState reports refresh failures in the shell. */ }
      update({ busy: false, feedback });
    } finally {
      active.current.delete(id);
    }
  };

  return <ResetActions value={{ attempts, redeem }}>{children}</ResetActions>;
}

export function UseResetButton({ reset, now, claudeLimitResetRedeem, onOpenSettings }: {
  reset: AccountReset;
  now: number;
  claudeLimitResetRedeem?: boolean | undefined;
  onOpenSettings?: (() => void) | undefined;
}) {
  const { attempts, redeem } = useResetActions();
  const { account } = reset;
  if (account.retired || reset.available <= 0 || (account.provider !== "codex" && account.provider !== "claude")) return null;

  const busy = attempts.get(account.id)?.busy ?? false;
  const claudeLocked = account.provider === "claude" && claudeLimitResetRedeem !== true;
  const reason = !account.enabled ? "Enable this account first"
    : reset.usableNow === false ? "Not usable right now"
    : resetUrgency(reset.expiresAt, now) === "expired" ? "This reset has expired"
    : needsClaudeGrantId(reset) ? REFRESH_USAGE
    : claudeLocked ? "Enable Claude limit resets in Settings" : undefined;
  return (
    <span className={styles.controls}>
      <button type="button" className={styles.useReset} disabled={busy || !!reason} aria-busy={busy} title={reason}
        onClick={() => void redeem(reset)}>{busy ? "Using reset…" : "Use reset"}</button>
      {reason === REFRESH_USAGE && <small>{reason}</small>}
      {claudeLocked && (onOpenSettings
        ? <button type="button" className={styles.settingsLink} onClick={onOpenSettings}>Enable in Settings</button>
        : <small>Enable Claude limit resets in Settings</small>)}
    </span>
  );
}

export function LimitResetFeedback({ accountId, showEmpty = true }: { accountId?: string; showEmpty?: boolean }) {
  const { attempts } = useResetActions();
  const entries = accountId === undefined ? [...attempts] : [[accountId, attempts.get(accountId)] as const];
  const messages = entries.flatMap(([id, attempt]) => attempt?.feedback ? (
    <p key={id} className={styles.feedback} data-kind={attempt.feedback.kind}>
      <strong>{attempt.feedback.kind}</strong> · {attempt.feedback.account} · {attempt.feedback.message}
    </p>
  ) : []);
  if (!showEmpty && !messages.length) return null;
  return <div role="status" aria-atomic="false">{messages}</div>;
}
