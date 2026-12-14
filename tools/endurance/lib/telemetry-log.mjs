import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";

const FORBIDDEN_KEYS = new Set([
  "prompt",
  "prompts",
  "text",
  "content",
  "reply",
  "replytext",
  "body",
  "message",
  "attachments",
  "attachment",
  "image",
  "database64",
  "email",
  "account",
  "accountid",
  "userid",
  "username",
  "token",
  "accesstoken",
  "refreshtoken",
  "apikey",
  "authorization",
  "cookie",
  "password",
  "secret",
  "cwd",
  "filepath",
  "path",
  "fullpath",
  "home",
  "userprofile",
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const WIN_PATH_RE = /[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\?)+/g;
const UNIX_PRIVATE_PATH_RE = /\/(?:Users|home|root|var|tmp|mnt|etc)\/[^\s"'`,;)}\]]+/g;
const SECRET_RE = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,})\b/g;

export function scrubString(value) {
  return String(value)
    .replace(EMAIL_RE, "[redacted-email]")
    .replace(WIN_PATH_RE, "[redacted-path]")
    .replace(UNIX_PRIVATE_PATH_RE, "[redacted-path]")
    .replace(SECRET_RE, "[redacted-token]");
}

export function sanitizeTelemetryValue(value, depth = 0) {
  if (depth > 8) return "[max-depth]";
  if (value === null || value === undefined) return value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return scrubString(value).slice(0, 512);
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeTelemetryValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key.toLowerCase())) continue;
      out[key] = sanitizeTelemetryValue(entry, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function createTelemetryLog(options = {}) {
  const dir = options.dir;
  const baseName = options.baseName || "telemetry";
  const maxBytes = Math.max(1024, Number(options.maxBytes) || 2 * 1024 * 1024);
  const maxFiles = Math.max(1, Math.min(50, Number(options.maxFiles) || 5));

  if (dir) mkdirSync(dir, { recursive: true });
  const activePath = dir ? join(dir, `${baseName}.ndjson`) : null;
  let currentBytes = activePath && existsSync(activePath) ? statSync(activePath).size : 0;
  let totalEvents = 0;
  let totalBytesWritten = 0;
  let rotations = 0;
  const memoryBuffer = [];
  const memoryCap = Math.max(100, Number(options.memoryCap) || 2000);

  function rotatedPath(index) {
    return join(dir, `${baseName}.${index}.ndjson`);
  }

  function rotate() {
    if (!dir || !activePath) return;
    const oldest = rotatedPath(maxFiles);
    if (existsSync(oldest)) unlinkSync(oldest);
    for (let i = maxFiles - 1; i >= 1; i--) {
      const src = rotatedPath(i);
      const dst = rotatedPath(i + 1);
      if (existsSync(src)) renameSync(src, dst);
    }
    if (existsSync(activePath)) {
      renameSync(activePath, rotatedPath(1));
    }
    currentBytes = 0;
    rotations++;
  }

  function write(record) {
    const sanitized = sanitizeTelemetryValue({
      ts: new Date().toISOString(),
      ...record,
    });
    const line = `${JSON.stringify(sanitized)}\n`;
    const byteLen = Buffer.byteLength(line, "utf8");
    totalEvents++;
    totalBytesWritten += byteLen;

    if (!activePath) {
      memoryBuffer.push(sanitized);
      if (memoryBuffer.length > memoryCap) memoryBuffer.shift();
      return sanitized;
    }

    if (currentBytes + byteLen > maxBytes && currentBytes > 0) {
      rotate();
    }
    appendFileSync(activePath, line, "utf8");
    currentBytes += byteLen;
    return sanitized;
  }

  function files() {
    if (!dir || !activePath) return [];
    const list = [];
    if (existsSync(activePath)) list.push(activePath);
    for (let i = 1; i <= maxFiles; i++) {
      const candidate = rotatedPath(i);
      if (existsSync(candidate)) list.push(candidate);
    }
    return list;
  }

  return {
    write,
    files,
    inMemoryRecords() {
      return [...memoryBuffer];
    },
    stats() {
      return {
        totalEvents,
        totalBytesWritten,
        rotations,
        maxBytes,
        maxFiles,
        fileCount: files().length,
      };
    },
  };
}
