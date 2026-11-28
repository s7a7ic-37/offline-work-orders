import { defineConfig } from "@playwright/test";

const publicUrl = process.env.WORK_ORDERS_SITE;
export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.spec.js",
  workers: 1,
  use: { baseURL: publicUrl ?? "http://127.0.0.1:4220" },
  projects: [
    { name: "desktop", use: { browserName: "chromium", viewport: { width: 1280, height: 900 } } },
    { name: "phone", use: { browserName: "webkit", viewport: { width: 320, height: 800 }, isMobile: true, hasTouch: true } },
  ],
  webServer: publicUrl ? undefined : {
    command: "npm run dev -- --persist-to .wrangler/browser-tests",
    url: "http://127.0.0.1:4220/",
    timeout: 45_000,
    reuseExistingServer: false,
    env: { WRANGLER_SEND_METRICS: "false" },
  },
});
