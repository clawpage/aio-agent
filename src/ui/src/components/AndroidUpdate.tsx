import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ANDROID_PACKAGE_URL, ANDROID_VERSION, androidOutdated } from "../androidUpdate";
import { openDeviceBrowser } from "../deviceBrowser";
import { askDeviceTools, hasDeviceTools, listenDeviceTools, type NativeTools } from "../deviceTools";
import { t } from "../i18n";
import { PopupPresence, PopupSurface } from "./PopupMotion";

const SHOWN_KEY = "aio.androidUpdate";

/**
 * Gets the newest side-loaded app: downloaded by the app itself, which then opens Android's installer. An app from
 * before it could (0.1.11 and earlier) has the package opened in the phone's browser.
 */
function UpdateButton({ native, className }: { native: NativeTools; className?: string }) {
  const words = t.app.android.update;
  const [failed, setFailed] = useState(false);
  const update = native.update?.version === ANDROID_VERSION ? native.update : undefined;
  const start = () => {
    setFailed(false);
    if (!native.update) return openDeviceBrowser(ANDROID_PACKAGE_URL);
    void askDeviceTools({ type: "update", version: ANDROID_VERSION }).catch(() => setFailed(true));
  };
  const downloading = update?.state === "downloading";
  return <>
    {(failed || update?.state === "failed") && <p className="banner error" role="alert">{words.failed}</p>}
    <button type="button" className={className} disabled={downloading} onClick={start}>
      {downloading ? words.downloading(update.percent) : update?.state === "ready" ? words.install : words.get}
    </button>
  </>;
}

/** The configuration page's line about the side-loaded app's own version. */
export function AndroidUpdateItem({ native }: { native: NativeTools }) {
  const words = t.app.android.update;
  const outdated = androidOutdated(native);
  return <li aria-label={words.title}>
    <strong>{words.title}</strong>
    <span className="muted tiny" role="status">{[native.app && words.current(native.app), outdated ? words.available(ANDROID_VERSION) : words.latest].filter(Boolean).join(" · ")}</span>
    {outdated && <UpdateButton native={native} className="ghost"/>}
  </li>;
}

/** Once per version, when the console opens in an older side-loaded app: that a newer one is out, and the way to it. */
export function AndroidUpdateNotice() {
  const words = t.app.android.update;
  const [native, setNative] = useState<NativeTools | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!hasDeviceTools("android")) return;
    let live = true;
    void askDeviceTools({ type: "status" }).then((state) => {
      if (!live || !androidOutdated(state)) return;
      try {
        if (localStorage.getItem(SHOWN_KEY) === ANDROID_VERSION) return;
        localStorage.setItem(SHOWN_KEY, ANDROID_VERSION);
      } catch { return; /* it could not be remembered, and would come back every time */ }
      setNative(state);
      setOpen(true);
    }, () => undefined);
    return () => { live = false; };
  }, []);
  useEffect(() => open ? listenDeviceTools(setNative) : undefined, [open]);
  return <PopupPresence>{open && native && createPortal(<PopupSurface className="modal-backdrop">
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="android-update-title">
      <h3 id="android-update-title">{words.available(ANDROID_VERSION)}</h3>
      <p>{words.notice}</p>
      <div className="modal-actions android-update-actions">
        <button type="button" className="ghost" onClick={() => setOpen(false)}>{words.later}</button>
        <UpdateButton native={native} className="primary"/>
      </div>
    </div>
  </PopupSurface>, document.body)}</PopupPresence>;
}
