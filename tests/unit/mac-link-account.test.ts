import { afterEach, expect, it, vi } from "vitest";
import { keepMacUnlinked, macLinkStep, syncMacLink } from "../../src/ui/src/deviceLink";

afterEach(() => { vi.unstubAllGlobals(); });

const noLink = async (): Promise<never> => { throw new Error("no new link expected"); };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The Mac app: it holds one link, whoever is signed in, and answers a status message with it. */
function macApp(linkId?: string, state?: string) {
  const sent: string[] = [];
  const window = Object.assign(new EventTarget(), { webkit: { messageHandlers: { aioDeviceLink: { postMessage(message: string) {
    const { type, linkId: given } = JSON.parse(message) as { type: string; linkId?: string };
    sent.push(type);
    if (type === "link") linkId = given;
    if (type === "status" || type === "link") window.dispatchEvent(new CustomEvent("aio-device-link", { detail: { state: state ?? (linkId ? "online" : "off"), linkId, name: "MacBook" } }));
  } } } } });
  vi.stubGlobal("window", window);
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  return sent;
}

it("ends a link another account left on this Mac, and only that", async () => {
  let sent = macApp("dlink_a");
  syncMacLink(async () => ["dlink_b"], noLink);
  await settle();
  expect(sent).toEqual(["status", "unlink"]);

  sent = macApp("dlink_a");
  syncMacLink(async () => ["dlink_b", "dlink_a"], noLink);
  await settle();
  expect(sent).toEqual(["status"]);

  // The list could not be read, or the account signed out meanwhile: nothing is dropped.
  sent = macApp("dlink_a");
  syncMacLink(async () => { throw new Error("offline"); }, noLink);
  syncMacLink(async () => [], noLink)!();
  await settle();
  expect(sent).toEqual(["status", "status"]);
});

it("links a Mac that has no link, once, and not one the person removed", async () => {
  const names: string[] = [];
  const create = async (name: string) => { names.push(name); return { token: "dl_t", id: "dlink_new" }; };
  let sent = macApp();
  syncMacLink(async () => ["dlink_new"], create)!();
  syncMacLink(async () => ["dlink_new"], create);
  await settle();
  expect(names).toEqual(["MacBook"]);
  expect(sent).toEqual(["status", "status", "link"]);

  sent = macApp();
  keepMacUnlinked(true);
  syncMacLink(async () => [], noLink);
  await settle();
  expect(sent).toEqual(["status"]);

  // Removed from another device while the app ran: the app says so, and it stays unlinked.
  sent = macApp(undefined, "revoked");
  syncMacLink(async () => [], noLink);
  window.dispatchEvent(new CustomEvent("aio-device-link", { detail: { state: "off" } }));
  await settle();
  expect(sent).toEqual(["status"]);
});

it("reports the step the app is at without what its message carries", () => {
  expect(macLinkStep("download failed: https://dl.google.com/android/x.zip")).toBe("download dl.google.com");
  expect(macLinkStep("checksum mismatch: https://nodejs.org/x")).toBe("checksum mismatch");
  expect(macLinkStep("Node.js")).toBe("Node.js");
  expect(macLinkStep("/Users/someone/secret")).toBe("other");
  expect(macLinkStep(undefined)).toBe("none");
});
