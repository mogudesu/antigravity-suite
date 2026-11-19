/**
 * Sidecar 入口与 HTTP/SSE 反向代理：
 * - Antigravity 按 sidecar.json 在当前目录拉起本文件，并注入 ANTIGRAVITY_SIDECAR_WEB_PORT。
 * - 当 SIDECAR_PORT 与主 Hub 端口（默认 8791）不同时，仅启动纯转发代理，绝不重复连接微信/QQ/飞书。
 * - 随后按需加载 ../../src/index.mjs（若 8791 已被占用则自动进入 standby，代理依旧独立服务）。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FRAME_ANCESTORS_CSP =
  "frame-ancestors 'self' https://127.0.0.1:* http://127.0.0.1:* https://localhost:* http://localhost:* plugin://*";
const ALLOWED_ORIGIN_RE = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?|plugin:\/\/[a-z0-9._-]+)$/i;
const MAX_RETRY_BODY_BYTES = 4 * 1024 * 1024;

function ensureHtmlCsp(headers) {
  const contentType = String(headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('text/html')) return headers;
  const existingKey = Object.keys(headers).find((key) => key.toLowerCase() === 'content-security-policy');
  const existing = existingKey ? String(headers[existingKey] || '').trim() : '';
  if (!existing) {
    headers['content-security-policy'] = FRAME_ANCESTORS_CSP;
    return headers;
  }
  if (/frame-ancestors/i.test(existing) && /plugin:\/\/\*/i.test(existing)) {
    return headers;
  }
  if (/frame-ancestors\s+[^;]*/i.test(existing)) {
    headers[existingKey] = existing.replace(/frame-ancestors\s+[^;]*/i, FRAME_ANCESTORS_CSP);
  } else {
    headers[existingKey] = `${existing.replace(/;\s*$/, '')}; ${FRAME_ANCESTORS_CSP}`;
  }
  return headers;
}

function corsHeadersForOrigin(originHeader) {
  const origin = String(originHeader || '').trim();
  if (!origin || !ALLOWED_ORIGIN_RE.test(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    vary: 'Origin',
    'access-control-allow-methods': 'GET, HEAD, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'Content-Type, Authorization, X-Requested-With',
  };
}

function sendProxyError(req, res, status, payload) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...corsHeadersForOrigin(req.headers.origin),
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readLimitedBody(req, limitBytes) {
  const declaredLen = Number(req.headers['content-length']);
  const hasTransferEncoding = Boolean(req.headers['transfer-encoding']);
  if (!hasTransferEncoding && (!Number.isFinite(declaredLen) || declaredLen === 0)) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' || req.method === 'DELETE') {
      return Promise.resolve({ buffer: Buffer.alloc(0), prefixChunks: [], streamDirect: false });
    }
  }
  if (Number.isFinite(declaredLen) && declaredLen > limitBytes) {
    return Promise.resolve({ buffer: null, prefixChunks: [], streamDirect: true });
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };
    const onData = (chunk) => {
      total += chunk.length;
      chunks.push(chunk);
      if (total > limitBytes) {
        done = true;
        cleanup();
        req.pause();
        resolve({ buffer: null, prefixChunks: chunks, streamDirect: true });
      }
    };
    const onEnd = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve({ buffer: Buffer.concat(chunks), prefixChunks: [], streamDirect: false });
    };
    const onError = (err) => {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    };
    const onAborted = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(new Error('client aborted'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

export async function startSidecarProxy({
  sidecarPort,
  hubPort = 8791,
  host = '127.0.0.1',
  maxRetries = 10,
  retryDelayMs = 250,
  logger = console,
} = {}) {
  const listenPort = Number(sidecarPort);
  if (!Number.isFinite(listenPort) || listenPort < 0) {
    throw new Error(`Invalid sidecarPort: ${sidecarPort}`);
  }
  const targetPort = Number(hubPort);
  const activeUpstreams = new Set();
  const activeTimers = new Set();

  const server = http.createServer(async (req, res) => {
    let clientClosed = false;
    let headersSent = false;
    let errorResponded = false;
    let activeProxyReq = null;
    let activeProxyRes = null;
    let retryTimer = null;

    const cleanupDisconnect = () => {
      if (res.writableFinished) return;
      clientClosed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        activeTimers.delete(retryTimer);
        retryTimer = null;
      }
      if (activeProxyRes && !activeProxyRes.destroyed) {
        activeProxyRes.destroy();
      }
      if (activeProxyReq && !activeProxyReq.destroyed) {
        activeProxyReq.destroy();
      }
    };

    // Node 16+ Readable 在正常读完 EOF 后也会触发 req 'close'（此时 req.complete === true），
    // 仅在请求未完整接收或响应未完成时触发上游销毁，避免误杀长连接的 GET/SSE。
    req.on('close', () => {
      if (!req.complete) cleanupDisconnect();
    });
    res.on('close', cleanupDisconnect);

    let bodyState;
    try {
      bodyState = await readLimitedBody(req, MAX_RETRY_BODY_BYTES);
    } catch {
      return;
    }
    if (clientClosed) return;

    const canRetry = !bodyState.streamDirect;
    const upstreamHostHeader = `${host}:${targetPort}`;

    const forward = (attempt) => {
      if (clientClosed || errorResponded) return;
      const headers = { ...req.headers, host: upstreamHostHeader };
      const proxyReq = http.request(
        {
          host,
          port: targetPort,
          path: req.url,
          method: req.method,
          headers,
        },
        (proxyRes) => {
          if (clientClosed) {
            proxyRes.destroy();
            proxyReq.destroy();
            return;
          }
          headersSent = true;
          activeProxyRes = proxyRes;
          const outHeaders = ensureHtmlCsp({ ...proxyRes.headers });
          const isSse = String(outHeaders['content-type'] || '').toLowerCase().includes('text/event-stream');
          res.writeHead(proxyRes.statusCode || 200, proxyRes.statusMessage, outHeaders);
          if (isSse) res.flushHeaders?.();
          proxyRes.pipe(res);
          proxyRes.on('error', () => {
            if (!res.destroyed) res.destroy();
          });
          proxyRes.on('aborted', () => {
            if (!res.writableEnded && !res.destroyed) res.destroy();
          });
        },
      );

      activeProxyReq = proxyReq;
      activeUpstreams.add(proxyReq);
      proxyReq.on('close', () => {
        activeUpstreams.delete(proxyReq);
      });

      proxyReq.on('error', (err) => {
        activeUpstreams.delete(proxyReq);
        if (clientClosed || errorResponded) return;
        if (!headersSent && !res.headersSent) {
          if (err?.code === 'ECONNREFUSED' && canRetry && attempt < maxRetries) {
            retryTimer = setTimeout(() => {
              activeTimers.delete(retryTimer);
              retryTimer = null;
              forward(attempt + 1);
            }, retryDelayMs);
            activeTimers.add(retryTimer);
            return;
          }
          errorResponded = true;
          if (err?.code === 'ECONNREFUSED') {
            sendProxyError(req, res, 503, { ok: false, error: 'remote hub starting' });
            return;
          }
          sendProxyError(req, res, 502, { ok: false, error: err?.message || 'bad gateway' });
          return;
        }
        errorResponded = true;
        if (!res.destroyed) res.destroy();
      });

      if (bodyState.streamDirect) {
        for (const chunk of bodyState.prefixChunks) {
          proxyReq.write(chunk);
        }
        req.pipe(proxyReq);
      } else {
        if (bodyState.buffer && bodyState.buffer.length > 0) {
          proxyReq.write(bodyState.buffer);
        }
        proxyReq.end();
      }
    };

    forward(0);
  });

  const actualPort = await new Promise((resolve, reject) => {
    const onErr = (err) => {
      server.off('error', onErr);
      reject(err);
    };
    server.once('error', onErr);
    server.listen(listenPort, host, () => {
      server.off('error', onErr);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : listenPort);
    });
  });

  logger?.info?.(`[sidecar-proxy] listening on http://${host}:${actualPort} -> http://${host}:${targetPort}`);

  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    for (const timer of activeTimers) {
      clearTimeout(timer);
    }
    activeTimers.clear();
    for (const proxyReq of activeUpstreams) {
      try {
        proxyReq.destroy();
      } catch {
        /* ignore */
      }
    }
    activeUpstreams.clear();
    server.closeAllConnections?.();
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  };

  return { server, port: actualPort, close };
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const argPath = path.resolve(process.argv[1]);
  try {
    return fs.realpathSync(selfPath).toLowerCase() === fs.realpathSync(argPath).toLowerCase();
  } catch {
    return path.resolve(selfPath).toLowerCase() === argPath.toLowerCase();
  }
}

if (isEntrypoint()) {
  const SIDECAR_PORT = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 0);
  const HUB_PORT = Number(process.env.AG_REMOTE_PORT || 8791);
  let proxy = null;

  if (Number.isFinite(SIDECAR_PORT) && SIDECAR_PORT > 0 && SIDECAR_PORT !== HUB_PORT) {
    proxy = await startSidecarProxy({ sidecarPort: SIDECAR_PORT, hubPort: HUB_PORT });
  }

  const closeProxy = () => {
    if (!proxy) return Promise.resolve();
    const current = proxy;
    proxy = null;
    return current.close().catch(() => {});
  };

  process.on('SIGINT', () => {
    void closeProxy();
  });
  process.on('SIGTERM', () => {
    void closeProxy();
  });

  await import('../../src/index.mjs');
}
