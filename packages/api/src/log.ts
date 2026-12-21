/** Structured JSON logs (one line per event). Never pass raw customer ids here. */
export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;
export interface Logger {
  log(level: LogLevel, msg: string, fields?: LogFields): void;
}

export const jsonLogger = (base: LogFields = {}): Logger => ({
  log(level, msg, fields = {}) {
    const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...base, ...fields });
    if (level === "error" || level === "warn") console.error(line);
    else console.log(line);
  },
});

export const silentLogger: Logger = { log() {} };
