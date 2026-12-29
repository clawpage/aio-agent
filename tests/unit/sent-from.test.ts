import { describe, expect, it } from "vitest";
import { browserOf } from "../../src/control/envs/sentFrom.js";

describe("the browser a message was sent from", () => {
  it("is named as far as the user agent really says", () => {
    const on = (system: string, rest: string) => browserOf(`Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${rest}`);
    expect(on("Windows NT 10.0; Win64; x64", "Chrome/154.0.0.0 Safari/537.36")).toBe("Chrome on Windows");
    expect(on("Windows NT 10.0; Win64; x64", "Chrome/154.0.0.0 Safari/537.36 Edg/154.0")).toBe("Edge on Windows");
    expect(on("Macintosh; Intel Mac OS X 10_15_7", "Chrome/154.0.0.0 Safari/537.36")).toBe("Chrome on a Mac");
    expect(on("Macintosh; Intel Mac OS X 10_15_7", "Version/26.0 Safari/605.1.15")).toBe("Safari on a Mac or an iPad");
    expect(on("iPhone; CPU iPhone OS 26_0 like Mac OS X", "Version/26.0 Mobile/15E148 Safari/604.1")).toBe("Safari on an iPhone");
    expect(on("iPhone; CPU iPhone OS 26_0 like Mac OS X", "CriOS/154.0 Mobile/15E148 Safari/604.1")).toBe("Chrome on an iPhone");
    expect(on("Linux; Android 16; Pixel 8", "Chrome/154.0.0.0 Mobile Safari/537.36")).toBe("Chrome on Android");
    expect(browserOf("curl/8")).toBeUndefined();
  });
});
