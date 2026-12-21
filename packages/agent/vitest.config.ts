import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));
export default defineConfig({
  resolve: {
    alias: {
      "@risk-monitor/contracts": src("../contracts/src/index.ts"),
      "@risk-monitor/mcp-history": src("../mcp-history/src/index.ts"),
    },
  },
  test: { include: ["test/**/*.test.ts"], testTimeout: 20000 },
});
