import { extractTikTok } from '../lib/extractors.js';
import {
  ApiError,
  applyCacheHeaders,
  applyCorsHeaders,
  applySecurityHeaders,
  checkRateLimit,
  extractCookieFromRequest,
} from '../lib/security.js';

const VALID_TYPES = new Set(['auto', 'video', 'audio', 'images', 'drama']);

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    const trimmed = req.body.trim();
    if (!trimmed) return {};
    try {
      return JSON.parse(trimmed);
    } catch {
      const params = new URLSearchParams(trimmed);
      if (params.has('url')) {
        return Object.fromEntries(params.entries());
      }
      throw new ApiError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }
  }
  return {};
}

function sendRateLimitHeaders(res, rl) {
  res.setHeader('X-RateLimit-Limit', String(rl.limit));
  res.setHeader('X-RateLimit-Remaining', String(rl.remaining));
  res.setHeader('X-RateLimit-Reset', String(rl.resetAt));
}

export default async function handler(req, res) {
  applyCorsHeaders(res, 'GET, POST, OPTIONS');
  applySecurityHeaders(res);

  if (req.method === 'OPTIONS') {
    applyCacheHeaders(res, { isError: true, method: 'OPTIONS' });
    return res.status(204).end();
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    applyCacheHeaders(res, { isError: true, method: req.method });
    return res.status(405).json({
      status: 'error',
      code: 'METHOD_NOT_ALLOWED',
      message: 'Method not allowed. Use GET or POST.',
    });
  }

  const rl = checkRateLimit(req);
  sendRateLimitHeaders(res, rl);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    applyCacheHeaders(res, { isError: true, method: req.method });
    return res.status(429).json({
      status: 'error',
      code: 'RATE_LIMITED',
      message: `Too many requests. Retry in ${rl.retryAfterSec}s.`,
    });
  }

  let authenticated = false;

  try {
    const body = req.method === 'POST' ? parseBody(req) : {};
    const rawUrl = req.method === 'POST' ? body.url ?? req.query?.url : req.query?.url;
    if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new ApiError(400, 'MISSING_URL', 'The "url" parameter is required.', {
        hint: 'Pass a TikTok Web, TikTok Lite, short link, Short Drama, playlist, collection, or numeric video ID.',
      });
    }

    const rawType = String((req.method === 'POST' ? body.type : req.query?.type) || 'auto').toLowerCase();
    if (!VALID_TYPES.has(rawType)) {
      throw new ApiError(
        400,
        'INVALID_TYPE',
        `Unsupported "type" value "${rawType}". Use one of: auto, video, audio, images, drama.`
      );
    }

    const hdParam = req.method === 'POST' ? body.hd : req.query?.hd;
    const hd = hdParam === undefined ? true : !(hdParam === false || hdParam === '0' || hdParam === 'false');

    const { cookie, source: cookieSource } = extractCookieFromRequest(req, body);
    authenticated = Boolean(cookie);

    const result = await extractTikTok(rawUrl, {
      cookie,
      cookieSource,
      hd,
      type: rawType,
    });

    applyCacheHeaders(res, { authenticated, isError: false, method: req.method, maxAge: 60 });
    return res.status(200).json(result);
  } catch (error) {
    applyCacheHeaders(res, { authenticated, isError: true, method: req.method });

    if (error instanceof ApiError) {
      return res.status(error.status).json({
        status: 'error',
        code: error.code,
        message: error.message,
        ...(error.hint ? { hint: error.hint } : {}),
        ...(error.partialData ? { partialData: error.partialData } : {}),
      });
    }

    return res.status(500).json({
      status: 'error',
      code: 'INTERNAL_ERROR',
      message: 'Internal extraction failure.',
    });
  }
}
