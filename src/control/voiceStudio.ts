import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import type { AppContext } from "./context.js";
import type { Logger } from "../common/logger.js";
import { requireWorkspaceFilePath } from "./documents/paths.js";
import { chunkText, detectLanguage, readWav, sandboxSpeechFiles, writeWav, type SpeechFiles } from "./ttsTool.js";

/**
 * The voice studio: voices made from a description or a recording, kept by name, and spoken with a
 * chosen delivery. Offered to the accounts the owner lists (`PA_VOICE_STUDIO_ACCOUNTS`) as one MCP
 * server on the member gateway, next to the plain reader every account has (ttsTool.ts).
 *
 * The models (Qwen3-TTS 1.7B) run on the host's GPU behind deploy/voice-studio/server.py, which only the
 * control plane can call; it keeps nothing. One makes a voice from words (who, and in what mood), the other
 * speaks steadily with a voice it is given, and takes no words about the mood. So a mood is made with the
 * first and any further text is said with what came out. Each piece is heard back by the speech recognizer
 * (`PA_ASR_URL`) and made once more when it was misread. An account's voices are files in its own data directory,
 * found only through its own token, so no account can hear, name or use another's.
 */

const TIMEOUT_MS = 1_200_000;
/** One chunk, model start included. */
const REQUEST_TIMEOUT_MS = 270_000;
const MAX_CHARS = 1_500;
const CHUNK_CHARS = 120;
const MAX_VOICES = 50;
const MAX_NOTE = 200;
const MAX_NAME = 40;
const REFERENCE_SECONDS = { min: 3, max: 30 };
const MAX_REFERENCE_BYTES = 8 * 1024 * 1024;
/** Silence between two chunks, and between two paragraphs. */
const GAP_MS = 280;
const PARAGRAPH_MS = 550;
const MAX_PAUSE_MS = 10_000;

/** The voices every granted account has (deploy/voice-studio/voices), made with the same model; `says` is what a mood is added to. */
const BUILT_IN: Record<string, { about: string; says: string }> = {
  girl: { about: "young woman, clear and gently sweet, everyday; the default", says: "二十岁出头的年轻女生，嗓音温柔清甜，音高适中不尖，松弛自然，像和闺蜜聊天，标准普通话，无儿化" }, // i18n-exempt: read by the voice model
  narrator: { about: "woman of about thirty, warm and calm, for narration and audiobooks", says: "三十岁左右的女性，嗓音温和知性，中低音，沉稳从容，像有声书旁白，标准普通话" }, // i18n-exempt: read by the voice model
  boy: { about: "male student, fresh and clear", says: "二十岁的男大学生，清爽干净的少年音，阳光自然，标准普通话" }, // i18n-exempt: read by the voice model
  kid: { about: "little boy, bright and lively, for cartoons", says: "七八岁的可爱小男孩，声音清亮活泼，标准普通话" }, // i18n-exempt: read by the voice model
  uncle: { about: "man in his forties, deep and steady", says: "四十多岁的男性，嗓音低沉醇厚，稳重亲切，标准普通话" }, // i18n-exempt: read by the voice model
  sichuan: { about: "young woman speaking Sichuan dialect", says: "二十出头的四川女生，说地道的四川话，嗓音清甜，俏皮亲切，音高适中" }, // i18n-exempt: read by the voice model
};
const DEFAULT_VOICE = "girl";
const LANGUAGES = ["Chinese", "English", "Japanese", "Korean", "German", "French", "Russian", "Portuguese", "Spanish", "Italian"];
const ASR_TIMEOUT_MS = 20_000;
/** How much of a piece may differ from what was heard before it is made again. */
const MISREAD = 0.06;

const DEFAULT_SAMPLE = "今天的阳光真好，我们去海边走走吧，顺便多拍几张照片。"; // i18n-exempt: read by the voice model

const TOOLS = [
  {
    name: "speak",
    description:
      "Say text with a natural, expressive voice and save it in the workspace as a 24 kHz mono WAV. " +
      `Up to ${MAX_CHARS} characters per call; it takes about as long as the audio lasts, plus a few seconds when the model was at rest or changes, and requests wait their turn. ` +
      "Pass the words exactly as they should be spoken, without Markdown, emoji or stage directions (those go in style). [pause:500ms] inserts a pause.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "What to say" },
        path: { type: "string", description: "Where to save it: an absolute .wav path in this task's folder; if omitted, /home/gem/workspace/audio/" },
        voice: { type: "string", description: `A saved voice's name (voices lists them), or a built-in one: ${Object.entries(BUILT_IN).map(([id, v]) => `${id} (${v.about})`).join("; ")}` },
        description: { type: "string", description: "Instead of voice: who is speaking, in the language of the text, e.g. 年轻女生，温柔甜美，音高适中，标准普通话. A new voice comes out on every call" }, // i18n-exempt: examples for the voice model
        style: { type: "string", description: "Only for a line with a marked mood: emotion, pace, volume, e.g. 开心激动，语速稍快 or 有点害羞，轻声说. The voice then varies slightly; without it, it is steadiest" }, // i18n-exempt: examples for the voice model
        language: { type: "string", enum: LANGUAGES, description: "Detected from the text if omitted" },
      },
      required: ["text"],
    },
  },
  {
    name: "save_voice",
    description:
      "Make a voice and keep it under a name for this account, so that a character or narrator sounds the same every time. Either from a description, or from a recording in the workspace. " +
      "Saves a short sample and returns its path. The same name again replaces the voice; each try from a description comes out a little different, so offer the user two or three under different names when the voice matters.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: `The voice's name, at most ${MAX_NAME} characters` },
        description: { type: "string", description: "Sex and age, timbre, pitch, manner, accent or dialect, in the language it will speak" },
        sample_text: { type: "string", description: "What the sample says, 15 to 60 characters, in the manner the voice will mostly be used" },
        recording: { type: "string", description: `Instead of a description: an absolute path to a clean ${REFERENCE_SECONDS.min} to ${REFERENCE_SECONDS.max} second mono 16-bit WAV of one person speaking (convert and cut it with ffmpeg first)` },
        recording_text: { type: "string", description: "With recording: the exact words said in it; heard automatically if omitted" },
        speaker_agreed: { type: "boolean", description: "With recording: true only when the user said it is their own voice, or that this person agreed to it being used" },
        path: { type: "string", description: "Where to save the sample (.wav); if omitted, /home/gem/workspace/audio/" },
      },
      required: ["name"],
    },
  },
  { name: "voices", description: "This account's saved voices, and the built-in ones.", inputSchema: { type: "object", properties: {} } },
  {
    name: "delete_voice",
    description: "Delete a saved voice for good. Only when the user asks for it.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
];

/** Thread-level MCP wiring for a Codex executor. */
export function voiceThreadServers(cfg: Config): Record<string, unknown> {
  return cfg.voiceStudio ? { aio_voice: { url: cfg.voiceStudio.url, tool_timeout_sec: TIMEOUT_MS / 1000 + 30 } } : {};
}

/** The same for a Claude Code turn (`--mcp-config`). */
export function voiceMcpServers(cfg: Config): Record<string, unknown> {
  return cfg.voiceStudio ? { aio_voice: { type: "http", url: cfg.voiceStudio.url } } : {};
}

export const VOICE_POLICY =
  "This account has the voice studio (aio_voice): use it for all speech (voice-overs, characters, dubbing, stories, reading aloud) instead of aio_tts, which is only for when the studio cannot be reached, and then tell the user the plainer voice was used. " +
  "Start with a built-in voice or a saved one, which are steady and natural: plain text with good punctuation already carries the mood of most lines. Add style only to a line with a marked mood. For another kind of person, or a cartoon or anime character, describe them with save_voice. " +
  "Say sex and age, timbre, manner and pitch; for a voice that sounds like a real person write 音高适中 and 自然, since very sweet or childlike descriptions come out high and artificial and suit only cartoon characters. A dialect goes in the description, with the text written the way it is said there. " + // i18n-exempt: examples for the voice model
  "For standard Mandarin say 标准普通话，无儿化 in the description and leave 儿 endings out of the text. Write numbers, units and abbreviations the way they should be read. Never shift the pitch of a finished file; ffmpeg atempo between 0.85 and 1.25 is fine for pace. " + // i18n-exempt: examples for the voice model
  "When someone other than a built-in voice speaks more than once, or the user will want the same voice again, save_voice first and use its name everywhere: check voices before making a character's voice anew, and give each character its own. " +
  "A voice from a recording is only for the user's own voice or that of someone who agreed. Never imitate an actor, a singer, a public figure or a character from a show or a post from their audio: offer a new voice with a similar temperament, and say that it is one. " +
  "You cannot hear the result, so never claim that it sounds human or natural: check the lengths, say what you asked for, and let the user judge. " +
  "Put each file in your reply as a link on a line of its own, [description](path), which the console shows as a player.";

class VoiceError extends Error {}

export interface VoiceFiles extends SpeechFiles {
  read(path: string): Promise<Buffer>;
}

/** An account's workspace, reached through its own sandbox. */
export function sandboxVoiceFiles(ctx: Pick<AppContext, "container" | "documents">): VoiceFiles {
  return {
    ...sandboxSpeechFiles(ctx),
    async read(file) {
      // The real path, so a symlink cannot name a file outside the workspace.
      const stat = await ctx.documents.stat(file);
      if (!stat.exists || !stat.isFile) throw new VoiceError(`File does not exist: ${file}`);
      if (stat.size > MAX_REFERENCE_BYTES) throw new VoiceError(`The recording is too large: cut it to ${REFERENCE_SECONDS.max} seconds, mono`);
      const res = await ctx.container.fetch(`/v1/file/download?path=${encodeURIComponent(stat.realPath)}`, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`Failed to read the recording (${res.status})`);
      return Buffer.from(await res.arrayBuffer());
    },
  };
}

interface SavedVoice { name: string; from: "description" | "recording"; description: string; text: string; createdAt: number }
interface Account { userId: string; voices: string }
/** Whose voice: a built-in one, or a sample with the words said in it; `says` describes it, when there are words for it. */
interface Reference { voice?: string; wav?: Buffer; text?: string; says: string }
interface Pcm { rate: number; samples: Buffer }

/** The samples without the silence around them, but for a breath of it. */
export function trimSilence(pcm: Pcm): Pcm {
  const loud = (i: number) => Math.abs(pcm.samples.readInt16LE(i * 2)) > 330;
  const n = Math.floor(pcm.samples.length / 2);
  let from = 0;
  let to = n;
  while (from < n && !loud(from)) from += 1;
  if (from === n) return pcm;
  while (to > from && !loud(to - 1)) to -= 1;
  from = Math.max(0, from - Math.round(pcm.rate * 0.04));
  to = Math.min(n, to + Math.round(pcm.rate * 0.1));
  return { rate: pcm.rate, samples: pcm.samples.subarray(from * 2, to * 2) };
}

/** Text as chunks to say, each followed by its silence in ms. */
export function speechPlan(text: string): Array<{ text: string; gapMs: number }> {
  const plan: Array<{ text: string; gapMs: number }> = [];
  // Parentheses are how the model is told a manner: in the text they are only a pause.
  for (const part of text.replace(/\s*[()（）]\s*/g, "，").split(/(\[pause:\s*\d+\s*(?:ms)?\s*\]|\n+)/i)) { // i18n-exempt: punctuation
    const pause = /^\[pause:\s*(\d+)/i.exec(part);
    const last = plan.at(-1);
    if (pause) {
      if (last) last.gapMs = Math.min(Number(pause[1]), MAX_PAUSE_MS);
    } else if (/^\n+$/.test(part)) {
      if (last?.gapMs === GAP_MS) last.gapMs = PARAGRAPH_MS;
    } else for (const chunk of chunkText(part, CHUNK_CHARS)) plan.push({ text: chunk.replace(/^[，,\s]+/, ""), gapMs: GAP_MS });
  }
  if (plan.length) plan.at(-1)!.gapMs = 0;
  return plan;
}

/** The share of `said` that was heard differently, 0 to 1; digits and Latin letters are heard in too many spellings to count. */
export function misread(said: string, heard: string): number {
  const bare = (text: string) => [...text.replace(/[0-9零一二三四五六七八九十百千万点两a-z]/gi, "").replace(/[^\p{L}]/gu, "")]; // i18n-exempt: Chinese numerals
  const [a, b] = [bare(said), bare(heard)];
  if (a.length < 6) return 0;
  let row = b.map((_, i) => i + 1);
  a.forEach((x, i) => {
    let diagonal = i;
    let left = i + 1;
    row = b.map((y, j) => {
      const cost = Math.min(row[j]! + 1, left + 1, diagonal + (x === y ? 0 : 1));
      diagonal = row[j]!;
      left = cost;
      return cost;
    });
  });
  return (row.at(-1) ?? a.length) / a.length;
}

const note = (raw: unknown, what: string): string => {
  const text = typeof raw === "string" ? raw.replace(/[()（）\r\n]+/g, " ").trim() : "";
  if (text.length > MAX_NOTE) throw new VoiceError(`${what} is at most ${MAX_NOTE} characters`);
  return text;
};

export class VoiceStudioGateway {
  #port: number;
  #log: Logger;
  #studioUrl: string;
  #secretsFile: string;
  #asrUrl: string;
  #accounts: string[];
  #workspace: string;
  #usernameOf: (userId: string) => string | null;
  #filesFor: (userId: string) => Promise<VoiceFiles>;
  /** capability token -> account */
  #tokens = new Map<string, Account>();
  /** One job at a time: there is one model. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(opts: {
    port: number;
    log: Logger;
    studioUrl: string;
    secretsFile: string;
    /** The speech recognizer that hears each piece back; without one nothing is checked. */
    asrUrl?: string;
    accounts: string[];
    workspace: string;
    usernameOf: (userId: string) => string | null;
    filesFor: (userId: string) => Promise<VoiceFiles>;
  }) {
    this.#port = opts.port;
    this.#log = opts.log.child("voice-studio");
    this.#studioUrl = opts.studioUrl;
    this.#secretsFile = opts.secretsFile;
    this.#asrUrl = opts.asrUrl ?? "";
    this.#accounts = opts.accounts;
    this.#workspace = opts.workspace.replace(/\/$/, "");
    this.#usernameOf = opts.usernameOf;
    this.#filesFor = opts.filesFor;
  }

  #granted(userId: string): boolean {
    const username = this.#usernameOf(userId);
    return !!username && this.#accounts.includes(username);
  }

  /** Give a listed account's runtime its studio URL. */
  provision(cfg: Config): void {
    if (!this.#studioUrl || !this.#granted(cfg.runtimeUserId!)) return;
    fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
    const file = path.join(cfg.dataDir, "voice-token");
    let token: string;
    try {
      token = fs.readFileSync(file, "utf8").trim();
    } catch {
      token = randomBytes(32).toString("hex");
      fs.writeFileSync(file, token, { mode: 0o600, flag: "wx" });
    }
    this.#tokens.set(token, { userId: cfg.runtimeUserId!, voices: path.join(cfg.dataDir, "voices") });
    cfg.voiceStudio = { url: `http://host.docker.internal:${this.#port}/voice/${token}/mcp` };
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    const match = /^\/voice\/([a-f0-9]{64})\/mcp$/.exec(req.url ?? "");
    const account = match ? this.#tokens.get(match[1]!) : undefined;
    if (!account || !this.#granted(account.userId)) return send(403, { error: "forbidden" });
    if (req.method === "DELETE") return send(200, {});
    if (req.method !== "POST") return send(405, { error: "method not allowed" });
    let body: unknown;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > 64 * 1024) return send(413, { error: "too large" });
        chunks.push(chunk as Buffer);
      }
      body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    } catch {
      return send(400, { error: "bad request" });
    }
    const headers: Record<string, string> = {};
    if (!Array.isArray(body) && (body as { method?: string })?.method === "initialize") headers["mcp-session-id"] = randomUUID();
    const messages = Array.isArray(body) ? body : [body];
    const out = (await Promise.all(messages.map((m) => this.#rpc(account, m)))).filter(Boolean);
    if (!out.length) return send(202, undefined, headers);
    return send(200, Array.isArray(body) ? out : out[0], headers);
  }

  async #rpc(account: Account, message: unknown): Promise<unknown> {
    const { method, id, params } = (message ?? {}) as { method?: string; id?: unknown; params?: Record<string, unknown> };
    if (id === undefined || id === null) return null; // a notification
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    switch (method) {
      case "initialize":
        return reply({
          protocolVersion: (params?.protocolVersion as string) || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "aio_voice", version: "1" },
          instructions: VOICE_POLICY,
        });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call": {
        const name = String(params?.name);
        const args = (params?.arguments ?? {}) as Record<string, unknown>;
        if (name === "speak") return reply(await this.#tool(account, () => this.#speak(account, args)));
        if (name === "save_voice") return reply(await this.#tool(account, () => this.#save(account, args)));
        if (name === "voices") return reply(await this.#tool(account, async () => this.#list(account)));
        if (name === "delete_voice") return reply(await this.#tool(account, async () => this.#delete(account, args)));
        return { jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${name}` } };
      }
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${String(method)}` } };
    }
  }

  async #tool(account: Account, run: () => Promise<string>): Promise<unknown> {
    try {
      return { content: [{ type: "text", text: await run() }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!(err instanceof VoiceError)) this.#log.warn("voice tool failed", { userId: account.userId, error: message });
      return { content: [{ type: "text", text: message }], isError: true };
    }
  }

  async #speak(account: Account, args: Record<string, unknown>): Promise<string> {
    const started = Date.now();
    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!text) throw new VoiceError("Missing text: pass the words to say");
    if (text.length > MAX_CHARS) throw new VoiceError(`text is ${text.length} characters; at most ${MAX_CHARS} per call. Split it into several calls with the same saved voice and join the files with ffmpeg`);
    const plan = speechPlan(text);
    if (!plan.length) throw new VoiceError("text has nothing to say (no letters or digits)");
    const target = this.#target(args.path);
    const style = note(args.style, "style");
    const description = note(args.description, "description");
    const name = typeof args.voice === "string" ? args.voice.trim() : "";
    if (name && description) throw new VoiceError("Pass voice or description, not both; style changes how a voice says it");
    const language = args.language === undefined || args.language === "" ? detectLanguage(text) : String(args.language);
    if (!LANGUAGES.includes(language)) throw new VoiceError(`language must be one of ${LANGUAGES.join(", ")}`);
    const from = description ? undefined : this.#reference(account, name || DEFAULT_VOICE);
    if (from && style && !from.says) throw new VoiceError(`${name} comes from a recording, which has only the manner it was recorded in: leave style out, or save another recording in that mood`);
    const files = await this.#filesFor(account.userId);
    const { pcm, waited } = await this.#turn(() => this.#say(plan, { from, says: description || from!.says, style, language }));
    await files.write(target, writeWav(pcm));
    const seconds = pcm.samples.length / 2 / pcm.rate;
    this.#log.info("speech made", { userId: account.userId, chars: text.length, chunks: plan.length, voice: description ? "described" : !name || Object.hasOwn(BUILT_IN, name) ? name || DEFAULT_VOICE : "saved", style: !!style, language, seconds: Math.round(seconds), waitedMs: waited, ms: Date.now() - started });
    return `Speech saved: ${target} (${seconds.toFixed(1)} s, ${description ? "a new voice; save_voice keeps one" : `voice ${name || DEFAULT_VOICE}`})\nPut it in your reply as a link on a line of its own: [description](${target})`;
  }

  async #save(account: Account, args: Record<string, unknown>): Promise<string> {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name || name.length > MAX_NAME) throw new VoiceError(`name must be 1 to ${MAX_NAME} characters`);
    if (Object.hasOwn(BUILT_IN, name)) throw new VoiceError(`${name} is a built-in voice; choose another name`);
    const description = note(args.description, "description");
    const recording = typeof args.recording === "string" ? args.recording.trim() : "";
    if (!description === !recording) throw new VoiceError("Pass either description or recording");
    const sample = typeof args.sample_text === "string" && args.sample_text.trim() ? args.sample_text.trim() : DEFAULT_SAMPLE;
    if (sample.length > CHUNK_CHARS) throw new VoiceError(`sample_text is at most ${CHUNK_CHARS} characters`);
    const plan = speechPlan(sample);
    if (!plan.length) throw new VoiceError("sample_text has nothing to say");
    const replaced = fs.existsSync(this.#file(account, name, "json"));
    if (!replaced && this.#all(account).length >= MAX_VOICES) throw new VoiceError(`This account already has ${MAX_VOICES} voices; ask the user which to delete`);
    const target = this.#target(args.path);
    const files = await this.#filesFor(account.userId);
    let from: Reference | undefined;
    if (recording) {
      if (args.speaker_agreed !== true) throw new VoiceError("Ask the user first whether this is their own voice, or whether the person agreed to it being used; then pass speaker_agreed");
      const checked = requireWorkspaceFilePath(recording, this.#workspace);
      if (!checked.ok) throw new VoiceError(`recording: ${checked.message}`);
      let pcm: Pcm;
      try {
        pcm = readWav(await files.read(checked.path));
      } catch (err) {
        if (err instanceof VoiceError) throw err;
        throw new VoiceError("recording must be a mono 16-bit WAV; convert it first: ffmpeg -i in -ac 1 -ar 48000 -c:a pcm_s16le out.wav");
      }
      const seconds = pcm.samples.length / 2 / pcm.rate;
      if (seconds < REFERENCE_SECONDS.min || seconds > REFERENCE_SECONDS.max) throw new VoiceError(`recording is ${seconds.toFixed(1)} s long; it must be ${REFERENCE_SECONDS.min} to ${REFERENCE_SECONDS.max} seconds`);
      const wav = writeWav(pcm);
      const said = typeof args.recording_text === "string" && args.recording_text.trim() ? args.recording_text.trim() : await this.#hear(wav);
      if (!said) throw new VoiceError("The words in the recording could not be made out: pass them in recording_text");
      from = { wav, text: said, says: "" };
    }
    const { pcm } = await this.#turn(() => this.#say(plan, { from, says: description, style: "", language: detectLanguage(sample) }));
    // A voice from a description is what it sounded like this once: that sample is the voice from now on.
    const voice = from ?? { wav: writeWav(pcm), text: plan.map((p) => p.text).join("") };
    await files.write(target, writeWav(pcm));
    fs.mkdirSync(account.voices, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.#file(account, name, "wav"), voice.wav!, { mode: 0o600 });
    fs.writeFileSync(this.#file(account, name, "json"), JSON.stringify({ name, from: recording ? "recording" : "description", description, text: voice.text!, createdAt: Date.now() } satisfies SavedVoice), { mode: 0o600 });
    this.#log.info("voice saved", { userId: account.userId, from: recording ? "recording" : "description", replaced });
    return `Voice ${name} ${replaced ? "replaced" : "saved"}; its sample: ${target}\nLet the user hear it: [${name}](${target})`;
  }

  #list(account: Account): string {
    const all = this.#all(account);
    const builtIn = `Built in: ${Object.entries(BUILT_IN).map(([id, v]) => `${id} (${v.about})`).join("; ")}`;
    if (!all.length) return `No saved voices yet\n${builtIn}`;
    return [...all.map((v) => `${v.name}: ${v.from === "recording" ? "from a recording" : v.description} (${new Date(v.createdAt).toISOString().slice(0, 10)})`), builtIn].join("\n");
  }

  #delete(account: Account, args: Record<string, unknown>): string {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (Object.hasOwn(BUILT_IN, name)) throw new VoiceError("A built-in voice cannot be deleted");
    this.#reference(account, name);
    for (const ext of ["json", "wav"] as const) fs.rmSync(this.#file(account, name, ext), { force: true });
    return `Voice ${name} deleted`;
  }

  /** A voice's file in the account's own folder; the name never becomes part of the path. */
  #file(account: Account, name: string, ext: "json" | "wav"): string {
    return path.join(account.voices, `${createHash("sha256").update(name.normalize("NFC")).digest("hex").slice(0, 24)}.${ext}`);
  }

  #all(account: Account): SavedVoice[] {
    if (!fs.existsSync(account.voices)) return [];
    return fs.readdirSync(account.voices).filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(fs.readFileSync(path.join(account.voices, f), "utf8")) as SavedVoice)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  #reference(account: Account, name: string): Reference {
    if (Object.hasOwn(BUILT_IN, name)) return { voice: name, says: BUILT_IN[name]!.says };
    try {
      const saved = JSON.parse(fs.readFileSync(this.#file(account, name, "json"), "utf8")) as SavedVoice;
      return { wav: fs.readFileSync(this.#file(account, name, "wav")), text: saved.text, says: saved.description };
    } catch {
      throw new VoiceError(`There is no saved voice ${name}. Saved: ${this.#all(account).map((v) => v.name).join(", ") || "none"}; built in: ${Object.keys(BUILT_IN).join(", ")}`);
    }
  }

  async #turn(run: () => Promise<Pcm>): Promise<{ pcm: Pcm; waited: number }> {
    const asked = Date.now();
    const job = this.#queue.then(async () => {
      const waited = Date.now() - asked;
      return { pcm: await run(), waited };
    });
    this.#queue = job.catch(() => undefined);
    return await job;
  }

  /** Say every chunk with one voice: the given one, or, for a described voice or a mood, the one the first chunk came out with. */
  async #say(plan: Array<{ text: string; gapMs: number }>, how: { from: Reference | undefined; says: string; style: string; language: string }): Promise<Pcm> {
    let from = how.style ? undefined : how.from;
    let rate = 0;
    const parts: Buffer[] = [];
    for (const { text, gapMs } of plan) {
      const ask = from
        ? from.voice ? { voice: from.voice } : { reference: from.wav!.toString("base64"), reference_text: from.text! }
        : { instruct: how.style ? `${how.says}。语气：${how.style}` : how.says }; // i18n-exempt: read by the voice model
      let pcm = await this.#make({ text, language: how.language, ...ask });
      const wrong = await this.#misread(text, pcm);
      if (wrong > MISREAD) {
        const again = await this.#make({ text, language: how.language, ...ask });
        if (await this.#misread(text, again) < wrong) pcm = again;
      }
      if (rate && pcm.rate !== rate) throw new Error("The voice studio returned parts at different sample rates");
      rate = pcm.rate;
      from ??= { wav: writeWav(pcm), text, says: "" };
      parts.push(pcm.samples, Buffer.alloc(Math.round((rate * gapMs) / 1000) * 2));
    }
    return { rate, samples: Buffer.concat(parts) };
  }

  async #make(body: Record<string, unknown>): Promise<Pcm> {
    return trimSilence(readWav(await this.#request({ ...body, seed: randomInt(1, 1_000_000) })));
  }

  async #misread(text: string, pcm: Pcm): Promise<number> {
    const heard = await this.#hear(writeWav(pcm));
    return heard === null ? 0 : misread(text, heard);
  }

  /** What the speech recognizer hears; null when it cannot be asked, which never holds up the speech. */
  async #hear(wav: Buffer): Promise<string | null> {
    if (!this.#asrUrl) return null;
    try {
      const res = await fetch(this.#asrUrl, { method: "POST", headers: { "content-type": "audio/wav" }, body: new Uint8Array(wav), signal: AbortSignal.timeout(ASR_TIMEOUT_MS) });
      const json = (await res.json()) as { text?: unknown };
      return res.ok && typeof json.text === "string" ? json.text.trim() : null;
    } catch {
      return null;
    }
  }

  /** Where the audio goes: a .wav the executor named inside the workspace, or a fresh one. */
  #target(raw: unknown): string {
    if (raw === undefined || raw === null || raw === "") {
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
      return `${this.#workspace}/audio/${stamp}-${randomUUID().slice(0, 6)}.wav`;
    }
    const checked = requireWorkspaceFilePath(String(raw), this.#workspace);
    if (!checked.ok) throw new VoiceError(`path: ${checked.message}`);
    if (!/\.wav$/i.test(checked.path)) throw new VoiceError("path must end in .wav; convert it with ffmpeg afterwards for another format");
    return checked.path;
  }

  #token(): string {
    const line = fs.readFileSync(this.#secretsFile, "utf8").split("\n").find((l) => l.startsWith("VOICE_STUDIO_TOKEN="));
    return line?.slice("VOICE_STUDIO_TOKEN=".length).trim() ?? "";
  }

  async #request(body: Record<string, unknown>): Promise<Buffer> {
    let res: Response;
    try {
      res = await fetch(`${this.#studioUrl}/speak`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.#token()}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`The voice studio cannot be reached (${err instanceof Error ? err.message : String(err)}); use aio_tts for now and tell the user`);
    }
    if (!res.ok) throw new Error(`The voice studio failed (${res.status} ${(await res.text().catch(() => "")).slice(0, 200)})`);
    return Buffer.from(await res.arrayBuffer());
  }
}
