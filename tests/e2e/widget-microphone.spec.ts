import { test, expect } from "@playwright/test";
import { injectRuntime } from "../../src/control/widgets.js";
import { mockConsole } from "./mock-api";

// The browser's own test microphone (a beep every second), already allowed for the console as it is after voice input.
test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

const WORKSPACE = "https://workspace.test";

/** A recorder written the ordinary way: it knows nothing of the console around it. */
const RECORDER = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<button id="rec">rec</button><button id="stop">stop</button><button id="attach">attach</button><p id="state">idle</p><p id="can"></p><div id="saved"></div>
<script>
  const say = (t) => { document.getElementById("state").textContent = t; };
  const policy = document.permissionsPolicy || document.featurePolicy;
  document.getElementById("can").textContent = "can:" + Boolean(isSecureContext && navigator.mediaDevices?.getUserMedia && (!policy || policy.allowsFeature("microphone")));
  let recorder, stream, blob;
  document.getElementById("rec").onclick = async () => {
    say("waiting");
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { say("ERR:" + e.name); return; }
    const chunks = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => chunks.push(e.data);
    stream.getAudioTracks()[0].onended = () => say("ended");
    recorder.onstop = async () => {
      blob = new Blob(chunks, { type: recorder.mimeType });
      stream.getTracks().forEach((t) => t.stop());
      const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "take.webm", textContent: "save" });
      document.getElementById("saved").replaceChildren(link);
      const sound = await new OfflineAudioContext(1, 48000, 48000).decodeAudioData(await blob.arrayBuffer());
      say("peak:" + Math.max(...sound.getChannelData(0)).toFixed(2) + " seconds:" + sound.duration.toFixed(1));
    };
    recorder.start();
    say("recording");
  };
  document.getElementById("stop").onclick = () => recorder.stop();
  document.getElementById("attach").onclick = () => aio.attach(blob, "take.webm");
</script></body></html>`;

test("a widget records with the person's leave, and its recording can be saved or attached", async ({ page }, info) => {
  await mockConsole(page, { conversations: [] });
  const result = "录音机：\n\n```widget\n{\"component\":\"recorder\",\"data\":{}}\n```";
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", tasks: [{ id: "task-1", revision: 1, title: "录音", text: "做个录音机", conversationId: "child-1", status: "completed", result, error: null, attachments: [], relatedTaskId: null, dependencies: [], approvals: 0, createdAt: 1000, completedAt: Date.now() }], nextBefore: null } }));
  await page.route((url) => url.pathname === "/api/workspace/ticket", (r) => r.fulfill({ json: { ticket: "t", origin: WORKSPACE, url: `${WORKSPACE}/widgets/recorder/`, expiresAt: Date.now() + 60_000 } }));
  await page.route(`${WORKSPACE}/**`, (r) => r.fulfill({
    contentType: "text/html; charset=utf-8",
    headers: { "content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads" },
    body: injectRuntime(RECORDER, {}),
  }));
  await page.goto("/");
  await page.locator(".bubble").first().waitFor({ timeout: 60_000 });
  await expect(page.locator(".boot-cover")).toHaveCount(0, { timeout: 60_000 });
  const card = page.locator(".widget-card");
  const bar = card.locator(".widget-mic");
  const frame = page.frameLocator(".widget-card iframe");
  const state = frame.locator("#state");
  await expect(frame.locator("#can")).toHaveText("can:true");

  // Nothing is recorded until the person says so, and a refusal reaches the widget as the usual error.
  await frame.locator("#rec").click();
  await expect(bar).toContainText("这个组件想使用麦克风");
  await expect(state).toHaveText("waiting");
  await card.screenshot({ path: info.outputPath("ask.png") });
  await bar.getByRole("button", { name: "不允许" }).click();
  await expect(state).toHaveText("ERR:NotAllowedError");
  await expect(bar).toHaveCount(0);

  await frame.locator("#rec").click();
  await bar.getByRole("button", { name: "允许", exact: true }).click();
  await expect(state).toHaveText("recording");
  await expect(bar).toContainText("这个组件正在使用麦克风");
  await page.waitForTimeout(2500);
  await frame.locator("#stop").click();
  // The sound itself came through, and the microphone is closed.
  await expect(state).toHaveText(/^peak:/);
  const [, peak, seconds] = (await state.textContent())!.match(/peak:([\d.]+) seconds:([\d.]+)/)!;
  expect(Number(peak)).toBeGreaterThan(0.05);
  expect(Number(seconds)).toBeGreaterThan(2);
  await expect(bar).toHaveCount(0);

  const download = page.waitForEvent("download");
  await frame.getByText("save").click();
  expect((await download).suggestedFilename()).toBe("take.webm");
  const upload = page.waitForRequest((r) => r.method() === "POST" && /upload|attachments/.test(new URL(r.url()).pathname));
  await frame.locator("#attach").click();
  await upload;

  // Allowed once, this card does not ask again; the console's own button ends it.
  await frame.locator("#rec").click();
  await expect(state).toHaveText("recording");
  await bar.getByRole("button", { name: "停止" }).click();
  await expect(state).toHaveText("ended");
  await expect(bar).toHaveCount(0);
});
