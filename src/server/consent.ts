import { applyForkConfirmCancel, applyForkConfirmReply, forgetForkConfirm, requestForkConfirmation } from "../fork-confirm.js"
import type { ForkConfirmFormPort } from "../fork-confirm.js"
import type { EffectiveConfig } from "./contracts.js"
import { beginAutoRun, clearAutoRun, forkConfirmTracker, forkConfirmedSessions, runBySession, touchCappedMap } from "./ledger.js"
import { isSessionDisabled } from "./settings.js"

export function createConsent(host: unknown, effectiveCfg: EffectiveConfig, subagentSessions: Set<string>) {
  // ---- fork confirmation (session.created asks first when forkConfirm is on) --
  // The host form API is optional. When it is missing or create() fails we do
  // NOT fork silently: the session is marked "prompted" and the context hook
  // hands the model an in-band instruction to ask the user first.
  const formDomain = (host as { session?: { form?: Record<string, unknown> } } | null)?.session?.form
  const formCreate = formDomain && typeof formDomain.create === "function"
    ? (formDomain.create as (input: unknown) => Promise<{ id?: unknown }>)
    : null
  const forkFormApi: ForkConfirmFormPort | null =
    formCreate && formDomain ? { create: (input) => formCreate.call(formDomain, input) } : null
  const formCancel = formDomain && typeof formDomain.cancel === "function"
    ? (formDomain.cancel as (input: unknown) => Promise<unknown>)
    : null
  const cancelForkForms = (sid: string, formIDs: string[]): void => {
    if (!formCancel || !formDomain) return
    for (const formID of formIDs) {
      void Promise.resolve()
        .then(() => formCancel.call(formDomain, { sessionID: sid, formID }))
        .catch(() => { /* already answered/cancelled — nothing to do */ })
    }
  }
  /**
   * session.created entry point: fork immediately only when confirmation is off,
   * otherwise create the boolean form and wait for form.replied(fork:true).
   */
  const requestAutoRunFork = async (sessionID: string): Promise<string> => {
    const sid = sessionID || "default"
    // Subagents never fork: only the user's own (root) session may be asked.
    if (subagentSessions.has(sid)) return "skipped"
    const eff = effectiveCfg(sid)
    return requestForkConfirmation({
      sessionID: sid,
      forkConfirm: eff.forkConfirm !== false,
      autoRun: eff.autoRun !== false,
      disabled: isSessionDisabled(sid),
      hasRun: runBySession.has(sid),
      tracker: forkConfirmTracker,
      form: forkFormApi,
      begin: () => beginAutoRun(effectiveCfg(sid), sid),
    })
  }
  /** session reset: run ledger + pending injection + pending confirm form. */
  const resetAutoRunSession = (sid: string): void => {
    cancelForkForms(sid, clearAutoRun(sid))
  }
  /** Confirm state only (session re-enable): never touches an existing run. */
  const dropForkConfirmSession = (sid: string): void => {
    cancelForkForms(sid, forgetForkConfirm(forkConfirmTracker, sid).formIDs)
  }
  const recordForkConsent = (sid: string): void => {
    touchCappedMap(forkConfirmedSessions, sid, true)
    dropForkConfirmSession(sid)
  }
  /** form.replied: fork only on an explicit yes from the form's own session. */
  const resolveForkFormReply = (formID: string, sessionID: string, answer: unknown): string => {
    const res = applyForkConfirmReply(forkConfirmTracker, formID, sessionID, answer)
    if (res.status === "fork" && res.sessionID) {
      // A delegated child session is never allowed to fork, even if a stale
      // form somehow answered yes.
      if (subagentSessions.has(res.sessionID) || !beginAutoRun(effectiveCfg(res.sessionID), res.sessionID)) return "skipped"
      recordForkConsent(res.sessionID)
    }
    return res.status
  }
  /** form.cancelled: drop the mapping, never fork. */
  const resolveForkFormCancel = (formID: string, sessionID: string): string =>
    applyForkConfirmCancel(forkConfirmTracker, formID, sessionID).status
  return { requestAutoRunFork, resetAutoRunSession, dropForkConfirmSession, recordForkConsent, resolveForkFormReply, resolveForkFormCancel }
}
export type Consent = ReturnType<typeof createConsent>
