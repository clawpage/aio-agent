import { it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { startHarness } from "../helpers/harness.js";
import { MemberModelGateway } from "../../src/control/memberModelGateway.js";
import { memberConfig } from "../../src/control/tenants.js";
import { readWav, writeWav } from "../../src/control/ttsTool.js";
import { VOICE_POLICY, VoiceStudioGateway, misread, speechPlan, trimSilence, voiceMcpServers, voiceThreadServers, type VoiceFiles } from "../../src/control/voiceStudio.js";

/** `seconds` of a steady level at 24 kHz, with silence before and after. */
const tone = (level: number, seconds = 1, silence = 0.5) => {
  const rate = 24_000;
  const samples = Buffer.alloc(Math.round((seconds + 2 * silence) * rate) * 2);
  for (let i = Math.round(silence * rate); i < Math.round((silence + seconds) * rate); i += 1) samples.writeInt16LE(level, i * 2);
  return writeWav({ rate, samples });
};

it("offers the voice studio to the listed accounts only, and keeps each one's voices to itself", async () => {
  const h = await startHarness();
  const seen: Array<{ text: string; language: string; voice?: string; instruct?: string; reference?: string; reference_text?: string; auth?: string }> = [];
  let heard: string | null = null;
  const recognizer = http.createServer((req, res) => {
    req.resume().on("end", () => (heard === null ? res.writeHead(500).end() : res.writeHead(200).end(JSON.stringify({ text: heard }))));
  });
  await new Promise<void>((r) => recognizer.listen(0, "127.0.0.1", r));
  let active = 0;
  let overlapped = false;
  let status = 200;
  const upstream = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    seen.push({ ...JSON.parse(data), auth: req.headers.authorization });
    active += 1;
    if (active > 1) overlapped = true;
    await new Promise((r) => setTimeout(r, 10));
    active -= 1;
    if (status !== 200) return res.writeHead(status).end("{}");
    res.writeHead(200, { "content-type": "audio/wav" }).end(tone(1000 * seen.length));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const secretsFile = path.join(h.dataDir, "voice-studio.env");
  fs.writeFileSync(secretsFile, "VOICE_STUDIO_TOKEN=studio-secret\n");
  const saved = new Map<string, Map<string, Buffer>>();
  const names = new Map([["owner_1", "owner"], ["user_cr", "cr"], ["user_x", "someone"]]);
  const voice = new VoiceStudioGateway({
    port: 0, log: h.ctx.log, studioUrl: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`, secretsFile, asrUrl: `http://127.0.0.1:${(recognizer.address() as { port: number }).port}/asr`, accounts: ["owner", "cr"],
    workspace: "/home/gem/workspace", usernameOf: (id) => names.get(id) ?? null,
    filesFor: async (id): Promise<VoiceFiles> => {
      const mine = saved.get(id) ?? new Map<string, Buffer>();
      saved.set(id, mine);
      return { write: async (file, bytes) => { mine.set(file, bytes); }, read: async (file) => { const b = mine.get(file); if (!b) throw new Error("missing"); return b; } };
    },
  });
  const cfg = { ...h.ctx.cfg, memberModelPort: 0 };
  const none = undefined;
  const gateway = new MemberModelGateway(cfg, h.ctx.log, none, none, none, none, none, none, none, none, none, none, none, none, none, none, none, voice);
  await gateway.start();
  try {
    const owner = { ...cfg, runtimeUserId: "owner_1", dataDir: path.join(h.dataDir, "owner-runtime") };
    voice.provision(owner);
    // Nobody inherits the owner's address: a listed member gets its own, any other none at all.
    const cr = memberConfig(owner, "user_cr", 18092);
    const other = memberConfig(owner, "user_x", 18093);
    expect(cr.voiceStudio).toBeUndefined();
    gateway.provision(cr);
    gateway.provision(other);
    expect(cr.voiceStudio!.url).not.toBe(owner.voiceStudio!.url);
    expect(voiceThreadServers(cr)).toEqual({ aio_voice: { url: cr.voiceStudio!.url, tool_timeout_sec: 1230 } });
    expect(other.voiceStudio).toBeUndefined();
    expect(voiceThreadServers(other)).toEqual({});
    expect(voiceMcpServers(other)).toEqual({});
    expect(fs.existsSync(path.join(other.dataDir, "voice-token"))).toBe(false);

    const rpc = (url: string, body: unknown) => fetch(url.replace(/^http:\/\/host\.docker\.internal:0/, `http://127.0.0.1:${gateway.port}`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const call = async (url: string, name: string, args: Record<string, unknown> = {}) => {
      const result = (await (await rpc(url, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()).result as { content: Array<{ text: string }>; isError?: boolean };
      return { text: result.content[0]!.text, failed: result.isError === true };
    };
    const [o, c] = [owner.voiceStudio!.url, cr.voiceStudio!.url];
    expect((await rpc(c.replace(/[a-f0-9]{64}/, "f".repeat(64)), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(403);
    expect((await (await rpc(c, { jsonrpc: "2.0", id: 1, method: "initialize" })).json()).result).toMatchObject({ serverInfo: { name: "aio_voice" }, instructions: VOICE_POLICY });

    // A voice from a description is the sample it came out with, used for every later line.
    const sample = "/home/gem/workspace/tasks/t/橘.wav";
    expect((await call(c, "save_voice", { name: "阿橘", description: "年轻女生（温柔）", path: sample })).text).toContain(sample);
    expect(seen[0]).toMatchObject({ instruct: "年轻女生 温柔", auth: "Bearer studio-secret" });
    expect(seen[0]!.reference).toBeUndefined();
    const reference = saved.get("user_cr")!.get(sample)!.toString("base64");
    expect((await call(c, "speak", { text: "太好了！", voice: "阿橘" })).failed).toBe(false);
    expect(seen[1]).toMatchObject({ text: "太好了！", language: "Chinese", reference, reference_text: seen[0]!.text });
    expect(seen[1]!.instruct).toBeUndefined();
    // A mood is made from the voice's own description; a built-in voice needs neither.
    await call(c, "speak", { text: "太好了！", voice: "阿橘", style: "开心" });
    expect(seen[2]).toMatchObject({ instruct: "年轻女生 温柔。语气：开心" });
    await call(c, "speak", { text: "Hello there, my friend." });
    expect(seen[3]).toMatchObject({ voice: "girl", language: "English" });

    // The other listed account neither sees nor can use nor can delete it, and nothing lands in its workspace.
    expect((await call(o, "voices")).text).toContain("No saved voices yet");
    expect((await call(o, "speak", { text: "你好", voice: "阿橘" })).text).toContain("There is no saved voice 阿橘. Saved: none; built in: girl,");
    expect((await call(o, "delete_voice", { name: "../users/x/阿橘" })).failed).toBe(true);
    expect((await call(c, "voices")).text).toContain("阿橘: 年轻女生 温柔");
    expect(saved.get("owner_1")).toBeUndefined();

    // Without a saved voice the whole text keeps the voice its first chunk came out with; one job at a time.
    seen.length = 0;
    const long = "这是一个用来占满一段的句子，说的是今天的天气很不错。".repeat(8);
    await Promise.all([call(c, "speak", { text: long, description: "沉稳女声", style: "慢一点", path: "/home/gem/workspace/long.wav" }), call(o, "speak", { text: "你好" })]);
    const mine = seen.filter((s) => s.text !== "你好");
    expect(mine.length).toBeGreaterThan(1);
    expect(mine[0]).toMatchObject({ instruct: "沉稳女声。语气：慢一点" });
    expect(mine[0]!.reference).toBeUndefined();
    expect(new Set(mine.slice(1).map((s) => s.reference)).size).toBe(1);
    expect(mine[1]).toMatchObject({ reference: expect.any(String), reference_text: mine[0]!.text });
    expect(mine[1]!.instruct).toBeUndefined();
    expect(overlapped).toBe(false);
    const joined = readWav(saved.get("user_cr")!.get("/home/gem/workspace/long.wav")!);
    expect(joined.samples.length / 2 / joined.rate).toBeCloseTo(mine.length * 1.14 + (mine.length - 1) * 0.28, 1);

    // A recording needs the speaker's leave, and a usable length.
    saved.get("user_cr")!.set("/home/gem/workspace/me.wav", tone(3000, 5));
    saved.get("user_cr")!.set("/home/gem/workspace/short.wav", tone(3000, 1));
    expect((await call(c, "save_voice", { name: "我", recording: "/home/gem/workspace/me.wav" })).text).toContain("Ask the user first");
    expect((await call(c, "save_voice", { name: "我", recording: "/home/gem/workspace/short.wav", speaker_agreed: true })).text).toContain("3 to 30 seconds");
    expect((await call(c, "save_voice", { name: "我", recording: "/etc/passwd", speaker_agreed: true })).failed).toBe(true);
    expect((await call(c, "save_voice", { name: "我", recording: "/home/gem/workspace/me.wav", speaker_agreed: true })).text).toContain("recording_text");
    heard = "录音里说的话。";
    expect((await call(c, "save_voice", { name: "我", recording: "/home/gem/workspace/me.wav", speaker_agreed: true })).failed).toBe(false);
    expect(seen.at(-1)!.reference_text).toBe(heard);
    expect((await call(c, "speak", { text: "你好", voice: "我", style: "开心" })).text).toContain("leave style out");
    expect(seen.at(-1)!.reference).toBe(saved.get("user_cr")!.get("/home/gem/workspace/me.wav")!.toString("base64"));
    expect((await call(c, "delete_voice", { name: "我" })).failed).toBe(false);
    expect((await call(c, "voices")).text).not.toContain("我:");

    // A piece heard back as something else is made once more, and only once.
    seen.length = 0;
    heard = "今天的天气真不好。";
    await call(c, "speak", { text: "明天我们一起去公园吧。" });
    expect(seen.length).toBe(2);
    heard = "明天我们一起去公园吧";
    await call(c, "speak", { text: "明天我们一起去公园吧。" });
    expect(seen.length).toBe(3);

    // Refusals say what to do; a studio that is down points at the plain reader.
    expect((await call(c, "speak", { text: "x", path: "/etc/x.wav" })).failed).toBe(true);
    expect((await call(c, "speak", { text: "x", voice: "阿橘", description: "y" })).text).toContain("not both");
    expect((await call(c, "speak", { text: "x".repeat(1501) })).text).toContain("at most 1500");
    status = 502;
    expect((await call(c, "speak", { text: "你好" })).text).toContain("voice studio failed (502");

    // Taken off the list (or renamed, or gone), an account is out at once, its old address included.
    names.set("user_cr", "renamed");
    expect((await rpc(c, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(403);
    upstream.closeAllConnections();
    await new Promise<void>((r) => upstream.close(() => r()));
    expect((await call(o, "speak", { text: "你好" })).text).toContain("use aio_tts for now");
  } finally {
    gateway.close();
    recognizer.close();
    upstream.closeAllConnections();
    upstream.close();
    await h.shutdown();
  }
});

it("plans pauses and paragraphs, and trims the silence around a chunk", () => {
  expect(speechPlan("你好（小声）呀。[pause:900ms]再见。\n\n明天见。")).toEqual([{ text: "你好，小声，呀。", gapMs: 900 }, { text: "再见。", gapMs: 550 }, { text: "明天见。", gapMs: 0 }]);
  expect(speechPlan("[pause:500ms]……")).toEqual([]);
  const trimmed = trimSilence(readWav(tone(2000, 1, 0.7)));
  expect(trimmed.samples.length / 2 / 24_000).toBeCloseTo(1.14, 2);
  const silent = { rate: 24_000, samples: Buffer.alloc(200) };
  expect(trimSilence(silent)).toBe(silent);
});

it("counts what was misread, but not how numbers and English are spelled", () => {
  expect(misread("新版本 3.5 更新于十二月，记得点 Download 哦。", "新版本三点五更新于12月记得点当 Load哦")).toBeLessThan(0.15);
  expect(misread("出门拍照别再只会比耶啦！", "出门拍照别再只会毕业了。")).toBeCloseTo(3 / 11, 2);
  expect(misread("好呀！", "号")).toBe(0);
  expect(misread("今天天气真不错呀", "")).toBe(1);
});
