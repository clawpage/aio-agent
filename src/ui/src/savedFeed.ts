import type { Task } from "./types";
import { pathUser } from "./userPath";

/**
 * The main session as this device last showed it, kept so that opening the console draws it at once
 * and asks the server behind it: far away, the answers that opening otherwise waits for take seconds.
 * One account's (the last one signed in here), dropped when it signs out, its session ends or
 * somebody else signs in. Without storage the console simply opens as before.
 */
export interface SavedFeed {
  username: string;
  role: "owner" | "member";
  version: string;
  tasks: Task[];
  nextBefore: number | null;
  savedAt: number;
}

const KEY = "aio.savedFeed";
/** The version alone: public/boot.js names it when it asks for the feed, so an unchanged one answers in a few bytes. */
const VERSION_KEY = "aio.savedFeed.version";
const MAX_CHARS = 1_500_000;
const MAX_AGE_MS = 14 * 24 * 3600_000;
/** A busy feed changes every few seconds; it is written at most this often, and when the page is left. */
const WRITE_MS = 3000;

let opened: SavedFeed | null | undefined;

/** What the console opens with; null without a session cookie, or when the address names another account. Read once. */
export function savedConsole(): SavedFeed | null {
  if (opened !== undefined) return opened;
  opened = null;
  try {
    if (!/(?:^|;\s*)pa_csrf=/.test(document.cookie)) return null;
    const kept = JSON.parse(localStorage.getItem(KEY) ?? "null") as SavedFeed | null;
    if (!kept || typeof kept.username !== "string" || typeof kept.version !== "string" || !Array.isArray(kept.tasks) || !kept.tasks.length) return null;
    const at = pathUser();
    if (Date.now() - kept.savedAt > MAX_AGE_MS || (at && at !== kept.username)) return null;
    opened = kept;
  } catch { /* nothing kept */ }
  return opened;
}

let waiting: SavedFeed | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function write(): void {
  clearTimeout(timer);
  timer = undefined;
  if (!waiting) return;
  const text = JSON.stringify(waiting);
  const version = waiting.version;
  waiting = null;
  try {
    if (text.length > MAX_CHARS) throw new Error("too large");
    localStorage.setItem(KEY, text);
    localStorage.setItem(VERSION_KEY, version);
  } catch { forgetFeed(); }
}

export function saveFeed(feed: Omit<SavedFeed, "savedAt">): void {
  waiting = { ...feed, savedAt: Date.now() };
  timer ??= setTimeout(write, WRITE_MS);
}

export function forgetFeed(): void {
  waiting = null;
  clearTimeout(timer);
  timer = undefined;
  opened = null;
  try { localStorage.removeItem(KEY); localStorage.removeItem(VERSION_KEY); } catch { /* nothing kept */ }
}

if (typeof addEventListener === "function") addEventListener("pagehide", write);
