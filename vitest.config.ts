import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@letterchute/core": path.resolve(import.meta.dirname, "packages/core/src/index.ts"),
      "@letterchute/sql-sqlite": path.resolve(
        import.meta.dirname,
        "packages/sql-sqlite/src/index.ts",
      ),
      "@letterchute/smtp": path.resolve(import.meta.dirname, "packages/smtp/src/index.ts"),
      "@letterchute/http": path.resolve(import.meta.dirname, "packages/http/src/index.ts"),
      "@letterchute/web": path.resolve(import.meta.dirname, "packages/web/src/index.ts"),
      "@letterchute/app": path.resolve(import.meta.dirname, "packages/app/src/index.ts"),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    testTimeout: 15000,
  },
});
