import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  appendDebugSessionLog,
  startTempMediaGarbageCollector,
} from './server/shared.ts';
import { createGeminiRouter } from './server/routes/geminiRoutes.ts';
import { createMediaRouter } from './server/routes/mediaRoutes.ts';
import { createRecapRouter } from './server/routes/recapRoutes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveLocalhostCorsOrigin(origin: string | undefined): string | null {
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return origin;
    }
  } catch {
    // ignore invalid origin
  }
  return null;
}

async function startServer() {
  const app = express();
  const PORT = 3000;
  // Default loopback-only bind; set HOST=0.0.0.0 for LAN access (not recommended on untrusted networks).
  const HOST = (process.env.HOST || '127.0.0.1').trim() || '127.0.0.1';

  // Enable CORS & Chrome Private Network Access on /api/* so Localhost Server / Companion Mode works cross-origin
  app.use('/api', (req: Request, res: Response, next) => {
    const allowedOrigin = resolveLocalhostCorsOrigin(
      typeof req.headers.origin === 'string' ? req.headers.origin : undefined
    );
    if (allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, X-File-Name, X-Upload-Id, X-Part-Index, X-Chunk-Offset'
    );
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Shield /api/* JSON error responses from Nginx reverse proxy error_page interception
  // (`error_page 502 503 504 = /warmup.html` and `error_page 403 = /forbidden.html`),
  // which otherwise wipes out our real JSON error and renders "Starting Server..." HTML.
  app.use('/api', (_req: Request, res: Response, next) => {
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      const code = res.statusCode;
      if (code === 502 || code === 503 || code === 504) {
        res.status(500);
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          return originalJson({
            ...(body as Record<string, unknown>),
            upstreamStatus: code,
          });
        }
      } else if (code === 403) {
        res.status(401);
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          return originalJson({
            ...(body as Record<string, unknown>),
            upstreamStatus: 403,
          });
        }
      }
      return originalJson(body);
    }) as typeof res.json;
    next();
  });

  app.use(express.json({ limit: '25mb' }));

  app.post('/api/debug/session-log', (req: Request, res: Response) => {
    try {
      appendDebugSessionLog(
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : { message: 'empty_body' }
      );
      res.status(204).end();
    } catch {
      res.status(500).json({ error: 'debug log append failed' });
    }
  });

  // Mount modular API route groups
  app.use(createGeminiRouter());
  app.use(createMediaRouter(PORT));
  app.use(createRecapRouter());

  app.use('/api', (req: Request, res: Response) => {
    res.status(404).json({
      error: `API route not found: ${req.method} ${req.originalUrl}`,
    });
  });

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (!req.path.startsWith('/api/')) {
      next(err);
      return;
    }
    if (res.headersSent) {
      next(err);
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: `API route not found: GET ${req.originalUrl}` });
        return;
      }
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  startTempMediaGarbageCollector();

  app.listen(PORT, HOST, () => {
    appendDebugSessionLog({
      location: 'server.ts:listen',
      message: 'dev_server_started',
      data: { host: HOST, port: PORT },
      runId: 'post-fix-v4',
    });
    console.log(`Server running on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  });
}

startServer();
