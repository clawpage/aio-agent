/**
 * The Mac app's phone link (src/ui/tauri, `mac` in lib.rs): the console asks the
 * app to link this Mac with a token its account just issued, or to unlink it,
 * and the app reports how its phone bridge is doing. Only the app's main frame on
 * the console origin has this handler; a browser never does.
 */
/** Messages are JSON strings, which the app reads without unpacking Objective-C objects. */
type LinkBridge = { postMessage(message: string): void };
type LinkWindow = Window & { webkit?: { messageHandlers?: { aioDeviceLink?: LinkBridge } } };

export type NativeLinkState = "off" | "preparing" | "starting" | "connecting" | "online" | "offline" | "error" | "revoked";

export interface NativeLink {
  state: NativeLinkState;
  /** The link this Mac holds, when it holds one. */
  linkId?: string;
  /** This Mac's name, offered as the link's name. */
  name?: string;
  /** While preparing: the step being downloaded; on error: what failed. */
  detail?: string;
  /** Whether the agent may use this Mac's terminal; an app from before the switch leaves it out. */
  shell?: boolean;
}

function bridge(): LinkBridge | undefined {
  return (window as LinkWindow).webkit?.messageHandlers?.aioDeviceLink;
}

export function hasDeviceLink(): boolean {
  return Boolean(bridge());
}

let macLink: string | null = null;
/** The link of the Mac this console's app runs on, as the app last said. */
export const macLinkId = (): string | null => macLink;

/** Follow the app's state; asks for it at once. */
export function listenDeviceLink(callback: (link: NativeLink) => void): () => void {
  const listener = (event: Event) => {
    const link = (event as CustomEvent<NativeLink>).detail;
    macLink = link.linkId ?? null;
    callback(link);
  };
  window.addEventListener("aio-device-link", listener);
  bridge()?.postMessage(JSON.stringify({ type: "status" }));
  return () => window.removeEventListener("aio-device-link", listener);
}

export function linkThisMac(token: string, linkId: string): void {
  bridge()?.postMessage(JSON.stringify({ type: "link", token, linkId }));
}

export function unlinkThisMac(): void {
  bridge()?.postMessage(JSON.stringify({ type: "unlink" }));
}

/** The person removed this Mac: it stays unlinked until they link it themselves. */
const UNLINKED_KEY = "aio.mac.unlinked";
export function keepMacUnlinked(unlinked: boolean): void {
  try { if (unlinked) localStorage.setItem(UNLINKED_KEY, "1"); else localStorage.removeItem(UNLINKED_KEY); } catch { /* not kept */ }
}
function macKeptUnlinked(): boolean {
  try { return localStorage.getItem(UNLINKED_KEY) !== null; } catch { return true; }
}

/** Which step the app is at or failed at, as a fixed word: never the message itself, which carries addresses. */
export function macLinkStep(detail: string | undefined): string {
  if (!detail) return "none";
  const site = /^download failed: https:\/\/([a-z0-9.-]{1,40})\//.exec(detail)?.[1];
  if (site) return `download ${site}`;
  return ["Node.js", "Android platform-tools", "mobile-mcp", "checksum mismatch", "npm ci failed", "scrcpy server download failed", "unsupported processor", "phone bridge stopped", "fatal"].find((known) => detail.startsWith(known)) ?? "other";
}

/** From asking for a link until the app reports one: an older "off" still on its way must not make a second. */
let linking = false;

/**
 * The Mac this app runs on belongs to the signed-in account. A link that is not among the account's
 * is dropped: whoever linked it before would keep reaching its phones, the AI's Chrome and its
 * terminal; nothing is dropped when the account's links cannot be read. A Mac with no link gets one,
 * unless the person removed it here or elsewhere. Its terminal stays off until switched on. `report` hears
 * each stage the app reaches.
 */
export function syncMacLink(ownLinks: () => Promise<string[]>, create: (name: string) => Promise<{ token: string; id: string }>, report?: (state: NativeLinkState, step: string) => void): (() => void) | undefined {
  if (!hasDeviceLink()) return undefined;
  let checked: string | undefined, over = false;
  const reported = new Set<string>();
  const stop = listenDeviceLink(({ state, linkId, name, detail }) => {
    const step = macLinkStep(detail);
    // Each stage once: a link that drops and returns all day says nothing new.
    if (state !== "off" && !reported.has(`${state} ${step}`)) { reported.add(`${state} ${step}`); report?.(state, step); }
    if (state === "revoked") keepMacUnlinked(true);
    if (!linkId) {
      if (state !== "off" || linking || macKeptUnlinked()) return;
      linking = true;
      // Handed over even if the account signed out meanwhile: the next one to sign in drops it.
      void create(name ?? "").then(({ token, id }) => linkThisMac(token, id), () => { linking = false; });
      return;
    }
    linking = false;
    if (linkId === checked) return;
    checked = linkId;
    void ownLinks().then((ids) => { if (!over && !ids.includes(linkId)) unlinkThisMac(); }, () => { checked = undefined; });
  });
  return () => { over = true; stop(); };
}

/** Let the agent use this Mac's terminal, or not: the app keeps the choice and restarts its bridge. */
export function setMacShell(enabled: boolean): void {
  bridge()?.postMessage(JSON.stringify({ type: "shell", enabled }));
}
