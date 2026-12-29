import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { DeviceLink } from "../types";
import { locale, t } from "../i18n";
import { EmptyState, ListSkeleton, LoadError } from "./Page";
import { hasDeviceLink, keepMacUnlinked, linkThisMac, listenDeviceLink, unlinkThisMac, type NativeLink } from "../deviceLink";

const POLL_MS = 5000;
const day = (ms: number) => new Date(ms).toLocaleDateString(locale);

/** What the AI can do on an online Mac right now: the proof that it is an environment, not only connected. */
function usesText(l: DeviceLink): string | null {
  if (!l.online || !l.uses) return null;
  const names = l.uses.flatMap((u) => u === "browser" ? [t.phone.link.uses.browser] : u === "shell" ? [t.phone.link.uses.shell] : []);
  return names.length ? t.phone.link.uses.ready(names.join(t.phone.link.uses.and)) : t.phone.link.uses.none;
}

/** How this Mac is doing, in the app's words while it is not connected. */
function nativeText(native: NativeLink): string {
  return t.phone.link.state[native.state] + (native.detail ? ` · ${native.detail}` : "");
}

/**
 * The configuration page's Mac entry: offered inside the Mac app, or once the account linked a Mac, with
 * the state of this Mac (in the app) or of the account's Macs. Null: no entry.
 */
export function useMacEntry(): { status: string } | null {
  const inApp = hasDeviceLink();
  const [links, setLinks] = useState<DeviceLink[] | null>(null);
  const [native, setNative] = useState<NativeLink | null>(null);
  useEffect(() => inApp ? listenDeviceLink(setNative) : undefined, [inApp]);
  useEffect(() => {
    let live = true;
    const load = () => { if (!document.hidden) api.deviceLinks().then((r) => { if (live) setLinks(r.links); }, () => undefined); };
    load();
    const timer = inApp ? setInterval(load, POLL_MS) : undefined;
    return () => { live = false; clearInterval(timer); };
  }, [inApp]);
  if (!inApp) return links?.length ? { status: t.phone.link.entryWeb(links.filter((l) => l.online).length, links.length) } : null;
  if (!native) return { status: t.phone.link.entry };
  const mine = links?.find((l) => l.id === native.linkId);
  return { status: t.phone.link.entryThis((mine && usesText(mine)) ?? nativeText(native)) };
}

/**
 * Phones and Chrome on a Mac (the workspace's Phone app): the Macs this account linked, and,
 * inside the Mac app, the switch that links this one. Every account sees only its
 * own links. Also the configuration page's Mac entry. `onChange` is told when a link appears, connects or goes.
 */
export function MacPhoneLinks({ onChange }: { onChange?: () => void }) {
  const inApp = hasDeviceLink();
  const [links, setLinks] = useState<DeviceLink[] | null>(null);
  const [native, setNative] = useState<NativeLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setLinks((await api.deviceLinks()).links); setLoadError(null); }
    catch (err) { setLoadError(err instanceof Error ? err.message : t.phone.link.loadFailed); }
  }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);
  // The app reports its bridge; a change in the connection shows in the list too.
  useEffect(() => inApp ? listenDeviceLink((next) => {
    setNative(next);
    if (next.state === "online" || next.state === "revoked") { void load(); onChange?.(); }
  }) : undefined, [inApp, load, onChange]);

  const thisMac = native?.linkId && links?.some((l) => l.id === native.linkId) ? native.linkId : null;

  const link = async () => {
    setBusy(true);
    setError(null);
    try {
      const created = await api.createDeviceLink(native?.name ?? "");
      keepMacUnlinked(false);
      linkThisMac(created.token, created.link.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.phone.link.linkFailed);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setError(null);
    try {
      await api.deleteDeviceLink(id);
      if (id === native?.linkId) { keepMacUnlinked(true); unlinkThisMac(); }
      await load();
      onChange?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.phone.link.removeFailed);
    }
  };

  const stateText = (l: DeviceLink) => {
    if (l.id === thisMac && native) return nativeText(native);
    return l.online ? t.phone.link.online : l.lastSeenAt ? t.phone.link.lastSeen(day(l.lastSeenAt)) : t.phone.link.neverSeen;
  };

  return (
    <section className="phone-links invite-settings" aria-label={t.phone.link.title}>
      <div className="settings-section-head">
        <h3>{t.phone.link.title}</h3>
        <p>{inApp ? t.phone.link.introApp : t.phone.link.introWeb}</p>
      </div>
      {inApp && !thisMac && (
        <div className="invite-new">
          <button type="button" className="primary" disabled={busy || !native} onClick={() => void link()}>{busy ? t.phone.link.linking : t.phone.link.link}</button>
        </div>
      )}
      {error && <p className="banner error" role="alert">{error}</p>}
      {loadError && <LoadError text={loadError} onRetry={() => void load()}/>}
      {!links && !loadError && <ListSkeleton label={t.common.loading} rows={2}/>}
      {links && links.length === 0 && (inApp
        ? <p className="muted">{t.phone.link.empty}</p>
        : <EmptyState icon="laptop" title={t.phone.link.empty}>{t.phone.link.howTo}</EmptyState>)}
      {links && links.length > 0 && (
        <ul className="invite-list">
          {links.map((l) => (
            <li key={l.id}>
              <div className="invite-main">
                <strong><span className={`phone-dot ${l.online ? "live" : ""}`} aria-hidden="true"/>{l.name || t.phone.link.unnamed}{l.id === thisMac ? ` ${t.phone.link.thisMac}` : ""}</strong>
                <span className="muted tiny" role="status">{stateText(l)} · {t.phone.link.linkedOn(day(l.createdAt))}</span>
                {usesText(l) && <span className="muted tiny">{usesText(l)}</span>}
                {l.id === thisMac && native?.state === "preparing" && <span className="muted tiny">{t.phone.link.preparingHint}</span>}
                {l.id === thisMac && native?.state === "error" && <span className="muted tiny">{t.phone.link.errorHint}</span>}
              </div>
              <div className="invite-actions">
                <button type="button" className="link danger-text" onClick={() => void remove(l.id)}>{t.phone.link.remove}</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {inApp && thisMac && <>
        <p className="muted tiny" role="note">{t.phone.link.usbHint}</p>
        <details className="phone-link-more">
          <summary>{t.phone.link.browserMore}</summary>
          <p className="muted tiny">{t.phone.link.browserHint}</p>
        </details>
      </>}
    </section>
  );
}
