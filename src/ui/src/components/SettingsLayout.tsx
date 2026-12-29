import { useRef, type ReactNode } from "react";
import { t } from "../i18n";
import { useSwipeBack } from "../useSwipeBack";
import { NavIcon, type NavIconName } from "./NavIcon";

/** One configuration page behind an entry: its title, its content, and the way back to the entries. */
export interface SettingsSection {
  id: keyof typeof t.settings.page.about;
  title: string;
  /** A word after the title in the entry, such as the file it edits. */
  note?: string;
  /** How it is doing right now, shown in place of what the entry is about. */
  status?: string;
  page: () => ReactNode;
  icon: NavIconName;
  group: SettingsGroup;
}

/** What the entries are about, in the order they are shown; a group without entries is left out. */
const GROUPS = ["assistant", "devices", "account", "admin"] as const;
type SettingsGroup = (typeof GROUPS)[number];

/**
 * The configuration page: its entries, each opening a page of its own at `/settings/<id>`, and the
 * switches that need no page (`switches`), then signing out and the console's version. An unknown
 * section shows the entries.
 */
export function SettingsPages({ sections, section, onOpen, onBack, onLogout, top, switches }: {
  sections: SettingsSection[];
  section?: string;
  onOpen: (section?: string) => void;
  onBack: () => void;
  onLogout: () => void;
  /** Above the entries (a member's share of today's tokens). */
  top?: ReactNode;
  switches: ReactNode;
}) {
  const open = sections.find((s) => s.id === section);
  const page = useRef<HTMLElement>(null);
  // On a phone the page behind an entry goes back the way an app's page does.
  useSwipeBack({ enabled: !!open && matchMedia("(max-width: 900px)").matches, page, onBack: () => onOpen() });
  if (open) {
    // Not a named region: the card inside already is, under the same name.
    return <section ref={page} className="settings settings-subpage">
      <header className="settings-head">
        <button type="button" className="ghost settings-back" aria-label={t.settings.page.backToSettings} onClick={() => onOpen()}><NavIcon name="back"/><span>{t.settings.page.title}</span></button>
        <h2>{open.title}</h2>
      </header>
      <div className="settings-body">{open.page()}</div>
    </section>;
  }
  return <section className="settings" aria-label={t.settings.page.title}>
    <header className="settings-head"><h2>{t.settings.page.title}</h2><span className="spacer"/><button type="button" className="ghost" onClick={onBack}>{t.settings.page.back}</button></header>
    <div className="settings-body">
      {top}
      <nav className="settings-nav" aria-label={t.settings.page.entries}>
        {GROUPS.map((group) => {
          const entries = sections.filter((s) => s.group === group);
          return entries.length > 0 && <section key={group} className="settings-group" aria-labelledby={`settings-group-${group}`}>
            <h3 id={`settings-group-${group}`}>{t.settings.page.groups[group]}</h3>
            <div className="settings-card settings-entries">
              {entries.map((s) => <button type="button" key={s.id} className="settings-entry" aria-labelledby={`settings-entry-${s.id}`} aria-describedby={`settings-about-${s.id}`} onClick={() => onOpen(s.id)}>
                <span className="settings-entry-icon" aria-hidden="true"><NavIcon name={s.icon}/></span>
                <span className="settings-entry-text">
                  <span id={`settings-entry-${s.id}`}>{s.title}{s.note && <span className="settings-file-label">{s.note}</span>}</span>
                  <span id={`settings-about-${s.id}`} className="settings-entry-about">{s.status ?? t.settings.page.about[s.id]}</span>
                </span>
                <span className="settings-entry-chevron" aria-hidden="true">›</span>
              </button>)}
            </div>
          </section>;
        })}
      </nav>
      <section className="settings-group" aria-labelledby="settings-group-device"><h3 id="settings-group-device">{t.settings.page.thisDevice}</h3><div className="settings-card settings-entries">{switches}</div></section>
      <div className="settings-card settings-entries"><button type="button" className="settings-entry settings-logout" onClick={onLogout}>{t.nav.logout}</button></div>
      <p className="settings-version muted tiny">{t.settings.page.version(String(import.meta.env.VITE_AIO_UI_VERSION ?? "dev"))}</p>
    </div>
  </section>;
}
