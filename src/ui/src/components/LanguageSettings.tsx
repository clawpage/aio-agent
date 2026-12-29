import { useEffect, useState } from "react";
import { AccountPrivacySettings } from "./Support";
import { PushSettings } from "./PushSettings";
import { IphoneSettings, useIphoneEntry } from "./IphoneSettings";
import { AndroidSettings, useAndroidEntry } from "./AndroidSettings";
import { MacPhoneLinks, useMacEntry } from "./MacPhoneLinks";
import { SettingsPages, type SettingsSection } from "./SettingsLayout";
import { ProfileSettings } from "./ProfileSettings";
import { SecuritySettings } from "./SecuritySettings";
import { ModelKeySettings } from "./ModelKeySettings";
import type { Profile } from "../types";
import { api } from "../api";
import { InlineLoading } from "./Brand";
import { LOCALE_NAMES, locale, setLocale, t, type Locale } from "../i18n";

/** The account remembers the choice too (scheduled runs and the voice gadget answer in it); the switch never waits on that. */
function chooseLocale(next: Locale) {
  if (next !== locale) void api.setAccountLocale(next).catch(() => undefined);
  setLocale(next);
}

/**
 * A member's share of today's tokens, as a share only; when used up, when it comes back (src/control/quota.ts).
 * The card is there from the start; only its figure waits on the answer (a dash if none comes).
 */
function QuotaSettings() {
  const [quota, setQuota] = useState<{ percent: number; resetsAt: number } | null | undefined>(undefined);
  const [ownKey, setOwnKey] = useState(false);
  useEffect(() => { void api.quota().then(q => { setQuota(q.limited ? q : null); setOwnKey(!q.limited && q.ownKey === true); }, () => setQuota(null)); }, []);
  return <section className="settings-card" aria-label={t.settings.quota.title}>
    <div className="settings-section-head"><h3>{t.settings.quota.title}</h3></div>
    {ownKey ? <p className="muted tiny">{t.settings.quota.ownKey}</p> : <div className="quota-meter"><progress max={100} value={quota?.percent ?? 0} aria-label={t.settings.quota.title}/>
      {quota === undefined ? <InlineLoading label={t.common.loading}/> : <strong>{quota ? `${quota.percent}%` : "—"}</strong>}</div>}
    {quota && quota.percent >= 100 && <p className="muted tiny" role="status">{t.settings.quota.exceeded(new Date(quota.resetsAt).toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }))}</p>}
  </section>;
}

/** Member account controls: this component never requests owner settings. */
export function MemberSettings({ section, onOpen, onBack, onProfile, onLogout }: { section?: string; onOpen: (section?: string) => void; onBack: () => void; onProfile?: (profile: Profile) => void; onLogout: () => void }) {
  const iphone = useIphoneEntry();
  const android = useAndroidEntry();
  const mac = useMacEntry();
  const sections: SettingsSection[] = [
    { id: "profile", icon: "user", group: "assistant", title: t.profile.title, page: () => <ProfileSettings onSaved={onProfile}/> },
    ...(mac ? [{ id: "mac", icon: "laptop", group: "devices", title: "Mac", status: mac.status, page: () => <div className="settings-card"><MacPhoneLinks/></div> } satisfies SettingsSection] : []),
    ...(iphone ? [{ id: "iphone", icon: "phone", group: "devices", title: t.app.iphone.label, page: () => <IphoneSettings/> } satisfies SettingsSection] : []),
    ...(android ? [{ id: "android", icon: "phone", group: "devices", title: t.app.android.label, page: () => <AndroidSettings/> } satisfies SettingsSection] : []),
    { id: "models", icon: "sliders", group: "assistant", title: t.settings.modelKeys.title, page: () => <ModelKeySettings/> },
    { id: "security", icon: "vault", group: "account", title: t.settings.security.title, page: () => <SecuritySettings/> },
    { id: "account", icon: "shield", group: "account", title: t.support.account, page: () => <AccountPrivacySettings/> },
  ];
  return <SettingsPages sections={sections} section={section} onOpen={onOpen} onBack={onBack} onLogout={onLogout} top={<QuotaSettings/>} switches={<><PushSettings/><LanguageSettings/></>}/>;
}

/** The console's language (this browser only), on owner and member pages: each choice is named in its own language. */
export function LanguageSettings() {
  return (
    <section className="settings-row" aria-label={t.settings.language.title}>
      <div className="settings-row-text">
        <h3>{t.settings.language.title}</h3>
        <p>{t.settings.language.description}</p>
      </div>
      <select aria-label={t.settings.language.title} value={locale} onChange={event => chooseLocale(event.target.value as Locale)}>
        {Object.entries(LOCALE_NAMES).map(([id, name]) => <option key={id} value={id} lang={id}>{name}</option>)}
      </select>
    </section>
  );
}
