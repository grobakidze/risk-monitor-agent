#!/usr/bin/env node
import { createApp } from "./app.js";
import { bootstrap } from "./bootstrap.js";
import { loadSettings } from "./config.js";
import { logger, maybeEnableTracing, setLogLevel } from "./telemetry.js";

const settings = loadSettings();
setLogLevel(settings.logLevel);
await maybeEnableTracing();
const boot = await bootstrap(settings);
const server = createApp(boot.deps);
server.listen(settings.port, "0.0.0.0", () =>
  logger.info("agent_listening", {
    port: settings.port,
    llm_provider: settings.llmProvider,
    events_mode: settings.eventsMode,
    review_enabled: settings.config.review.enabled,
    guardrail: !!settings.guardrail,
    prompt_version: settings.config.prompts,
  }),
);
const shutdown = () => {
  server.close();
  void boot.close().finally(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
