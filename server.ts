import 'dotenv/config';
import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { startTempMediaGarbageCollector } from './server/shared.ts';
import { createGeminiRouter } from './server/routes/geminiRoutes.ts';
import { createMediaRouter } from './server/routes/mediaRoutes.ts';
import { createRecapRouter } from './server/routes/recapRoutes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Enable CORS & Chrome Private Network Access on /api/* so Localhost Server / Companion Mode works cross-origin
  app.use('/api', (req: Request, res: Response, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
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

  // Mount modular API route groups
  app.use(createGeminiRouter());
  app.use(createMediaRouter(PORT));
  app.use(createRecapRouter());

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  startTempMediaGarbageCollector();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
