import { applyCacheHeaders, applyCorsHeaders, applySecurityHeaders } from '../lib/security.js';

const START_TIME = Date.now();

export default async function handler(req, res) {
  applyCorsHeaders(res, 'GET, OPTIONS');
  applySecurityHeaders(res);
  applyCacheHeaders(res, { isError: true, method: req.method });

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({
      status: 'error',
      code: 'METHOD_NOT_ALLOWED',
      message: 'Method not allowed. Use GET.',
    });
  }

  return res.status(200).json({
    status: 'ok',
    name: 'tiktok-downkoader-api',
    version: '2.0.0',
    uptimeSeconds: Math.floor((Date.now() - START_TIME) / 1000),
    endpoints: {
      download: '/api/download',
      proxy: '/api/proxy',
      health: '/api/health',
    },
    capabilities: {
      tiktokWeb: true,
      tiktokLite: true,
      shortLinks: ['vm.tiktok.com', 'vt.tiktok.com', 'v.tiktok.com', 't.tiktok.com', 'lite.tiktok.com', 'tiktok.com/t/'],
      photoSlideshows: true,
      audioExtraction: true,
      shortDramaAndPlaylists: {
        supported: true,
        note: 'Extracts public metadata, episode lists, and playable streams for free/public episodes. Paid or app-only Mini Drama episodes are reported transparently and never bypassed.',
      },
      authorizedPrivateVideos: {
        supported: true,
        serverCookieConfigured: Boolean(process.env.TIKTOK_COOKIE && process.env.TIKTOK_COOKIE.trim()),
        note: 'Optional user session cookies (via POST body or X-TikTok-Cookie header) are forwarded strictly to official TikTok hosts only, never logged, never cached, and work only for videos your own account can view.',
      },
      douyinLinks: true,
    },
    limits: {
      rateLimitMax: parseInt(process.env.RATE_LIMIT_MAX || '60', 10) || 60,
      rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10) || 60000,
      maxProxyBytes: parseInt(process.env.MAX_PROXY_BYTES || String(50 * 1024 * 1024), 10) || 50 * 1024 * 1024,
    },
  });
}
