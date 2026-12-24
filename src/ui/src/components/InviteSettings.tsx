import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { Invite } from "../types";
import { ListSkeleton, LoadError } from "./Page";
import { locale, t } from "../i18n";

const day = (ms: number) => new Date(ms).toLocaleDateString(locale);

const isOpen = (i: Invite) => i.usedAt === null && i.revokedAt === null;

function stateOf(i: Invite): string {
  if (i.usedAt !== null) return t.settings.invite.usedBy(i.usedBy ?? t.settings.invite.deletedAccount, day(i.usedAt));
  if (i.revokedAt !== null) return t.settings.invite.revoked(day(i.revokedAt));
  return t.settings.invite.unused(day(i.createdAt));
}

/** One-time register codes: generate one per request mailed in, send it back, and see who used which. */
export function InviteSettings() {
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try { setInvites((await api.invites()).invites); }
    catch (err) { setError(err instanceof Error ? err.message : t.settings.invite.loadFailed); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const copy = async (code: string) => {
    try { await navigator.clipboard.writeText(code); setCopied(code); }
    catch { setError(t.settings.invite.copyFailed); }
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.createInvite(note);
      setNote("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.settings.invite.createFailed);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (code: string) => {
    setError(null);
    try { await api.revokeInvite(code); await load(); }
    catch (err) { setError(err instanceof Error ? err.message : t.settings.invite.revokeFailed); }
  };

  return (
    <section className="settings-card invite-settings" aria-label={t.settings.invite.title}>
      <div className="settings-section-head">
        <h3>{t.settings.invite.title}</h3>
        <p>{t.settings.invite.intro}</p>
      </div>
      <form className="invite-new" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t.settings.invite.notePlaceholder} maxLength={200} aria-label={t.settings.invite.noteLabel} />
        <button type="submit" className="primary" disabled={busy}>{busy ? t.settings.invite.creating : t.settings.invite.create}</button>
      </form>
      {error && (invites ? <p className="banner error" role="alert">{error}</p> : <LoadError text={error} onRetry={() => void load()}/>)}
      {!invites && !error && <ListSkeleton label={t.common.loading} rows={2}/>}
      {invites && invites.length === 0 && <p className="muted tiny">{t.settings.invite.empty}</p>}
      {invites && invites.length > 0 && (
        <ul className="invite-list">
          {/* Codes that can still be handed out first. */}
          {[...invites.filter(isOpen), ...invites.filter((i) => !isOpen(i))].map((i) => {
            const open = isOpen(i);
            return (
              <li key={i.code} className={open ? "" : i.usedAt !== null ? "used" : "revoked"}>
                <div className="invite-main">
                  <code>{i.code}</code>
                  <span className={`muted tiny state-dot${i.usedAt !== null ? " on" : ""}`}>{stateOf(i)}{i.note ? ` · ${i.note}` : ""}</span>
                </div>
                {open && (
                  <div className="invite-actions">
                    <button type="button" className="ghost" onClick={() => void copy(i.code)}>{copied === i.code ? t.settings.invite.copied : t.settings.invite.copy}</button>
                    <button type="button" className="link danger-text" onClick={() => void revoke(i.code)}>{t.settings.invite.revoke}</button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
