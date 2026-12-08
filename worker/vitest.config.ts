// The tests run inside the Workers runtime (workerd), with a local D1 that
// each test file gets fresh, migrated by test/apply-migrations.ts. GitHub is
// replaced by test/mock-github.ts, or by a fake fetch for the real provider
// (test/github.test.ts); nothing is sent over the network. The App's client
// secret here is a random value made for each run, so that the tests can
// show it never reaches a response or a log.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(join(import.meta.dirname, "migrations")),
          APP_ORIGIN: "https://aftergreen.test",
          GITHUB_CLIENT_ID: "Iv23liTestOnly00000",
          GITHUB_CLIENT_SECRET: `test-secret-${randomBytes(20).toString("hex")}`,
        },
      },
    })),
  ],
  test: { setupFiles: ["./test/apply-migrations.ts", "./test/no-console.ts"] },
});
