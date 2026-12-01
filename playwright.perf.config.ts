import { defineConfig } from "@playwright/test";
import base from "./playwright.tauri.config";

// 起動と描画の計測（e2e/*.perf.ts）。アサーションを持たない計測なので通常の E2E から外し、
// 明示的に走らせる: npx playwright test -c playwright.perf.config.ts
export default defineConfig({
  ...base,
  testMatch: "**/*.perf.ts",
  timeout: 600_000,
});
