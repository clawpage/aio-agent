import { appAtLeast, type NativeTools } from "./deviceTools";

/**
 * The newest side-loaded Android app, on clawpage.ai's download host. Raised only once that package is
 * uploaded (src/ui/tauri/README.md, "Releasing the side-loaded app"): from then on older apps offer it.
 */
export const ANDROID_VERSION = "0.1.12";
export const ANDROID_PACKAGE_URL = `https://blob.clawpage.ai/downloads/clawpage-agent-${ANDROID_VERSION}.apk`;

/** Whether this is the side-loaded app (the Play app has no `control`; its store updates it) and a newer one is out. */
export const androidOutdated = (native: NativeTools): boolean => Boolean(native.control) && !appAtLeast(native.app, ANDROID_VERSION);
