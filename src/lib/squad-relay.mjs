/**
 * 三人小队盲中继服务与客户端（v0.15.0）
 * - 客户端主动发起出站 HTTP/HTTPS 连接，保留本机 127.0.0.1 接口边界
 * - 中继只按 roomId / toAccountId 转发签名加密信封，不持有任何私钥，不解包个人分析摘要
 * - 零外部依赖，仅使用 Node 内置 node:http / node:https
 */

import http from 'node:http';
import https from 'node:https';
import { SQUAD_PROTOCOL_VERSION } from './squad-trust.mjs';

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function writeSseEvent(res, eventName, data) {
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

export function createSquadRelayServer({
  port = 0,
  host = '127.0.0.1',
  maxRoomClients = 6,
  maxBodyBytes = 65536,
  roomTtlMs = 30 * 60 * 1000,
  heartbeatMs = 20000,
  onEnvelope = null,
} = {}) {
  /** @type {Map<string, { clients: Map<string, { clientId: string, accountId: string, res: http.ServerResponse }>, discoveryBuffer: Map<string, any>, lastActiveMs: number }>} */
  const rooms = new Map();

  function getOrCreateRoom(roomId) {
    let room = rooms.get(roomId);
    if (!room) {
      room = {
        clients: new Map(),
        discoveryBuffer: new Map(), // accountId -> latest HELLO envelope
        lastActiveMs: Date.now(),
      };
      rooms.set(roomId, room);
    }
    room.lastActiveMs = Date.now();
    return room;
  }

  function removeClient(roomId, clientId, targetRes = null) {
    const room = rooms.get(roomId);
    if (!room) return;
    const entry = room.clients.get(clientId);
    if (!entry) return;
    // 若同一 clientId 已建立新连接，旧连接延迟触发 close 时绝不能误删新连接
    if (targetRes && entry.res !== targetRes) return;
    room.clients.delete(clientId);
    // 仅在该账号没有其他连接时清理发现缓存并广播离开
    const stillPresent = Array.from(room.clients.values()).some((c) => c.accountId === entry.accountId);
    if (!stillPresent) {
      room.discoveryBuffer.delete(entry.accountId);
      for (const peer of room.clients.values()) {
        writeSseEvent(peer.res, 'peer_left', { accountId: entry.accountId, roomId });
      }
    }
    if (room.clients.size === 0 && room.discoveryBuffer.size === 0) {
      rooms.delete(roomId);
    }
  }

  const heartbeatTimer = heartbeatMs > 0
    ? setInterval(() => {
        for (const [roomId, room] of rooms.entries()) {
          for (const c of Array.from(room.clients.values())) {
            try {
              c.res.write(': ping\n\n');
            } catch {
              removeClient(roomId, c.clientId, c.res);
            }
          }
        }
      }, heartbeatMs)
    : null;
  heartbeatTimer?.unref?.();

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [roomId, room] of rooms.entries()) {
      if (room.clients.size === 0 && now - room.lastActiveMs > roomTtlMs) {
        rooms.delete(roomId);
      }
    }
  }, 60 * 1000);
  cleanupTimer.unref?.();

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = reqUrl.pathname;

      if (pathname === '/relay/v1/health' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          protocolVersion: SQUAD_PROTOCOL_VERSION,
          rooms: rooms.size,
        });
      }

      const eventsMatch = /^\/relay\/v1\/rooms\/([A-Za-z0-9_-]{8,64})\/events$/.exec(pathname);
      if (eventsMatch && req.method === 'GET') {
        const roomId = eventsMatch[1];
        const clientId = String(reqUrl.searchParams.get('clientId') || '').trim();
        const accountId = String(reqUrl.searchParams.get('accountId') || '').trim();
        if (!clientId || !accountId) {
          return sendJson(res, 400, { ok: false, error: 'Missing clientId or accountId' });
        }
        const room = getOrCreateRoom(roomId);
        if (!room.clients.has(clientId) && room.clients.size >= maxRoomClients) {
          return sendJson(res, 429, { ok: false, error: 'Room full' });
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store',
          Connection: 'keep-alive',
        });
        res.write(': connected\n\n');

        // 先替换连接映射再关闭旧连接，防止旧连接的 close 事件误删新连接
        const prevEntry = room.clients.get(clientId);
        room.clients.set(clientId, { clientId, accountId, res });
        if (prevEntry && prevEntry.res !== res) {
          try {
            prevEntry.res.end();
          } catch {
            // ignore
          }
        }
        // 仅补发公开房间发现信封（HELLO），并通知房内已有成员发送新鲜 HELLO（避免旧时间戳重放）
        for (const [senderAcc, helloEnv] of room.discoveryBuffer.entries()) {
          if (senderAcc !== accountId) {
            writeSseEvent(res, 'envelope', helloEnv);
          }
        }
        for (const peer of room.clients.values()) {
          if (peer.clientId !== clientId && peer.accountId !== accountId) {
            writeSseEvent(peer.res, 'peer_joined', { accountId, roomId });
          }
        }

        req.on('close', () => {
          removeClient(roomId, clientId, res);
        });
        return;
      }

      const msgMatch = /^\/relay\/v1\/rooms\/([A-Za-z0-9_-]{8,64})\/messages$/.exec(pathname);
      if (msgMatch && req.method === 'POST') {
        const roomId = msgMatch[1];
        const body = await readJsonBody(req, maxBodyBytes);
        const fromAccountId = String(body?.fromAccountId || '').trim();
        const fromClientId = String(body?.fromClientId || '').trim();
        const toAccountId = body?.toAccountId ? String(body.toAccountId).trim() : null;
        const envelope = body?.envelope;
        if (!fromAccountId || !fromClientId || !envelope || typeof envelope !== 'object') {
          return sendJson(res, 400, { ok: false, error: 'Invalid envelope message' });
        }

        const room = getOrCreateRoom(roomId);
        if (typeof onEnvelope === 'function') {
          onEnvelope({ roomId, fromAccountId, toAccountId, envelope });
        }

        // 仅允许公开的 HELLO 发现信封缓存，且限制房间缓冲上限
        if (envelope.type === 'HELLO' && !toAccountId) {
          room.discoveryBuffer.set(fromAccountId, envelope);
          if (room.discoveryBuffer.size > maxRoomClients) {
            const oldestKey = room.discoveryBuffer.keys().next().value;
            room.discoveryBuffer.delete(oldestKey);
          }
        }

        let delivered = 0;
        for (const peer of room.clients.values()) {
          if (peer.clientId === fromClientId) continue;
          if (toAccountId) {
            // 定向消息严格只投递给目标 accountId，绝不向第三方广播
            if (peer.accountId !== toAccountId) continue;
          } else if (peer.accountId === fromAccountId) {
            continue;
          }
          if (writeSseEvent(peer.res, 'envelope', envelope)) {
            delivered += 1;
          }
        }

        return sendJson(res, 200, { ok: true, delivered });
      }

      const leaveMatch = /^\/relay\/v1\/rooms\/([A-Za-z0-9_-]{8,64})\/leave$/.exec(pathname);
      if (leaveMatch && req.method === 'POST') {
        const roomId = leaveMatch[1];
        const body = await readJsonBody(req, 4096);
        const clientId = String(body?.clientId || '').trim();
        if (clientId) {
          removeClient(roomId, clientId);
        }
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || 'Bad request' });
    }
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        const addr = server.address();
        const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${addr.port}`;
        resolve({ port: addr.port, host, url });
      });
    });
  }

  function stop() {
    clearInterval(cleanupTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    for (const room of rooms.values()) {
      for (const c of room.clients.values()) {
        try {
          c.res.end();
        } catch {
          // ignore
        }
      }
      room.clients.clear();
    }
    rooms.clear();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return {
    server,
    start,
    stop,
    getStats: () => ({
      rooms: rooms.size,
      clients: Array.from(rooms.values()).reduce((s, r) => s + r.clients.size, 0),
    }),
  };
}

function httpPostJson(urlString, bodyObj, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(urlString);
    } catch {
      return resolve({ ok: false, status: 0, error: 'Invalid URL' });
    }
    const mod = url.protocol === 'https:' ? https : http;
    const bodyBuf = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': bodyBuf.length,
        },
        rejectUnauthorized: true,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode ?? 0,
          error: res.statusCode >= 200 && res.statusCode < 300 ? null : `HTTP ${res.statusCode}`,
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ ok: false, status: 0, error: err?.message || 'network error' }));
    req.write(bodyBuf);
    req.end();
  });
}

export function createSquadRelayClient({
  relayUrl,
  roomLookupId,
  accountId,
  clientId,
  idleTimeoutMs = 45000,
  onEnvelope = () => {},
  onPeerLeft = () => {},
  onPeerJoined = () => {},
  onStatus = () => {},
}) {
  const baseUrl = String(relayUrl || '').trim().replace(/\/+$/, '');
  let closed = false;
  let activeReq = null;
  let reconnectTimer = null;
  let idleTimer = null;
  let backoffMs = 500;
  let connected = false;

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function resetIdleTimer(reqRef) {
    clearIdleTimer();
    if (closed || !(idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (closed || activeReq !== reqRef) return;
      try {
        reqRef.destroy();
      } catch {
        // ignore
      }
      if (activeReq === reqRef) activeReq = null;
      scheduleReconnect('中继心跳超时');
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function setStatus(nextConnected, err = null) {
    connected = nextConnected;
    onStatus({ connected, error: err });
  }

  function scheduleReconnect(errMsg) {
    if (closed) return;
    clearIdleTimer();
    if (reconnectTimer) return;
    const wait = backoffMs;
    backoffMs = Math.min(8000, backoffMs * 2);
    setStatus(false, errMsg || null);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, wait);
    reconnectTimer.unref?.();
  }

  function connect() {
    if (closed) return;
    let url;
    try {
      url = new URL(`${baseUrl}/relay/v1/rooms/${encodeURIComponent(roomLookupId)}/events`);
      url.searchParams.set('clientId', clientId);
      url.searchParams.set('accountId', accountId);
    } catch {
      setStatus(false, '无效的中继地址');
      return;
    }

    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        rejectUnauthorized: true,
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          scheduleReconnect(`中继返回 HTTP ${res.statusCode}`);
          return;
        }
        backoffMs = 500;
        setStatus(true, null);
        resetIdleTimer(req);

        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          resetIdleTimer(req);
          buffer += chunk;
          let sepIdx;
          while ((sepIdx = buffer.indexOf('\n\n')) >= 0) {
            const rawBlock = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            if (!rawBlock || rawBlock.startsWith(':')) continue;
            let eventName = 'message';
            const dataLines = [];
            for (const line of rawBlock.split(/\r?\n/)) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join('\n'));
              if (eventName === 'envelope') onEnvelope(parsed);
              else if (eventName === 'peer_left') onPeerLeft(parsed);
              else if (eventName === 'peer_joined') onPeerJoined(parsed);
            } catch {
              // ignore malformed SSE data
            }
          }
        });
        res.on('end', () => {
          clearIdleTimer();
          scheduleReconnect('中继连接断开');
        });
        res.on('error', (err) => {
          clearIdleTimer();
          scheduleReconnect(err?.message || '中继流异常');
        });
      },
    );

    activeReq = req;
    req.on('error', (err) => {
      if (activeReq === req) activeReq = null;
      clearIdleTimer();
      scheduleReconnect(err?.message || '无法连接中继');
    });
    req.end();
  }

  connect();

  return {
    send: async (toAccountId, envelope) => {
      if (closed) return { ok: false, status: 0, error: 'closed' };
      return httpPostJson(`${baseUrl}/relay/v1/rooms/${encodeURIComponent(roomLookupId)}/messages`, {
        fromAccountId: accountId,
        fromClientId: clientId,
        toAccountId: toAccountId || null,
        envelope,
      });
    },
    isConnected: () => connected,
    close: () => {
      if (closed) return;
      closed = true;
      clearIdleTimer();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (activeReq) {
        try {
          activeReq.destroy();
        } catch {
          // ignore
        }
        activeReq = null;
      }
      void httpPostJson(`${baseUrl}/relay/v1/rooms/${encodeURIComponent(roomLookupId)}/leave`, {
        clientId,
      });
    },
  };
}
