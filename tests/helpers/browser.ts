import { existsSync } from "node:fs";
import { chromium } from "playwright";

/**
 * Whether `launchHeadlessBrowser` (form-runner.ts) has a browser to start: Playwright's Chromium, or system Chrome.
 * A Linux build box may have neither. CI always runs the browser tests, so a missing browser fails there.
 */
export const canLaunchBrowser =
  Boolean(process.env["CI"]) ||
  process.platform !== "linux" ||
  existsSync(chromium.executablePath()) ||
  existsSync("/opt/google/chrome/chrome");
