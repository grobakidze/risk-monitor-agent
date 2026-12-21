import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { PORTS } from "@risk-monitor/contracts";
import { consoleApi } from "./server/proxy.ts";

// Bound to localhost only: the /api proxy acts with the operator's AWS credentials.
export default defineConfig({
  plugins: [react(), consoleApi()],
  server: { host: "127.0.0.1", port: PORTS.console, strictPort: true },
  preview: { host: "127.0.0.1", port: PORTS.console, strictPort: true },
});
