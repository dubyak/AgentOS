const SENSITIVE_KEY = /token|secret|password|authorization|cookie|api[_-]?key/i;
const TOKEN_PREFIX = /\b(?:xox[baprs]-|ghp_|github_pat_|sk-|AKIA|ya29\.)/i;
const REDACTED = "[REDACTED]";

function redactString(value: string, sensitiveValues: readonly string[]): string {
  if (TOKEN_PREFIX.test(value)) return REDACTED;
  let redacted = value
    .replace(/\bAuthorization\s*[:=]\s*[^\r\n,}]+/gi, `Authorization: ${REDACTED}`)
    .replace(/\bBearer\s+[^\s]+/gi, `Bearer ${REDACTED}`)
    .replace(
      /(["']?\b(?:token|secret|password|authorization|cookie|api[_-]?key)\b["']?\s*[:=]\s*)(["'])(.*?)\2/gi,
      `$1$2${REDACTED}$2`,
    )
    .replace(
      /(["']?\b(?:token|secret|password|authorization|cookie|api[_-]?key)\b["']?\s*[:=]\s*)[^\s,"'}]+/gi,
      `$1${REDACTED}`,
    );
  for (const sensitiveValue of [...new Set(sensitiveValues)].sort((a, b) => b.length - a.length)) {
    if (sensitiveValue.length > 0) redacted = redacted.split(sensitiveValue).join(REDACTED);
  }
  return redacted;
}

export function sensitiveEnvironmentValues(environment: NodeJS.ProcessEnv): string[] {
  return Object.entries(environment)
    .filter(([key, value]) => SENSITIVE_KEY.test(key) && value !== undefined && value.length > 0)
    .map(([, value]) => value!);
}

export function redactForPersistence(value: unknown, sensitiveValues: readonly string[] = []): unknown {
  if (typeof value === "string") {
    return redactString(value, sensitiveValues);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactForPersistence(item, sensitiveValues));
  }

  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [
        key,
        SENSITIVE_KEY.test(key) ? REDACTED : redactForPersistence(nestedValue, sensitiveValues),
      ]),
    );
  }

  return value;
}
