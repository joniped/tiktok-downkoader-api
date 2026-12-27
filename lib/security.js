import net from 'node:net';

export const ALLOWED_TIKTOK_DOMAINS = [
  'tiktok.com',
  'tiktokv.com',
  'douyin.com',
  'iesdouyin.com',
];

export const OFFICIAL_TIKTOK_COOKIE_DOMAINS = [
  'tiktok.com',
  'tiktokv.com',
];

export const ALLOWED_MEDIA_CDN_DOMAINS = [
  'tikwm.com',
  'tiktok.com',
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'tiktokv.com',
  'tiktokv.us',
  'ibytedtos.com',
  'ibyteimg.com',
  'byteoversea.com',
  'byteimg.com',
  'bytecdn.cn',
  'douyinvod.com',
  'douyinpic.com',
  'muscdn.com',
  'musical.ly',
  'ttwstatic.com',
  'snssdk.com',
];

const MAX_COOKIE_LENGTH = 8192;
const RATE_LIMIT_BUCKETS = new Map();

export class ApiError extends Error {
  constructor(status, code, message, { hint = null, partialData = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.hint = hint;
    this.partialData = partialData;
  }
}

function normalizeHostname(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
}

export function isHostnameAllowed(hostname, allowlist) {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  // Reject IPv4/IPv6 literals and localhost outright (SSRF prevention).
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }
  const strippedIpv6 = host.replace(/^\[|\]$/g, '');
  if (net.isIP(strippedIpv6) !== 0) {
    return false;
  }

  return allowlist.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * Validates that a URL is HTTP(S), has no embedded credentials or non-standard ports,
 * and targets an explicitly allowlisted domain.
 */
export function isAllowedUrl(rawUrl, allowlist = ALLOWED_TIKTOK_DOMAINS, { httpsOnly = false } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  if (httpsOnly) {
    if (parsed.protocol !== 'https:') return false;
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return false;

  return isHostnameAllowed(parsed.hostname, allowlist);
}

/**
 * Ensures user-supplied session cookies are ONLY ever sent to official TikTok hosts.
 */
export function isOfficialTikTokHost(rawUrl) {
  return isAllowedUrl(rawUrl, OFFICIAL_TIKTOK_COOKIE_DOMAINS, { httpsOnly: true });
}

/**
 * Creates an axios beforeRedirect guard that blocks redirects to non-allowlisted hosts.
 */
export function createBeforeRedirectGuard(allowlist, { httpsOnly = false } = {}) {
  return (options) => {
    const protocol = options.protocol || 'https:';
    const host = options.hostname || options.host || '';
    const candidate = `${protocol}//${host}${options.path || '/'}`;
    if (!isAllowedUrl(candidate, allowlist, { httpsOnly })) {
      throw new ApiError(400, 'DISALLOWED_REDIRECT', 'Redirect pointed to an unsupported host.');
    }
  };
}

/**
 * Sanitizes a user-provided Cookie header or bare sessionid token.
 * Rejects control characters and CRLF injection sequences.
 */
export function sanitizeCookieHeader(rawCookie) {
  if (!rawCookie || typeof rawCookie !== 'string') return '';
  let trimmed = rawCookie.trim();
  if (!trimmed) return '';

  // Reject header injection characters.
  if (/[\r\n\0]/.test(trimmed)) {
    throw new ApiError(400, 'INVALID_COOKIE', 'Cookie contains invalid control characters.');
  }
  if (trimmed.length > MAX_COOKIE_LENGTH) {
    throw new ApiError(400, 'INVALID_COOKIE', 'Cookie exceeds maximum allowed length.');
  }

  // Strip optional leading "Cookie:" label if copied directly from browser devtools.
  if (/^cookie\s*:/i.test(trimmed)) {
    trimmed = trimmed.replace(/^cookie\s*:\s*/i, '').trim();
  }

  // Verify printable ASCII only for safe HTTP headers.
  if (!/^[\x20-\x7E]+$/.test(trimmed)) {
    throw new ApiError(400, 'INVALID_COOKIE', 'Cookie header must contain printable ASCII characters only.');
  }

  // If the caller pasted a bare TikTok sessionid token, wrap it cleanly.
  if (!trimmed.includes('=') && !trimmed.includes(';') && /^[A-Za-z0-9_-]{16,128}$/.test(trimmed)) {
    return `sessionid=${trimmed}`;
  }

  if (!trimmed.includes('=')) {
    throw new ApiError(
      400,
      'INVALID_COOKIE',
      'Invalid cookie format. Provide a Cookie header string (e.g. sessionid=...; ttwid=...) or a bare sessionid value.'
    );
  }

  return trimmed;
}

/**
 * Extracts optional TikTok session cookie from header, POST body, or server env.
 * Rejects cookies sent via query string so credentials are not leaked into URL logs.
 */
export function extractCookieFromRequest(req, body = {}) {
  if (req.query && typeof req.query.cookie === 'string' && req.query.cookie.trim()) {
    throw new ApiError(
      400,
      'COOKIE_IN_QUERY_FORBIDDEN',
      'Do not pass session cookies in the query string.',
      { hint: 'Send optional cookies via POST JSON body ({ "cookie": "..." }) or the X-TikTok-Cookie header.' }
    );
  }

  const headerCookie =
    req.headers?.['x-tiktok-cookie'] ||
    req.headers?.['X-TikTok-Cookie'] ||
    '';
  const bodyCookie = req.method === 'POST' && typeof body?.cookie === 'string' ? body.cookie : '';
  const envCookie = process.env.TIKTOK_COOKIE || '';

  const candidate = String(headerCookie || bodyCookie || envCookie || '');
  if (!candidate.trim()) return { cookie: '', source: 'none' };

  const source = headerCookie ? 'header' : bodyCookie ? 'body' : 'env';
  return { cookie: sanitizeCookieHeader(candidate), source };
}

/**
 * Best-effort sliding-window in-memory rate limiter (per serverless instance).
 */
export function checkRateLimit(req, { maxRequests, windowMs } = {}) {
  const limit = Number.isFinite(maxRequests)
    ? maxRequests
    : Math.max(1, parseInt(process.env.RATE_LIMIT_MAX || '60', 10) || 60);
  const windowDuration = Number.isFinite(windowMs)
    ? windowMs
    : Math.max(1000, parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10) || 60000);

  const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const realIp = String(req.headers?.['x-real-ip'] || '').trim();
  const remoteIp = req.socket?.remoteAddress || 'unknown';
  const clientKey = forwarded || realIp || remoteIp;

  const now = Date.now();
  const cutoff = now - windowDuration;

  // Opportunistic cleanup when bucket count grows.
  if (RATE_LIMIT_BUCKETS.size > 1000) {
    for (const [key, timestamps] of RATE_LIMIT_BUCKETS.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) RATE_LIMIT_BUCKETS.delete(key);
      else RATE_LIMIT_BUCKETS.set(key, fresh);
    }
  }

  const hits = (RATE_LIMIT_BUCKETS.get(clientKey) || []).filter((ts) => ts > cutoff);
  if (hits.length >= limit) {
    const retryAfterSec = Math.max(1, Math.ceil((hits[0] + windowDuration - now) / 1000));
    return {
      allowed: false,
      limit,
      remaining: 0,
      resetAt: Math.ceil((hits[0] + windowDuration) / 1000),
      retryAfterSec,
    };
  }

  hits.push(now);
  RATE_LIMIT_BUCKETS.set(clientKey, hits);

  return {
    allowed: true,
    limit,
    remaining: Math.max(0, limit - hits.length),
    resetAt: Math.ceil((now + windowDuration) / 1000),
    retryAfterSec: 0,
  };
}

export function applyCorsHeaders(res, methods = 'GET, POST, OPTIONS') {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-TikTok-Cookie, X-Requested-With'
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Content-Disposition'
  );
}

export function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

export function applyCacheHeaders(res, { authenticated = false, isError = false, method = 'GET', maxAge = 60 } = {}) {
  if (authenticated || isError || method !== 'GET') {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
  } else {
    res.setHeader('Cache-Control', `public, s-maxage=${maxAge}, stale-while-revalidate=300`);
  }
}

export function resetRateLimitBuckets() {
  RATE_LIMIT_BUCKETS.clear();
}
