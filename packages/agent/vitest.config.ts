import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));
export default defineConfig({
  resolve: {
    // Array form: the subpath alias must match before the package alias (which would also prefix-match it).
    alias: [
      { find: "@risk-monitor/contracts", replacement: src("../contracts/src/index.ts") },
      { find: /^@risk-monitor\/mcp-history\/lambda$/, replacement: src("../mcp-history/src/lambda.ts") },
      { find: /^@risk-monitor\/mcp-history$/, replacement: src("../mcp-history/src/index.ts") },
    ],
  },
  test: { include: ["test/**/*.test.ts"], testTimeout: 20000 },
});
