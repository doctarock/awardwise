/**
 * Structured JSON logger.
 *
 * One JSON object per line on stdout. Field values whose keys look sensitive
 * (passwords, tokens, cookies, tax file numbers, bank details, pay amounts…)
 * are redacted recursively before serialisation. Callers must still avoid
 * logging request bodies or payroll payloads wholesale — redaction is a safety
 * net, not a licence.
 */

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: Infinity };

export const DEFAULT_REDACT_PATTERN =
  /pass(word|wd|phrase)?|secret|token|authori[sz]ation|cookie|session|api[-_]?key|subscription[-_]?key|credential|private[-_]?key|tfn|tax[-_]?file|bsb|bank|account[-_]?number|salary|wage|gross|net[-_]?pay|pay[-_]?rate|dob|date[-_]?of[-_]?birth|medicare|passport|licen[cs]e[-_]?number/i;

const MAX_DEPTH = 6;
const REDACTED = '[REDACTED]';

export function serializeError(err) {
  if (!(err instanceof Error)) return err;
  const out = { name: err.name, message: err.message };
  if (err.code !== undefined) out.code = err.code;
  if (err.stack) out.stack = err.stack;
  if (err.cause instanceof Error) out.cause = serializeError(err.cause);
  return out;
}

export function redact(value, pattern = DEFAULT_REDACT_PATTERN, depth = 0, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return redact(serializeError(value), pattern, depth, seen);
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, pattern, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = pattern.test(k) ? REDACTED : redact(v, pattern, depth + 1, seen);
  }
  return out;
}

/**
 * @param {{ level?: string, base?: object, stream?: { write(s: string): unknown },
 *           redactPattern?: RegExp, clock?: () => Date }} [options]
 */
export function createLogger(options = {}) {
  const {
    level = 'info',
    base = {},
    stream = process.stdout,
    redactPattern = DEFAULT_REDACT_PATTERN,
    clock = () => new Date(),
  } = options;
  if (!(level in LEVELS)) throw new Error(`Unknown log level: ${level}`);
  const threshold = LEVELS[level];

  function write(lvl, msg, fields) {
    if (LEVELS[lvl] < threshold) return;
    const entry = {
      time: clock().toISOString(),
      level: lvl,
      msg: typeof msg === 'string' ? msg : String(msg),
      ...redact(base, redactPattern),
      ...redact(fields ?? {}, redactPattern),
    };
    let line;
    try {
      line = JSON.stringify(entry);
    } catch {
      line = JSON.stringify({ time: entry.time, level: lvl, msg: entry.msg, logError: 'unserialisable fields' });
    }
    stream.write(line + '\n');
  }

  const logger = {
    level,
    isLevelEnabled: (lvl) => LEVELS[lvl] >= threshold,
    child: (fields) => createLogger({ level, base: { ...base, ...fields }, stream, redactPattern, clock }),
  };
  for (const lvl of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
    logger[lvl] = (msg, fields) => write(lvl, msg, fields);
  }
  return logger;
}
