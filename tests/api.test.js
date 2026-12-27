import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  formatNumber,
  formatBytes,
  formatDuration,
  normalizeDuration,
  parseRegion,
  ensureAbsoluteUrl,
  dedupeAndSortQualities,
  sanitizeFilename,
  buildContentDisposition,
} from '../lib/format.js';
import {
  ALLOWED_TIKTOK_DOMAINS,
  ALLOWED_MEDIA_CDN_DOMAINS,
  isAllowedUrl,
  isOfficialTikTokHost,
  sanitizeCookieHeader,
  extractCookieFromRequest,
  checkRateLimit,
  resetRateLimitBuckets,
  createBeforeRedirectGuard,
  ApiError,
} from '../lib/security.js';
import { extractFirstUrl, extractNumericId, classifyTikTokUrl } from '../lib/url.js';
import {
  detectChallengePage,
  extractJsonScripts,
  formatItemStruct,
  extractSeriesAndEpisodesFromScripts,
} from '../lib/extractors.js';
import downloadHandler from '../api/download.js';
import proxyHandler from '../api/proxy.js';
import healthHandler from '../api/health.js';

function createMockRes() {
  const headers = new Map();
  let statusCode = 200;
  let body = null;
  let ended = false;
  return {
    get statusCode() {
      return statusCode;
    },
    get headers() {
      return Object.fromEntries(headers.entries());
    },
    get body() {
      return body;
    },
    get ended() {
      return ended;
    },
    setHeader(k, v) {
      headers.set(k.toLowerCase(), v);
    },
    getHeader(k) {
      return headers.get(k.toLowerCase());
    },
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      ended = true;
      return this;
    },
    end() {
      ended = true;
      return this;
    },
  };
}

// ==========================================
// FORMAT HELPERS
// ==========================================

test('formatNumber formats counts compactly', () => {
  assert.equal(formatNumber(0), '0');
  assert.equal(formatNumber(-5), '0');
  assert.equal(formatNumber(850), '850');
  assert.equal(formatNumber(1500), '1.5k');
  assert.equal(formatNumber(2000), '2k');
  assert.equal(formatNumber(2_400_000), '2.4m');
  assert.equal(formatNumber(1_000_000_000), '1b');
});

test('formatBytes and formatDuration format readable outputs', () => {
  assert.equal(formatBytes(0), 'Unknown');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.00 MB');
  assert.equal(formatDuration(28), '0:28');
  assert.equal(formatDuration(125), '2:05');
  assert.equal(formatDuration(3665), '1:01:05');
});

test('normalizeDuration handles seconds vs milliseconds accurately', () => {
  assert.equal(normalizeDuration(28, 'web'), 28);
  assert.equal(normalizeDuration(15, 'tikwm'), 15);
  assert.equal(normalizeDuration(28000, 'web'), 28);
  assert.equal(normalizeDuration(15400, 'aweme'), 15);
  assert.equal(normalizeDuration(0, 'aweme'), 0);
});

test('ensureAbsoluteUrl normalizes valid URLs and rejects unsafe schemes', () => {
  assert.equal(ensureAbsoluteUrl('/video/play/1.mp4', 'https://www.tikwm.com'), 'https://www.tikwm.com/video/play/1.mp4');
  assert.equal(ensureAbsoluteUrl('//cdn.tiktokcdn.com/a.mp4'), 'https://cdn.tiktokcdn.com/a.mp4');
  assert.equal(ensureAbsoluteUrl('javascript:alert(1)'), '');
  assert.equal(ensureAbsoluteUrl('data:text/html,hi'), '');
  assert.equal(ensureAbsoluteUrl(''), '');
});

test('dedupeAndSortQualities ranks HD above Normal and deduplicates', () => {
  const sorted = dedupeAndSortQualities([
    { url: 'https://cdn.example/sd.mp4', quality: 'Normal', sizeBytes: 1_000_000 },
    { url: 'https://cdn.example/hd.mp4', quality: 'HD', sizeBytes: 5_000_000 },
    { url: 'https://cdn.example/hd.mp4', quality: 'HD', sizeBytes: 5_000_000 },
    { url: 'https://cdn.example/720.mp4', quality: '720x1280', sizeBytes: 2_500_000 },
  ]);
  assert.equal(sorted.length, 3);
  assert.equal(sorted[0].quality, 'HD');
  assert.equal(sorted[1].quality, '720x1280');
  assert.equal(sorted[2].quality, 'Normal');
});

test('sanitizeFilename and buildContentDisposition strip dangerous characters', () => {
  assert.equal(sanitizeFilename('../../evil\r\nname?.mp4', 'fallback', 'mp4'), 'evil-name.mp4');
  assert.equal(sanitizeFilename('', 'tiktok-clip', 'mp3'), 'tiktok-clip.mp3');
  const cd = buildContentDisposition('creator-clip.mp4');
  assert.ok(cd.startsWith('attachment; filename="creator-clip.mp4"'));
  assert.ok(cd.includes("filename*=UTF-8''creator-clip.mp4"));
});

test('parseRegion maps known codes and preserves unknown strings', () => {
  assert.equal(parseRegion('NG'), 'Nigeria');
  assert.equal(parseRegion('us'), 'United States');
  assert.equal(parseRegion('ZZ'), 'ZZ');
  assert.equal(parseRegion(''), 'Unknown');
});

// ==========================================
// SECURITY & SSRF PROTECTION
// ==========================================

test('isAllowedUrl blocks SSRF tricks, IP literals, non-standard ports, and credentials', () => {
  assert.equal(isAllowedUrl('https://www.tiktok.com/@u/video/123', ALLOWED_TIKTOK_DOMAINS), true);
  assert.equal(isAllowedUrl('https://vm.tiktok.com/ZMabc/', ALLOWED_TIKTOK_DOMAINS), true);
  assert.equal(isAllowedUrl('https://lite.tiktok.com/abc', ALLOWED_TIKTOK_DOMAINS), true);
  assert.equal(isAllowedUrl('https://v.douyin.com/xyz/', ALLOWED_TIKTOK_DOMAINS), true);

  // Classic substring bypass attempts
  assert.equal(isAllowedUrl('http://evil.com/tiktok.com', ALLOWED_TIKTOK_DOMAINS), false);
  assert.equal(isAllowedUrl('http://169.254.169.254/latest/meta-data/?x=tiktok.com', ALLOWED_TIKTOK_DOMAINS), false);
  assert.equal(isAllowedUrl('http://localhost:3000/?tiktok.com', ALLOWED_TIKTOK_DOMAINS), false);
  assert.equal(isAllowedUrl('https://evil-tiktok.com/video/123', ALLOWED_TIKTOK_DOMAINS), false);
  assert.equal(isAllowedUrl('https://user:pass@www.tiktok.com/video/123', ALLOWED_TIKTOK_DOMAINS), false);
  assert.equal(isAllowedUrl('https://www.tiktok.com:8443/video/123', ALLOWED_TIKTOK_DOMAINS), false);
  assert.equal(isAllowedUrl('file:///etc/passwd', ALLOWED_TIKTOK_DOMAINS), false);
  assert.equal(isAllowedUrl('https://[::1]/tiktok.com', ALLOWED_TIKTOK_DOMAINS), false);
});

test('isOfficialTikTokHost isolates user cookies from third-party proxies and Douyin', () => {
  assert.equal(isOfficialTikTokHost('https://www.tiktok.com/@user/video/123'), true);
  assert.equal(isOfficialTikTokHost('https://api16-normal-c-useast1a.tiktokv.com/aweme/v1/feed/'), true);
  assert.equal(isOfficialTikTokHost('http://www.tiktok.com/@user/video/123'), false);
  assert.equal(isOfficialTikTokHost('https://www.tikwm.com/api/'), false);
  assert.equal(isOfficialTikTokHost('https://www.douyin.com/video/123'), false);
});

test('ALLOWED_MEDIA_CDN_DOMAINS allows expected CDNs and blocks arbitrary hosts', () => {
  assert.equal(isAllowedUrl('https://www.tikwm.com/video/media/hdplay/123.mp4', ALLOWED_MEDIA_CDN_DOMAINS, { httpsOnly: true }), true);
  assert.equal(isAllowedUrl('https://v16-webapp-prime.tiktokcdn.com/video.mp4', ALLOWED_MEDIA_CDN_DOMAINS, { httpsOnly: true }), true);
  assert.equal(isAllowedUrl('http://www.tikwm.com/video/media/play/123.mp4', ALLOWED_MEDIA_CDN_DOMAINS, { httpsOnly: true }), false);
  assert.equal(isAllowedUrl('https://attacker.example/video.mp4', ALLOWED_MEDIA_CDN_DOMAINS, { httpsOnly: true }), false);
});

test('createBeforeRedirectGuard blocks redirects to disallowed hosts', () => {
  const guard = createBeforeRedirectGuard(ALLOWED_TIKTOK_DOMAINS);
  assert.doesNotThrow(() => guard({ protocol: 'https:', hostname: 'www.tiktok.com', path: '/@a/video/1' }));
  assert.throws(
    () => guard({ protocol: 'http:', hostname: '169.254.169.254', path: '/latest/meta-data/' }),
    (err) => err instanceof ApiError && err.code === 'DISALLOWED_REDIRECT'
  );
});

test('sanitizeCookieHeader and extractCookieFromRequest enforce safe cookie handling', () => {
  assert.equal(sanitizeCookieHeader('Cookie: sessionid=abc123; ttwid=xyz'), 'sessionid=abc123; ttwid=xyz');
  assert.equal(sanitizeCookieHeader('0123456789abcdef0123456789abcdef'), 'sessionid=0123456789abcdef0123456789abcdef');
  assert.throws(() => sanitizeCookieHeader('sessionid=abc\r\nX-Injected: 1'), (err) => err.code === 'INVALID_COOKIE');
  assert.throws(() => sanitizeCookieHeader('not a cookie'), (err) => err.code === 'INVALID_COOKIE');

  // Query string cookie forbidden
  assert.throws(
    () => extractCookieFromRequest({ method: 'GET', query: { cookie: 'sessionid=abc' }, headers: {} }),
    (err) => err instanceof ApiError && err.code === 'COOKIE_IN_QUERY_FORBIDDEN'
  );

  // Header cookie accepted
  const fromHeader = extractCookieFromRequest({
    method: 'GET',
    query: {},
    headers: { 'x-tiktok-cookie': 'sessionid=secretvalue' },
  });
  assert.equal(fromHeader.source, 'header');
  assert.equal(fromHeader.cookie, 'sessionid=secretvalue');

  // POST body cookie accepted
  const fromBody = extractCookieFromRequest(
    { method: 'POST', query: {}, headers: {} },
    { cookie: 'sessionid=bodyvalue' }
  );
  assert.equal(fromBody.source, 'body');
  assert.equal(fromBody.cookie, 'sessionid=bodyvalue');
});

test('checkRateLimit enforces sliding-window quota per IP', () => {
  resetRateLimitBuckets();
  const req = { headers: { 'x-forwarded-for': '203.0.113.10' } };
  assert.equal(checkRateLimit(req, { maxRequests: 2, windowMs: 60_000 }).allowed, true);
  assert.equal(checkRateLimit(req, { maxRequests: 2, windowMs: 60_000 }).allowed, true);
  const blocked = checkRateLimit(req, { maxRequests: 2, windowMs: 60_000 });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.ok(blocked.retryAfterSec >= 1);
  resetRateLimitBuckets();
});

// ==========================================
// URL EXTRACTION & CLASSIFICATION
// ==========================================

test('extractFirstUrl pulls URL from messy share captions and supports raw IDs', () => {
  assert.equal(
    extractFirstUrl('Watch this!! https://vt.tiktok.com/ZSabc123/!'),
    'https://vt.tiktok.com/ZSabc123/'
  );
  assert.equal(
    extractFirstUrl('7398765432101234567'),
    'https://www.tiktok.com/video/7398765432101234567'
  );
});

test('classifyTikTokUrl recognizes Web, Photo, Lite, Short, Drama, Playlist, Collection, and Douyin', () => {
  const web = classifyTikTokUrl('https://www.tiktok.com/@creator/video/7398765432101234567?is_from_webapp=1&sender_device=pc');
  assert.equal(web.valid, true);
  assert.equal(web.platform, 'tiktok-web');
  assert.equal(web.contentKind, 'video');
  assert.equal(web.videoId, '7398765432101234567');
  assert.equal(web.url, 'https://www.tiktok.com/@creator/video/7398765432101234567');

  const photo = classifyTikTokUrl('https://www.tiktok.com/@creator/photo/7398765432101234568');
  assert.equal(photo.contentKind, 'photo');
  assert.equal(photo.videoId, '7398765432101234568');

  const lite = classifyTikTokUrl('https://lite.tiktok.com/t/ZP8abc/');
  assert.equal(lite.platform, 'tiktok-lite');
  assert.equal(lite.isShortLink, true);
  assert.equal(lite.contentKind, 'shortlink');

  const liteShare = classifyTikTokUrl('https://vt.tiktok.com/ZS8abc/?share_app_id=1233');
  assert.equal(liteShare.platform, 'tiktok-lite');
  assert.equal(liteShare.isShortLink, true);

  const shortT = classifyTikTokUrl('https://www.tiktok.com/t/ZP8S1XT2f/');
  assert.equal(shortT.platform, 'tiktok-short');
  assert.equal(shortT.isShortLink, true);

  const dramaEp = classifyTikTokUrl('https://www.tiktok.com/shortdrama/episode/7675706520839033876/8');
  assert.equal(dramaEp.platform, 'tiktok-shortdrama');
  assert.equal(dramaEp.contentKind, 'shortdrama_episode');
  assert.equal(dramaEp.seriesId, '7675706520839033876');
  assert.equal(dramaEp.episodeNumber, 8);

  const playlist = classifyTikTokUrl('https://www.tiktok.com/@creator/playlist/Cool-Series-7398765432101234567');
  assert.equal(playlist.contentKind, 'playlist');
  assert.equal(playlist.playlistId, '7398765432101234567');

  const collection = classifyTikTokUrl('https://www.tiktok.com/@creator/collection/Favorites-7398765432101234569');
  assert.equal(collection.contentKind, 'collection');
  assert.equal(collection.collectionId, '7398765432101234569');

  const douyin = classifyTikTokUrl('https://v.douyin.com/iRNBxyz/');
  assert.equal(douyin.platform, 'douyin');
  assert.equal(douyin.isShortLink, true);

  const home = classifyTikTokUrl('https://www.tiktok.com/');
  assert.equal(home.contentKind, 'homepage');

  assert.equal(extractNumericId('https://m.tiktok.com/v/7398765432101234567.html'), '7398765432101234567');
});

// ==========================================
// EXTRACTOR PARSERS
// ==========================================

test('formatItemStruct supports camelCase web hydration payloads (fixing duration & playAddr)', () => {
  const formatted = formatItemStruct(
    {
      id: '7398765432101234567',
      desc: 'Web hydration video',
      createTime: 1700000000,
      locationCreated: 'NG',
      privateItem: true,
      author: {
        nickname: 'Ada',
        uniqueId: 'ada_dev',
        avatarLarger: 'https://p16.tiktokcdn.com/avatar.jpg',
        verified: true,
      },
      video: {
        duration: 42,
        width: 1080,
        height: 1920,
        playAddr: 'https://v16.tiktokcdn.com/normal.mp4',
        downloadAddr: 'https://v16.tiktokcdn.com/wm.mp4',
        cover: 'https://p16.tiktokcdn.com/cover.jpg',
        bitrateInfo: [
          {
            GearName: 'adapt_1080_1',
            Bitrate: 1200000,
            CodecType: 'h265_hvc1',
            PlayAddr: {
              Width: 1080,
              Height: 1920,
              DataSize: 4500000,
              UrlList: ['https://v16.tiktokcdn.com/hd.mp4'],
            },
          },
        ],
        subtitleInfos: [
          {
            LanguageCodeName: 'eng-US',
            Format: 'webvtt',
            Url: 'https://v16.tiktokcdn.com/sub.vtt',
          },
        ],
      },
      stats: {
        diggCount: 1200,
        commentCount: 50,
        shareCount: 25,
        playCount: 15000,
        collectCount: 300,
      },
      music: {
        title: 'Cool Track',
        authorName: 'DJ Test',
        playUrl: 'https://sf16.tiktokcdn.com/track.mp3',
        duration: 42,
      },
    },
    { source: 'web' }
  );

  assert.equal(formatted.status, 'success');
  assert.equal(formatted.data.duration, 42);
  assert.equal(formatted.data.durationFormatted, '0:42');
  assert.equal(formatted.data.region, 'Nigeria');
  assert.equal(formatted.data.privacy.isPrivate, true);
  assert.equal(formatted.data.statistics.likes, '1.2k');
  assert.equal(formatted.data.statistics.bookmarks, '300');
  assert.equal(formatted.data.video.noWatermark.length, 2);
  assert.equal(formatted.data.video.hd, 'https://v16.tiktokcdn.com/hd.mp4');
  assert.equal(formatted.data.video.withWatermark[0].url, 'https://v16.tiktokcdn.com/wm.mp4');
  assert.equal(formatted.data.subtitles[0].language, 'eng-US');
  assert.equal(formatted.data.music.url, 'https://sf16.tiktokcdn.com/track.mp3');
});

test('formatItemStruct supports snake_case aweme payloads and ms duration', () => {
  const formatted = formatItemStruct(
    {
      aweme_id: '1234567890123456789',
      desc: 'Aweme photo post',
      aweme_type: 150,
      create_time: 1700000000,
      region: 'US',
      author: { nickname: 'Bob', unique_id: 'bob', avatar_thumb: { url_list: ['https://p16.tiktokcdn.com/b.jpg'] } },
      statistics: { digg_count: 10, comment_count: 2, share_count: 1, play_count: 500 },
      video: { duration: 15000, cover: { url_list: ['https://p16.tiktokcdn.com/c.jpg'] } },
      image_post_info: {
        images: [{ display_image: { url_list: ['https://p16.tiktokcdn.com/img1.jpg'], width: 1080, height: 1920 } }],
      },
      music: { title: 'Audio', author: 'Artist', play_url: { url_list: ['https://sf16.tiktokcdn.com/a.mp3'] }, duration: 15000 },
    },
    { source: 'aweme' }
  );

  assert.equal(formatted.data.type, 'images');
  assert.equal(formatted.data.duration, 15);
  assert.equal(formatted.data.images.length, 1);
  assert.equal(formatted.data.images[0].url, 'https://p16.tiktokcdn.com/img1.jpg');
});

test('detectChallengePage flags anti-bot pages without false positives on real hydration HTML', () => {
  assert.equal(detectChallengePage('<html><title>Verify to continue</title><div id="captcha-verify-container"></div></html>'), true);
  assert.equal(
    detectChallengePage('<html><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{"__DEFAULT_SCOPE__":{"webapp.video-detail":{}}}</script>captcha-verify-container</html>'),
    false
  );
});

test('extractSeriesAndEpisodesFromScripts extracts drama metadata and locked/free episodes', () => {
  const html = `
    <html>
      <script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">
        ${JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.shortdrama-detail': {
              dramaInfo: {
                id: '7675706520839033876',
                title: 'City Shadows',
                synopsis: 'A mini-drama test fixture.',
                episodeCount: 2,
                cover: 'https://p16.tiktokcdn.com/series-cover.jpg',
                isPaid: true,
              },
              episodeList: [
                { id: '111', episodeNumber: 1, title: 'Pilot', duration: 65, isLocked: false, url: 'https://www.tiktok.com/@studio/video/111' },
                { id: '222', episodeNumber: 2, title: 'Twist', duration: 72, isLocked: true },
              ],
            },
          },
        })}
      </script>
    </html>
  `;
  const scripts = extractJsonScripts(html);
  const extracted = extractSeriesAndEpisodesFromScripts(scripts, {
    contentKind: 'shortdrama_episode',
    seriesId: '7675706520839033876',
  });
  assert.equal(extracted.seriesInfo.title, 'City Shadows');
  assert.equal(extracted.isPaidOrLocked, true);
  assert.equal(extracted.episodes.length, 2);
  assert.equal(extracted.episodes[0].isFree, true);
  assert.equal(extracted.episodes[1].isLocked, true);
  assert.equal(extracted.episodes[1].url, 'https://www.tiktok.com/shortdrama/episode/7675706520839033876/2');
});

// ==========================================
// SERVERLESS HANDLER INTEGRATION TESTS
// ==========================================

test('healthHandler returns 200 OK and capabilities without leaking secrets', async () => {
  const res = createMockRes();
  await healthHandler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'ok');
  assert.equal(res.body.capabilities.tiktokLite, true);
  assert.equal(res.body.capabilities.authorizedPrivateVideos.supported, true);
  assert.equal(res.getHeader('x-content-type-options'), 'nosniff');
});

test('downloadHandler validates missing URL, invalid domain, invalid type, and query-string cookies', async () => {
  resetRateLimitBuckets();

  const resMissing = createMockRes();
  await downloadHandler({ method: 'GET', query: {}, headers: {} }, resMissing);
  assert.equal(resMissing.statusCode, 400);
  assert.equal(resMissing.body.code, 'MISSING_URL');

  const resBadDomain = createMockRes();
  await downloadHandler({ method: 'GET', query: { url: 'http://169.254.169.254/tiktok.com' }, headers: {} }, resBadDomain);
  assert.equal(resBadDomain.statusCode, 400);
  assert.equal(resBadDomain.body.code, 'INVALID_URL');

  const resBadType = createMockRes();
  await downloadHandler(
    { method: 'GET', query: { url: 'https://www.tiktok.com/@a/video/1234567890123456789', type: 'torrent' }, headers: {} },
    resBadType
  );
  assert.equal(resBadType.statusCode, 400);
  assert.equal(resBadType.body.code, 'INVALID_TYPE');

  const resCookieQuery = createMockRes();
  await downloadHandler(
    { method: 'GET', query: { url: 'https://www.tiktok.com/@a/video/1234567890123456789', cookie: 'sessionid=secret' }, headers: {} },
    resCookieQuery
  );
  assert.equal(resCookieQuery.statusCode, 400);
  assert.equal(resCookieQuery.body.code, 'COOKIE_IN_QUERY_FORBIDDEN');
  assert.ok(String(resCookieQuery.getHeader('cache-control')).includes('no-store'));

  const resMethod = createMockRes();
  await downloadHandler({ method: 'DELETE', query: {}, headers: {} }, resMethod);
  assert.equal(resMethod.statusCode, 405);
});

test('proxyHandler rejects non-allowlisted or HTTP media URLs', async () => {
  resetRateLimitBuckets();

  const resEvil = createMockRes();
  await proxyHandler({ method: 'GET', query: { url: 'https://attacker.example/file.mp4' }, headers: {} }, resEvil);
  assert.equal(resEvil.statusCode, 400);
  assert.equal(resEvil.body.code, 'DISALLOWED_MEDIA_URL');

  const resHttp = createMockRes();
  await proxyHandler({ method: 'GET', query: { url: 'http://www.tikwm.com/video.mp4' }, headers: {} }, resHttp);
  assert.equal(resHttp.statusCode, 400);
  assert.equal(resHttp.body.code, 'DISALLOWED_MEDIA_URL');
});

test('server responds cleanly on /, /api/health, and unknown route', async () => {
  const { spawn } = await import('node:child_process');
  const testPort = 3456;
  const proc = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(testPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server startup timeout')), 4000);
    proc.stdout.once('data', () => {
      clearTimeout(timer);
      resolve();
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with code ${code}`));
    });
  });

  const get = (path) =>
    new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${testPort}${path}`, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        })
        .on('error', reject);
    });

  try {
    const home = await get('/');
    assert.equal(home.status, 200);
    assert.ok(String(home.headers['content-type']).includes('text/html'));
    assert.ok(home.body.includes('tiktok-downkoader-api'));

    const health = await get('/api/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).status, 'ok');

    const bad = await get('/api/download?url=https://evil.com/tiktok.com');
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.body).code, 'INVALID_URL');

    const notFound = await get('/nope');
    assert.equal(notFound.status, 404);
  } finally {
    proc.kill('SIGTERM');
  }
});
