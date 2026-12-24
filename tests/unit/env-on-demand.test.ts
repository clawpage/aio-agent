import { afterEach, describe, expect, it } from "vitest";
import { Logger } from "../../src/common/logger.js";
import { envTool } from "../../src/control/envs/catalog.js";
import type { OnDemandEnv } from "../../src/control/envs/onDemand.js";
import { sandboxEnv, webEnv } from "../../src/control/envs/own.js";
import type { EnvProvider } from "../../src/control/envs/provider.js";
import { EnvRegistry } from "../../src/control/envs/registry.js";
import { fakeStudio } from "../helpers/onDemand.js";

/** Lending an environment to one task after another (envs/onDemand.ts), with a stand-in for the machine. */

const MIN = 60_000;
const quiet = new Logger("fatal" as never, undefined, false);
const open: OnDemandEnv[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((e) => e.close())); });

function setup(over: Parameters<ReturnType<typeof fakeStudio>["env"]>[0] = {}, existing: string[] = []) {
  const studio = fakeStudio(existing);
  const clock = { now: 1_000_000 };
  const env = studio.env({ log: quiet, now: () => clock.now, ...over });
  open.push(env);
  const call = (userId: string, task: string, tool = "files_list", args: Record<string, unknown> = {}) =>
    env.call({ userId, caller: { username: userId, headers: { "x-aio-task": task } }, envId: "media:studio", tool, args, capability: tool.startsWith("files") ? "files" : tool.startsWith("video") ? "video" : "browser" });
  const push = (userId: string, task: string, name = "in.mov") => call(userId, task, "files_push", { name, data: Buffer.from(userId).toString("base64") });
  const steps = (name: string) => studio.log.filter((l) => l.startsWith(`${name} `));
  return { ...studio, env, clock, call, push, steps };
}
const files = (out: Awaited<ReturnType<OnDemandEnv["call"]>>) => out.status === "answered" && out.answer.ok ? (out.answer.result as { files: Array<{ name: string }> }).files.map((f) => f.name) : out;
/** A promise a test settles itself. */
function gate() { let go!: () => void; const wait = new Promise<void>((r) => { go = r; }); return { wait, go }; }
/** Let everything already possible happen. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

describe("one task at a time", () => {
  it("starts one instance for calls that arrive together, and tells everyone else it is taken", async () => {
    const s = setup();
    const all = await Promise.all([s.push("a", "t1"), s.push("a", "t1", "two.mov"), s.call("b", "t2"), s.call("c", "t3")]);
    expect(all.map((o) => o.status === "refused" ? o.reason : o.status)).toEqual(["answered", "answered", "busy", "busy"]);
    expect(s.steps("create")).toHaveLength(1);
    expect(s.machines.size).toBe(1);
  });

  it("gives accounts instances of their own up to the limit, and one account no more than its share", async () => {
    const s = setup({ max: 2 });
    await s.push("a", "t1");
    expect(await s.call("a", "t2")).toMatchObject({ status: "refused", reason: "busy", message: expect.stringMatching(/another of this user's tasks/i) });
    expect(files(await s.call("b", "t2"))).toEqual([]);
    expect(files(await s.call("a", "t1"))).toEqual(["in.mov"]);
    expect(await s.call("c", "t3")).toMatchObject({ reason: "busy", message: expect.stringMatching(/in use by others/) });
  });

  it("does what it can do only", async () => {
    const s = setup();
    expect(await s.call("a", "t1", "browser_open")).toMatchObject({ status: "refused", reason: "unable" });
    expect(s.steps("create")).toEqual([]);
  });
});

describe("nothing of one task reaches the next", () => {
  it("wipes before lending again, and nobody gets it meanwhile", async () => {
    const s = setup();
    const wiping = gate();
    s.hold.set("wipe", wiping.wait);
    await s.push("a", "t1");
    const finished = s.env.finish("a", "t1");
    await settle();
    expect(await s.call("b", "t2")).toMatchObject({ reason: "busy" });
    wiping.go();
    await finished;
    expect(files(await s.call("b", "t2"))).toEqual([]);
    expect(s.steps("create")).toHaveLength(1);
  });

  it("destroys what could not be wiped, what a failed or unfinished call touched, and everything when the driver cannot wipe", async () => {
    const wipe = setup();
    await wipe.push("a", "t1");
    wipe.fail.add("wipe");
    await wipe.env.finish("a", "t1");
    expect(wipe.machines.size).toBe(0);

    const failed = setup();
    failed.fail.add("video_render");
    expect(await failed.call("a", "t1", "video_render", { clip: "x.mov" })).toMatchObject({ status: "refused", reason: "no answer", message: expect.stringMatching(/unknown/) });
    await failed.env.finish("a", "t1");
    expect(failed.steps("wipe")).toEqual([]);
    expect(failed.machines.size).toBe(0);

    const running = setup();
    const render = gate();
    running.hold.set("video_render", render.wait);
    await running.push("a", "t1");
    const cut = running.call("a", "t1", "video_render", { clip: "in.mov" });
    await settle();
    await running.env.finish("a", "t1");
    expect(await cut).toMatchObject({ status: "refused", reason: "taken back" });
    expect(running.steps("wipe")).toEqual([]);
    expect(running.machines.size).toBe(0);
    render.go();

    const none = setup();
    delete none.driver.wipe;
    await none.push("a", "t1");
    await none.env.finish("a", "t1");
    expect(none.machines.size).toBe(0);
  });

  it("ends another task's hold neither by its name nor from another account", async () => {
    const s = setup();
    await s.push("a", "t1");
    await s.env.finish("b", "t1");
    await s.env.finish("a", "t2");
    expect(files(await s.call("a", "t1"))).toEqual(["in.mov"]);
  });
});

describe("given back without anyone's help", () => {
  it("after sitting idle, never under a running call, and the task is told its files are gone", async () => {
    const s = setup({ idleMs: 10 * MIN });
    await s.push("a", "t1");
    const render = gate();
    s.hold.set("video_render", render.wait);
    const working = s.call("a", "t1", "video_render", { clip: "in.mov" });
    await settle();
    s.clock.now += 60 * MIN;
    await s.env.sweep();
    render.go();
    expect(await working).toMatchObject({ status: "answered" });
    // Idleness counts from the end of the last call.
    s.clock.now += 9 * MIN;
    await s.env.sweep();
    expect(await s.call("b", "t2")).toMatchObject({ reason: "busy" });
    s.clock.now += 2 * MIN;
    await s.env.sweep();
    expect(files(await s.call("b", "t2"))).toEqual([]);
    await s.env.finish("b", "t2");
    expect(await s.call("a", "t1")).toMatchObject({ reason: "lapsed", message: expect.stringMatching(/send the inputs again/) });
    expect(files(await s.call("a", "t1"))).toEqual([]);
  });

  it("lets a wiped instance go when nobody comes for it", async () => {
    const s = setup({ keepMs: 5 * MIN });
    await s.push("a", "t1");
    await s.env.finish("a", "t1");
    await s.env.sweep();
    expect(s.machines.size).toBe(1);
    s.clock.now += 5 * MIN;
    await s.env.sweep();
    expect(s.machines.size).toBe(0);
  });

  it("as soon as the account may no longer use it", async () => {
    const allowed = new Set(["a"]);
    const s = setup({ allowed: (id) => allowed.has(id) });
    await s.push("a", "t1");
    allowed.delete("a");
    expect(s.env.snapshot("a")).toEqual([]);
    expect(await s.call("a", "t1")).toEqual({ status: "missing" });
    await s.env.sweep();
    allowed.add("b");
    expect(files(await s.call("b", "t2"))).toEqual([]);
  });

  it("destroys what a crashed control plane left before it lends anything", async () => {
    const s = setup({}, ["env-old"]);
    expect(files(await s.call("a", "t1"))).toEqual([]);
    expect(s.log.indexOf("destroy env-old")).toBeLessThan(s.log.findIndex((l) => l.startsWith("create")));
    expect(s.machines.has("env-old")).toBe(false);
  });

  it("starts nothing while it cannot tell what already exists", async () => {
    const s = setup();
    s.fail.add("list");
    expect(await s.call("a", "t1")).toMatchObject({ status: "refused", reason: "not started" });
    expect(s.steps("create")).toEqual([]);
    s.fail.delete("list");
    expect(files(await s.call("a", "t1"))).toEqual([]);
  });

  it("counts an instance that would not go as there, and tries again", async () => {
    const s = setup();
    s.fail.add("destroy").add("wipe");
    await s.push("a", "t1");
    await s.env.finish("a", "t1");
    expect(await s.call("b", "t2")).toMatchObject({ reason: "busy" });
    s.fail.clear();
    await s.env.sweep();
    expect(files(await s.call("b", "t2"))).toEqual([]);
  });

  it("clears up after a start that failed, or that finished after it was given up", async () => {
    const s = setup();
    s.fail.add("create");
    expect(await s.call("a", "t1")).toMatchObject({ reason: "not started" });
    await settle();
    s.fail.clear();
    const start = gate();
    s.hold.set("create", start.wait);
    const cut = s.call("a", "t1");
    await settle();
    await s.env.finish("a", "t1");
    expect(await cut).toMatchObject({ status: "refused" });
    // Destroying it now proves nothing, so nobody gets its place; what does come of it goes at once.
    expect(await s.call("b", "t2")).toMatchObject({ reason: "busy" });
    start.go();
    await settle();
    expect(s.machines.size).toBe(0);
    s.hold.clear();
    expect(files(await s.call("b", "t2"))).toEqual([]);
    expect(s.machines.size).toBe(1);
  });

  it("does not lose the place for ever to a start that never answers", async () => {
    const s = setup({ startMs: 2 * MIN });
    s.hold.set("create", new Promise(() => undefined));
    const cut = s.call("a", "t1");
    await settle();
    await s.env.finish("a", "t1");
    await cut;
    s.hold.clear();
    s.clock.now += MIN;
    await s.env.sweep();
    expect(await s.call("b", "t2")).toMatchObject({ reason: "busy" });
    s.clock.now += MIN;
    await s.env.sweep();
    expect(files(await s.call("b", "t2"))).toEqual([]);
  });

  it("lends nothing to a task that ended while its call waited, or to a call that names none", async () => {
    const counting = gate();
    const studio = fakeStudio();
    studio.hold.set("list", counting.wait);
    const pool = studio.env({ log: quiet });
    open.push(pool);
    const call = pool.call({ userId: "a", caller: { username: "a", headers: { "x-aio-task": "t1" } }, envId: "media:studio", tool: "files_list", args: {}, capability: "files" });
    await settle();
    await pool.finish("a", "t1");
    counting.go();
    expect(await call).toMatchObject({ status: "refused", reason: "taken back" });
    expect(studio.log.some((l) => l.startsWith("create"))).toBe(false);
    expect(await setup().call("a", "")).toMatchObject({ reason: "no task" });
  });

  it("takes a permission that cannot be read for a no, and goes on sweeping", async () => {
    let broken = false;
    const s = setup({ allowed: () => { if (broken) throw new Error("database is locked"); return true; } });
    await s.push("a", "t1");
    broken = true;
    await expect(s.env.sweep()).resolves.toBeUndefined();
    expect(s.env.snapshot("a")).toEqual([]);
    expect(await s.call("a", "t1")).toEqual({ status: "missing" });
    broken = false;
    expect(files(await s.call("b", "t2"))).toEqual([]);
  });

  it("when the control plane stops", async () => {
    const s = setup({ max: 2 });
    await Promise.all([s.push("a", "t1"), s.push("b", "t2")]);
    await s.env.close();
    expect(s.machines.size).toBe(0);
    expect(await s.call("a", "t1")).toEqual({ status: "missing" });
  });
});

describe("the registry", () => {
  const broken: EnvProvider = { kinds: ["broken"], snapshot: () => { throw new Error("down"); }, settle: async () => { throw new Error("down"); }, call: async () => ({ status: "missing" }), finish: async () => { throw new Error("down"); } };

  it("keeps one provider's failure from hiding the others", async () => {
    const registry = new EnvRegistry(quiet, [sandboxEnv(), broken, webEnv()]);
    expect((await registry.list("a")).map((e) => e.id)).toEqual(["sandbox", "web"]);
    await expect(registry.finish("a", "t1")).resolves.toBeUndefined();
  });

  it("answers for what needs no waiting while a device is still being read", async () => {
    const reading: EnvProvider = { kinds: ["slow"], snapshot: () => [], settle: () => new Promise(() => undefined), call: async () => ({ status: "missing" }) };
    const registry = new EnvRegistry(quiet, [sandboxEnv(), reading]);
    expect(await registry.call("a", { username: "a", headers: {} }, "sandbox", "browser_open", {})).toMatchObject({ status: "refused", reason: "sandbox" });
  });

  it("refuses two providers of one kind, and tools that clash or need nothing", () => {
    expect(() => new EnvRegistry(quiet, [sandboxEnv(), sandboxEnv()])).toThrow(/twice/);
    expect(() => new EnvRegistry(quiet, [{ ...broken, tools: [envTool("browser_open", "x", "browser", "x")] }])).toThrow(/twice/);
    expect(() => new EnvRegistry(quiet, [{ ...broken, tools: [envTool("video_render", "x", null, "x")] }])).toThrow(/no capability/);
  });

  it("refuses times an executor would not wait for", () => {
    expect(() => fakeStudio().env({ startMs: 10 * MIN, callMs: 10 * MIN })).toThrow(/longer than an executor waits/);
  });
});
