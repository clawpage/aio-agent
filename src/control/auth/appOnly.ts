import type { Request, Response } from "express";
import type { Config } from "../config.js";
import { t } from "../i18n/index.js";
import { AUTOMATION_NOTICE } from "./automationNotice.js";

/**
 * With PA_REGISTER_IN_APP_ONLY, new accounts are made in the iOS and Android apps only; signing
 * in works everywhere. The apps show this same console in a web view, so a request counts as the
 * app's when the page says it runs there (it found the app's native bridge) and the user agent is
 * a web view's. This stops people in a browser and simple scripts, not a program that copies both.
 */
export function registrationClosedHere(cfg: Config, req: Request): boolean {
  if (!cfg.registerInAppOnly) return false;
  const platform = req.get("x-client-platform");
  const ua = req.get("user-agent") ?? "";
  // A browser on iOS names Safari; the app's web view does not. An iPad may call itself a Macintosh.
  if (platform === "ios") return !(/iPhone|iPad|iPod|Macintosh/.test(ua) && /AppleWebKit/.test(ua) && !/Safari\//.test(ua));
  if (platform === "android") return !/Android[^)]*; wv\)/.test(ua);
  return true;
}

/** Answers a registration step made outside the apps; false when it may go on. */
export function refusedOutsideApp(cfg: Config, req: Request, res: Response): boolean {
  if (!registrationClosedHere(cfg, req)) return false;
  res.status(403).json({ error: "register_in_app", message: t().http.auth.registerInApp, automationNotice: AUTOMATION_NOTICE });
  return true;
}
