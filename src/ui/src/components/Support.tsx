import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { api } from '../api';
import { locale, t } from '../i18n';
import { openNativeBrowser } from '../deviceBrowser';
import { NavIcon, type NavIconName } from './NavIcon';
import { ListSkeleton, LoadError } from './Page';

/** A computer starts typing at once; a phone shows the whole dialog first, its keyboard only once the box is tapped. */
const typingFirst = () => matchMedia("(pointer: fine)").matches;
/** Opened, a dialog focuses its first box (raising a phone's keyboard over its buttons): on a phone it keeps the focus itself. */
function showDialog(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  const phone = !typingFirst();
  dialog.toggleAttribute("autofocus", phone);
  dialog.showModal();
  // WebKit honours the dialog's autofocus; Chromium still focuses the first box.
  if (phone && document.activeElement !== dialog) { dialog.tabIndex = -1; dialog.focus(); }
}

/** The address opens in the device's browser in the app, in a new tab elsewhere. */
const openOutside = (e: MouseEvent<HTMLAnchorElement>) => { if (openNativeBrowser(e.currentTarget.href)) e.preventDefault(); };

/** A question or feedback to the administrator, or the request to delete the account. */
function SupportDialog({kind, onClose}: {kind: 'privacy' | 'deletion'; onClose: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [id, setId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const deletion = kind === 'deletion';
  useEffect(() => { showDialog(dialog.current); }, []);
  return <dialog ref={dialog} className="support-dialog" aria-labelledby="support-title" onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={e => {
      e.preventDefault(); if (busy || id) return;
      setBusy(true); setError(null);
      void api.supportRequest({kind, note}).then(r => setId(r.id)).catch(err => setError(err instanceof Error ? err.message : String(err))).finally(() => setBusy(false));
    }}>
      <h2 id="support-title">{deletion ? t.support.deletion : t.support.ask}</h2>
      {id ? <p role="status">{t.support.success}<code>{id}</code></p> : <>
        <p className="muted">{deletion ? t.support.deletionInfo : t.support.askInfo}</p>
        <label className="field"><span>{t.support.note}</span><textarea autoFocus={typingFirst()} value={note} onChange={e => setNote(e.target.value)} placeholder={t.support.noteHint} maxLength={2000} required rows={4}/></label>
        <p className="support-links"><a href="/privacy.html" target="_blank" rel="noreferrer" onClick={openOutside}>{t.support.privacy}</a>{deletion && <a href="/account-deletion.html" target="_blank" rel="noreferrer" onClick={openOutside}>{t.support.deletionPage}</a>}</p>
      </>}
      {error && <p role="alert" className="banner error">{error}</p>}
      <div className="support-actions"><button className="ghost" type="button" disabled={busy} onClick={onClose}>{id ? t.support.close : t.support.cancel}</button>{!id && <button className={deletion ? 'danger' : 'primary'} disabled={busy || !note.trim()}>{busy ? t.support.sending : deletion ? t.support.deletion : t.support.send}</button>}</div>
    </form>
  </dialog>;
}

/**
 * After a 👎: what was wrong, if the person wants to say (it is recorded with the vote), and,
 * only if they choose, a report of the reply, which goes to the support queue like any report.
 */
export function FeedbackDialog({taskId, onClose}: {taskId: string; onClose: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [note, setNote] = useState('');
  const [report, setReport] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{reportId: string | null} | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { showDialog(dialog.current); }, []);
  return <dialog ref={dialog} className="support-dialog" aria-labelledby="feedback-title" onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={e => {
      e.preventDefault(); if (busy || done) return;
      setBusy(true); setError(null);
      void (async () => {
        if (note.trim()) await api.setFeedback(taskId, 'down', note);
        const reportId = report ? (await api.supportRequest({kind: 'content', taskId, note})).id : null;
        setDone({reportId});
      })().catch(err => setError(err instanceof Error ? err.message : String(err))).finally(() => setBusy(false));
    }}>
      <h2 id="feedback-title">{t.support.feedbackTitle}</h2>
      {done ? <p role="status">{done.reportId ? <>{t.support.success}<code>{done.reportId}</code></> : t.support.feedbackThanks}</p> : <>
        <p className="muted">{report ? t.support.reportInfo : t.support.feedbackInfo}</p>
        <label className="field"><span>{t.support.note}</span><textarea autoFocus={typingFirst()} value={note} onChange={e => setNote(e.target.value)} placeholder={t.support.feedbackHint} maxLength={2000} required={report} rows={4}/></label>
        <label className="check-row"><input type="checkbox" checked={report} onChange={e => setReport(e.target.checked)}/><span>{t.support.alsoReport}</span></label>
      </>}
      {error && <p role="alert" className="banner error">{error}</p>}
      <div className="support-actions"><button className="ghost" type="button" disabled={busy} onClick={onClose}>{done ? t.support.close : t.support.cancel}</button>{!done && <button className="primary" disabled={busy || (report && !note.trim())}>{busy ? t.support.sending : t.support.send}</button>}</div>
    </form>
  </dialog>;
}

/** Account controls shared by member and owner configuration pages: each opens at once what it names. */
export function AccountPrivacySettings() {
  const [open, setOpen] = useState<'privacy' | 'deletion' | null>(null);
  // The account's email; an account from before email has only its name (its placeholder email stays hidden).
  const [account, setAccount] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api.session(controller.signal).then(s => setAccount(s.email ?? s.username), () => undefined);
    return () => controller.abort();
  }, []);
  return <>
    {account && <p className="page-intro account-signed-in">{t.support.signedInAs(account)}</p>}
    <section className="settings-card settings-entries" aria-label={t.support.account}>
      <AccountEntry icon="chat" title={t.support.ask} about={t.support.askInfo} onClick={() => setOpen('privacy')}/>
      <a className="settings-entry" href="/privacy.html" target="_blank" rel="noreferrer" onClick={openOutside} aria-labelledby="account-privacy">
        <span className="settings-entry-icon" aria-hidden="true"><NavIcon name="shield"/></span>
        <span className="settings-entry-text"><span id="account-privacy">{t.support.privacy}</span><span className="settings-entry-about">{t.support.privacyAbout}</span></span>
        <span className="settings-entry-chevron" aria-hidden="true">›</span>
      </a>
      <AccountEntry icon="trash" title={t.support.deletion} about={t.support.deletionAbout} danger onClick={() => setOpen('deletion')}/>
    </section>
    <p className="muted tiny account-limitations">{t.support.limitations}</p>
    {open && <SupportDialog kind={open} onClose={() => setOpen(null)}/>}
  </>;
}

function AccountEntry({icon, title, about, danger, onClick}: {icon: NavIconName; title: string; about: string; danger?: boolean; onClick: () => void}) {
  return <button type="button" className="settings-entry" aria-labelledby={`account-${icon}`} aria-describedby={`account-${icon}-about`} onClick={onClick}>
    <span className="settings-entry-icon" aria-hidden="true"><NavIcon name={icon}/></span>
    <span className="settings-entry-text"><span id={`account-${icon}`} className={danger ? 'danger-text' : undefined}>{title}</span><span id={`account-${icon}-about`} className="settings-entry-about">{about}</span></span>
    <span className="settings-entry-chevron" aria-hidden="true">›</span>
  </button>;
}

type SupportRequest = Awaited<ReturnType<typeof api.supportQueue>>['requests'][number];
const said = (err: unknown) => err instanceof Error ? err.message : String(err);

/** The owner's queue: requests waiting for an outcome, those done, then the votes on replies. */
export function SupportSettings() {
  const [requests, setRequests] = useState<SupportRequest[] | null>(null);
  const [feedback, setFeedback] = useState<Awaited<ReturnType<typeof api.feedbackQueue>>['feedback'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const load = () => { setError(null); return api.supportQueue().then(r => setRequests(r.requests)).catch(err => setError(said(err))); };
  const loadFeedback = () => { setFeedbackError(null); return api.feedbackQueue().then(r => setFeedback(r.feedback)).catch(err => setFeedbackError(said(err))); };
  useEffect(() => { void load(); void loadFeedback(); }, []);
  return <div className="support-settings">
    <section className="settings-card" aria-label={t.support.queue}>
      <div className="settings-section-head"><p>{t.support.queueInfo}</p></div>
      {error ? <LoadError text={error} onRetry={() => void load()}/> : !requests ? <ListSkeleton label={t.common.loading} rows={2}/> : !requests.length ? <p className="muted">{t.support.empty}</p> : null}
      {requests?.map(r => <RequestItem key={r.id} request={r} onReviewed={load}/>)}
    </section>
    <section className="settings-group" aria-labelledby="support-feedback-title"><h3 id="support-feedback-title">{t.support.feedbackQueue}</h3>
      <div className="settings-card">
        <div className="settings-section-head"><p>{t.support.feedbackQueueInfo}</p></div>
        {feedbackError ? <LoadError text={feedbackError} onRetry={() => void loadFeedback()}/> : !feedback ? <ListSkeleton label={t.common.loading} rows={2}/> : !feedback.length ? <p className="muted">{t.support.feedbackEmpty}</p> : null}
        {feedback?.map(f => <article key={f.id} className="support-request">
          <strong>{f.rating === 'up' ? '👍' : '👎'} {t.support.ratings[f.rating]} · {f.account_username ?? f.id}</strong>
          <p className="tiny muted">{new Date(f.updated_at).toLocaleString(locale)} · {f.title}</p>
          {f.note && <p className="support-note">{f.note}</p>}
          {f.content && <details><summary>{f.title}</summary><pre>{f.content}</pre></details>}
        </article>)}
      </div>
    </section>
  </div>;
}

function RequestItem({request: r, onReviewed}: {request: SupportRequest; onReviewed: () => Promise<void>}) {
  const [decision, setDecision] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = r.status === 'pending';
  const form = <form onSubmit={e => {
    e.preventDefault(); if (busy) return; setBusy(true); setError(null);
    void api.reviewSupport(r.id, decision).then(() => { setDecision(''); return onReviewed(); }).catch(err => setError(said(err))).finally(() => setBusy(false));
  }}>
    <label className="field"><span>{t.support.decision}</span><textarea value={decision} onChange={e => setDecision(e.target.value)} maxLength={2000} required rows={2}/></label>
    {error && <p role="alert" className="banner error">{error}</p>}
    <button className="ghost" disabled={busy || !decision.trim()}>{t.support.review}</button>
  </form>;
  return <article className="support-request">
    <div className="support-request-head"><strong>{t.support.kinds[r.kind]} · {r.account_username || r.username || r.id}</strong>
      <span className={`pill${pending ? ' warn' : ''}`}>{pending ? t.support.pending : t.support.reviewed}</span></div>
    <p className="tiny muted">{new Date(r.created_at).toLocaleString(locale)} · {r.account_email || r.email}</p>
    <p className="support-note">{r.note}</p>
    {r.content && <details><summary>{r.title}</summary><pre>{r.content}</pre></details>}
    {r.decision && <p className="support-note support-decision">{r.decision}</p>}
    {pending ? form : <details><summary>{t.support.review}</summary>{form}</details>}
  </article>;
}
