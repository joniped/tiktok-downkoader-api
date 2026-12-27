import axios from 'axios';
import { buildContentDisposition, sanitizeFilename } from '../lib/format.js';
import {
  ALLOWED_MEDIA_CDN_DOMAINS,
  ApiError,
  applyCacheHeaders,
  applyCorsHeaders,
  applySecurityHeaders,
  checkRateLimit,
  createBeforeRedirectGuard,
  isAllowedUrl,
} from '../lib/security.js';
import { USER_AGENTS } from '../lib/url.js';

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 50 MB safety cap

function isAllowedMediaContentType(contentType) {
  if (!contentType) return true; // Some CDNs omit content-type on binary streams.
  const lower = String(contentType).toLowerCase().split(';')[0].trim();
  return (
    lower.startsWith('video/') ||
    lower.startsWith('audio/') ||
    lower.startsWith('image/') ||
    lower === 'application/octet-stream' ||
    lower === 'binary/octet-stream'
  );
}

function guessExtension(contentType, targetUrl) {
  const lower = String(contentType || '').toLowerCase();
  if (lower.includes('audio/mpeg') || lower.includes('audio/mp3')) return 'mp3';
  if (lower.includes('audio/mp4') || lower.includes('audio/m4a')) return 'm4a';
  if (lower.includes('image/webp')) return 'webp';
  if (lower.includes('image/png')) return 'png';
  if (lower.includes('image/jpeg') || lower.includes('image/jpg')) return 'jpg';
  if (lower.includes('video/webm')) return 'webm';
  if (lower.includes('video/mp4')) return 'mp4';

  try {
    const pathname = new URL(targetUrl).pathname.toLowerCase();
    const match = pathname.match(/\.(mp4|mp3|m4a|webp|png|jpg|jpeg|webm)$/);
    if (match) return match[1] === 'jpeg' ? 'jpg' : match[1];
  } catch {
    // ignore
  }
  return 'mp4';
}

export default async function handler(req, res) {
  applyCorsHeaders(res, 'GET, HEAD, OPTIONS');
  applySecurityHeaders(res);

  if (req.method === 'OPTIONS') {
    applyCacheHeaders(res, { isError: true, method: 'OPTIONS' });
    return res.status(204).end();
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    applyCacheHeaders(res, { isError: true, method: req.method });
    return res.status(405).json({
      status: 'error',
      code: 'METHOD_NOT_ALLOWED',
      message: 'Method not allowed. Use GET or HEAD.',
    });
  }

  const rl = checkRateLimit(req, { maxRequests: 120, windowMs: 60_000 });
  res.setHeader('X-RateLimit-Limit', String(rl.limit));
  res.setHeader('X-RateLimit-Remaining', String(rl.remaining));
  res.setHeader('X-RateLimit-Reset', String(rl.resetAt));
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    applyCacheHeaders(res, { isError: true, method: req.method });
    return res.status(429).json({
      status: 'error',
      code: 'RATE_LIMITED',
      message: `Too many proxy requests. Retry in ${rl.retryAfterSec}s.`,
    });
  }

  const targetUrl = typeof req.query?.url === 'string' ? req.query.url.trim() : '';
  if (!targetUrl || !isAllowedUrl(targetUrl, ALLOWED_MEDIA_CDN_DOMAINS, { httpsOnly: true })) {
    applyCacheHeaders(res, { isError: true, method: req.method });
    return res.status(400).json({
      status: 'error',
      code: 'DISALLOWED_MEDIA_URL',
      message: 'Only HTTPS media URLs from supported TikTok/TikWM CDN domains may be proxied.',
    });
  }

  const maxBytes = Math.max(
    1024 * 1024,
    parseInt(process.env.MAX_PROXY_BYTES || String(DEFAULT_MAX_BYTES), 10) || DEFAULT_MAX_BYTES
  );
  const inline = req.query?.inline === '1' || req.query?.inline === 'true';

  // Never forward caller Cookie / Authorization headers to CDN origins.
  const targetHost = new URL(targetUrl).hostname.toLowerCase();
  const isTikWmHost = targetHost === 'tikwm.com' || targetHost.endsWith('.tikwm.com');
  const upstreamHeaders = {
    'User-Agent': USER_AGENTS.desktop,
    Referer: isTikWmHost ? 'https://www.tikwm.com/' : 'https://www.tiktok.com/',
    Accept: '*/*',
  };
  const rangeHeader = req.headers?.range;
  if (typeof rangeHeader === 'string' && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
    upstreamHeaders.Range = rangeHeader.trim();
  }

  let upstream;
  try {
    upstream = await axios.get(targetUrl, {
      headers: upstreamHeaders,
      responseType: 'stream',
      timeout: 20_000,
      maxRedirects: 5,
      beforeRedirect: createBeforeRedirectGuard(ALLOWED_MEDIA_CDN_DOMAINS, { httpsOnly: true }),
      validateStatus: (status) => status >= 200 && status < 300,
    });
  } catch (err) {
    applyCacheHeaders(res, { isError: true, method: req.method });
    if (err instanceof ApiError) {
      return res.status(err.status).json({ status: 'error', code: err.code, message: err.message });
    }
    const status = err.response?.status === 403 ? 403 : err.response?.status === 404 ? 404 : 502;
    return res.status(status).json({
      status: 'error',
      code: 'PROXY_UPSTREAM_ERROR',
      message: 'Failed to retrieve media stream from CDN. Signed URLs may have expired — re-extract the link.',
    });
  }

  const contentType = upstream.headers?.['content-type'] || 'application/octet-stream';
  if (!isAllowedMediaContentType(contentType)) {
    upstream.data.destroy?.();
    applyCacheHeaders(res, { isError: true, method: req.method });
    return res.status(415).json({
      status: 'error',
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: `Upstream returned unexpected content-type "${contentType}".`,
    });
  }

  const contentLength = parseInt(upstream.headers?.['content-length'] || '0', 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    upstream.data.destroy?.();
    applyCacheHeaders(res, { isError: true, method: req.method });
    return res.status(413).json({
      status: 'error',
      code: 'MEDIA_TOO_LARGE',
      message: `Media file exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB proxy limit. Use the direct CDN URL instead.`,
    });
  }

  const ext = guessExtension(contentType, targetUrl);
  const rawName = typeof req.query?.filename === 'string' ? req.query.filename : 'tiktok-media';
  const safeName = sanitizeFilename(rawName, 'tiktok-media', ext);

  res.setHeader('Content-Type', contentType);
  if (Number.isFinite(contentLength) && contentLength > 0) {
    res.setHeader('Content-Length', String(contentLength));
  }
  if (upstream.headers?.['content-range']) {
    res.setHeader('Content-Range', upstream.headers['content-range']);
  }
  if (upstream.headers?.['accept-ranges']) {
    res.setHeader('Accept-Ranges', upstream.headers['accept-ranges']);
  }
  res.setHeader(
    'Content-Disposition',
    inline ? `inline; filename="${safeName}"` : buildContentDisposition(safeName)
  );
  res.setHeader('Cache-Control', 'private, no-store');

  res.status(upstream.status === 206 ? 206 : 200);

  if (req.method === 'HEAD') {
    upstream.data.destroy?.();
    return res.end();
  }

  let transferred = 0;
  upstream.data.on('data', (chunk) => {
    transferred += chunk.length;
    if (transferred > maxBytes) {
      upstream.data.destroy(new Error('Stream exceeded size cap'));
      if (!res.writableEnded) {
        res.destroy();
      }
    }
  });

  upstream.data.on('error', () => {
    if (!res.headersSent) {
      res.status(502).json({
        status: 'error',
        code: 'PROXY_STREAM_ERROR',
        message: 'Media stream interrupted.',
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  req.on('close', () => {
    upstream.data.destroy?.();
  });

  upstream.data.pipe(res);
}
