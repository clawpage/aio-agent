import { useEffect, useState } from "react";
import { api } from "../api";
import type { KeyProvider, ModelKeys } from "../types";
import { InlineLoading } from "./Brand";
import { LoadError } from "./Page";
import { t } from "../i18n";

const PROVIDERS: KeyProvider[] = ["openai", "anthropic"];
const PROVIDER_NAMES: Record<KeyProvider, string> = { openai: "OpenAI", anthropic: "Anthropic" };
const HARNESS_NAMES: Record<KeyProvider, string> = { openai: "Codex", anthropic: "Claude Code" };
const KEY_PLACEHOLDERS: Record<KeyProvider, string> = { openai: "sk-…", anthropic: "sk-ant-api…" };
/** Picked when a key is first used, if it reaches it. */
const DEFAULT_MODELS: Record<KeyProvider, string> = { openai: "gpt-6.2-sol", anthropic: "claude-sonnet-5-5" };

/** A member's own model keys, and whether its tasks run on one of them or on the platform. */
export function ModelKeySettings() {
  const M = t.settings.modelKeys;
  const [data, setData] = useState<ModelKeys | null>(null);
  const [provider, setProvider] = useState<KeyProvider | "">("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [drafts, setDrafts] = useState<Record<KeyProvider, string>>({ openai: "", anthropic: "" });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  /** The card acted on last: what came of it is said there, next to the button. */
  const [acted, setActed] = useState<"keys" | "use">("keys");

  const show = (next: ModelKeys) => {
    setData(next);
    setProvider(next.choice?.provider ?? "");
    setModel(next.choice?.model ?? "");
    setEffort(next.choice?.effort ?? "");
  };
  const run = async (act: () => Promise<ModelKeys>, done?: string, card: "keys" | "use" = "keys") => {
    setActed(card); setBusy(true); setError(null); setSaved(null);
    try { show(await act()); if (done) setSaved(done); return true; }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); return false; }
    finally { setBusy(false); }
  };
  useEffect(() => { void run(api.modelKeys); }, []);

  const models = provider ? data?.keys[provider]?.models ?? [] : [];
  const efforts = models.find((m) => m.id === model)?.efforts ?? [];
  const pickProvider = (next: KeyProvider | "") => {
    setSaved(null); setProvider(next); setEffort("");
    const options = next ? data?.keys[next]?.models ?? [] : [];
    setModel((options.find((m) => next && m.id === DEFAULT_MODELS[next]) ?? options[0])?.id ?? "");
  };
  const changed = data && (provider !== (data.choice?.provider ?? "") || model !== (data.choice?.model ?? "") || effort !== (data.choice?.effort ?? ""));

  if (!data) return <section className="settings-card" aria-label={M.title}>
    {error ? <LoadError text={error} onRetry={() => void run(api.modelKeys)}/> : <InlineLoading label={t.common.loading}/>}
  </section>;
  const outcome = error ? <p className="banner error" role="alert">{error}</p> : saved ? <p className="banner ok" role="status">{saved}</p> : null;
  return <>
    <section className="settings-card" aria-label={M.keysTitle}>
      <div className="settings-section-head own-title"><h3>{M.keysTitle}</h3><p>{M.keysIntro}</p></div>
      <div className="settings-fields">
        {PROVIDERS.map((p) => {
          const key = data.keys[p], label = M.keyLabel(PROVIDER_NAMES[p]);
          return <form key={p} className="model-key" onSubmit={(e) => { e.preventDefault(); void run(() => api.modelKeySave(p, drafts[p]), M.keySaved).then((ok) => { if (ok) setDrafts((d) => ({ ...d, [p]: "" })); }); }}>
            <label htmlFor={`model-key-${p}`}>{label}</label>
            <div className="model-key-row">
              <input id={`model-key-${p}`} type="password" value={drafts[p]} onChange={(e) => setDrafts((d) => ({ ...d, [p]: e.target.value }))} placeholder={KEY_PLACEHOLDERS[p]} autoComplete="off" spellCheck={false} disabled={busy}/>
              <button type="submit" className={key ? "ghost" : "primary"} disabled={busy || !drafts[p].trim()}>{key ? M.replaceKey : M.saveKey}</button>
            </div>
            <div className="model-key-state"><span className={`muted tiny${key ? " state-dot on" : ""}`}>{key ? M.savedKey(key.hint) : M.usedFor(HARNESS_NAMES[p])}</span>
              {key && <button type="button" className="link danger-text" aria-label={M.removeLabel(label)} disabled={busy} onClick={() => { if (window.confirm(M.removeConfirm(label))) void run(() => api.modelKeyDelete(p), M.keyRemoved); }}>{M.remove}</button>}</div>
          </form>;
        })}
      </div>
      {acted === "keys" && outcome}
    </section>
    <section className="settings-card" aria-label={M.useTitle}>
      <div className="settings-section-head own-title"><h3>{M.useTitle}</h3><p>{M.useIntro}</p></div>
      <div className="settings-fields">
        <label className="field"><span>{M.source}</span>
          <select aria-label={M.source} value={provider} disabled={busy} onChange={(e) => pickProvider(e.target.value as KeyProvider | "")}>
            <option value="">{M.platform}</option>
            {PROVIDERS.map((p) => <option key={p} value={p} disabled={!data.keys[p]}>{M.own(HARNESS_NAMES[p], PROVIDER_NAMES[p])}{data.keys[p] ? "" : M.needsKey}</option>)}
          </select></label>
        {provider && <>
          <label className="field"><span>{t.settings.run.model}</span>
            <select aria-label={t.settings.run.model} value={model} disabled={busy} onChange={(e) => { setSaved(null); setModel(e.target.value); }}>
              {models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select></label>
          <label className="field"><span>{t.settings.run.effort}</span>
            <select aria-label={t.settings.run.effort} value={effort} disabled={busy} onChange={(e) => { setSaved(null); setEffort(e.target.value); }}>
              <option value="">{t.settings.run.effortAuto}</option>
              {efforts.map((v) => <option key={v} value={v}>{t.settings.run.efforts[v] ?? v}</option>)}
            </select></label>
          <p className="muted tiny">{M.billing(PROVIDER_NAMES[provider])}</p>
        </>}
      </div>
      {acted === "use" && outcome}
      <div className="settings-actions"><span className="spacer"/><button type="button" className="primary" disabled={busy || !changed || (!!provider && !model)}
        onClick={() => void run(() => api.modelChoice(provider ? { provider, model, effort: effort || null } : { provider: null }), M.choiceSaved, "use")}>{t.settings.run.save}</button></div>
    </section>
  </>;
}
