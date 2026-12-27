import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import downloadHandler from './api/download.js';
import proxyHandler from './api/proxy.js';
import healthHandler from './api/health.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const INDEX_PATH = path.join(__dirname, 'index.html');
const PORT = parseInt(process.env.PORT || '3000', 10) || 3000;

function enhanceResponse(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify(payload, null, 2));
    return res;
  };
  return res;
}

function readRequestBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  enhanceResponse(res);

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', `http://${req.headers.host || `localhost:${PORT}`}`);
  } catch {
    return res.status(400).json({ status: 'error', code: 'BAD_URL', message: 'Invalid request URL.' });
  }

  req.query = Object.fromEntries(parsedUrl.searchParams.entries());
  const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';

  if (pathname === '/' || pathname === '/index.html') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return res.status(405).json({ status: 'error', code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' });
    }
    try {
      const html = fs.readFileSync(INDEX_PATH, 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.statusCode = 200;
      return req.method === 'HEAD' ? res.end() : res.end(html);
    } catch {
      return res.status(404).json({ status: 'error', code: 'NOT_FOUND', message: 'index.html not found.' });
    }
  }

  if (pathname === '/api/health' || pathname === '/api/health.js') {
    return healthHandler(req, res);
  }

  if (pathname === '/api/proxy' || pathname === '/api/proxy.js') {
    return proxyHandler(req, res);
  }

  if (pathname === '/api/download' || pathname === '/api/download.js') {
    if (req.method === 'POST') {
      try {
        req.body = await readRequestBody(req);
      } catch (err) {
        if (err.message === 'PAYLOAD_TOO_LARGE') {
          return res.status(413).json({
            status: 'error',
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Request body exceeds 256 KB limit.',
          });
        }
        return res.status(400).json({ status: 'error', code: 'BAD_BODY', message: 'Could not read request body.' });
      }
    }
    return downloadHandler(req, res);
  }

  return res.status(404).json({
    status: 'error',
    code: 'NOT_FOUND',
    message: `Route "${pathname}" not found.`,
    availableRoutes: ['/', '/api/download', '/api/proxy', '/api/health'],
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`tiktok-downkoader-api listening on http://localhost:${PORT}`);
});
