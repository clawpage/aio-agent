import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ClawpageSignIn } from "./components/ClawpageSignIn";
import { locale, t } from "./i18n";
import { captureCampaign } from "./analytics";
import { build } from "./bootTiming";
import "./theme.css";
import "./styles.css";

// The start guard (public/boot.js) learns the app's script arrived and runs.
(window as Window & { __aioStarted?: boolean }).__aioStarted = true;

// The page speaks the chosen language: its lang (fonts, screen readers), the tab title and the home-screen name.
document.documentElement.lang = locale;
document.title = t.app.brand.name;
document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute("content", t.app.brand.name);

// The theme the app starts in (MainApp's own first choice), set before the first paint:
// the loading screen then matches the page that came before it, with no flash between.
document.documentElement.dataset.theme ??= matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";

// The worker opens the console from the last page that loaded, fast and without a network (public/sw.js),
// and keeps the deployed one for next time. Not in dev, where the page is rebuilt on every change.
// The page may have finished loading while the console's language was still on its way (i18n/index.ts).
const onceLoaded = (run: () => void) => { if (document.readyState === "complete") run(); else addEventListener("load", run); };
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  onceLoaded(() => void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined));
  // Opening the console clears this device's notifications: it now shows what they said.
  const clearNotifications = () => {
    if (document.visibilityState !== "visible") return;
    void navigator.serviceWorker.getRegistration("/").then((registration) => registration?.getNotifications?.())
      .then((notifications) => notifications?.forEach((notification) => notification.close())).catch(() => undefined);
  };
  onceLoaded(clearNotifications);
  document.addEventListener("visibilitychange", clearNotifications);
}

// A part loaded later (the other pages, diagrams, charts, video) that the server no longer has: the console is
// from a build older than the one deployed since. Load the current one, at most once in a while, so a
// file that is really missing cannot reload the page over and over. A part a poor network lost is not that:
// the page stays, and what needed the part asks again.
let checkingBuild = false;
addEventListener("vite:preloadError", () => {
  if (checkingBuild) return;
  checkingBuild = true;
  void (async () => {
    const KEY = "aio-reloaded-for-build";
    try {
      if (Date.now() - Number(sessionStorage.getItem(KEY) || 0) < 5 * 60_000) return;
      const html = await (await fetch("/", { cache: "no-store" })).text();
      if (!html.includes("/assets/") || html.includes(`/${build()}.js`)) return;
      sessionStorage.setItem(KEY, String(Date.now()));
      location.reload();
    } catch { /* not reachable now, or nothing stored */ } finally { checkingBuild = false; }
  })();
});

// On a poor network the stylesheet can fail while the script arrives, leaving an unstyled page.
// Once the page has settled, a stylesheet that did not load is asked for again, a few times.
// (A browser may keep a sheet for a file that failed, whose rules it refuses to show.)
function loaded(link: HTMLLinkElement) {
  try { return Boolean(link.sheet?.cssRules.length); } catch { return false; }
}
function retryStyles(link: HTMLLinkElement, attempt: number) {
  if (loaded(link) || attempt > 3) return;
  const again = link.cloneNode() as HTMLLinkElement;
  again.href = `${link.href.split("?")[0]}?retry=${attempt}`;
  again.addEventListener("error", () => setTimeout(() => retryStyles(again, attempt + 1), attempt * 1000));
  link.replaceWith(again);
}
const checkStyles = () => document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]').forEach((link) => retryStyles(link, 1));
onceLoaded(checkStyles);

const container = document.getElementById("root");
if (!container) throw new Error("#root not found");
captureCampaign();
createRoot(container).render(
  <StrictMode>
    {/* Signing in to a clawpage stands apart from the console: no account address, no task inbox. */}
    {location.pathname === "/clawpage-sso" ? <ClawpageSignIn /> : <App />}
  </StrictMode>,
);
