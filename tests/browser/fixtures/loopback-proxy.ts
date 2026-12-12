import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export interface ProxyDeniedEntry {
  readonly method: string;
  readonly targetHostPort: string;
  readonly rawUrl: string;
  readonly status: 403;
  readonly timestampIso: string;
}

export interface LoopbackAllowlistProxyStats {
  readonly allowedCount: number;
  readonly allowedTargets: readonly string[];
  readonly deniedEntries: readonly ProxyDeniedEntry[];
}

export interface LoopbackAllowlistProxyHandle {
  readonly proxyUrl: string;
  readonly port: number;
  readonly allowedTarget: string;
  getStats(): LoopbackAllowlistProxyStats;
  resetStats(): void;
  close(): Promise<void>;
}

function parseRequestedTarget(req: IncomingMessage): {
  readonly hostname: string;
  readonly port: number;
  readonly path: string;
  readonly targetHostPort: string;
} | null {
  const rawUrl = req.url ?? '';
  if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:') {
        return null;
      }
      const port = parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 80;
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return null;
      }
      const hostname = parsed.hostname.toLowerCase();
      return {
        hostname,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        targetHostPort: `${hostname}:${port}`,
      };
    } catch {
      return null;
    }
  }

  const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  if (hostHeader.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(`http://${hostHeader}${rawUrl.startsWith('/') ? rawUrl : '/'}`);
    const port = parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 80;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    return {
      hostname,
      port,
      path: `${parsed.pathname}${parsed.search}`,
      targetHostPort: `${hostname}:${port}`,
    };
  } catch {
    return null;
  }
}

/**
 * Starts a fail-closed HTTP proxy bound to `127.0.0.1:0` that forwards ONLY plain HTTP requests
 * targeting exact `127.0.0.1:<allowedPort>`.
 *
 * - Preserves all HTTP methods, static assets, API JSON, and streaming/SSE responses.
 * - Never follows `3xx` redirects server-side so browsers must send redirect targets through the proxy.
 * - Rejects every non-fixture host/port and every `CONNECT` tunnel with HTTP `403`.
 */
export async function startLoopbackAllowlistProxy(options: {
  readonly allowedHost?: string;
  readonly allowedPort: number;
}): Promise<LoopbackAllowlistProxyHandle> {
  const allowedHost = (options.allowedHost ?? '127.0.0.1').toLowerCase();
  const allowedPort = options.allowedPort;
  const allowedTarget = `${allowedHost}:${allowedPort}`;

  let allowedCount = 0;
  const allowedTargets = new Set<string>();
  const deniedEntries: ProxyDeniedEntry[] = [];

  const denyHttp = (
    req: IncomingMessage,
    res: ServerResponse,
    targetHostPort: string,
  ): void => {
    deniedEntries.push({
      method: req.method ?? 'UNKNOWN',
      targetHostPort,
      rawUrl: req.url ?? '',
      status: 403,
      timestampIso: new Date().toISOString(),
    });
    res.writeHead(403, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-OPC-QA-Proxy': 'denied',
      Connection: 'close',
    });
    res.end(`Forbidden by OPC QA loopback allowlist proxy: ${targetHostPort}`);
  };

  const server: Server = createServer((clientReq, clientRes) => {
    const parsed = parseRequestedTarget(clientReq);
    if (
      parsed === null ||
      parsed.hostname !== allowedHost ||
      parsed.port !== allowedPort
    ) {
      denyHttp(clientReq, clientRes, parsed?.targetHostPort ?? String(clientReq.url ?? 'invalid'));
      return;
    }

    allowedCount += 1;
    allowedTargets.add(parsed.targetHostPort);

    const forwardHeaders: Record<string, string | string[] | undefined> = {
      ...clientReq.headers,
      host: allowedTarget,
    };
    delete forwardHeaders['proxy-connection'];
    delete forwardHeaders['proxy-authorization'];

    const upstreamReq = httpRequest(
      {
        hostname: allowedHost,
        port: allowedPort,
        method: clientReq.method ?? 'GET',
        path: parsed.path,
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        clientRes.writeHead(upstreamRes.statusCode ?? 502, {
          ...upstreamRes.headers,
          'x-opc-qa-proxy': 'allowed',
        });
        upstreamRes.pipe(clientRes);
      },
    );

    upstreamReq.on('error', (err) => {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      clientRes.end(`Upstream proxy error: ${err.message}`);
    });

    clientReq.pipe(upstreamReq);
  });

  // Fail closed on ALL HTTPS/WebSocket CONNECT tunnels (external or cross-port loopback).
  server.on('connect', (req: IncomingMessage, clientSocket: Socket) => {
    const targetHostPort = String(req.url ?? 'unknown');
    deniedEntries.push({
      method: 'CONNECT',
      targetHostPort,
      rawUrl: targetHostPort,
      status: 403,
      timestampIso: new Date().toISOString(),
    });
    clientSocket.write(
      'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nX-OPC-QA-Proxy: denied\r\nConnection: close\r\n\r\nCONNECT denied by OPC QA loopback allowlist proxy',
    );
    clientSocket.end();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;

  return {
    proxyUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    allowedTarget,
    getStats: () => ({
      allowedCount,
      allowedTargets: [...allowedTargets],
      deniedEntries: [...deniedEntries],
    }),
    resetStats: () => {
      allowedCount = 0;
      allowedTargets.clear();
      deniedEntries.length = 0;
    },
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
    },
  };
}
