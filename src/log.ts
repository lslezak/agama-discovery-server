export type LogLevel = "error" | "warn" | "info" | "debug";
export const LOG_LEVELS: readonly LogLevel[] = ["error", "warn", "info", "debug"];

export type LogFields = Record<string, unknown>;

export interface Logger {
  readonly level: LogLevel;
  readonly json: boolean;
  error(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  debug(msg: string, fields?: LogFields): void;
  enabled(level: LogLevel): boolean;
  /**
   * Output for people on stdout (startup block, found/lost lines, §9.1). With
   * JSON logs the fields are printed as one JSON object instead of the text.
   */
  print(text: string, fields: LogFields & { msg: string }): void;
}

export interface Writable {
  write(text: string): unknown;
}

export interface LoggerOptions {
  level?: LogLevel;
  json?: boolean;
  stdout?: Writable;
  stderr?: Writable;
  now?: () => Date;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? "info";
  const json = options.json ?? false;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const now = options.now ?? (() => new Date());
  const threshold = LOG_LEVELS.indexOf(level);

  const enabled = (l: LogLevel) => LOG_LEVELS.indexOf(l) <= threshold;

  const jsonLine = (lvl: LogLevel, msg: string, fields?: LogFields) =>
    JSON.stringify({ time: now().toISOString(), level: lvl, msg, ...fields }) + "\n";

  const log = (lvl: LogLevel, msg: string, fields?: LogFields) => {
    if (!enabled(lvl)) return;
    if (json) {
      stderr.write(jsonLine(lvl, msg, fields));
    } else {
      const prefix = lvl === "info" ? "" : `${lvl === "warn" ? "warning" : lvl}: `;
      stderr.write(`${prefix}${msg}\n`);
    }
  };

  return {
    level,
    json,
    enabled,
    error: (msg, fields) => log("error", msg, fields),
    warn: (msg, fields) => log("warn", msg, fields),
    info: (msg, fields) => log("info", msg, fields),
    debug: (msg, fields) => log("debug", msg, fields),
    print(text, fields) {
      if (json) {
        const { msg, ...rest } = fields;
        stdout.write(jsonLine("info", msg, rest));
      } else {
        stdout.write(text.endsWith("\n") ? text : `${text}\n`);
      }
    },
  };
}

/** A logger that drops everything (for tests and library use). */
export const silentLogger: Logger = createLogger({
  level: "error",
  stdout: { write: () => true },
  stderr: { write: () => true },
});
