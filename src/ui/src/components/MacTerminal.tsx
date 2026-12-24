import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { t } from "../i18n";
import type { MacShellStatus } from "../types";
import { InlineLoading } from "./Brand";
import { EmptyState, LoadError } from "./Page";
import { hasDeviceLink, listenDeviceLink, setMacShell, type NativeLink } from "../deviceLink";

/** The terminal's state is read again this often while the app is shown. */
const POLL_MS = 4000;

/**
 * The workspace's Mac Terminal: whether the agent may use the terminal on the
 * account's Mac (bin/mac-shell.mjs, aio_mac_native's terminal tools). Only the Mac app on that Mac
 * switches it, so the switch is here only inside the app, on a Mac this account
 * linked; anywhere else the app shows its state.
 */
export function MacTerminal({ active, onLinkMac }: { active: boolean; onLinkMac: () => void }) {
  const inApp = hasDeviceLink();
  const [status, setStatus] = useState<MacShellStatus | null>(null);
  /** The first reading failed: not the same as a Mac that is away. */
  const [error, setError] = useState<string | null>(null);
  const [native, setNative] = useState<NativeLink | null>(null);
  /** This account's links, to know whether the link this Mac holds is one of them. */
  const [linkIds, setLinkIds] = useState<string[]>([]);
  /** The switch as the person just set it, until the app (restarting its bridge) reports the same. */
  const [wanted, setWanted] = useState<boolean | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await api.macShellStatus());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    void refresh();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [active, refresh]);
  useEffect(() => {
    if (!inApp || !active) return;
    void api.deviceLinks().then((res) => setLinkIds(res.links.map((l) => l.id)), () => undefined);
    // The app reports its bridge; a restart (the switch) or a reconnect shows in the state too.
    return listenDeviceLink((next) => { setNative(next); void refresh(); });
  }, [inApp, active, refresh]);
  useEffect(() => { if (wanted !== null && native?.shell === wanted) setWanted(null); }, [native?.shell, wanted]);

  // This Mac holds one of the account's links, and its app knows the switch (one from before the terminal does not report it).
  const here = Boolean(native?.linkId && linkIds.includes(native.linkId) && typeof native.shell === "boolean");
  const on = here ? wanted ?? native!.shell! : status?.state === "ready" && status.enabled;

  if (!status && !here) {
    return (
      <div className="ws-state">
        {error ? <LoadError text={error} onRetry={() => void refresh()}/> : <InlineLoading label={t.macTerminal.loading}/>}
      </div>
    );
  }
  if (!here && status && status.state !== "ready") {
    return (
      <section className="ws-state" aria-label={t.macTerminal.title}>
        <div role="status">
          <EmptyState
            icon="laptop"
            title={t.macTerminal.titles[status.state]}
            action={status.state === "unlinked"
              ? <button type="button" className="primary" onClick={onLinkMac}>{t.macTerminal.linkMac}</button>
              : <button type="button" className="ghost" onClick={onLinkMac}>{t.macTerminal.manage}</button>}
          >
            {t.macTerminal[status.state]}
          </EmptyState>
        </div>
      </section>
    );
  }
  return (
    <div className="mac-terminal">
      <section className="mac-terminal-card" aria-label={t.macTerminal.title}>
        <p className={`mac-terminal-state ${on ? "on" : ""}`} role="status">{on ? t.macTerminal.on : t.macTerminal.off}</p>
        {here
          ? <label className="mac-terminal-toggle switch-row">
            <span>{t.macTerminal.toggle}</span>
            <input type="checkbox" checked={on} onChange={(event) => { setWanted(event.target.checked); setMacShell(event.target.checked); }} />
          </label>
          : <p>{t.macTerminal.onlyInApp}</p>}
        {status?.state === "ready" && !status.tmux && <p className="banner" role="alert">{t.macTerminal.noTmux}</p>}
        <p className="muted">{t.macTerminal.caution}</p>
        <details>
          <summary>{t.macTerminal.more}</summary>
          <p className="muted">{t.macTerminal.hint}</p>
          <p className="muted">{t.macTerminal.watch}</p>
        </details>
      </section>
    </div>
  );
}
