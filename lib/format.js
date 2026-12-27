const REGION_MAP = {
  US: 'United States',
  GB: 'United Kingdom',
  CA: 'Canada',
  AU: 'Australia',
  DE: 'Germany',
  FR: 'France',
  JP: 'Japan',
  KR: 'South Korea',
  IN: 'India',
  BR: 'Brazil',
  MX: 'Mexico',
  ID: 'Indonesia',
  RU: 'Russia',
  TR: 'Turkey',
  SA: 'Saudi Arabia',
  TH: 'Thailand',
  VN: 'Vietnam',
  PH: 'Philippines',
  MY: 'Malaysia',
  SG: 'Singapore',
  TW: 'Taiwan',
  HK: 'Hong Kong',
  CN: 'China',
  NG: 'Nigeria',
  GH: 'Ghana',
  KE: 'Kenya',
  ZA: 'South Africa',
  EG: 'Egypt',
  MA: 'Morocco',
  AE: 'UAE',
  PK: 'Pakistan',
  BD: 'Bangladesh',
  IT: 'Italy',
  ES: 'Spain',
  PT: 'Portugal',
  NL: 'Netherlands',
  BE: 'Belgium',
  PL: 'Poland',
  UA: 'Ukraine',
  SE: 'Sweden',
  NO: 'Norway',
  DK: 'Denmark',
  FI: 'Finland',
  CH: 'Switzerland',
  AT: 'Austria',
  AR: 'Argentina',
  CO: 'Colombia',
  CL: 'Chile',
  PE: 'Peru',
  NZ: 'New Zealand',
  IE: 'Ireland',
  IL: 'Israel',
  QA: 'Qatar',
  KW: 'Kuwait',
};

/**
 * Formats large integer counters into compact strings (e.g., 1.2k, 3.4m).
 */
export function formatNumber(num) {
  const parsed = Number(num);
  if (!Number.isFinite(parsed) || parsed < 0) return '0';
  if (parsed >= 1_000_000_000) {
    return (parsed / 1_000_000_000).toFixed(1).replace(/\.0$/, '') + 'b';
  }
  if (parsed >= 1_000_000) {
    return (parsed / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'm';
  }
  if (parsed >= 1_000) {
    return (parsed / 1_000).toFixed(1).replace(/\.0$/, '') + 'k';
  }
  return Math.floor(parsed).toString();
}

/**
 * Formats a byte size into a human-readable string.
 */
export function formatBytes(bytes) {
  const parsed = Number(bytes);
  if (!Number.isFinite(parsed) || parsed <= 0) return 'Unknown';
  if (parsed < 1024) return `${parsed} B`;
  if (parsed < 1024 * 1024) return `${(parsed / 1024).toFixed(1)} KB`;
  return `${(parsed / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Formats seconds into mm:ss or hh:mm:ss.
 */
export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Normalizes duration values to whole seconds.
 * TikWM and web hydration typically supply seconds; Aweme API supplies milliseconds.
 */
export function normalizeDuration(rawDuration, source = 'unknown') {
  const value = Number(rawDuration);
  if (!Number.isFinite(value) || value <= 0) return 0;

  if (source === 'aweme') {
    return value > 1000 ? Math.floor(value / 1000) : Math.floor(value);
  }
  // Web/TikWM values over 2 hours (7200s) on short-form videos indicate milliseconds.
  if (value > 7200) {
    return Math.floor(value / 1000);
  }
  return Math.floor(value);
}

/**
 * Maps ISO-2 region codes to human-readable country names.
 */
export function parseRegion(locationCreated) {
  if (!locationCreated || typeof locationCreated !== 'string') return 'Unknown';
  const key = locationCreated.trim().toUpperCase();
  return REGION_MAP[key] || locationCreated.trim() || 'Unknown';
}

/**
 * Normalizes relative or protocol-relative media URLs into safe HTTPS URLs.
 * Rejects non-http(s) schemes (javascript:, data:, file:, etc.).
 */
export function ensureAbsoluteUrl(mediaUrl, baseUrl = 'https://www.tikwm.com') {
  if (!mediaUrl || typeof mediaUrl !== 'string') return '';
  const trimmed = mediaUrl.trim();
  if (!trimmed) return '';

  let candidate = trimmed;
  if (candidate.startsWith('//')) {
    candidate = 'https:' + candidate;
  } else if (candidate.startsWith('/')) {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    candidate = cleanBase + candidate;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Deduplicates quality entries by URL and sorts highest quality first.
 */
export function dedupeAndSortQualities(qualities) {
  const rankQuality = (item) => {
    const label = String(item.quality || '').toLowerCase();
    const resMatch = label.match(/(\d+)\s*x\s*(\d+)/);
    const sizeBytes = Number(item.sizeBytes) || 0;
    const bitrate = Number(item.bitrate) || 0;
    const explicitPixels = (Number(item.width) || 0) * (Number(item.height) || 0);
    const pixels = explicitPixels || (resMatch ? parseInt(resMatch[1], 10) * parseInt(resMatch[2], 10) : 0);

    if (label === 'hd' || label.includes('hd no')) {
      return [4, pixels, bitrate, sizeBytes];
    }
    if (pixels > 0) {
      return [3, pixels, bitrate, sizeBytes];
    }
    if (label.includes('adapt_') || label.includes('1080') || label.includes('720')) {
      const hintMatch = label.match(/(1080|720|540|480|360)/);
      return [2, hintMatch ? parseInt(hintMatch[1], 10) : 0, bitrate, sizeBytes];
    }
    if (label.includes('normal')) {
      return [1, 0, bitrate, sizeBytes];
    }
    return [0, 0, bitrate, sizeBytes];
  };

  const seen = new Set();
  const deduped = [];
  for (const item of qualities || []) {
    if (!item || !item.url || seen.has(item.url)) continue;
    seen.add(item.url);
    deduped.push({
      url: item.url,
      quality: item.quality || 'Normal',
      size: item.size || formatBytes(item.sizeBytes || 0),
      sizeBytes: Number(item.sizeBytes) || 0,
      ...(Number(item.width) > 0 ? { width: Number(item.width) } : {}),
      ...(Number(item.height) > 0 ? { height: Number(item.height) } : {}),
      ...(item.codec ? { codec: item.codec } : {}),
      ...(item.bitrate ? { bitrate: item.bitrate } : {}),
    });
  }

  return deduped.sort((a, b) => {
    const ra = rankQuality(a);
    const rb = rankQuality(b);
    for (let i = 0; i < ra.length; i++) {
      if (rb[i] !== ra[i]) return rb[i] - ra[i];
    }
    return 0;
  });
}

/**
 * Produces a filesystem- and HTTP-header-safe download filename.
 */
export function sanitizeFilename(rawName, fallback = 'tiktok-media', ext = 'mp4') {
  const safeExt = String(ext || 'mp4')
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase() || 'mp4';

  const cleaned = String(rawName || '')
    .replace(/[\r\n\t\0-\x1F\x7F]/g, ' ')
    .replace(/[<>:"/\\|?*#%&{}$!'@+`=]/g, '')
    .replace(/\s+/g, '-')
    .replace(/\.+/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80);

  const base = cleaned || fallback;
  if (base.toLowerCase().endsWith(`.${safeExt}`)) {
    return base;
  }
  return `${base}.${safeExt}`;
}

/**
 * Builds an RFC 6266 safe Content-Disposition attachment header.
 */
export function buildContentDisposition(filename) {
  const asciiFallback = String(filename || 'download.mp4')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(filename || 'download.mp4');
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}
