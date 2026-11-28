import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@atomize/core": path.resolve(import.meta.dirname, "packages/core/src/index.ts"),
      "@atomize/sql-sqlite": path.resolve(import.meta.dirname, "packages/sql-sqlite/src/index.ts"),
      "@atomize/smtp": path.resolve(import.meta.dirname, "packages/smtp/src/index.ts"),
      "@atomize/http": path.resolve(import.meta.dirname, "packages/http/src/index.ts"),
      "@atomize/web": path.resolve(import.meta.dirname, "packages/web/src/index.ts"),
      "@atomize/app": path.resolve(import.meta.dirname, "packages/app/src/index.ts"),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    testTimeout: 15000,
  },
});
