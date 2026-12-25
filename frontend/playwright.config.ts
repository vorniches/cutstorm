import { defineConfig, devices } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Without an address the tests start a server of their own, on data of their own. */
const given = process.env.PLAYWRIGHT_BASE_URL;
const PORT = 8765;
const data = (process.env.CUTSTORM_E2E_DATA ??= mkdtempSync(path.join(tmpdir(), "cutstorm-e2e-")));

export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: given || `http://localhost:${PORT}`, trace: "retain-on-failure", acceptDownloads: true },
  webServer: given ? undefined : {
    command: `${process.env.PYTHON ?? "python"} -m uvicorn app.main:app --host 127.0.0.1 --port ${PORT}`,
    cwd: "../backend",
    url: `http://localhost:${PORT}/health`,
    timeout: 120_000,
    stderr: "ignore",
    env: {
      PYTHONPATH: ".", UPLOADS_DIR: path.join(data, "uploads"), OUTPUTS_DIR: path.join(data, "outputs"), STATIC_DIR: path.resolve("dist"),
      FONTS_MANIFEST: path.resolve("../fonts/manifest.json"), PHONE_PORT: String(PORT + 1), PHONE_HOST: "localhost", WHISPER_MODEL: "tiny", MODELS_DIR: process.env.MODELS_DIR ?? path.join(data, "models"),
    },
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "phone", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
    { name: "small-phone", testMatch: /layout/, use: { ...devices["Pixel 7"], viewport: { width: 360, height: 640 } } },
    // The engine of iPhones. Not in CI: its Linux build does not play these files.
    ...(process.env.WEBKIT ? [{ name: "webkit", use: { ...devices["iPhone 14"] } }] : []),
  ],
});
