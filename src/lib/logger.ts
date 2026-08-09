export type LogLevel = "info" | "warn" | "error";
export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  child(fields: LogFields): Logger;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, error: unknown, fields?: LogFields): void;
}

export interface LoggerOptions {
  now?: () => Date;
  sink?: (level: LogLevel, line: string) => void;
}

const RESERVED_FIELDS = new Set(["timestamp", "level", "event", "error"]);

export function createLogger(context: LogFields = {}, options: LoggerOptions = {}): Logger {
  const base = safeFields(context);
  const now = options.now ?? (() => new Date());
  const sink = options.sink ?? defaultSink;

  function write(level: LogLevel, event: string, fields?: LogFields, error?: unknown) {
    const record = {
      ...base,
      ...safeFields(fields),
      ...(error === undefined ? {} : { error: serializeError(error) }),
      timestamp: now().toISOString(),
      level,
      event,
    };
    sink(level, JSON.stringify(record));
  }

  return {
    child(fields) {
      return createLogger({ ...base, ...safeFields(fields) }, { now, sink });
    },
    info(event, fields) {
      write("info", event, fields);
    },
    warn(event, fields) {
      write("warn", event, fields);
    },
    error(event, error, fields) {
      write("error", event, fields, error);
    },
  };
}

function safeFields(fields: LogFields | undefined): Record<string, unknown> {
  if (!fields) return {};
  return Object.fromEntries(
    Object.entries(fields).filter(([key]) => !RESERVED_FIELDS.has(key) && !isSensitiveKey(key))
  );
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return normalized === "payload" ||
    normalized === "authorization" ||
    normalized === "cookie" ||
    normalized.endsWith("token") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("password") ||
    normalized.endsWith("apikey");
}

function serializeError(error: unknown): { name: string; message: string; stack?: string } {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) };
  return {
    name: error.name,
    message: error.message,
    ...(error.stack ? { stack: error.stack } : {}),
  };
}

function defaultSink(level: LogLevel, line: string) {
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
