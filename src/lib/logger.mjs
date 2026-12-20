/**
 * 轻量脱敏错误日志与环形缓冲收集器（零外部依赖）
 * - 自动脱敏 Bearer / Basic token、remoting-auth-token 与 UUID/PUUID
 * - 文件超过 maxBytes 自动轮转为 .log.1
 */

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_RING_SIZE = 100;

export function sanitizeLogText(input) {
  if (input === null || input === undefined) return '';
  let text = typeof input === 'string' ? input : String(input);
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <REDACTED>');
  text = text.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic <REDACTED>');
  text = text.replace(/--remoting-auth-token=[\w-]+/gi, '--remoting-auth-token=<REDACTED>');
  text = text.replace(/authToken["']?\s*[:=]\s*["']?[\w-]+/gi, 'authToken=<REDACTED>');
  text = text.replace(/accessToken["']?\s*[:=]\s*["']?[A-Za-z0-9._-]+/gi, 'accessToken=<REDACTED>');
  text = text.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    '<UUID>',
  );
  return text.length > 2000 ? `${text.slice(0, 2000)}...(truncated)` : text;
}

export function createLogger({
  logDir = null,
  filename = 'rift-draft.log',
  maxBytes = DEFAULT_LOG_MAX_BYTES,
  ringSize = DEFAULT_RING_SIZE,
} = {}) {
  const ring = [];
  const logPath = logDir ? path.join(logDir, filename) : null;
  const rotatePath = logPath ? `${logPath}.1` : null;

  function maybeRotate() {
    if (!logPath || !rotatePath) return;
    try {
      if (!fs.existsSync(logPath)) return;
      const st = fs.statSync(logPath);
      if (st.size >= maxBytes) {
        if (fs.existsSync(rotatePath)) {
          fs.rmSync(rotatePath, { force: true });
        }
        fs.renameSync(logPath, rotatePath);
      }
    } catch {
      // ignore rotation errors
    }
  }

  function write(level, scope, message, extra = null) {
    const ts = new Date().toISOString();
    const cleanMsg = sanitizeLogText(
      message instanceof Error ? `${message.message}${message.stack ? ` | ${message.stack.split('\n')[1]?.trim() || ''}` : ''}` : message,
    );
    const cleanExtra =
      extra !== null && extra !== undefined
        ? sanitizeLogText(typeof extra === 'string' ? extra : JSON.stringify(extra))
        : null;

    const entry = {
      ts,
      level,
      scope: String(scope || 'app'),
      message: cleanMsg,
      ...(cleanExtra ? { extra: cleanExtra } : {}),
    };

    ring.push(entry);
    while (ring.length > ringSize) {
      ring.shift();
    }

    if (logPath) {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        maybeRotate();
        const line = `[${ts}] [${level}] [${entry.scope}] ${cleanMsg}${cleanExtra ? ` | ${cleanExtra}` : ''}\n`;
        fs.appendFileSync(logPath, line, 'utf8');
      } catch {
        // ignore disk write errors
      }
    }

    return entry;
  }

  return {
    logPath,
    info: (scope, message, extra) => write('INFO', scope, message, extra),
    warn: (scope, message, extra) => write('WARN', scope, message, extra),
    error: (scope, message, extra) => write('ERROR', scope, message, extra),
    getRecentEntries: (limit = 60) => {
      const n = Math.max(1, Math.min(ringSize, Number(limit || 60)));
      return ring.slice(-n);
    },
  };
}
