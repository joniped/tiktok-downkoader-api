# tiktok-downkoader-api

Hardened, modular TikTok Downloader API by **joniped tech** — deployed cleanly on Vercel or run locally with Node.js, complete with an interactive web UI and live API docs at `index.html`.

## Features

- **TikTok Web & Mobile** — HD and normal no-watermark MP4 videos, watermarked fallback, MP3 audio extraction, photo mode carousels, captions/subtitles, and full engagement stats.
- **TikTok Lite & Short Links** — Safely resolves `vm.tiktok.com`, `vt.tiktok.com`, `v.tiktok.com`, `t.tiktok.com`, `lite.tiktok.com`, `tiktok.com/t/`, messy share captions, app deep-links (`snssdk1233://`, `tiktok://`), HTML canonical/meta redirects, and bare numeric IDs.
- **Short Drama, Series, Playlists & Collections** — Parses public `/shortdrama/episode/{seriesId}/{ep}`, `/series/`, `/@user/playlist/`, and `/@user/collection/` hydration data to return series metadata, episode lists, and playable streams for free/public episodes. Locked or paid episodes are reported honestly (`PAID_OR_APP_ONLY_DRAMA`) without bypassing paywalls.
- **Authorized Private Videos (Cookie-Isolated)** — Optional user-supplied session cookie (`POST` body `cookie` or `X-TikTok-Cookie` header, or `TIKTOK_COOKIE` server env var) for videos your own account has permission to view. Cookies are **never** sent to third-party proxies like TikWM, **never** logged, rejected in query strings (`400`), and force `Cache-Control: private, no-store`.
- **Safe Streaming Proxy (`/api/proxy`)** — Allowlisted HTTPS CDN proxy with `Content-Disposition: attachment`, filename sanitization, Range support, and redirect guards so browser downloads save cleanly.
- **Interactive Frontend (`index.html`)** — Self-contained landing page, live tester wired directly to `/api/download`, `/api/proxy`, and `/api/health`, architecture pipeline overview, supported URL formats, and multi-language code examples.
- **Security Hardening** — Strict domain allowlists (blocks IP literals, localhost, non-standard ports, and open redirects), per-instance sliding-window rate limiting, CRLF cookie validation, and CAPTCHA/challenge detection.

## Quick Start

```bash
npm install
npm start
# Open http://localhost:3000
```

Run tests:

```bash
npm test
```

Deploy to Vercel:

```bash
npm run deploy
```

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/` | Interactive `index.html` tester & documentation |
| `GET` | `/api/download?url=...&type=auto&hd=true` | Extract public TikTok/Douyin media & metadata |
| `POST` | `/api/download` | JSON body `{ url, type?, hd?, cookie? }` (recommended for optional session cookies) |
| `GET` | `/api/proxy?url=...&filename=...` | Allowlisted streaming download proxy (TikTok/TikWM CDNs only) |
| `GET` | `/api/health` | Service status, capabilities, and rate limit settings |

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port for local `server.js` |
| `TIKTOK_COOKIE` | *(unset)* | Optional server-side TikTok session cookie for authorized requests |
| `RATE_LIMIT_MAX` | `60` | Max requests per client IP per window (`/api/download`) |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate limit window in milliseconds |
| `MAX_PROXY_BYTES` | `52428800` (50 MB) | Safety cap for `/api/proxy` stream size |

## Important Limitations

- **Private Videos**: Access controls are never bypassed. You can only download private or friends-only posts that your own supplied TikTok session cookie is authorized to view.
- **Short Drama Paywalls & In-App Tokens**: TikTok Mini Drama / paid series episodes that require payment or in-app `VePlayer` playback tokens cannot be downloaded; the API returns public series/episode metadata when available alongside a structured error code.
- **Vercel Payload Limits & Upstream Rate Limits**: Public fallback relies on TikWM and TikTok web responses, which may rate-limit or serve verification challenges (`CHALLENGE_DETECTED`). Very large HD videos may exceed serverless streaming caps; use the direct CDN link returned in `data.video.hd` when needed.

## License

Apache-2.0 — see [LICENSE](LICENSE).
