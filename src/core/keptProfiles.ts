import { join } from "node:path";
import { KEPT_PARTITION } from "@shared/taskBrowser";
import type { InstalledBrowser } from "./host";

/**
 * The kept browser profiles' folders under a computer's app data, which keep
 * the captain's website sign-ins (docs/task-browser.md, "Signed-in sites"):
 * the built-in engine's partition and each installed browser's own profile.
 * The browser host makes them, a hand-over moves them, and the files command
 * refuses them.
 */

/** A record, so a browser `InstalledBrowser` gains must be named here too. */
const INSTALLED_BROWSERS: Record<InstalledBrowser, true> = { chrome: true, edge: true };

/** An installed browser's kept profile folder under the app's data. */
export function keptBrowserFolder(browser: InstalledBrowser): string {
  return `task-browser-${browser}-kept`;
}

/** The built-in engine's kept profile folder: Electron keeps a `persist:` partition in `Partitions/<name>`. */
// i18n-exempt: a folder name of Electron's
export const KEPT_PARTITION_FOLDER = join("Partitions", KEPT_PARTITION.slice("persist:".length));

export const KEPT_PROFILE_FOLDERS = [
  KEPT_PARTITION_FOLDER,
  ...(Object.keys(INSTALLED_BROWSERS) as InstalledBrowser[]).map(keptBrowserFolder),
];
