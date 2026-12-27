import axios from 'axios';
import * as cheerio from 'cheerio';
import {
  ALLOWED_TIKTOK_DOMAINS,
  ApiError,
  isAllowedUrl,
  isOfficialTikTokHost,
} from './security.js';

export const USER_AGENTS = {
  desktop:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  mobile:
    'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  ios:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
};

const SHORT_LINK_HOSTS = new Set([
  'vm.tiktok.com',
  'vt.tiktok.com',
  'v.tiktok.com',
  't.tiktok.com',
  'lite.tiktok.com',
  'v.douyin.com',
]);

const TRACKING_PARAMS = new Set([
  '_t',
  '_r',
  '_d',
  'is_from_webapp',
  'sender_device',
  'sender_web_id',
  'is_copy_url',
  'checksum',
  'sec_uid',
  'sec_user_id',
  'social_sharing',
  'share_app_id',
  'share_link_id',
  'share_author_id',
  'u_code',
  'timestamp',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'tt_from',
  'user_id',
  'preview_pb',
  'enter_from',
  'enter_method',
]);

/**
 * Extracts the first HTTP(S) URL from noisy share text (e.g. TikTok Lite share captions),
 * or converts a bare numeric TikTok item ID into a canonical URL.
 */
export function extractFirstUrl(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return '';
  const trimmed = rawInput.trim();
  if (!trimmed) return '';

  // Support bare numeric video IDs pasted directly.
  if (/^\d{15,22}$/.test(trimmed)) {
    return `https://www.tiktok.com/video/${trimmed}`;
  }

  const match = trimmed.match(/https?:\/\/[^\s<>"'`]+/i);
  if (!match) return trimmed;

  // Strip common trailing punctuation from copied chat/share text.
  return match[0].replace(/[.,;!?)>\]]+$/g, '');
}

/**
 * Extracts TikTok/Douyin numeric IDs from paths or query parameters.
 */
export function extractNumericId(url) {
  if (!url || typeof url !== 'string') return null;

  const patterns = [
    /\/(?:video|photo|v|note)\/(\d{6,25})/i,
    /\/embed(?:\/v2)?\/(\d{6,25})/i,
    /\/share\/(?:video|item)\/(\d{6,25})/i,
    /[?&](?:item_id|aweme_id|share_item_id|video_id|group_id)=(\d{6,25})/i,
    /\/item\/(\d{6,25})/i,
  ];

  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match && match[1]) return match[1];
  }
  return null;
}

/**
 * Parses and classifies a TikTok or Douyin URL across Web, Lite, short links,
 * photo posts, Short Drama episodes/series, playlists, and collections.
 */
export function classifyTikTokUrl(rawUrl) {
  const extracted = extractFirstUrl(rawUrl);
  let parsed;
  try {
    parsed = new URL(extracted);
  } catch {
    return {
      valid: false,
      url: extracted,
      host: '',
      platform: 'unknown',
      contentKind: 'unknown',
      isShortLink: false,
      videoId: null,
      seriesId: null,
      episodeNumber: null,
      playlistId: null,
      collectionId: null,
      username: null,
    };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const pathname = parsed.pathname || '/';
  const isDouyin = host === 'douyin.com' || host.endsWith('.douyin.com') || host.endsWith('.iesdouyin.com') || host === 'iesdouyin.com';
  const valid = isAllowedUrl(parsed.href, ALLOWED_TIKTOK_DOMAINS);

  const usernameMatch = pathname.match(/^\/@([^/?#]+)/);
  const username = usernameMatch ? decodeURIComponent(usernameMatch[1]) : null;

  let platform = isDouyin ? 'douyin' : 'tiktok-web';
  if (!isDouyin) {
    if (host === 'lite.tiktok.com') {
      platform = 'tiktok-lite';
    } else if (SHORT_LINK_HOSTS.has(host) || /^\/t\/[A-Za-z0-9_-]+/i.test(pathname)) {
      platform = 'tiktok-short';
    } else if (host === 'm.tiktok.com') {
      platform = 'tiktok-mobile';
    }
  }

  let contentKind = 'unknown';
  let isShortLink = SHORT_LINK_HOSTS.has(host) || /^\/t\/[A-Za-z0-9_-]+/i.test(pathname);
  let videoId = extractNumericId(parsed.href);
  let seriesId = null;
  let episodeNumber = null;
  let playlistId = null;
  let collectionId = null;

  // Short Drama episode: /shortdrama/episode/{seriesId}/{episodeNumber}
  const shortDramaEpMatch = pathname.match(/\/(?:shortdrama|drama)\/episode\/(\d{6,25})(?:\/(\d+))?/i);
  if (shortDramaEpMatch) {
    platform = 'tiktok-shortdrama';
    contentKind = 'shortdrama_episode';
    seriesId = shortDramaEpMatch[1];
    episodeNumber = shortDramaEpMatch[2] ? parseInt(shortDramaEpMatch[2], 10) : 1;
    isShortLink = false;
  } else {
    // Short Drama series / drama / TikTok Series page
    const seriesMatch = pathname.match(/\/(?:shortdrama|drama|series)(?:\/(?:detail|series))?\/(\d{6,25})/i);
    const seriesQueryId = parsed.searchParams.get('series_id') || parsed.searchParams.get('drama_id');
    if (seriesMatch || (seriesQueryId && /^\d{6,25}$/.test(seriesQueryId))) {
      platform = 'tiktok-shortdrama';
      contentKind = 'shortdrama_series';
      seriesId = seriesMatch ? seriesMatch[1] : seriesQueryId;
      isShortLink = false;
    }
  }

  // Playlist: /@user/playlist/{slug}-{id} or /playlist/{id}
  if (contentKind === 'unknown') {
    const playlistMatch = pathname.match(/\/playlist\/(?:[^/]+-)?(\d{6,25})/i);
    const mixQueryId = parsed.searchParams.get('mix_id') || parsed.searchParams.get('playlist_id');
    if (playlistMatch || (mixQueryId && /^\d{6,25}$/.test(mixQueryId))) {
      contentKind = 'playlist';
      playlistId = playlistMatch ? playlistMatch[1] : mixQueryId;
      isShortLink = false;
    }
  }

  // Collection: /@user/collection/{slug}-{id} or /collection/{id}
  if (contentKind === 'unknown') {
    const collectionMatch = pathname.match(/\/collection\/(?:[^/]+-)?(\d{6,25})/i);
    const colQueryId = parsed.searchParams.get('collection_id');
    if (collectionMatch || (colQueryId && /^\d{6,25}$/.test(colQueryId))) {
      contentKind = 'collection';
      collectionId = collectionMatch ? collectionMatch[1] : colQueryId;
      isShortLink = false;
    }
  }

  // Photo slideshow: /photo/{id} or Douyin /note/{id}
  if (contentKind === 'unknown' && (/\/photo\/\d{6,25}/i.test(pathname) || /\/note\/\d{6,25}/i.test(pathname))) {
    contentKind = 'photo';
    isShortLink = false;
  }

  // Standard video post
  if (contentKind === 'unknown' && videoId) {
    contentKind = 'video';
    isShortLink = false;
  }

  // Short link
  if (contentKind === 'unknown' && isShortLink) {
    contentKind = 'shortlink';
  }

  // Dead redirect / generic pages
  if (contentKind === 'unknown' && /^\/(?:$|login|explore|foryou|following|upload|messages|notifications)/i.test(pathname)) {
    contentKind = 'homepage';
  }

  // Check if lite-specific query parameters indicate TikTok Lite share links even on vm/vt/www.
  if (
    parsed.searchParams.get('share_app_id') === '1233' &&
    platform === 'tiktok-short'
  ) {
    platform = 'tiktok-lite';
  }

  return {
    valid,
    url: cleanCanonicalUrl(parsed, contentKind),
    host,
    platform,
    contentKind,
    isShortLink,
    videoId,
    seriesId,
    episodeNumber,
    playlistId,
    collectionId,
    username,
  };
}

function cleanCanonicalUrl(parsed, contentKind) {
  const copy = new URL(parsed.href);
  copy.hash = '';

  if (
    contentKind === 'video' ||
    contentKind === 'photo' ||
    contentKind === 'shortdrama_episode' ||
    contentKind === 'shortdrama_series' ||
    contentKind === 'playlist' ||
    contentKind === 'collection'
  ) {
    for (const key of Array.from(copy.searchParams.keys())) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        copy.searchParams.delete(key);
      }
    }
    // Strip trailing query string on standard video/photo URLs if only noisy params existed.
    if ((contentKind === 'video' || contentKind === 'photo') && !copy.searchParams.toString()) {
      return `${copy.origin}${copy.pathname}`;
    }
  }

  return copy.href;
}

/**
 * Extracts a canonical TikTok URL from app deep-links (tiktok://, snssdk1233://, snssdk1180://, intent://).
 */
function parseAppDeepLink(locationHeader) {
  if (!locationHeader || typeof locationHeader !== 'string') return null;
  if (!/^(?:tiktok|snssdk\d+|intent|musically):\/\//i.test(locationHeader)) return null;

  // Extract embedded fallback web URL if present (common in intent://).
  const fallbackMatch = locationHeader.match(/S\.browser_fallback_url=([^;]+)/i);
  if (fallbackMatch) {
    try {
      const decoded = decodeURIComponent(fallbackMatch[1]);
      if (isAllowedUrl(decoded, ALLOWED_TIKTOK_DOMAINS)) return decoded;
    } catch {
      // ignore malformed URI component
    }
  }

  // Extract item / aweme / series ID from deep-link path or query.
  const idMatch = locationHeader.match(/(?:aweme\/detail\/|item_id=|video_id=|aweme_id=|share_item_id=)(\d{6,25})/i);
  if (idMatch && idMatch[1]) {
    return `https://www.tiktok.com/video/${idMatch[1]}`;
  }

  const dramaMatch = locationHeader.match(/(?:shortdrama|drama)\/episode\/(\d{6,25})(?:\/(\d+))?/i);
  if (dramaMatch && dramaMatch[1]) {
    return `https://www.tiktok.com/shortdrama/episode/${dramaMatch[1]}/${dramaMatch[2] || 1}`;
  }

  return null;
}

/**
 * Extracts redirect targets from HTML meta refresh, canonical, og:url, or JS location hints.
 */
function extractHtmlRedirectUrl(html, baseUrl) {
  if (!html || typeof html !== 'string') return null;
  const $ = cheerio.load(html);

  const candidates = [];

  const metaRefresh = $('meta[http-equiv="refresh" i]').attr('content');
  if (metaRefresh) {
    const match = metaRefresh.match(/url\s*=\s*['"]?([^'";\s]+)/i);
    if (match && match[1]) candidates.push(match[1]);
  }

  const canonical = $('link[rel="canonical" i]').attr('href');
  if (canonical) candidates.push(canonical);

  const ogUrl = $('meta[property="og:url" i]').attr('content');
  if (ogUrl) candidates.push(ogUrl);

  const jsMatch = html.match(/(?:window\.location(?:\.href)?|location\.replace)\s*(?:=|\()\s*['"](https?:\/\/[^'"]+)['"]/i);
  if (jsMatch && jsMatch[1]) candidates.push(jsMatch[1]);

  for (const rawCandidate of candidates) {
    try {
      const resolved = new URL(rawCandidate, baseUrl).href;
      if (isAllowedUrl(resolved, ALLOWED_TIKTOK_DOMAINS)) {
        const info = classifyTikTokUrl(resolved);
        if (info.contentKind !== 'homepage' && info.contentKind !== 'unknown' && info.url !== baseUrl) {
          return info.url;
        }
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Manually follows short-link redirects hop-by-hop with strict SSRF validation,
 * cookie isolation, TikTok Lite app-scheme parsing, and HTML meta/canonical detection.
 */
export async function resolveRedirectUrl(rawUrl, { cookie = '', timeoutMs = 6000, maxHops = 8 } = {}) {
  const initialInfo = classifyTikTokUrl(rawUrl);
  if (!initialInfo.valid) {
    throw new ApiError(
      400,
      'INVALID_URL',
      'Invalid URL. Provide a valid TikTok or Douyin link (Web, TikTok Lite, short link, Short Drama, playlist, or video ID).'
    );
  }

  if (!initialInfo.isShortLink) {
    return {
      resolvedUrl: initialInfo.url,
      info: initialInfo,
      redirectsFollowed: 0,
      originPlatform: initialInfo.platform,
    };
  }

  let currentUrl = initialInfo.url;
  let originPlatform = initialInfo.platform;
  let redirectsFollowed = 0;

  for (let hop = 0; hop < maxHops; hop++) {
    if (!isAllowedUrl(currentUrl, ALLOWED_TIKTOK_DOMAINS)) {
      throw new ApiError(400, 'DISALLOWED_REDIRECT', 'Short link redirected to an unsupported host.');
    }

    const headers = {
      'User-Agent': hop === 0 ? USER_AGENTS.mobile : USER_AGENTS.desktop,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: 'https://www.tiktok.com/',
    };

    // Only forward user cookies on official HTTPS TikTok domains.
    if (cookie && isOfficialTikTokHost(currentUrl)) {
      headers.Cookie = cookie;
    }

    let response;
    try {
      response = await axios.get(currentUrl, {
        headers,
        timeout: timeoutMs,
        maxRedirects: 0,
        validateStatus: (status) => status >= 200 && status < 400,
        responseType: 'text',
        maxContentLength: 2 * 1024 * 1024,
      });
    } catch (err) {
      // Stop gracefully on network errors so fallback gateways (e.g. TikWM) can still attempt resolution.
      break;
    }

    if (response.status >= 300 && response.status < 400 && response.headers?.location) {
      const location = String(response.headers.location).trim();
      const deepLinkUrl = parseAppDeepLink(location);
      if (deepLinkUrl) {
        const deepInfo = classifyTikTokUrl(deepLinkUrl);
        return {
          resolvedUrl: deepInfo.url,
          info: deepInfo,
          redirectsFollowed: redirectsFollowed + 1,
          originPlatform,
        };
      }

      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).href;
      } catch {
        break;
      }

      if (!isAllowedUrl(nextUrl, ALLOWED_TIKTOK_DOMAINS)) {
        throw new ApiError(400, 'DISALLOWED_REDIRECT', 'Short link redirected to an unsupported host.');
      }

      currentUrl = nextUrl;
      redirectsFollowed += 1;

      const nextInfo = classifyTikTokUrl(currentUrl);
      if (!nextInfo.isShortLink && nextInfo.contentKind !== 'unknown') {
        return {
          resolvedUrl: nextInfo.url,
          info: nextInfo,
          redirectsFollowed,
          originPlatform,
        };
      }
      continue;
    }

    // HTTP 200 response on a short link: inspect HTML meta/canonical/JS redirect hints.
    if (typeof response.data === 'string' && response.data.length > 0) {
      const htmlTarget = extractHtmlRedirectUrl(response.data, currentUrl);
      if (htmlTarget) {
        const htmlInfo = classifyTikTokUrl(htmlTarget);
        return {
          resolvedUrl: htmlInfo.url,
          info: htmlInfo,
          redirectsFollowed: redirectsFollowed + 1,
          originPlatform,
        };
      }
    }
    break;
  }

  const finalInfo = classifyTikTokUrl(currentUrl);
  return {
    resolvedUrl: finalInfo.url,
    info: finalInfo,
    redirectsFollowed,
    originPlatform,
  };
}
