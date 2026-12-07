import { fileURLToPath, URL } from "node:url"
import { cloudflareTest } from "@cloudflare/vitest-plugin"
import { loadEnv } from "vite"
import { defineConfig } from "vitest/config"

// Reads SQUARE_SANDBOX_TOKEN from .env.local when it isn't set in the shell.
const { SQUARE_SANDBOX_TOKEN = "" } = loadEnv("test", process.cwd(), "SQUARE_SANDBOX_")

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias: { "@": fileURLToPath(new URL("./check-in/src", import.meta.url)), "@shared": fileURLToPath(new URL("./src", import.meta.url)) } },
        plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings: { ACCESS_TEAM_DOMAIN: "test.cloudflareaccess.com", ACCESS_AUD: "test-aud", SQUARE_APPLICATION_SECRET: "test-secret" } } })],
        test: { name: "events", include: ["src/events/*worker.test.ts"] },
      },
      {
        resolve: { alias: { "@": fileURLToPath(new URL("./check-in/src", import.meta.url)), "@shared": fileURLToPath(new URL("./src", import.meta.url)) } },
        test: {
          name: "site",
          include: ["src/**/*.test.{ts,tsx}"],
          exclude: ["src/events/*worker.test.ts"],
        },
      },
      {
        resolve: { alias: { "@": fileURLToPath(new URL("./check-in/src", import.meta.url)), "@shared": fileURLToPath(new URL("./src", import.meta.url)) } },
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                NOTION_TOKEN: "test-token",
                NOTION_REQUESTS_PER_SECOND: "1000",
                GOOGLE_SERVICE_ACCOUNT_EMAIL: "test@example.iam.gserviceaccount.com",
                GOOGLE_PRIVATE_KEY: "test-key",
              },
            },
          }),
        ],
        test: {
          name: "worker",
          include: ["check-in/test/**/*.test.ts"],
          exclude: ["check-in/test/sandbox/**"],
          setupFiles: ["./check-in/test/setup.ts"],
        },
      },
      // The card flow against Square's sandbox, skipped unless SQUARE_SANDBOX_TOKEN is set in the shell or .env.local.
      {
        resolve: { alias: { "@": fileURLToPath(new URL("./check-in/src", import.meta.url)), "@shared": fileURLToPath(new URL("./src", import.meta.url)) } },
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                SQUARE_API: "https://connect.squareupsandbox.com",
                SQUARE_SANDBOX_TOKEN,
                NOTION_TOKEN: "test-token",
                GOOGLE_SERVICE_ACCOUNT_EMAIL: "test@example.iam.gserviceaccount.com",
                GOOGLE_PRIVATE_KEY: "test-key",
              },
            },
          }),
        ],
        test: {
          name: "sandbox",
          include: ["check-in/test/sandbox/**/*.test.ts"],
          setupFiles: ["./check-in/test/setup.ts"],
        },
      },
    ],
  },
})
