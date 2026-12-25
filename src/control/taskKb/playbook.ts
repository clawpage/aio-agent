import type { Db } from "../db.js";
import { tokenize } from "../tasks/recall.js";

/**
 * Experience cards (docs/EXPERIENCE.md): what a `procedure` node holds beyond its claims.
 * When it applies, the shortest steps that worked, the pitfalls met on the way (from failed
 * tasks too) and how to tell it is really done. The kernel writes them; this module reads
 * them, keeps count of how following them turned out, and picks the one a new task gets.
 */

export interface PlaybookStep { text: string; task: string }
export interface PlaybookPitfall { symptom: string; cause: string; fix: string; task: string }
export interface Playbook {
  when: string;
  notWhen: string;
  env: string;
  /** Specific words a request for this uses; one of them in a message is a match. */
  keywords: string[];
  steps: PlaybookStep[];
  pitfalls: PlaybookPitfall[];
  check: string;
}

export const CARD_LIMITS = { chars: 1500, steps: 12, pitfalls: 10, keywords: 10, files: 12, fileChars: 60_000 } as const;
export const CARD_VERDICTS = ["confirmed", "revised", "failed", "unused"] as const;
/** This many failures in a row and a card is no longer handed out. */
const STOP_AFTER_FAILURES = 3;
const STALE_MS = 60 * 86_400_000;
/** How much of a title's weight (rare words count more) a message must share for its card to be given in full. */
const TITLE_COVERAGE = 0.13;
const TITLE_WORDS = 2;

export type CardState = "trial" | "reliable" | "doubtful" | "stopped";
export interface CardRecord { state: CardState; version: number; successes: number; failures: number; lastUsed: number | null; stale: boolean }

export function parsePlaybook(json: string | null | undefined): Playbook | null {
  if (!json) return null;
  try { return JSON.parse(json) as Playbook; } catch { return null; }
}

/** How a card has done, from the uses the maintainer judged. Only the current version's count. */
export function cardRecord(db: Db, nodeId: string, flagged = false, now = Date.now()): CardRecord {
  const node = db.prepare("SELECT playbook_json, playbook_version, updated_at FROM kb_nodes WHERE id=?").get(nodeId) as { playbook_json: string | null; playbook_version: number; updated_at: number };
  const uses = db.prepare("SELECT verdict, given_at FROM kb_uses WHERE node_id=? AND version=? AND verdict IN ('confirmed','failed') ORDER BY given_at DESC").all(nodeId, node.playbook_version) as Array<{ verdict: string; given_at: number }>;
  const confirmed = uses.filter((u) => u.verdict === "confirmed").length;
  const streak = uses.findIndex((u) => u.verdict !== "failed");
  const failuresInARow = streak < 0 ? uses.length : streak;
  // Its steps came from a task that succeeded: that is the first success.
  const successes = confirmed + (parsePlaybook(node.playbook_json)?.steps.length ? 1 : 0);
  const lastUsed = uses[0]?.given_at ?? null;
  const state: CardState = failuresInARow >= STOP_AFTER_FAILURES ? "stopped" : failuresInARow || flagged ? "doubtful" : successes >= 2 ? "reliable" : "trial";
  return { state, version: node.playbook_version, successes, failures: uses.length - confirmed, lastUsed, stale: now - (lastUsed ?? node.updated_at) > STALE_MS };
}

const HOW: Record<Exclude<CardState, "stopped">, string> = {
  trial: "trial: it worked once; use it as a lead and check each step as you go",
  reliable: "reliable: follow it as written and only do its check at the end",
  doubtful: "doubtful: it failed or was corrected last time; expect a step not to hold and work that step out again",
};

/** The card as an executor reads it. */
export function renderPlaybook(p: Playbook): string {
  return [
    `When: ${p.when}${p.notWhen ? ` Not for: ${p.notWhen}` : ""}`,
    ...(p.env ? [`Environment: ${p.env}`] : []),
    ...(p.steps.length ? [`Steps:\n${p.steps.map((s, i) => `${i + 1}. ${s.text}`).join("\n")}`] : []),
    ...(p.pitfalls.length ? [`Pitfalls:\n${p.pitfalls.map((x) => `- ${x.symptom} → ${x.cause} → ${x.fix}`).join("\n")}`] : []),
    ...(p.check ? [`Done when: ${p.check}`] : []),
  ].join("\n");
}

export interface PickedCard { id: string; version: number; text: string }

/**
 * The one experience card that fits a message, in full, or null when none fits clearly: a
 * wrong card costs more than none. A procedure without a card yet gives its claims instead.
 */
export function pickCard(db: Db, ownerId: string, query: string, filesDir: string): PickedCard | null {
  const terms = [...new Set(tokenize(query.slice(0, 2000)))].slice(0, 48);
  if (!terms.length) return null;
  const words = new Set(terms);
  const message = query.normalize("NFKC").toLowerCase();
  const rows = db.prepare(`SELECT n.id, n.title, n.summary, n.playbook_json, n.playbook_version, -bm25(kb_search, 0, 0, 2.0, 1.0) AS score FROM kb_search JOIN kb_nodes n ON n.id=kb_search.node_id
    WHERE kb_search MATCH ? AND n.owner_id=? AND n.status='active' AND n.kind='procedure' ORDER BY score DESC LIMIT 12`)
    .all(terms.map((t) => `"${t}"`).join(" OR "), ownerId) as Array<{ id: string; title: string; summary: string; playbook_json: string | null; playbook_version: number; score: number }>;
  const total = (db.prepare("SELECT count(*) AS n FROM kb_search WHERE owner_id=?").get(ownerId) as { n: number }).n;
  const holding = db.prepare("SELECT count(*) AS n FROM kb_search WHERE kb_search MATCH ? AND owner_id=?");
  const weights = new Map<string, number>();
  const weight = (t: string) => {
    if (!weights.has(t)) weights.set(t, Math.log(1 + total / (1 + (holding.get(`"${t}"`, ownerId) as { n: number }).n)));
    return weights.get(t)!;
  };
  const fits = rows.map((r) => {
    const book = parsePlaybook(r.playbook_json);
    const title = [...new Set(tokenize(r.title))];
    const shared = title.filter((t) => words.has(t));
    const sum = (list: string[]) => list.reduce((a, t) => a + weight(t), 0);
    const coverage = shared.length >= TITLE_WORDS ? sum(shared) / sum(title) : 0;
    const keywords = (book?.keywords ?? []).filter((k) => message.includes(k.toLowerCase())).length;
    return { ...r, book, keywords, coverage };
  }).filter((r) => r.keywords > 0 || r.coverage >= TITLE_COVERAGE).sort((a, b) => b.keywords - a.keywords || b.coverage - a.coverage || b.score - a.score);
  for (const r of fits) {
    const flagged = !!db.prepare("SELECT 1 FROM kb_packets WHERE owner_id=? AND target=? AND kind='propose' AND status='pending' AND type IN ('correct','outdated','wrong') LIMIT 1").get(ownerId, r.id);
    const record = cardRecord(db, r.id, flagged);
    if (record.state === "stopped") continue;
    let body: string;
    if (r.book) body = renderPlaybook(r.book);
    else {
      const claims = (db.prepare("SELECT text FROM kb_claims WHERE node_id=? AND status='active' ORDER BY updated_at DESC").all(r.id) as Array<{ text: string }>).map((c) => `- ${c.text}`);
      body = r.summary;
      for (const c of claims) { if (body.length + c.length > CARD_LIMITS.chars) break; body += `\n${c}`; }
    }
    const files = (db.prepare("SELECT name FROM kb_files WHERE node_id=? ORDER BY name").all(r.id) as Array<{ name: string }>).map((f) => f.name);
    const text = [
      `${r.title} (${r.id}; ${HOW[record.state]}${record.stale ? "; not used for 60 days, so check that it still holds" : ""})`,
      body,
      ...(files.length ? [`Files (copies kept with the card, in ${filesDir}/${r.id}/; copy one into this task's directory before changing it): ${files.join(", ")}`] : []),
    ].join("\n");
    return { id: r.id, version: r.playbook_version, text };
  }
  return null;
}

/** A task was given this card. A supplement of the same task keeps the first record. */
export function recordCardUse(db: Db, card: PickedCard, taskId: string): void {
  db.prepare("INSERT OR IGNORE INTO kb_uses (node_id, task_id, version, given_at) VALUES (?,?,?,?)").run(card.id, taskId, card.version, Date.now());
}

export interface CardUse { node: string; title: string; version: number; verdict: string | null }
/** The cards a task was given and nobody has judged yet. */
export function openUses(db: Db, ownerId: string, taskId: string): CardUse[] {
  return db.prepare(`SELECT u.node_id AS node, n.title, u.version, u.verdict FROM kb_uses u JOIN kb_nodes n ON n.id=u.node_id
    WHERE u.task_id=? AND u.verdict IS NULL AND n.owner_id=? AND n.status='active'`).all(taskId, ownerId) as unknown as CardUse[];
}
