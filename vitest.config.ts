import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/types.ts"],
      reporter: ["text", "html", "json-summary"],
      thresholds: {
        "src/commands/php-upgrade.ts": {
          lines: 95,
          functions: 95,
          statements: 95,
          branches: 90,
        },
      },
    },
  },
});
