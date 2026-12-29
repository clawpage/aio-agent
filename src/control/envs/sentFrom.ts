/**
 * Where a message was sent from: what the console it was typed in says of itself, fixed when the message
 * arrives and kept with it (tasks.client_platform, tasks.sent_from). The agent is told exactly this and
 * never works it out from which devices happen to be online.
 */
export interface SentFrom {
  /** x-client-platform: ios, android, mac, pwa, web. */
  platform: string;
  /** The app's own device, when it is linked to the account: its name, and its environment id when it is one. */
  name?: string;
  env?: string;
  /** In a browser: which one, on which system. */
  browser?: string;
  /** The device's own system time zone (IANA) as the message left it. */
  timeZone?: string;
}

const APPS: Record<string, string> = { ios: "iPhone", android: "Android phone", mac: "Mac" };

/** "Chrome on Windows" from a user agent; only what it really says. */
export function browserOf(userAgent: string): string | undefined {
  const browser = /\bEdg/.test(userAgent) ? "Edge" : /\bFirefox\/|\bFxiOS\//.test(userAgent) ? "Firefox" : /\bChrome\/|\bCriOS\//.test(userAgent) ? "Chrome" : /\bSafari\//.test(userAgent) ? "Safari" : null;
  const system = /iPhone/.test(userAgent) ? "an iPhone" : /iPad/.test(userAgent) ? "an iPad" : /Android/.test(userAgent) ? "Android" : /Windows/.test(userAgent) ? "Windows"
    // An iPad asks for desktop pages under a Mac's name.
    : /Macintosh/.test(userAgent) ? (browser === "Safari" ? "a Mac or an iPad" : "a Mac") : /CrOS/.test(userAgent) ? "ChromeOS" : /Linux/.test(userAgent) ? "Linux" : null;
  return browser && system ? `${browser} on ${system}` : browser ?? (system ? `a browser on ${system}` : undefined);
}

/** The same in one or two sentences for the agent; "" when the message says nothing (a scheduled run, a hand-back). */
export function sentFromLine(from: SentFrom | null, online?: (env: string) => boolean): string {
  if (!from) return "";
  const zone = from.timeZone ? ` That device's system time zone is ${from.timeZone}.` : "";
  return placeLine(from, online) + zone;
}
function placeLine(from: SentFrom, online?: (env: string) => boolean): string {
  const app = APPS[from.platform];
  const known = " (recorded with the message, not inferred: the device the user is on)";
  if (!app) return `This message was sent from ${from.platform === "pwa" ? "the console installed as a web app" : "the console in a web browser"}${from.browser ? `: ${from.browser}` : ""}${known}. It is not one of the user's linked devices as far as can be told.`;
  if (!from.name) return `This message was sent from the app on ${app === "Android phone" ? "an" : "a"} ${app}${known}. It did not say which one, so do not take it for a device that is listed.`;
  const on = from.env && online ? online(from.env) : undefined;
  return `This message was sent from the app on the user's ${app} "${from.name}"${from.env ? ` (${from.env})` : ""}${known}.${on === true ? " It is online: prefer it for what concerns this device." : on === false ? " It has gone offline since." : ""}`;
}
