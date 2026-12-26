import { defineConfig } from "@playwright/test";
import installed from "./playwright.installed.config";

export default defineConfig({
  ...installed,
  testDir: "tests/packaged-rollback",
  use: { trace: "off" },
});
