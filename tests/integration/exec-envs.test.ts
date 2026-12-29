import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { login } from "../helpers/harness.js";
import { fakeStudio } from "../helpers/onDemand.js";
import { startEnvWorld, waitFor } from "../helpers/envs.js";
import { callTimeoutMs, HUMAN_WAIT_MS } from "../../src/control/envs/devices.js";
import type { EnvRegistry } from "../../src/control/envs/registry.js";
import { ENV_TOOLS, envMcpServers, envThreadServers } from "../../src/control/envs/gateway.js";
import { ENV_POLICY, envBrief } from "../../src/control/envs/policy.js";
import { memberConfig } from "../../src/control/tenants.js";

/**
 * The execution environments end to end (docs/EXEC-ENVS.md): stand-ins for every kind of device dial
 * in over a real device-link socket, the executor's side is aio_env on the member gateway, and what each
 * device was asked is recorded.
 */

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("page-pixels")]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("photo-pixels")]);

type Asked = { method: string; path: string; body: any; headers: Record<string, string> };
type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | null;

/** A device dialing in with its token: answers the requests it is sent, and can push events. */
function device(url: string, token: string, name: string, answer: (asked: Asked) => Reply) {
  const seen: Asked[] = [];
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}`, "x-aio-device-name": encodeURIComponent(name) } });
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString()) as { t: string; id: number; method: string; path: string; body: string; headers: Record<string, string> };
    if (msg.t !== "req") return;
    const text = msg.body ? Buffer.from(msg.body, "base64").toString("utf8") : "";
    let body: unknown = text;
    try { body = text ? JSON.parse(text) : undefined; } catch { /* not JSON */ }
    const asked = { method: msg.method, path: msg.path, body, headers: msg.headers ?? {} };
    seen.push(asked);
    const out = answer(asked);
    if (!out) return;
    ws.send(JSON.stringify({ t: "res", id: msg.id, status: out.status, headers: { "content-type": "application/json", ...out.headers }, body: Buffer.from(JSON.stringify(out.body ?? {})).toString("base64") }));
  });
  return {
    ws,
    seen,
    calls: () => seen.filter((s) => s.path === "/env/call").map((s) => s.body as { env: string; tool: string; arguments: Record<string, unknown> }),
    push: (name: string, data: unknown) => ws.send(JSON.stringify({ t: "event", name, data })),
    opened: new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); }),
  };
}

/** The new iPhone app (protocol 1): its in-app browser, its folder and photos, answered by /env/call. */
function newIphone(url: string, token: string, opts: { foreground?: boolean; confirm?: boolean } = {}) {
  return device(url, token, "Alice's iPhone", ({ method, path, body }) => {
    if (method === "GET" && path === "/env/manifest") {
      return { status: 200, body: { protocol: 1, envs: [{ deviceId: "IPHONE-VENDOR-ID", kind: "ios", name: "Alice's iPhone", capabilities: ["browser", "files", "photos", "calendar"], foreground: opts.foreground ?? true }] } };
    }
    if (method !== "POST" || path !== "/env/call") return { status: 404 };
    switch (body.tool) {
      case "browser_open": return { status: 200, body: { ok: true, result: { url: body.arguments.url, title: "Example" } } };
      case "browser_read": return { status: 200, body: { ok: true, result: { url: "https://example.com/", title: "Example", text: "Example Domain", elements: [{ ref: "e1", role: "link", name: "More information" }] } } };
      case "browser_click": return opts.confirm
        ? { status: 200, body: { ok: false, code: "needs_confirmation", message: "Pay $12.00 to Example" } }
        : { status: 200, body: { ok: true, result: { clicked: body.arguments.ref } } };
      case "browser_screenshot": return { status: 200, body: { ok: true, result: { image: PNG.toString("base64"), mimeType: "image/png" } } };
      case "photos_get": return { status: 200, body: { ok: true, result: { photos: [{ id: "P1", created: "2026-11-04T15:30:12", width: 4032, height: 3024, jpeg: JPEG.toString("base64") }], missing: [] } } };
      default: return { status: 200, body: { ok: false, code: "unknown_tool" } };
    }
  });
}

/** An iPhone app from before protocol 1: no manifest, the abilities from /ios/status, calls through /ios/call. */
function oldIphone(url: string, token: string) {
  return device(url, token, "Bob's old iPhone", ({ method, path, body }) => {
    if (path === "/ios/status") return { status: 200, body: { abilities: { photos: { enabled: true, permission: "authorized" }, reminders: { enabled: false, permission: "notDetermined" }, calendar: { enabled: true, permission: "authorized" } }, timeZone: "Asia/Shanghai" } };
    if (method === "POST" && path === "/ios/call") return { status: 200, body: { ok: true, result: { events: [{ title: "Dentist", tool: body.tool }] } } };
    return { status: 404 };
  });
}

/** A Mac app from before protocol 1 with one Android phone on USB: its bridge's /status, and mobile-mcp at /mcp. */
function oldMacWithPhone(url: string, token: string) {
  return device(url, token, "Alice's MacBook", ({ method, path, body }) => {
    if (path === "/status") return { status: 200, body: { device: { serial: "R5CT40ABCDE", model: "SM-S918", name: "Galaxy S23", android: "14" } } };
    if (method === "POST" && path === "/mcp") {
      if (body.method === "initialize") return { status: 200, body: { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mobile-mcp", version: "1" } } }, headers: { "mcp-session-id": "mm-1" } };
      if (body.method === "notifications/initialized") return { status: 202 };
      if (body.method === "tools/call") {
        if (body.params.name === "mobile_take_screenshot") return { status: 200, body: { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }] } } };
        return { status: 200, body: { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `done ${body.params.name}` }] } } };
      }
    }
    return { status: 404 };
  });
}

/** The Android app (protocol 1). The Play build has no debugging and so no apps or screen; the side-loaded APK with debugging granted has both, and names its adb serial. */
function androidApp(url: string, token: string, build: "play" | "apk") {
  return device(url, token, build === "apk" ? "Galaxy S23" : "Pixel 8", ({ method, path, body }) => {
    if (method === "GET" && path === "/env/manifest") {
      return { status: 200, body: { protocol: 1, envs: [build === "apk"
        ? { deviceId: "android-id-s23", aliases: ["R5CT40ABCDE"], kind: "android", name: "Galaxy S23", capabilities: ["browser", "files", "photos", "calendar", "apps", "screen"], foreground: false }
        : { deviceId: "android-id-pixel", kind: "android", name: "Pixel 8", capabilities: ["browser", "files", "photos", "calendar"], foreground: true }] } };
    }
    if (method === "POST" && path === "/env/call") return { status: 200, body: { ok: true, result: { did: body.tool } } };
    return { status: 404 };
  });
}

let world: Awaited<ReturnType<typeof startEnvWorld>>;
let h: typeof world.h;
let gateway: typeof world.gateway;
let registry: EnvRegistry;
let saved: typeof world.saved;
let url: string;
const signIn = (username: string) => world.signIn(username);
const link = (who: { headers: Record<string, string> }, kind: "mac" | "ios" | "android", name: string) => world.link(who, kind, name);
const runtimeFor = (userId: string, port: number) => world.runtimeFor(userId, port);
const executor = (runtime: { env?: { url: string } }) => world.executor(runtime);
const local = (address: string) => world.local(address);

beforeEach(async () => {
  world = await startEnvWorld();
  ({ h, gateway, registry, saved, url } = world);
});

afterEach(async () => {
  await world.close();
});

/** Connect a stand-in and wait until the registry has read what it offers. */
async function connect(stand: ReturnType<typeof device>, userId: string, count: number) {
  world.devices.push(stand.ws);
  await stand.opened;
  await waitFor(async () => (await registry.list(userId)).filter((e) => e.kind !== "sandbox" && e.kind !== "web" && e.online).length >= count || undefined);
  return stand;
}

describe("one model for every environment", () => {
  it("lists the sandbox and each linked device by what it can do, never by how it is connected", async () => {
    const alice = await signIn("alice");
    const runtime = runtimeFor(alice.id, 18101);
    // aio_env is there from the start: Codex starts a thread's servers once, devices come and go.
    expect(runtime.env?.url).toMatch(/\/env\/[a-f0-9]{64}\/mcp$/);
    const agent = executor(runtime);
    expect((await agent.list()).envs).toEqual([{ id: "sandbox", kind: "sandbox", name: "Sandbox", online: true, foreground: false, capabilities: ["browser", "files", "shell"] },
      { id: "web", kind: "web", name: "Web pages", online: true, foreground: false, capabilities: ["browser"], note: expect.stringMatching(/aio_tabs/) }]);

    const iphone = await connect(newIphone(url, await link(alice, "ios", "iPhone")), alice.id, 1);
    await connect(oldMacWithPhone(url, await link(alice, "mac", "MacBook")), alice.id, 3);
    const pixel = await connect(androidApp(url, await link(alice, "android", "Pixel"), "play"), alice.id, 4);

    const listed = (await agent.list()).envs;
    const by = (kind: string, name: string) => listed.find((e) => e.kind === kind && e.name === name)!;
    expect(by("ios", "Alice's iPhone")).toMatchObject({ online: true, foreground: true, capabilities: ["browser", "files", "photos", "calendar"] });
    // The phone on the Mac's USB is just an Android environment with everything debugging gives.
    expect(by("android", "Galaxy S23")).toMatchObject({ online: true, capabilities: expect.arrayContaining(["apps", "screen"]) });
    expect(by("mac", "Alice's MacBook").capabilities).toContain("browser");
    expect(by("android", "Pixel 8").capabilities).toEqual(["browser", "files", "photos", "calendar"]);
    // Ids are stable across reconnects and say nothing of the transport.
    for (const env of listed) expect(env.id).toMatch(/^(sandbox|web|(ios|android|mac):[a-z0-9]{8})$/);
    const before = by("ios", "Alice's iPhone").id;
    iphone.ws.close();
    await waitFor(async () => (await registry.list(alice.id)).find((e) => e.id === before && !e.online));
    await connect(newIphone(url, await link(alice, "ios", "iPhone again")), alice.id, 3);
    expect((await agent.list()).envs.find((e) => e.name === "Alice's iPhone")?.id).toBe(before);
    pixel.ws.close();
  });

  it("offers one fixed list of tools, each acting on the environment it is told", async () => {
    const alice = await signIn("alice");
    const runtime = runtimeFor(alice.id, 18102);
    const agent = executor(runtime);
    const init = await agent.rpc("initialize", { protocolVersion: "2025-03-26" });
    expect(init.result.serverInfo.name).toBe("aio_env");
    const tools = (await agent.rpc("tools/list")).result.tools as Array<{ name: string; inputSchema: { required?: string[] } }>;
    expect(tools.map((t) => t.name)).toEqual(ENV_TOOLS.map((t) => t.name));
    for (const tool of tools.filter((t) => t.name !== "env_list")) expect(tool.inputSchema.required).toContain("env");
    for (const name of ["browser_open", "browser_read", "browser_click", "browser_type", "browser_screenshot", "files_list", "files_pull", "files_push", "photos_get", "calendar_events", "apps_list", "app_open", "screen_read", "screen_tap", "screen_shot", "shell_bash"]) {
      expect(tools.map((t) => t.name)).toContain(name);
    }
  });
});

describe("the iPhone", () => {
  it("drives the app's own browser and keeps what it shows in the workspace", async () => {
    const alice = await signIn("alice");
    const runtime = runtimeFor(alice.id, 18103);
    const agent = executor(runtime);
    const iphone = await connect(newIphone(url, await link(alice, "ios", "iPhone")), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "ios")!.id;

    expect(agent.text(await agent.call("browser_open", { env, url: "https://example.com" }))).toContain("Example");
    const read = agent.text(await agent.call("browser_read", { env }));
    expect(read).toContain("More information");
    expect(iphone.calls().map((c) => [c.env, c.tool])).toEqual([["IPHONE-VENDOR-ID", "browser_open"], ["IPHONE-VENDOR-ID", "browser_read"]]);

    const shot = await agent.call("browser_screenshot", { env });
    expect(shot.content.find((c) => c.type === "image")).toMatchObject({ mimeType: "image/png", data: PNG.toString("base64") });
    const file = [...saved.keys()].find((f) => f.endsWith(".png"))!;
    expect(file).toMatch(/^\/home\/gem\/workspace\//);
    expect(saved.get(file)).toEqual({ userId: alice.id, bytes: PNG });

    const photo = await agent.call("photos_get", { env, ids: ["P1"] });
    expect(photo.content.find((c) => c.type === "image")?.data).toBe(JPEG.toString("base64"));
    expect([...saved.keys()].some((f) => f.endsWith(".jpg"))).toBe(true);
  });

  it("moves files between the iPhone's folder and the workspace, inside the workspace only", async () => {
    const alice = await signIn("alice");
    const runtime = runtimeFor(alice.id, 18104);
    const agent = executor(runtime);
    const iphone = await connect(device(url, await link(alice, "ios", "iPhone"), "Alice's iPhone", ({ path, body }) => {
      if (path === "/env/manifest") return { status: 200, body: { protocol: 1, envs: [{ deviceId: "IPHONE-VENDOR-ID", kind: "ios", name: "Alice's iPhone", capabilities: ["files"], foreground: true }] } };
      if (body?.tool === "files_list") return { status: 200, body: { ok: true, result: { files: [{ name: "boarding-pass.pdf", size: 4 }] } } };
      if (body?.tool === "files_pull") return { status: 200, body: { ok: true, result: { name: "boarding-pass.pdf", data: Buffer.from("%PDF").toString("base64") } } };
      if (body?.tool === "files_push") return { status: 200, body: { ok: true, result: { saved: body.arguments.name } } };
      return { status: 404 };
    }), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "ios")!.id;
    expect(agent.text(await agent.call("files_list", { env }))).toContain("boarding-pass.pdf");
    expect(agent.text(await agent.call("files_pull", { env, name: "boarding-pass.pdf", to: "/home/gem/workspace/tasks/t1/" }))).toContain("/home/gem/workspace/tasks/t1/boarding-pass.pdf");
    expect(saved.get("/home/gem/workspace/tasks/t1/boarding-pass.pdf")?.bytes.toString()).toBe("%PDF");
    saved.set("/home/gem/workspace/out/report.pdf", { userId: alice.id, bytes: Buffer.from("%PDF-report") });
    expect((await agent.call("files_push", { env, path: "/home/gem/workspace/out/report.pdf" })).isError).toBeUndefined();
    expect(iphone.calls().at(-1)).toEqual({ env: "IPHONE-VENDOR-ID", tool: "files_push", arguments: { name: "report.pdf", data: Buffer.from("%PDF-report").toString("base64") } });
    // Nothing outside the workspace leaves for the phone, and nothing from it lands outside.
    expect((await agent.call("files_push", { env, path: "/etc/passwd" })).isError).toBe(true);
    expect((await agent.call("files_pull", { env, name: "boarding-pass.pdf", to: "/tmp/" })).isError).toBe(true);
  });

  it("reads an iPhone app from before protocol 1 through the same tools", async () => {
    const bob = await signIn("bob");
    const runtime = runtimeFor(bob.id, 18105);
    const agent = executor(runtime);
    const iphone = await connect(oldIphone(url, await link(bob, "ios", "iPhone")), bob.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "ios")!;
    // Only what was turned on there, and no browser or files: the old app has neither.
    expect(env.capabilities).toEqual(["photos", "calendar"]);
    expect(agent.text(await agent.call("calendar_events", { env: env.id, from: "2026-11-09", to: "2026-11-10" }))).toContain("Dentist");
    expect(iphone.seen.find((s) => s.path === "/ios/call")?.body).toEqual({ tool: "calendar_events", arguments: { from: "2026-11-09", to: "2026-11-10" } });
    const browser = await agent.call("browser_open", { env: env.id, url: "https://example.com" });
    expect(browser.isError).toBe(true);
    expect(agent.text(browser)).toMatch(/cannot browse|no browser/i);
  });

  it("asks the person on the iPhone before paying, and says so instead of trying again", async () => {
    const alice = await signIn("alice");
    const runtime = runtimeFor(alice.id, 18106);
    const agent = executor(runtime);
    await connect(newIphone(url, await link(alice, "ios", "iPhone"), { confirm: true }), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "ios")!.id;
    const out = await agent.call("browser_click", { env, ref: "pay" });
    expect(out.isError).toBe(true);
    expect(agent.text(out)).toMatch(/waiting for the user to confirm on the device/i);
    expect(agent.text(out)).toContain("Pay $12.00 to Example");
  });
});

describe("Android, however it is connected", () => {
  it("drives the phone on a Mac's USB with the same screen tools, translated for the Mac's bridge", async () => {
    const alice = await signIn("alice");
    const runtime = runtimeFor(alice.id, 18107);
    const agent = executor(runtime);
    const mac = await connect(oldMacWithPhone(url, await link(alice, "mac", "MacBook")), alice.id, 2);
    const env = (await agent.list()).envs.find((e) => e.kind === "android")!.id;
    await agent.call("screen_tap", { env, x: 120, y: 640 });
    await agent.call("app_open", { env, app: "com.tencent.mm" });
    await agent.call("screen_type", { env, text: "hello" });
    const shot = await agent.call("screen_shot", { env });
    const sent = mac.seen.filter((s) => s.path === "/mcp" && s.body.method === "tools/call").map((s) => [s.body.params.name, s.body.params.arguments]);
    expect(sent).toEqual([
      ["mobile_click_on_screen_at_coordinates", { device: "R5CT40ABCDE", x: 120, y: 640 }],
      ["mobile_launch_app", { device: "R5CT40ABCDE", packageName: "com.tencent.mm" }],
      ["mobile_type_keys", { device: "R5CT40ABCDE", text: "hello", submit: false }],
      ["mobile_take_screenshot", { device: "R5CT40ABCDE" }],
    ]);
    expect(shot.content.find((c) => c.type === "image")?.data).toBe(PNG.toString("base64"));
  });

  it("gives a Play build no hands on other apps, and tells the agent what would", async () => {
    const alice = await signIn("alice");
    const runtime = runtimeFor(alice.id, 18108);
    const agent = executor(runtime);
    const pixel = await connect(androidApp(url, await link(alice, "android", "Pixel"), "play"), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "android")!.id;
    const out = await agent.call("screen_tap", { env, x: 1, y: 1 });
    expect(out.isError).toBe(true);
    expect(agent.text(out)).toMatch(/cannot operate other apps/i);
    expect(pixel.calls()).toEqual([]);
    expect((await agent.call("browser_open", { env, url: "https://example.com" })).isError).toBeUndefined();
    expect(pixel.calls()).toEqual([{ env: "android-id-pixel", tool: "browser_open", arguments: { url: "https://example.com" } }]);
  });

  it("treats the same phone on USB and in its own app as one environment, preferring the app, falling back to USB", async () => {
    const alice = await signIn("alice");
    const runtime = runtimeFor(alice.id, 18109);
    const agent = executor(runtime);
    const mac = await connect(oldMacWithPhone(url, await link(alice, "mac", "MacBook")), alice.id, 2);
    const apk = await connect(androidApp(url, await link(alice, "android", "S23"), "apk"), alice.id, 2);
    await waitFor(async () => (await registry.list(alice.id)).filter((e) => e.kind === "android").length === 1 || undefined);
    const phones = (await agent.list()).envs.filter((e) => e.kind === "android");
    expect(phones).toHaveLength(1);
    await agent.call("screen_tap", { env: phones[0]!.id, x: 5, y: 6 });
    expect(apk.calls()).toEqual([{ env: "android-id-s23", tool: "screen_tap", arguments: { x: 5, y: 6 } }]);
    apk.ws.close();
    await waitFor(async () => (await registry.list(alice.id)).find((e) => e.kind === "android" && e.online) && (await registry.list(alice.id)).length);
    await agent.call("screen_tap", { env: phones[0]!.id, x: 7, y: 8 });
    expect(mac.seen.filter((s) => s.path === "/mcp" && s.body.method === "tools/call").at(-1)?.body.params).toEqual({ name: "mobile_click_on_screen_at_coordinates", arguments: { device: "R5CT40ABCDE", x: 7, y: 8 } });
  });

  it("makes the side-loaded app and the same phone on a Mac's USB (protocol 1) one environment by its adb serial", async () => {
    const alice = await signIn("alice");
    const runtime = runtimeFor(alice.id, 18113);
    const agent = executor(runtime);
    // The Mac app's bridge (bin/mac-env.mjs) names a USB phone by its serial; the APK (PhoneControl.kt) gives the same serial as an alias.
    const mac = await connect(device(url, await link(alice, "mac", "MacBook"), "Alice's MacBook", ({ method, path, body }) => {
      if (method === "GET" && path === "/env/manifest") {
        return { status: 200, body: { protocol: 1, envs: [
          { deviceId: "MAC-HW-ID", kind: "mac", name: "Alice's MacBook", capabilities: ["browser"], foreground: false },
          { deviceId: "R5CT40ABCDE", kind: "android", name: "Galaxy S23", capabilities: ["apps", "screen"], foreground: false },
        ] } };
      }
      if (method === "POST" && path === "/env/call") return { status: 200, body: { ok: true, result: { text: `Mac did ${body.tool}` } } };
      return { status: 404 };
    }), alice.id, 2);
    const apk = await connect(androidApp(url, await link(alice, "android", "S23"), "apk"), alice.id, 2);
    await waitFor(async () => (await registry.list(alice.id)).filter((e) => e.kind === "android").length === 1 || undefined);
    const phones = (await agent.list()).envs.filter((e) => e.kind === "android");
    expect(phones).toHaveLength(1);
    expect(phones[0]!.capabilities).toEqual(expect.arrayContaining(["browser", "files", "apps", "screen"]));
    await agent.call("screen_read", { env: phones[0]!.id });
    expect(apk.calls()).toEqual([{ env: "android-id-s23", tool: "screen_read", arguments: {} }]);
    expect(mac.calls()).toEqual([]);
    // The app goes (Stop, uninstalled): the same environment carries on over the Mac's USB.
    apk.ws.close();
    await waitFor(async () => (await registry.list(alice.id)).find((e) => e.kind === "android" && e.online && !e.capabilities.includes("browser")) || undefined);
    expect(agent.text(await agent.call("screen_read", { env: phones[0]!.id }))).toContain("Mac did screen_read");
    expect(mac.calls()).toEqual([{ env: "R5CT40ABCDE", tool: "screen_read", arguments: {} }]);
    expect((await agent.list()).envs.filter((e) => e.kind === "android").map((e) => e.id)).toEqual([phones[0]!.id]);
  });

  it("takes a file larger than one device message in parts, up to the workspace's limit", async () => {
    const alice = await signIn("alice");
    const runtime = runtimeFor(alice.id, 18112);
    const agent = executor(runtime);
    const MB = 1024 * 1024;
    const files: Record<string, Buffer> = { "video.mp4": Buffer.alloc(13 * MB, 7), "huge.zip": Buffer.alloc(21 * MB) };
    files["video.mp4"]!.write("start", 0);
    files["video.mp4"]!.write("end", 13 * MB - 3);
    const pixel = await connect(device(url, await link(alice, "android", "Pixel"), "Pixel 8", ({ path, body }) => {
      if (path === "/env/manifest") return { status: 200, body: { protocol: 1, envs: [{ deviceId: "android-id-pixel", kind: "android", name: "Pixel 8", capabilities: ["files"], foreground: true }] } };
      const { name, offset, length } = body.arguments as { name: string; offset: number; length: number };
      const file = files[name]!;
      return { status: 200, body: { ok: true, result: { name, data: file.subarray(offset, offset + length).toString("base64"), offset, size: file.length } } };
    }), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "android")!.id;

    const out = await agent.call("files_pull", { env, name: "video.mp4", to: "/home/gem/workspace/in/" });
    expect(agent.text(out)).toContain(`Saved /home/gem/workspace/in/video.mp4 (${13 * MB} bytes)`);
    expect(saved.get("/home/gem/workspace/in/video.mp4")?.bytes.equals(files["video.mp4"]!)).toBe(true);
    // Each part fits in one message from a phone; the device is asked for the next one where the last ended.
    expect(pixel.calls().map((c) => c.arguments)).toEqual([0, 6, 12].map((at) => ({ name: "video.mp4", offset: at * MB, length: 6 * MB })));

    const big = await agent.call("files_pull", { env, name: "huge.zip" });
    expect(big.isError).toBe(true);
    expect(agent.text(big)).toMatch(/larger than 20 MB/);
    expect(pixel.calls()).toHaveLength(4);
  });
});

describe("patience", () => {
  it("waits for the person as long as the device does, and the executor waits longer than any call", () => {
    // The apps wait ten minutes in browser_request_human; hanging up before them would lose the person's work.
    expect(callTimeoutMs("browser_request_human", {})).toBeGreaterThan(HUMAN_WAIT_MS);
    expect(callTimeoutMs("shell_bash", { timeout_sec: 240 })).toBeGreaterThan(240_000);
    expect(callTimeoutMs("shell_bash", { timeout_sec: 99_999 })).toBe(callTimeoutMs("shell_bash", { timeout_sec: 240 }));
    expect(callTimeoutMs("browser_read", {})).toBe(120_000);
    const wired = envThreadServers({ env: { url: "http://gateway/env" } } as never) as { aio_env: { tool_timeout_sec: number } };
    for (const [tool, args] of [["browser_request_human", {}], ["shell_bash", { timeout_sec: 240 }], ["photos_get", {}]] as const) {
      expect(wired.aio_env.tool_timeout_sec * 1000).toBeGreaterThan(callTimeoutMs(tool, args));
    }
  });
});

describe("boundaries", () => {
  it("never reaches another account's devices, and says what to do when a device is away", async () => {
    const alice = await signIn("alice");
    const bob = await signIn("bob");
    const aliceRuntime = runtimeFor(alice.id, 18110);
    const bobRuntime = runtimeFor(bob.id, 18111);
    const iphone = await connect(newIphone(url, await link(alice, "ios", "iPhone")), alice.id, 1);
    const aliceEnv = (await executor(aliceRuntime).list()).envs.find((e) => e.kind === "ios")!.id;
    const bobAgent = executor(bobRuntime);
    expect((await bobAgent.list()).envs.map((e) => e.kind)).toEqual(["sandbox", "web"]);
    const stolen = await bobAgent.call("browser_open", { env: aliceEnv, url: "https://example.com" });
    expect(stolen.isError).toBe(true);
    expect(bobAgent.text(stolen)).toMatch(/no environment/i);
    expect(iphone.calls()).toEqual([]);
    // A forged capability URL is refused outright.
    expect((await fetch(local(aliceRuntime.env!.url).replace(/[a-f0-9]{64}/, "0".repeat(64)), { method: "POST", body: "{}" })).status).toBe(403);

    iphone.ws.close();
    await waitFor(async () => (await registry.list(alice.id)).find((e) => e.kind === "ios" && !e.online));
    const away = await executor(aliceRuntime).call("browser_read", { env: aliceEnv });
    expect(away.isError).toBe(true);
    expect(executor(aliceRuntime).text(away)).toMatch(/open the app/i);
  });
});

describe("when the person leaves the phone's app in the middle of a task", () => {
  /** An iPhone whose answers the test holds back, to leave while one is awaited. */
  function slowIphone(token: string, held: Set<string>) {
    return device(url, token, "Alice's iPhone", ({ method, path, body }) => {
      if (method === "GET" && path === "/env/manifest") return { status: 200, body: { protocol: 1, envs: [{ deviceId: "IPHONE-VENDOR-ID", kind: "ios", name: "Alice's iPhone", capabilities: ["browser"], foreground: true }] } };
      if (method !== "POST" || path !== "/env/call") return { status: 404 };
      return held.has(body.tool) ? null : { status: 200, body: { ok: true, result: { did: body.tool } } };
    });
  }
  async function leave(stand: ReturnType<typeof device>, userId: string) {
    stand.ws.close();
    await waitFor(async () => (await registry.list(userId)).find((e) => e.kind === "ios" && !e.online));
  }

  it("tells them once to come back, waits, and goes on with the call when they do", async () => {
    world.devicesOf.awayWaitMs = 60_000;
    const alice = await signIn("alice");
    const agent = executor(runtimeFor(alice.id, 18120));
    const token = await link(alice, "ios", "iPhone");
    const first = await connect(newIphone(url, token), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "ios")!.id;
    await leave(first, alice.id);

    const reading = agent.call("browser_read", { env });
    const second = agent.call("browser_read", { env });
    await waitFor(() => world.away.length > 0);
    expect(world.away).toEqual([{ userId: alice.id, name: "Alice's iPhone", kind: "ios" }]);
    const back = await connect(newIphone(url, token), alice.id, 1);
    expect((await reading).isError).toBeUndefined();
    expect((await second).isError).toBeUndefined();
    expect(back.calls().map((c) => c.tool)).toEqual(["browser_read", "browser_read"]);
    // One notice for one absence, however many calls waited through it.
    expect(world.away).toHaveLength(1);
  });

  it("goes on without a word to them when the phone is back in a moment", async () => {
    world.devicesOf.awayWaitMs = 60_000;
    world.devicesOf.awayTellMs = 60_000;
    const alice = await signIn("alice");
    const agent = executor(runtimeFor(alice.id, 18123));
    const token = await link(alice, "ios", "iPhone");
    const first = await connect(newIphone(url, token), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "ios")!.id;
    await leave(first, alice.id);
    const reading = agent.call("browser_read", { env });
    const back = await connect(newIphone(url, token), alice.id, 1);
    expect((await reading).isError).toBeUndefined();
    expect(back.calls().map((c) => c.tool)).toEqual(["browser_read"]);
    expect(world.away).toEqual([]);
  });

  it("asks the person again when they left while the agent waited for them, and takes their answer", async () => {
    world.devicesOf.awayWaitMs = 60_000;
    const alice = await signIn("alice");
    const agent = executor(runtimeFor(alice.id, 18121));
    const token = await link(alice, "ios", "iPhone");
    const first = await connect(slowIphone(token, new Set(["browser_request_human"])), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "ios")!.id;
    const waiting = agent.call("browser_request_human", { env, reason: "Sign in to Google" });
    await waitFor(() => first.calls().length > 0);
    first.ws.close();
    await waitFor(() => world.away.length > 0);
    const back = await connect(slowIphone(token, new Set()), alice.id, 1);
    const out = await waiting;
    expect(out.isError).toBeUndefined();
    expect(back.calls()).toEqual([{ env: "IPHONE-VENDOR-ID", tool: "browser_request_human", arguments: { reason: "Sign in to Google" } }]);
  });

  it("does not repeat a click that was under way: it says the result is unknown once they are back", async () => {
    world.devicesOf.awayWaitMs = 60_000;
    const alice = await signIn("alice");
    const agent = executor(runtimeFor(alice.id, 18122));
    const token = await link(alice, "ios", "iPhone");
    const first = await connect(slowIphone(token, new Set(["browser_click"])), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "ios")!.id;
    const clicking = agent.call("browser_click", { env, ref: "e1" });
    await waitFor(() => first.calls().length > 0);
    first.ws.close();
    await waitFor(() => world.away.length > 0);
    const back = await connect(slowIphone(token, new Set()), alice.id, 1);
    const out = await clicking;
    expect(out.isError).toBe(true);
    expect(agent.text(out)).toMatch(/is back.*unknown.*before trying again/is);
    expect(back.calls()).toEqual([]);
  });

  it("gives up when they stay away, saying they were told", async () => {
    world.devicesOf.awayWaitMs = 30;
    const alice = await signIn("alice");
    const agent = executor(runtimeFor(alice.id, 18123));
    const first = await connect(newIphone(url, await link(alice, "ios", "iPhone")), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "ios")!.id;
    await leave(first, alice.id);
    const out = await agent.call("browser_read", { env });
    expect(out.isError).toBe(true);
    expect(agent.text(out)).toMatch(/notif.*did not come back/is);
    expect(world.away).toHaveLength(1);
  });

  it("neither waits nor notifies for a phone that has been away a long time", async () => {
    world.devicesOf.awayWaitMs = 60_000;
    world.devicesOf.awayRecentMs = 0;
    const alice = await signIn("alice");
    const agent = executor(runtimeFor(alice.id, 18124));
    const first = await connect(newIphone(url, await link(alice, "ios", "iPhone")), alice.id, 1);
    const env = (await agent.list()).envs.find((e) => e.kind === "ios")!.id;
    await leave(first, alice.id);
    const out = await agent.call("browser_read", { env });
    expect(agent.text(out)).toMatch(/open the app/i);
    expect(world.away).toEqual([]);
  });
});

describe("choosing the environment", () => {
  it("tells each turn what is online, and that the device the person is using comes first for its own things", async () => {
    const alice = await signIn("alice");
    const iphone = await connect(newIphone(url, await link(alice, "ios", "iPhone"), { foreground: false }), alice.id, 1);
    const listed = await registry.list(alice.id);
    const env = listed.find((e) => e.kind === "ios")!.id;
    const here = { platform: "ios", name: "iPhone", env };
    expect(envBrief(listed, here)).toMatch(/sent from the app on the user's iPhone "iPhone" \(ios:[a-z0-9]{8}\) \(recorded with the message, not inferred.*It is online: prefer it/);
    // A phone of the same kind that is not this one, or is not linked, is never taken for it.
    for (const other of [{ platform: "ios" }, { ...here, env: "ios:00000000" }]) expect(envBrief(listed, other)).not.toMatch(/prefer it|sent from it/);
    expect(envBrief(listed, { platform: "ios" })).toContain("It did not say which one");
    // The app comes to the foreground: the device says so, and the brief puts it first.
    iphone.push("manifest", { protocol: 1, envs: [{ deviceId: "IPHONE-VENDOR-ID", kind: "ios", name: "Alice's iPhone", capabilities: ["browser", "files", "photos", "calendar"], foreground: true }] });
    await waitFor(async () => (await registry.list(alice.id)).find((e) => e.kind === "ios" && e.foreground));
    expect(envBrief(await registry.list(alice.id), here)).toMatch(/- Alice's iPhone .*online, app on screen; .* — this message was sent from it/);
    // A message typed on the web does not make the phone the first choice.
    expect(envBrief(await registry.list(alice.id), { platform: "web" })).not.toMatch(/prefer it|sent from it/);
    expect(envBrief([], here)).not.toMatch(/offline|online/);
    // With nothing linked, or the environments off, it is still said.
    expect(envBrief([], { platform: "web", browser: "Chrome on Windows" })).toContain("in a web browser: Chrome on Windows");
    expect(envBrief([], null)).toBe("");
    expect(ENV_POLICY).toMatch(/scheduled runs stay in the sandbox/i);
  });
});

describe("the brief at the start of a turn", () => {
  it("reaches the executor, with the device the message was typed on first", async () => {
    const owner = await login(h);
    const headers = { cookie: owner.cookie, "x-csrf-token": owner.csrf, "content-type": "application/json" };
    Object.assign(h.ctx.cfg, { execEnvs: true, env: { url: "http://host.docker.internal:0/env/x/mcp" } });
    h.ctx.tasks.setEnvs((id) => registry.snapshot(id));
    Object.assign(h.codex, { planTask: async () => JSON.stringify({ title: "照片", related: [], dependencies: [], resources: [] }) });
    const ownerId = h.ctx.cfg.runtimeUserId!;
    await connect(newIphone(url, await link({ headers }, "ios", "iPhone")), ownerId, 1);
    const device = h.ctx.deviceLinks!.list(ownerId, "ios")[0]!.id;
    const eve = await signIn("eve");
    await link(eve, "ios", "Eve's iPhone");
    const eves = h.ctx.deviceLinks!.list(eve.id, "ios")[0]!.id;
    const sent = await h.request("/api/tasks", { method: "POST", headers: { ...headers, "x-client-platform": "ios" }, body: JSON.stringify({ text: "把这张照片发给我", clientMessageId: "from-phone", device }) });
    expect(sent.status).toBe(202);
    const turn = await waitFor(() => h.codex.startedTurns.at(-1));
    expect(turn.text).toContain("Execution environments now");
    expect(turn.text).toMatch(/Alice's iPhone \(ios:[a-z0-9]{8}, ios\): online, app on screen; browser, files, photos, calendar — this message was sent from it/);
    expect(turn.text).toMatch(/sent from the app on the user's iPhone "Alice's iPhone" \(ios:[a-z0-9]{8}\)/);
    // A message from the web lists the phone without putting it first.
    await h.request("/api/tasks", { method: "POST", headers: { ...headers, "x-client-platform": "web", "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36" }, body: JSON.stringify({ text: "查一下天气", clientMessageId: "from-web" }) });
    const second = await waitFor(() => h.codex.startedTurns.length > 1 ? h.codex.startedTurns.at(-1) : undefined);
    expect(second.text).toContain("Alice's iPhone");
    expect(second.text).not.toMatch(/sent from it/);
    expect(second.text).toContain("in a web browser: Chrome on Windows");
    // Another account's device, or one this app does not match, is not believed.
    let n = 2;
    for (const done of h.codex.startedTurns) h.codex.completeTurn(done.turnId);
    for (const [platform, id] of [["ios", eves], ["android", device], ["ios", "nope"], ["ios", undefined]] as const) {
      await h.request("/api/tasks", { method: "POST", headers: { ...headers, "x-client-platform": platform }, body: JSON.stringify({ text: `第 ${n} 条`, clientMessageId: `other-${n}`, device: id }) });
      n += 1;
      const other = await waitFor(() => h.codex.startedTurns.length >= n ? h.codex.startedTurns.at(-1) : undefined);
      expect(other.text).toContain("It did not say which one");
      expect(other.text).not.toMatch(/Eve|sent from it/);
      h.codex.completeTurn(other.turnId);
    }
  });
});

describe("rollout without breaking anything", () => {
  // A member once kept the owner's aio_env address, and its agent worked on the owner's phone.
  it("never hands a member any gateway address of the owner's, whichever servers there are", () => {
    const addresses = Object.fromEntries(["env", "kb", "ha", "printer", "ops", "macNative", "ios", "schedule", "taskKb", "image", "tts", "decision"].map((name) => [name, { url: `http://gateway/${name}/OWNERS-OWN/mcp` }]));
    for (const execEnvsOwnerOnly of [true, false]) {
      const owner = { ...h.ctx.cfg, ...addresses, share: { token: "OWNERS-OWN", endpoint: "http://gateway/share/owner_1" }, execEnvs: true, execEnvsOwnerOnly };
      const member = memberConfig(owner, "user_m", 18115);
      expect(JSON.stringify(member)).not.toContain("OWNERS-OWN");
      expect(envThreadServers(member)).toEqual({});
      expect(envMcpServers(member)).toEqual({});
    }
  });

  it("wires aio_env instead of aio_ios and aio_mac_native only when PA_EXEC_ENVS is on", async () => {
    const alice = await signIn("alice");
    await link(alice, "ios", "iPhone");
    await link(alice, "mac", "MacBook");
    const off = memberConfig(h.ctx.cfg, alice.id, 18112);
    gateway.provision(off);
    expect(envThreadServers(off)).toEqual({});
    expect(off.ios?.url).toBeTruthy();
    expect(off.macNative?.url).toBeTruthy();

    const on = memberConfig({ ...h.ctx.cfg, execEnvs: true }, alice.id, 18113);
    gateway.provision(on);
    expect(Object.keys(envThreadServers(on))).toEqual(["aio_env"]);
    expect(envMcpServers(on)).toEqual({ aio_env: { type: "http", url: on.env!.url } });
    expect(on.ios).toBeUndefined();
    expect(on.macNative).toBeUndefined();

    // PA_EXEC_ENVS=owner: the owner's runtime has them, every other account stays as it was.
    const ownerOnly = memberConfig({ ...h.ctx.cfg, execEnvs: true, execEnvsOwnerOnly: true }, alice.id, 18114);
    expect(ownerOnly.execEnvs).toBe(false);
    gateway.provision(ownerOnly);
    expect(envThreadServers(ownerOnly)).toEqual({});
    expect(ownerOnly.ios?.url).toBeTruthy();
  });

  it("gives a member the environments with PA_EXEC_ENVS=owner while an Android phone is linked, and only then", async () => {
    const alice = await signIn("alice"), bob = await signIn("bob");
    await link(alice, "ios", "iPhone");
    await link(bob, "ios", "iPhone");
    const before = { execEnvs: h.ctx.cfg.execEnvs, execEnvsOwnerOnly: h.ctx.cfg.execEnvsOwnerOnly };
    try {
      Object.assign(h.ctx.cfg, { execEnvs: true, execEnvsOwnerOnly: true });
      await link(alice, "android", "Pixel");
      const runtime = memberConfig(h.ctx.cfg, alice.id, 18115), other = memberConfig(h.ctx.cfg, bob.id, 18116);
      gateway.provision(runtime);
      gateway.provision(other);
      expect(Object.keys(envThreadServers(runtime))).toEqual(["aio_env"]);
      expect(runtime.ios).toBeUndefined();
      expect(envThreadServers(other)).toEqual({});
      expect(other.ios?.url).toBeTruthy();
      const says = async (who: typeof alice) => ((await (await h.request("/api/device-links?kind=android", { headers: who.headers })).json()) as { envs: boolean }).envs;
      expect(await says(alice)).toBe(true);
      expect(await says(bob)).toBe(false);
      // The phone unlinked: back to what the account had.
      h.ctx.db.prepare("DELETE FROM device_links WHERE owner_id=? AND kind='android'").run(alice.id);
      const after = memberConfig(h.ctx.cfg, alice.id, 18115);
      gateway.provision(after);
      expect(envThreadServers(after)).toEqual({});
      expect(after.ios?.url).toBeTruthy();
    } finally { Object.assign(h.ctx.cfg, before); }
  });

  it("tells the console whether the account's agent has the environments, for the phone pages' browser switch", async () => {
    const alice = await signIn("alice");
    const envs = async () => ((await (await h.request("/api/device-links?kind=ios", { headers: alice.headers })).json()) as { envs: boolean }).envs;
    const before = { execEnvs: h.ctx.cfg.execEnvs, execEnvsOwnerOnly: h.ctx.cfg.execEnvsOwnerOnly };
    try {
      Object.assign(h.ctx.cfg, { execEnvs: false, execEnvsOwnerOnly: false });
      expect(await envs()).toBe(false);
      Object.assign(h.ctx.cfg, { execEnvs: true });
      expect(await envs()).toBe(true);
      // PA_EXEC_ENVS=owner: not for an account that is not the owner.
      Object.assign(h.ctx.cfg, { execEnvsOwnerOnly: true });
      expect(await envs()).toBe(false);
    } finally { Object.assign(h.ctx.cfg, before); }
  });
});

describe("one interface for every kind", () => {
  it("lists and calls the sandbox, web pages, a Mac, an iPhone and an Android phone the same way", async () => {
    const alice = await signIn("alice");
    const agent = executor(runtimeFor(alice.id, 18150));
    await connect(newIphone(url, await link(alice, "ios", "iPhone")), alice.id, 1);
    await connect(oldMacWithPhone(url, await link(alice, "mac", "MacBook")), alice.id, 3);
    await connect(androidApp(url, await link(alice, "android", "Pixel"), "play"), alice.id, 4);

    const { envs } = await agent.list();
    expect([...new Set(envs.map((e) => e.kind))].sort()).toEqual(["android", "ios", "mac", "sandbox", "web"]);
    for (const env of envs) {
      expect(env).toMatchObject({ id: expect.any(String), name: expect.any(String), online: true, foreground: expect.any(Boolean), capabilities: expect.any(Array) });
      // Nothing of the account's own is ever shared.
      expect(env).not.toHaveProperty("shared");
    }
    const answers = Object.fromEntries(await Promise.all(["sandbox", "web", "ios", "android"].map(async (kind) => {
      const out = await agent.call("browser_open", { env: envs.find((e) => e.kind === kind && e.capabilities.includes("browser"))!.id, url: "https://example.com" });
      return [kind, { refused: out.isError === true, text: agent.text(out) }] as const;
    })));
    expect(answers.sandbox).toEqual({ refused: true, text: "The sandbox is used with your own tools (the sandbox browser, shell and files), not through aio_env." });
    expect(answers.web).toMatchObject({ refused: true, text: expect.stringContaining("aio_tabs") });
    expect(answers.ios).toMatchObject({ refused: false, text: expect.stringContaining("Example") });
    expect(answers.android).toMatchObject({ refused: false, text: expect.stringContaining("browser_open") });
    // What the executor always has is not repeated in every turn's brief.
    expect(envBrief(envs as never, null)).not.toMatch(/Web pages|\(sandbox/);
  });
});

describe("an environment on demand, shared by accounts in turn", () => {
  it("is lent through aio_env: files in, work, files out, then nothing of it for the next account", async () => {
    await world.close();
    const studio = fakeStudio();
    const allowed = new Set<string>();
    world = await startEnvWorld([studio.env({ allowed: (id) => allowed.has(id) })]);
    ({ h, gateway, registry, saved, url } = world);
    const [alice, bob, eve] = [await signIn("alice"), await signIn("bob"), await signIn("eve")];
    allowed.add(alice.id).add(bob.id);
    const task = (id: string, port: number, key: string) => world.executor(runtimeFor(id, port), { "X-AIO-Task": key });
    const [a, b, e] = [task(alice.id, 18160, "conv_a"), task(bob.id, 18161, "conv_b"), task(eve.id, 18162, "conv_e")];

    // Its own tool comes after aio_env's, which stay as they are.
    const tools = (await a.rpc("tools/list")).result.tools as Array<{ name: string }>;
    expect(tools.map((t) => t.name)).toEqual([...ENV_TOOLS.map((t) => t.name), "video_render"]);
    expect((await a.list()).envs.find((x) => x.kind === "media")).toMatchObject({ id: "media:studio", shared: true, capabilities: ["files", "video"] });
    // Not shared with an account by default: it is not even there.
    expect((await e.list()).envs.map((x) => x.kind)).toEqual(["sandbox", "web"]);
    expect(e.text(await e.call("video_render", { env: "media:studio", clip: "a.mov" }))).toMatch(/no environment/i);
    // Listing it starts nothing.
    expect(studio.machines.size).toBe(0);

    saved.set("/home/gem/workspace/a.mov", { userId: alice.id, bytes: Buffer.from("alice's holiday") });
    expect((await a.call("files_push", { env: "media:studio", path: "/home/gem/workspace/a.mov" })).isError).toBeUndefined();
    expect(b.text(await b.call("files_list", { env: "media:studio" }))).toMatch(/in use by others/);
    expect(a.text(await a.call("video_render", { env: "media:studio", clip: "a.mov" }))).toContain("a.mp4");
    expect(a.text(await a.call("files_pull", { env: "media:studio", name: "a.mp4", to: "/home/gem/workspace/out/" }))).toContain("/home/gem/workspace/out/a.mp4");
    expect(saved.get("/home/gem/workspace/out/a.mp4")).toEqual({ userId: alice.id, bytes: Buffer.from("rendered alice's holiday") });

    await registry.finish(alice.id, "conv_a");
    // The same machine, started once, now empty and bob's.
    expect(JSON.parse(b.text(await b.call("files_list", { env: "media:studio" })))).toEqual({ files: [] });
    expect(studio.log.filter((l) => l.startsWith("create"))).toHaveLength(1);
    expect(a.text(await a.call("files_list", { env: "media:studio" }))).toMatch(/in use by others/);
  });
});
