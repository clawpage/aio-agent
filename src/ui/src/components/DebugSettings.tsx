import { useDebugMode } from "../debugMode";
import { t } from "../i18n";

/** Owner-only debug switch (this browser only): shows the dispatch log of each message in the main session. */
export function DebugSettings() {
  const [on, setOn] = useDebugMode();
  return (
    <label className="settings-row switch-row">
      <span className="settings-row-text">
        <span id="debug-title" className="settings-row-title">{t.app.debug.title}</span>
        <span id="debug-about" className="settings-row-about">{t.app.debug.description}</span>
      </span>
      <input type="checkbox" checked={on} aria-labelledby="debug-title" aria-describedby="debug-about" onChange={(event) => setOn(event.target.checked)} />
    </label>
  );
}
