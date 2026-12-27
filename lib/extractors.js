import axios from 'axios';
import * as cheerio from 'cheerio';
import {
  dedupeAndSortQualities,
  ensureAbsoluteUrl,
  formatBytes,
  formatDuration,
  formatNumber,
  normalizeDuration,
  parseRegion,
} from './format.js';
import {
  ALLOWED_TIKTOK_DOMAINS,
  ApiError,
  createBeforeRedirectGuard,
  isOfficialTikTokHost,
} from './security.js';
import { classifyTikTokUrl, resolveRedirectUrl, USER_AGENTS } from './url.js';

const TIKWM_ENDPOINT = 'https://www.tikwm.com/api/';
const OEMBED_ENDPOINT = 'https://www.tiktok.com/oembed';
const AWEME_ENDPOINTS = [
  'https://api16-normal-c-useast1a.tiktokv.com/aweme/v1/feed/',
  'https://api22-normal-c-useast2a.tiktokv.com/aweme/v1/feed/',
  'https://api16-core-c-useast1a.tiktokv.com/aweme/v1/feed/',
];

const CHALLENGE_PATTERNS = [
  /captcha-verify-container/i,
  /secsdk-captcha/i,
  /verify to continue/i,
  /tt_challenge/i,
  /verify-center/i,
  /slide to complete the puzzle/i,
  /baxia-dialog/i,
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientError(err) {
  if (!err) return false;
  const status = err.response?.status;
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  const code = err.code;
  return (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNABORTED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN'
  );
}

async function fetchWithRetry(fn, { retries = 1, baseDelayMs = 300 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt < retries && isTransientError(err)) {
        const jitter = Math.floor(Math.random() * 150);
        await sleep(baseDelayMs * (attempt + 1) + jitter);
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

export function detectChallengePage(html) {
  if (!html || typeof html !== 'string') return false;
  // Avoid false positives on massive hydration pages that merely mention captcha script URLs.
  if (html.includes('__UNIVERSAL_DATA_FOR_REHYDRATION__') && html.includes('webapp.video-detail')) {
    return false;
  }
  if (html.length > 250_000) return false;
  return CHALLENGE_PATTERNS.some((re) => re.test(html));
}

function parseJsonSafe(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function extractJsonScripts(html) {
  const $ = cheerio.load(html);
  const universalRaw = $('#__UNIVERSAL_DATA_FOR_REHYDRATION__').html();
  const sigiRaw = $('#SIGI_STATE').html();
  const nextRaw = $('#__NEXT_DATA__').html();

  const meta = {
    title: $('meta[property="og:title"]').attr('content') || $('title').text().trim() || '',
    description:
      $('meta[property="og:description"]').attr('content') ||
      $('meta[name="description"]').attr('content') ||
      '',
    image: $('meta[property="og:image"]').attr('content') || '',
    url: $('link[rel="canonical"]').attr('href') || $('meta[property="og:url"]').attr('content') || '',
  };

  return {
    universal: parseJsonSafe(universalRaw),
    sigi: parseJsonSafe(sigiRaw),
    next: parseJsonSafe(nextRaw),
    meta,
  };
}

function parseListUrls(node) {
  if (!node) return [];
  if (typeof node === 'string') return [node];
  if (Array.isArray(node)) return node.filter((u) => typeof u === 'string');
  if (Array.isArray(node.url_list)) return node.url_list.filter((u) => typeof u === 'string');
  if (Array.isArray(node.UrlList)) return node.UrlList.filter((u) => typeof u === 'string');
  return [];
}

function buildStats(statsObj = {}) {
  const likesRaw = parseInt(statsObj.digg_count ?? statsObj.diggCount ?? 0, 10) || 0;
  const commentsRaw = parseInt(statsObj.comment_count ?? statsObj.commentCount ?? 0, 10) || 0;
  const sharesRaw = parseInt(statsObj.share_count ?? statsObj.shareCount ?? 0, 10) || 0;
  const viewsRaw = parseInt(statsObj.play_count ?? statsObj.playCount ?? 0, 10) || 0;
  const bookmarksRaw = parseInt(statsObj.collect_count ?? statsObj.collectCount ?? 0, 10) || 0;
  const downloadsRaw = parseInt(statsObj.download_count ?? statsObj.downloadCount ?? 0, 10) || 0;

  return {
    likes: formatNumber(likesRaw),
    comments: formatNumber(commentsRaw),
    shares: formatNumber(sharesRaw),
    views: formatNumber(viewsRaw),
    bookmarks: formatNumber(bookmarksRaw),
    downloads: formatNumber(downloadsRaw),
    likesRaw,
    commentsRaw,
    sharesRaw,
    viewsRaw,
    bookmarksRaw,
    downloadsRaw,
  };
}

/**
 * Normalizes TikTok itemStruct from BOTH camelCase web hydration payloads
 * and snake_case Aweme API payloads.
 */
export function formatItemStruct(
  itemStruct,
  { source = 'web', seriesMeta = null, episodeNumber = null, baseUrl = 'https://www.tiktok.com' } = {}
) {
  if (!itemStruct || typeof itemStruct !== 'object') return null;

  const videoInfo = itemStruct.video || {};
  const authorInfo = itemStruct.author || {};
  const musicInfo = itemStruct.music || {};
  const statsObj = itemStruct.statistics || itemStruct.statsV2 || itemStruct.stats || {};

  const rawImages =
    itemStruct.imagePost?.images ||
    itemStruct.image_post_info?.images ||
    [];
  const isImagePost = rawImages.length > 0 || itemStruct.aweme_type === 150;

  const noWmQualities = [];

  // 1. Direct play addresses (camelCase web + snake_case aweme).
  const directPlayUrls = [
    ...parseListUrls(videoInfo.playAddr),
    ...parseListUrls(videoInfo.play_addr),
    ...parseListUrls(videoInfo.playAddrStruct),
  ];
  for (const u of directPlayUrls) {
    const absUrl = ensureAbsoluteUrl(u, baseUrl);
    if (absUrl) {
      const width = Number(videoInfo.width || 0);
      const height = Number(videoInfo.height || 0);
      noWmQualities.push({
        url: absUrl,
        quality: width && height ? `${width}x${height}` : 'Normal',
        width,
        height,
        sizeBytes: Number(videoInfo.size || videoInfo.play_addr?.data_size || 0),
      });
    }
  }

  // 2. Bitrate variants (camelCase bitrateInfo + snake_case bit_rate).
  const bitrateList = videoInfo.bitrateInfo || videoInfo.bit_rate || [];
  if (Array.isArray(bitrateList)) {
    for (const info of bitrateList) {
      const addr = info.PlayAddr || info.play_addr || info.playAddr || {};
      const urls = parseListUrls(addr);
      const absUrl = ensureAbsoluteUrl(urls[0], baseUrl);
      if (!absUrl) continue;
      const width = Number(addr.Width || info.width || 0);
      const height = Number(addr.Height || info.height || 0);
      const sizeBytes = Number(addr.DataSize || info.data_size || 0);
      const label =
        info.GearName ||
        (width && height ? `${width}x${height}` : info.QualityType ? `Q${info.QualityType}` : 'HD');
      noWmQualities.push({
        url: absUrl,
        quality: label,
        width,
        height,
        sizeBytes,
        codec: info.CodecType || info.codec_type || undefined,
        bitrate: Number(info.Bitrate || info.bit_rate || 0) || undefined,
      });
    }
  }

  // 3. Watermarked / download addresses.
  const wmUrls = [
    ...parseListUrls(videoInfo.downloadAddr),
    ...parseListUrls(videoInfo.download_addr),
  ];
  const withWatermark = dedupeAndSortQualities(
    wmUrls
      .map((u) => ensureAbsoluteUrl(u, baseUrl))
      .filter(Boolean)
      .map((url) => ({
        url,
        quality: 'Watermarked',
        sizeBytes: Number(videoInfo.download_addr?.data_size || 0),
      }))
  );

  const dedupedNoWm = dedupeAndSortQualities(noWmQualities);

  // 4. Cover, avatar, audio, captions.
  const rawCover =
    parseListUrls(videoInfo.cover)[0] ||
    parseListUrls(videoInfo.originCover)[0] ||
    parseListUrls(videoInfo.origin_cover)[0] ||
    parseListUrls(videoInfo.dynamicCover)[0] ||
    '';
  const rawAvatar =
    parseListUrls(authorInfo.avatarLarger)[0] ||
    parseListUrls(authorInfo.avatar_larger)[0] ||
    parseListUrls(authorInfo.avatarMedium)[0] ||
    parseListUrls(authorInfo.avatar_thumb)[0] ||
    authorInfo.avatarThumb ||
    '';
  const rawMusic =
    parseListUrls(musicInfo.playUrl)[0] ||
    parseListUrls(musicInfo.play_url)[0] ||
    musicInfo.play_url?.uri ||
    '';
  const rawMusicCover =
    parseListUrls(musicInfo.coverLarge)[0] ||
    parseListUrls(musicInfo.cover_large)[0] ||
    parseListUrls(musicInfo.coverMedium)[0] ||
    '';

  const subtitleList =
    videoInfo.subtitleInfos ||
    videoInfo.claInfo?.captionInfos ||
    videoInfo.cla_info?.caption_infos ||
    [];
  const subtitles = Array.isArray(subtitleList)
    ? subtitleList
        .map((sub) => ({
          language: sub.LanguageCodeName || sub.language || sub.lang || 'und',
          format: sub.Format || sub.format || 'webvtt',
          url: ensureAbsoluteUrl(sub.Url || sub.url || '', baseUrl),
        }))
        .filter((s) => Boolean(s.url))
    : [];

  const images = isImagePost
    ? rawImages
        .map((img, idx) => {
          const imgUrl =
            parseListUrls(img.imageURL)[0] ||
            parseListUrls(img.display_image)[0] ||
            parseListUrls(img.url_list)[0] ||
            (typeof img === 'string' ? img : '');
          const absUrl = ensureAbsoluteUrl(imgUrl, baseUrl);
          if (!absUrl) return null;
          return {
            id: idx + 1,
            url: absUrl,
            width: Number(img.imageWidth || img.width || img.display_image?.width || 1080),
            height: Number(img.imageHeight || img.height || img.display_image?.height || 1920),
          };
        })
        .filter(Boolean)
    : [];

  const durationSeconds = normalizeDuration(videoInfo.duration || 0, source);
  const createTimeNum = Number(itemStruct.createTime ?? itemStruct.create_time ?? 0);
  const createdAt =
    Number.isFinite(createTimeNum) && createTimeNum > 0
      ? new Date(createTimeNum * 1000).toISOString()
      : null;

  const isPrivate = Boolean(
    itemStruct.privateItem ||
      itemStruct.secret ||
      authorInfo.secret ||
      itemStruct.status?.private_status === 1
  );
  const isPaid = Boolean(
    itemStruct.isPaid ||
      itemStruct.needPay ||
      itemStruct.is_paid ||
      itemStruct.need_pay ||
      itemStruct.paidContentInfo
  );

  // If neither media streams nor images exist, don't emit a bogus empty success payload.
  if (!isImagePost && dedupedNoWm.length === 0 && withWatermark.length === 0) {
    return null;
  }

  return {
    status: 'success',
    data: {
      type: seriesMeta ? 'drama_episode' : isImagePost ? 'images' : 'video',
      id: String(itemStruct.id || itemStruct.aweme_id || ''),
      desc: String(itemStruct.desc || itemStruct.title || ''),
      thumbnail: ensureAbsoluteUrl(rawCover, baseUrl),
      author: {
        name: String(authorInfo.nickname || ''),
        username: String(authorInfo.uniqueId || authorInfo.unique_id || ''),
        avatar: ensureAbsoluteUrl(rawAvatar, baseUrl),
        verified: Boolean(authorInfo.verified || authorInfo.is_verified || authorInfo.verification_type === 1),
      },
      statistics: buildStats(statsObj),
      duration: durationSeconds,
      durationFormatted: formatDuration(durationSeconds),
      region: parseRegion(itemStruct.locationCreated || itemStruct.region || 'Unknown'),
      createdAt,
      privacy: {
        isPrivate,
        isFriendsOnly: Boolean(itemStruct.isFriendsOnly || itemStruct.status?.private_status === 2),
        isPaid,
      },
      video: {
        hd: dedupedNoWm[0]?.url || withWatermark[0]?.url || null,
        noWatermark: dedupedNoWm,
        withWatermark,
      },
      images,
      subtitles,
      music: {
        title: String(musicInfo.title || 'Original Sound'),
        author: String(musicInfo.authorName || musicInfo.author || ''),
        cover: ensureAbsoluteUrl(rawMusicCover, baseUrl),
        url: ensureAbsoluteUrl(rawMusic, baseUrl),
        duration: normalizeDuration(musicInfo.duration || 0, source),
      },
      ...(seriesMeta
        ? {
            series: {
              ...seriesMeta,
              ...(episodeNumber ? { currentEpisode: episodeNumber } : {}),
            },
          }
        : {}),
    },
  };
}

/**
 * Recursively locates Short Drama / Series / Playlist / Collection structures
 * inside TikTok hydration JSON objects with bounded depth & cycle safety.
 */
export function extractSeriesAndEpisodesFromScripts(scripts, urlInfo = {}) {
  const roots = [
    scripts.universal?.['__DEFAULT_SCOPE__'],
    scripts.universal,
    scripts.sigi,
    scripts.next?.props?.pageProps,
  ].filter(Boolean);

  const visited = new WeakSet();
  let seriesInfo = null;
  let candidateItemStruct = null;
  let episodes = [];
  let isPaidOrLocked = false;
  const seenEpisodeIds = new Set();

  function addEpisode(raw, index) {
    if (!raw || typeof raw !== 'object') return;
    const epId = String(raw.id || raw.aweme_id || raw.itemId || raw.episodeId || '');
    if (!epId || seenEpisodeIds.has(epId)) return;
    seenEpisodeIds.add(epId);

    const epNum = Number(raw.episodeNumber ?? raw.episode_num ?? raw.episodeIndex ?? raw.index ?? index + 1) || index + 1;
    const authorUser = raw.author?.uniqueId || raw.author?.unique_id || urlInfo.username || '';
    const epUrl =
      raw.url && typeof raw.url === 'string' && raw.url.startsWith('http')
        ? raw.url
        : urlInfo.seriesId && urlInfo.contentKind?.startsWith('shortdrama')
          ? `https://www.tiktok.com/shortdrama/episode/${urlInfo.seriesId}/${epNum}`
          : authorUser
            ? `https://www.tiktok.com/@${authorUser}/video/${epId}`
            : `https://www.tiktok.com/video/${epId}`;

    const locked = Boolean(
      raw.isLocked ||
        raw.is_locked ||
        raw.needPay ||
        raw.need_pay ||
        raw.isPaidLocked ||
        raw.lockStatus === 1
    );
    const thumb =
      parseListUrls(raw.cover)[0] ||
      parseListUrls(raw.video?.cover)[0] ||
      parseListUrls(raw.thumbnail)[0] ||
      '';

    episodes.push({
      id: epId,
      episodeNumber: epNum,
      title: String(raw.title || raw.desc || `Episode ${epNum}`),
      url: ensureAbsoluteUrl(epUrl, 'https://www.tiktok.com'),
      thumbnail: ensureAbsoluteUrl(thumb, 'https://www.tiktok.com'),
      duration: normalizeDuration(raw.duration || raw.video?.duration || 0, 'web'),
      durationFormatted: formatDuration(normalizeDuration(raw.duration || raw.video?.duration || 0, 'web')),
      isLocked: locked,
      isFree: !locked,
      stats: raw.stats || raw.statistics ? buildStats(raw.stats || raw.statistics) : undefined,
    });
  }

  function inspectNode(node, keyName, depth) {
    if (!node || typeof node !== 'object' || depth > 7) return;
    if (visited.has(node)) return;
    visited.add(node);

    // Check explicit itemStruct for single video / episode stream.
    if (keyName === 'itemStruct' && (node.video || node.imagePost || node.image_post_info)) {
      if (!candidateItemStruct) candidateItemStruct = node;
    }

    // Check paid / locked indicators directly tied to the current drama/series.
    if (
      node.isPaid === true ||
      node.needPay === true ||
      node.is_paid === true ||
      node.need_pay === true ||
      node.isLocked === true ||
      node.is_locked === true ||
      node.paidContentStatus === 'locked'
    ) {
      isPaidOrLocked = true;
    }

    // Check series / playlist / collection metadata objects.
    const looksLikeSeriesKey = /drama|series|collection|playlist|mixinfo/i.test(keyName);
    if (
      !seriesInfo &&
      looksLikeSeriesKey &&
      !Array.isArray(node) &&
      (node.title || node.name || node.collectionName || node.seriesTitle || node.dramaTitle)
    ) {
      const authorObj = node.author || node.creator || {};
      seriesInfo = {
        id: String(node.id || node.seriesId || node.collectionId || node.dramaId || urlInfo.seriesId || urlInfo.playlistId || urlInfo.collectionId || ''),
        title: String(node.title || node.name || node.collectionName || node.seriesTitle || node.dramaTitle || ''),
        desc: String(node.desc || node.description || node.synopsis || ''),
        cover: ensureAbsoluteUrl(
          parseListUrls(node.cover)[0] || parseListUrls(node.coverUrl)[0] || parseListUrls(node.thumbnail)[0] || '',
          'https://www.tiktok.com'
        ),
        episodeCount: Number(node.videoCount || node.episodeCount || node.totalEpisodes || node.itemCount || 0) || 0,
        isPaid: Boolean(node.isPaid || node.needPay || node.is_paid || node.price),
        author: authorObj.uniqueId || authorObj.nickname
          ? {
              name: String(authorObj.nickname || authorObj.uniqueId || ''),
              username: String(authorObj.uniqueId || authorObj.unique_id || ''),
              avatar: ensureAbsoluteUrl(parseListUrls(authorObj.avatarThumb)[0] || parseListUrls(authorObj.avatarLarger)[0] || '', 'https://www.tiktok.com'),
            }
          : null,
      };
    }

    // Check episode / playlist arrays.
    if (
      Array.isArray(node) &&
      node.length > 0 &&
      /episode|itemlist|playlist|videolist|awemelist|chapters/i.test(keyName)
    ) {
      const first = node[0];
      if (first && typeof first === 'object' && (first.id || first.aweme_id || first.itemId || first.episodeId)) {
        node.slice(0, 100).forEach((entry, idx) => addEpisode(entry, idx));
        return;
      }
    }

    // Recurse into object values.
    if (Array.isArray(node)) {
      for (let i = 0; i < Math.min(node.length, 30); i++) {
        inspectNode(node[i], keyName, depth + 1);
      }
    } else {
      for (const [childKey, childVal] of Object.entries(node)) {
        inspectNode(childVal, childKey, depth + 1);
      }
    }
  }

  for (const root of roots) {
    inspectNode(root, 'root', 0);
  }

  if (seriesInfo && episodes.length > 0 && !seriesInfo.episodeCount) {
    seriesInfo.episodeCount = episodes.length;
  }

  return {
    seriesInfo,
    episodes: episodes.sort((a, b) => a.episodeNumber - b.episodeNumber),
    itemStruct: candidateItemStruct,
    isPaidOrLocked,
  };
}

function diagnoseWebScopeStatus(scripts) {
  const detail = scripts.universal?.['__DEFAULT_SCOPE__']?.['webapp.video-detail'];
  if (!detail) return null;

  const statusCode = Number(detail.statusCode);
  const statusMsg = String(detail.statusMsg || '').trim();
  if (!statusCode || statusCode === 0) return null;

  const lower = statusMsg.toLowerCase();
  if (statusCode === 10222 || statusCode === 10216 || lower.includes('private') || statusCode === 10215) {
    return new ApiError(
      403,
      'PRIVATE_OR_RESTRICTED',
      statusMsg || 'This video is private or restricted to specific viewers.',
      {
        hint: 'Private videos cannot be downloaded without authorization. If this is your own video or shared with your account, provide your own TikTok session cookie via POST body or X-TikTok-Cookie header.',
      }
    );
  }
  if (statusCode === 10202 || statusCode === 10204 || lower.includes('not exist') || lower.includes('removed')) {
    return new ApiError(
      404,
      'VIDEO_UNAVAILABLE',
      statusMsg || 'This video has been deleted or is unavailable.'
    );
  }
  if (statusCode === 10231 || statusCode === 10217 || lower.includes('region') || lower.includes('country')) {
    return new ApiError(
      403,
      'REGION_LOCKED',
      statusMsg || 'This video is not available in the server region.'
    );
  }
  if (lower.includes('login') || lower.includes('age')) {
    return new ApiError(
      403,
      'AUTH_REQUIRED',
      statusMsg || 'Login or age verification is required to view this video.',
      {
        hint: 'Provide your own authorized TikTok session cookie via POST body or X-TikTok-Cookie header if your account has permission to view it.',
      }
    );
  }

  return new ApiError(404, 'VIDEO_UNAVAILABLE', statusMsg || `TikTok returned status code ${statusCode}.`);
}

// ==========================================
// STRATEGY 1: TIKWM GATEWAY (UNAUTHENTICATED ONLY)
// ==========================================

export async function fetchFromTikWm(targetUrl, { hd = true, timeoutMs = 8000 } = {}) {
  try {
    const response = await fetchWithRetry(
      () =>
        axios.post(
          TIKWM_ENDPOINT,
          new URLSearchParams({
            url: targetUrl,
            count: '12',
            cursor: '0',
            web: '1',
            hd: hd ? '1' : '0',
          }),
          {
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
              'User-Agent': USER_AGENTS.desktop,
              Accept: 'application/json',
            },
            timeout: timeoutMs,
          }
        ),
      { retries: 1 }
    );

    const result = response.data;
    if (!result || typeof result !== 'object') {
      return { result: null, errorSignal: null };
    }

    if (result.code !== 0 || !result.data) {
      const msg = String(result.msg || '').toLowerCase();
      if (msg.includes('private') || msg.includes('login')) {
        return {
          result: null,
          errorSignal: new ApiError(403, 'PRIVATE_OR_RESTRICTED', 'Video appears to be private or requires login.', {
            hint: 'Provide your own authorized TikTok session cookie via POST body or X-TikTok-Cookie header if your account can view this video.',
          }),
        };
      }
      if (msg.includes('rate') || msg.includes('limit') || msg.includes('frequently')) {
        return {
          result: null,
          errorSignal: new ApiError(429, 'UPSTREAM_RATE_LIMITED', 'Upstream gateway rate limit reached. Please try again in a moment.'),
        };
      }
      return { result: null, errorSignal: null };
    }

    const item = result.data;
    const isImages = Array.isArray(item.images) && item.images.length > 0;
    const playUrl = ensureAbsoluteUrl(item.play, 'https://www.tikwm.com');
    const hdPlayUrl = ensureAbsoluteUrl(item.hdplay, 'https://www.tikwm.com');
    const wmPlayUrl = ensureAbsoluteUrl(item.wmplay, 'https://www.tikwm.com');

    let musicUrl = '';
    if (item.music_info?.play) {
      musicUrl = ensureAbsoluteUrl(item.music_info.play, 'https://www.tikwm.com');
    } else if (item.music) {
      musicUrl = ensureAbsoluteUrl(item.music, 'https://www.tikwm.com');
    }
    if ((!musicUrl || musicUrl.includes('tiktokcdn.com')) && item.id) {
      musicUrl = `https://www.tikwm.com/video/music/${encodeURIComponent(String(item.id))}.mp3`;
    }

    const qualityCandidates = [];
    if (hdPlayUrl) {
      qualityCandidates.push({
        url: hdPlayUrl,
        quality: 'HD',
        sizeBytes: Number(item.hd_size || 0),
      });
    }
    if (playUrl) {
      qualityCandidates.push({
        url: playUrl,
        quality: 'Normal',
        sizeBytes: Number(item.size || 0),
      });
    }
    const noWatermark = dedupeAndSortQualities(qualityCandidates);

    const withWatermark = wmPlayUrl
      ? dedupeAndSortQualities([
          {
            url: wmPlayUrl,
            quality: 'Watermarked',
            sizeBytes: Number(item.wm_size || 0),
          },
        ])
      : [];

    const durationSeconds = normalizeDuration(item.duration || 0, 'tikwm');
    const createTimeNum = Number(item.create_time || 0);

    return {
      result: {
        status: 'success',
        data: {
          type: isImages ? 'images' : 'video',
          id: String(item.id || ''),
          desc: String(item.title || ''),
          thumbnail: ensureAbsoluteUrl(item.cover || item.origin_cover, 'https://www.tikwm.com'),
          author: {
            name: String(item.author?.nickname || ''),
            username: String(item.author?.unique_id || ''),
            avatar: ensureAbsoluteUrl(item.author?.avatar, 'https://www.tikwm.com'),
            verified: Boolean(item.author?.verified),
          },
          statistics: buildStats(item),
          duration: durationSeconds,
          durationFormatted: formatDuration(durationSeconds),
          region: parseRegion(item.region || 'Unknown'),
          createdAt:
            Number.isFinite(createTimeNum) && createTimeNum > 0
              ? new Date(createTimeNum * 1000).toISOString()
              : null,
          privacy: {
            isPrivate: false,
            isFriendsOnly: false,
            isPaid: false,
          },
          video: {
            hd: noWatermark[0]?.url || withWatermark[0]?.url || null,
            noWatermark,
            withWatermark,
          },
          images: isImages
            ? item.images
                .map((img, idx) => {
                  const absUrl = ensureAbsoluteUrl(img, 'https://www.tikwm.com');
                  if (!absUrl) return null;
                  return { id: idx + 1, url: absUrl, width: 1080, height: 1920 };
                })
                .filter(Boolean)
            : [],
          subtitles: [],
          music: {
            title: String(item.music_info?.title || 'Original Sound'),
            author: String(item.music_info?.author || ''),
            cover: ensureAbsoluteUrl(item.music_info?.cover, 'https://www.tikwm.com'),
            url: musicUrl,
            duration: normalizeDuration(item.music_info?.duration || 0, 'tikwm'),
          },
        },
      },
      errorSignal: null,
    };
  } catch (err) {
    return {
      result: null,
      errorSignal: err.response?.status === 429
        ? new ApiError(429, 'UPSTREAM_RATE_LIMITED', 'Upstream gateway rate limit reached. Please retry shortly.')
        : null,
    };
  }
}

// ==========================================
// STRATEGY 2: WEB PAGE HYDRATION (VIDEOS, PHOTOS, PRIVATE WITH COOKIE, DRAMAS, PLAYLISTS)
// ==========================================

export async function fetchFromWebPage(resolvedUrl, urlInfo, { cookie = '', timeoutMs = 8000 } = {}) {
  if (!urlInfo || urlInfo.contentKind === 'homepage') {
    return { result: null, errorSignal: null, partialData: null, discoveredVideoUrl: null };
  }

  const headers = {
    'User-Agent': USER_AGENTS.desktop,
    Referer: 'https://www.tiktok.com/',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  };

  // STRICT COOKIE ISOLATION: only attach cookies to official HTTPS TikTok hosts.
  if (cookie && isOfficialTikTokHost(resolvedUrl)) {
    headers.Cookie = cookie;
  }

  let html;
  try {
    const response = await fetchWithRetry(
      () =>
        axios.get(resolvedUrl, {
          headers,
          timeout: timeoutMs,
          maxRedirects: 5,
          beforeRedirect: createBeforeRedirectGuard(ALLOWED_TIKTOK_DOMAINS),
          responseType: 'text',
          maxContentLength: 8 * 1024 * 1024,
        }),
      { retries: 1 }
    );
    html = typeof response.data === 'string' ? response.data : '';
  } catch (err) {
    if (err instanceof ApiError) {
      return { result: null, errorSignal: err, partialData: null, discoveredVideoUrl: null };
    }
    return { result: null, errorSignal: null, partialData: null, discoveredVideoUrl: null };
  }

  if (!html) {
    return { result: null, errorSignal: null, partialData: null, discoveredVideoUrl: null };
  }

  if (detectChallengePage(html)) {
    return {
      result: null,
      errorSignal: new ApiError(
        503,
        'CHALLENGE_DETECTED',
        'TikTok presented an anti-bot verification check to the server.',
        { hint: 'Try again later, or use a public link resolved through the gateway. Automated verification checks are never bypassed.' }
      ),
      partialData: null,
      discoveredVideoUrl: null,
    };
  }

  const scripts = extractJsonScripts(html);
  const scopeError = diagnoseWebScopeStatus(scripts);

  // 2A. Direct video-detail itemStruct (standard video or photo post).
  const directItem = scripts.universal?.['__DEFAULT_SCOPE__']?.['webapp.video-detail']?.itemInfo?.itemStruct;
  if (directItem) {
    const formatted = formatItemStruct(directItem, { source: 'web', baseUrl: 'https://www.tiktok.com' });
    if (formatted) {
      return { result: formatted, errorSignal: null, partialData: null, discoveredVideoUrl: null };
    }
  }

  // 2B. Legacy SIGI_STATE ItemModule.
  const sigiItems = scripts.sigi?.ItemModule;
  if (sigiItems && typeof sigiItems === 'object') {
    const targetKey = urlInfo.videoId && sigiItems[urlInfo.videoId] ? urlInfo.videoId : Object.keys(sigiItems)[0];
    if (targetKey && sigiItems[targetKey]) {
      const formatted = formatItemStruct(sigiItems[targetKey], { source: 'web', baseUrl: 'https://www.tiktok.com' });
      if (formatted) {
        return { result: formatted, errorSignal: null, partialData: null, discoveredVideoUrl: null };
      }
    }
  }

  // 2C. Short Drama / Series / Playlist / Collection extraction.
  const isDramaOrList =
    urlInfo.contentKind === 'shortdrama_episode' ||
    urlInfo.contentKind === 'shortdrama_series' ||
    urlInfo.contentKind === 'playlist' ||
    urlInfo.contentKind === 'collection';

  if (isDramaOrList) {
    const { seriesInfo, episodes, itemStruct, isPaidOrLocked } = extractSeriesAndEpisodesFromScripts(scripts, urlInfo);
    const partialData =
      seriesInfo || episodes.length > 0 || scripts.meta?.title
        ? {
            series: seriesInfo || {
              id: urlInfo.seriesId || urlInfo.playlistId || urlInfo.collectionId || '',
              title: scripts.meta?.title || '',
              desc: scripts.meta?.description || '',
              cover: ensureAbsoluteUrl(scripts.meta?.image, 'https://www.tiktok.com'),
              episodeCount: episodes.length,
              isPaid: isPaidOrLocked,
            },
            episodes,
          }
        : null;

    if (urlInfo.contentKind === 'shortdrama_episode') {
      if (itemStruct) {
        const formatted = formatItemStruct(itemStruct, {
          source: 'web',
          seriesMeta: partialData?.series || { id: urlInfo.seriesId || '' },
          episodeNumber: urlInfo.episodeNumber,
          baseUrl: 'https://www.tiktok.com',
        });
        if (formatted) {
          if (episodes.length > 0) formatted.data.episodes = episodes;
          return { result: formatted, errorSignal: null, partialData: null, discoveredVideoUrl: null };
        }
      }

      // Check if hydration revealed a canonical video ID we can fetch via standard extractors.
      const matchedEp = episodes.find((e) => e.episodeNumber === urlInfo.episodeNumber);
      const discoveredVideoUrl =
        matchedEp && !matchedEp.isLocked && /\/video\/\d+/.test(matchedEp.url)
          ? matchedEp.url
          : null;

      if (isPaidOrLocked || matchedEp?.isLocked) {
        return {
          result: null,
          errorSignal: new ApiError(
            403,
            'PAID_OR_APP_ONLY_DRAMA',
            'This Short Drama episode is locked, paid, or only playable inside the TikTok app.',
            {
              hint: 'Paid or app-only Short Drama episodes cannot be bypassed. Public series metadata and any free episode links are returned below when available.',
              partialData,
            }
          ),
          partialData,
          discoveredVideoUrl: null,
        };
      }

      if (discoveredVideoUrl) {
        return { result: null, errorSignal: null, partialData, discoveredVideoUrl };
      }

      return {
        result: null,
        errorSignal: new ApiError(
          422,
          'SHORTDRAMA_UNAVAILABLE',
          'Could not extract a direct playable stream from this Short Drama episode page.',
          {
            hint: 'TikTok Short Drama episodes often require in-app playback tokens (Mini Drama Player) or login. Public episode metadata is returned when available.',
            partialData,
          }
        ),
        partialData,
        discoveredVideoUrl: null,
      };
    }

    // Series / Playlist / Collection catalog response.
    if (seriesInfo || episodes.length > 0) {
      return {
        result: {
          status: 'success',
          data: {
            type:
              urlInfo.contentKind === 'shortdrama_series'
                ? 'drama'
                : urlInfo.contentKind === 'playlist'
                  ? 'playlist'
                  : 'collection',
            id: seriesInfo?.id || urlInfo.seriesId || urlInfo.playlistId || urlInfo.collectionId || '',
            desc: seriesInfo?.desc || scripts.meta?.description || '',
            title: seriesInfo?.title || scripts.meta?.title || '',
            thumbnail: seriesInfo?.cover || ensureAbsoluteUrl(scripts.meta?.image, 'https://www.tiktok.com'),
            author: seriesInfo?.author || {
              name: urlInfo.username || '',
              username: urlInfo.username || '',
              avatar: '',
              verified: false,
            },
            series: seriesInfo || {
              id: urlInfo.seriesId || urlInfo.playlistId || urlInfo.collectionId || '',
              title: scripts.meta?.title || '',
              episodeCount: episodes.length,
              isPaid: isPaidOrLocked,
            },
            episodes,
            video: { hd: null, noWatermark: [], withWatermark: [] },
            images: [],
            subtitles: [],
            music: null,
          },
        },
        errorSignal: null,
        partialData: null,
        discoveredVideoUrl: null,
      };
    }
  }

  return { result: null, errorSignal: scopeError, partialData: null, discoveredVideoUrl: null };
}

// ==========================================
// STRATEGY 3: AWEME FEED API FALLBACK
// ==========================================

export async function fetchFromAwemeApi(numericVideoId, { cookie = '', timeoutMs = 5500 } = {}) {
  if (!numericVideoId) return { result: null };

  for (const baseEndpoint of AWEME_ENDPOINTS) {
    const endpoint = `${baseEndpoint}?aweme_id=${encodeURIComponent(numericVideoId)}`;
    const headers = {
      'User-Agent': USER_AGENTS.mobile,
      Accept: 'application/json',
      Referer: 'https://www.tiktok.com/',
    };
    if (cookie && isOfficialTikTokHost(endpoint)) {
      headers.Cookie = cookie;
    }

    try {
      const response = await axios.get(endpoint, {
        headers,
        timeout: timeoutMs,
        maxContentLength: 4 * 1024 * 1024,
      });

      const list = response.data?.aweme_list;
      if (Array.isArray(list) && list.length > 0) {
        const matched = list.find((item) => String(item.aweme_id) === String(numericVideoId));
        if (matched) {
          const formatted = formatItemStruct(matched, { source: 'aweme', baseUrl: 'https://www.tiktok.com' });
          if (formatted) return { result: formatted };
        }
      }
    } catch {
      continue;
    }
  }

  return { result: null };
}

// ==========================================
// STRATEGY 4: OEMBED METADATA DIAGNOSTIC FALLBACK
// ==========================================

export async function fetchFromOEmbed(targetUrl, { timeoutMs = 5000 } = {}) {
  try {
    const response = await axios.get(OEMBED_ENDPOINT, {
      params: { url: targetUrl },
      headers: { 'User-Agent': USER_AGENTS.desktop, Accept: 'application/json' },
      timeout: timeoutMs,
    });
    const data = response.data;
    if (!data || typeof data !== 'object' || (!data.title && !data.thumbnail_url)) {
      return null;
    }
    return {
      id: String(data.embed_product_id || ''),
      title: String(data.title || ''),
      author: {
        name: String(data.author_name || ''),
        username: String(data.author_unique_id || ''),
        url: ensureAbsoluteUrl(data.author_url, 'https://www.tiktok.com'),
      },
      thumbnail: ensureAbsoluteUrl(data.thumbnail_url, 'https://www.tiktok.com'),
    };
  } catch {
    return null;
  }
}

function validateAndShapeType(result, requestedType) {
  const mode = String(requestedType || 'auto').toLowerCase();
  if (mode === 'auto' || !result?.data) return result;

  if (mode === 'audio' && (!result.data.music || !result.data.music.url)) {
    throw new ApiError(404, 'AUDIO_NOT_AVAILABLE', 'No downloadable audio track was found for this post.');
  }
  if (mode === 'images' && (!Array.isArray(result.data.images) || result.data.images.length === 0)) {
    throw new ApiError(400, 'NOT_AN_IMAGE_POST', 'The requested URL is not a photo slideshow post.');
  }
  if (mode === 'video' && !result.data.video?.hd && (!result.data.video?.noWatermark?.length)) {
    throw new ApiError(400, 'NO_VIDEO_STREAM', 'No direct video stream was found for this URL.');
  }

  return result;
}

// ==========================================
// MAIN ORCHESTRATOR
// ==========================================

export async function extractTikTok(
  rawInput,
  { cookie = '', cookieSource = 'none', hd = true, type = 'auto' } = {}
) {
  const startTime = Date.now();
  const fallbackChain = [];
  const authenticated = Boolean(cookie);

  const resolution = await resolveRedirectUrl(rawInput, { cookie });
  const { resolvedUrl, info, redirectsFollowed, originPlatform } = resolution;

  if (info.contentKind === 'homepage') {
    throw new ApiError(
      404,
      'LINK_EXPIRED_OR_INVALID',
      'This short link redirected to the TikTok homepage. It may have expired, been deleted, or be region-restricted.'
    );
  }

  const isDramaOrList =
    info.contentKind === 'shortdrama_episode' ||
    info.contentKind === 'shortdrama_series' ||
    info.contentKind === 'playlist' ||
    info.contentKind === 'collection';

  let result = null;
  let source = null;
  let primaryError = null;
  let partialData = null;

  const attachMeta = (payload) => ({
    ...payload,
    meta: {
      source,
      platform: originPlatform,
      contentKind: info.contentKind,
      resolvedUrl,
      redirectsFollowed,
      authenticated,
      ...(authenticated ? { cookieSource } : {}),
      fallbackChain,
      responseTimeMs: Date.now() - startTime,
    },
  });

  // Helper to record strategy errors without swallowing stronger authorization/paywall errors.
  const recordError = (err) => {
    if (!err) return;
    if (!primaryError) {
      primaryError = err;
      return;
    }
    const priority = {
      PAID_OR_APP_ONLY_DRAMA: 5,
      PRIVATE_OR_RESTRICTED: 4,
      AUTH_REQUIRED: 4,
      REGION_LOCKED: 3,
      CHALLENGE_DETECTED: 3,
      UPSTREAM_RATE_LIMITED: 2,
      SHORTDRAMA_UNAVAILABLE: 2,
      VIDEO_UNAVAILABLE: 1,
    };
    if ((priority[err.code] || 0) > (priority[primaryError.code] || 0)) {
      primaryError = err;
    }
  };

  if (authenticated) {
    // STRICT COOKIE ISOLATION: Authenticated requests hit official TikTok hosts FIRST
    // and never pass user cookies to third-party gateways like TikWM.
    fallbackChain.push('web-authenticated');
    const webAttempt = await fetchFromWebPage(resolvedUrl, info, { cookie });
    result = webAttempt.result;
    if (result) source = 'web-authenticated';
    recordError(webAttempt.errorSignal);
    if (webAttempt.partialData) partialData = webAttempt.partialData;

    if (!result && webAttempt.discoveredVideoUrl) {
      fallbackChain.push('web-discovered-video');
      const discInfo = classifyTikTokUrl(webAttempt.discoveredVideoUrl);
      const discWeb = await fetchFromWebPage(discInfo.url, discInfo, { cookie });
      result = discWeb.result;
      if (result) source = 'web-authenticated';
      recordError(discWeb.errorSignal);
    }

    if (!result && info.videoId) {
      fallbackChain.push('aweme-authenticated');
      const awemeAttempt = await fetchFromAwemeApi(info.videoId, { cookie });
      result = awemeAttempt.result;
      if (result) source = 'aweme-authenticated';
    }
  } else if (isDramaOrList) {
    fallbackChain.push('web');
    const webAttempt = await fetchFromWebPage(resolvedUrl, info);
    result = webAttempt.result;
    if (result) source = 'web';
    recordError(webAttempt.errorSignal);
    if (webAttempt.partialData) partialData = webAttempt.partialData;

    if (!result && webAttempt.discoveredVideoUrl) {
      fallbackChain.push('tikwm-discovered-episode');
      const tikwmDisc = await fetchFromTikWm(webAttempt.discoveredVideoUrl, { hd });
      result = tikwmDisc.result;
      if (result) {
        source = 'tikwm';
        if (partialData?.series) result.data.series = partialData.series;
        if (partialData?.episodes) result.data.episodes = partialData.episodes;
      }
      recordError(tikwmDisc.errorSignal);
    }

    if (!result && info.contentKind === 'shortdrama_episode' && !primaryError) {
      fallbackChain.push('tikwm');
      const tikwmAttempt = await fetchFromTikWm(resolvedUrl, { hd });
      result = tikwmAttempt.result;
      if (result) source = 'tikwm';
      recordError(tikwmAttempt.errorSignal);
    }
  } else {
    // Public videos, photos, TikTok Lite short links, and Douyin posts.
    fallbackChain.push('tikwm');
    const tikwmAttempt = await fetchFromTikWm(resolvedUrl, { hd });
    result = tikwmAttempt.result;
    if (result) source = 'tikwm';
    recordError(tikwmAttempt.errorSignal);

    if (!result) {
      fallbackChain.push('web');
      const webAttempt = await fetchFromWebPage(resolvedUrl, info);
      result = webAttempt.result;
      if (result) source = 'web';
      recordError(webAttempt.errorSignal);
    }

    if (!result && info.videoId) {
      fallbackChain.push('aweme');
      const awemeAttempt = await fetchFromAwemeApi(info.videoId);
      result = awemeAttempt.result;
      if (result) source = 'aweme';
    }
  }

  if (result && result.status === 'success') {
    const shaped = validateAndShapeType(result, type);
    return attachMeta(shaped);
  }

  // Metadata-only enrichment when stream extraction failed (never sends cookies).
  if (!partialData && (info.contentKind === 'video' || info.contentKind === 'photo')) {
    fallbackChain.push('oembed-metadata');
    const oembed = await fetchFromOEmbed(resolvedUrl);
    if (oembed) {
      partialData = { oembed };
    }
  }

  if (primaryError) {
    throw new ApiError(primaryError.status, primaryError.code, primaryError.message, {
      hint: primaryError.hint,
      partialData: partialData || primaryError.partialData,
    });
  }

  throw new ApiError(
    404,
    'EXTRACTION_FAILED',
    'Could not extract media from this link. It may be private, deleted, region-locked, or temporarily blocked.',
    {
      hint: authenticated
        ? 'Verify that your TikTok session cookie is still active and that this account has permission to view the post.'
        : 'Make sure the link is public and valid. If this is your own private video, supply your TikTok session cookie via POST body or X-TikTok-Cookie header.',
      partialData,
    }
  );
}
