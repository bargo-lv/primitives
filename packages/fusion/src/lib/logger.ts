// PORT SEAM — in production this module wraps the service's structured logger (pino-style child loggers).
// The fusion modules need only child() + the level methods, so the seam is that minimal interface with an
// in-memory default sink: entries are recorded on `logEntries` (inspectable in tests) instead of written to
// stderr. The production intent stands — a learning-seam failure must be LOUD (GA-0162c) — but library code
// in a work-sample package should not print; the host injects its own logger via setLogger().

export interface LoggerLike {
  child(bindings: Record<string, unknown>): LoggerLike;
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface LogEntry {
  level: "info" | "warn" | "error";
  bindings: Record<string, unknown>;
  obj: Record<string, unknown>;
  msg: string | undefined;
}

/** Every entry the default in-memory logger has recorded (append-only; tests may inspect/clear it). */
export const logEntries: LogEntry[] = [];

function memoryLogger(bindings: Record<string, unknown>): LoggerLike {
  const push = (level: LogEntry["level"]) => (obj: Record<string, unknown>, msg?: string) => {
    logEntries.push({ level, bindings, obj, msg });
  };
  return {
    child: (extra) => memoryLogger({ ...bindings, ...extra }),
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
  };
}

let factory: (bindings: Record<string, unknown>) => LoggerLike = memoryLogger;

/** Inject a logger factory (e.g. a pino adapter). Pass nothing to restore the in-memory default. */
export function setLogger(f?: (bindings: Record<string, unknown>) => LoggerLike): void {
  factory = f ?? memoryLogger;
}

export function createLogger(bindings: Record<string, unknown> = {}): LoggerLike {
  return factory(bindings);
}
