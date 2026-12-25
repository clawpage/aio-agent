import { afterEach, expect, it, vi } from "vitest";
import { dropForeignMacLink } from "../../src/ui/src/deviceLink";

afterEach(() => { vi.unstubAllGlobals(); });

/** The Mac app: it holds one link, whoever is signed in, and answers a status message with it. */
function macApp(linkId?: string) {
  const sent: string[] = [];
  const window = Object.assign(new EventTarget(), { webkit: { messageHandlers: { aioDeviceLink: { postMessage(message: string) {
    const { type } = JSON.parse(message) as { type: string };
    sent.push(type);
    if (type === "status") window.dispatchEvent(new CustomEvent("aio-device-link", { detail: { state: "online", linkId } }));
  } } } } });
  vi.stubGlobal("window", window);
  return sent;
}

it("ends a link another account left on this Mac, and only that", async () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  let sent = macApp("dlink_a");
  dropForeignMacLink(async () => ["dlink_b"]);
  await settle();
  expect(sent).toEqual(["status", "unlink"]);

  sent = macApp("dlink_a");
  dropForeignMacLink(async () => ["dlink_b", "dlink_a"]);
  await settle();
  expect(sent).toEqual(["status"]);

  // The list could not be read, or the account signed out meanwhile: nothing is dropped.
  sent = macApp("dlink_a");
  dropForeignMacLink(async () => { throw new Error("offline"); });
  dropForeignMacLink(async () => [])!();
  await settle();
  expect(sent).toEqual(["status", "status"]);

  sent = macApp(undefined);
  dropForeignMacLink(async () => []);
  await settle();
  expect(sent).toEqual(["status"]);
});
