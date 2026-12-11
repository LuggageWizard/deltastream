# Deltastream architecture

## The finished product

When Deltastream is running, you have:

- **A dashboard** at `http://localhost:3939`. You paste your stream keys there (shown masked), switch YouTube/Twitch/Kick on or off, and press **Go Live**. Live status badges, bitrate and uptime update by themselves.
- **A relay.** OBS streams once to `rtmp://127.0.0.1:1935/live` (key `obs`). That one stream comes out at every switched-on platform, unchanged (no re-encode). If one platform fails, the others keep going. If the relay stops while you're live, it restarts.
- **A private 3-column chat** at `/chat` (Twitch | YouTube | Kick) that you can dock inside OBS.
- **A transparent Twitch-only chat overlay** at `/overlay/twitch` for an OBS Browser source.
- **One black console window** (from `start.bat` / `npm start`). Closing it or pressing Ctrl+C shuts everything down, ffmpeg included.

## How the parts fit

```
                          your PC
 ┌─────────┐  RTMP  ┌──────────────────────────────────────────────┐
 │   OBS   │──────▶ │ ffmpeg  (-listen 1, -c copy, -f tee)          │──▶ YouTube  rtmps://a.rtmps.youtube.com:443/live2/KEY
 └─────────┘ :1935  │   spawned & watched by src/relay.js           │──▶ Twitch   rtmps://live.twitch.tv:443/app/KEY
                    │                                                │──▶ Kick     rtmps://<your Kick URL>/KEY
                    │                                                │──▶ pipe:1 → Node counts bytes = bitrate
                    └──────────────────────────────────────────────┘
                    ┌──────────────────────────────────────────────┐
  Twitch IRC (wss)─▶│ src/chat/twitch.js  ┐                         │
  Kick Pusher (wss)▶│ src/chat/kick.js    ├─ src/chat/index.js ─────┼─▶ WebSocket /ws ─▶ /chat, /overlay/twitch, dashboard
  YouTube API poll─▶│ src/chat/youtube.js ┘  (history + moderation) │
                    │                                                │
                    │ src/server.js  (http on 127.0.0.1:3939)        │◀── browser: dashboard, /api/*
                    │ src/config.js  (data/config.json)              │
                    └──────────────────────────────────────────────┘
```

### Files

| File | Job |
|---|---|
| `src/index.js` | Entry point. Creates the config store, relay, chat manager and web server, prints the URLs, and handles shutdown (Ctrl+C, closing the window, crashes), always killing ffmpeg. |
| `src/config.js` | Loads/saves `data/config.json` (atomic write, mode 600). Knows which fields are secrets: masks them for the browser, never lets a masked value overwrite a real key, and lists them for log scrubbing. |
| `src/relay.js` | Finds ffmpeg (`DELTASTREAM_FFMPEG` env var, validated: local absolute path named ffmpeg(.exe), no UNC → `ffmpeg-static` → PATH; never settable from the web API) and checks it supports `rtmps`. Writes Node's CA list to `data/ca-bundle.pem` and adds `tls_verify=1:ca_file=…` to every rtmps tee entry (setting `tlsVerify`, default on). Builds the argument **array** (no shell, so spaces and symbols are safe) and quotes each tee entry for ffmpeg's parser. Runs ffmpeg and turns its output into per-platform status (`Slave '<url>': error opening` / `Slave muxer #N failed` → that platform is `error`, with TLS failures called out). Measures bitrate from a copy piped to stdout. Restarts with backoff (1 s → 30 s) and scrubs keys from every log line. |
| `src/chat/twitch.js` | Anonymous IRC over WebSocket (`justinfan…`). Parses tags (display-name, color, emotes, badges), handles `/me`, PING/PONG, RECONNECT, and moderator deletes/timeouts/clears. |
| `src/chat/kick.js` | Looks up the chatroom id (`kick.com/api/v2/channels/<slug>`, unofficial, often Cloudflare-blocked) or uses the one you paste. Then subscribes on Kick's Pusher WebSocket to `chatrooms.<id>.v2`. Parses `[emote:id:name]` tokens. |
| `src/chat/youtube.js` | Official Data API v3: `videos.list` → `activeLiveChatId` (or the costly `search.list` for a channel), then polls `liveChat/messages`. Waits `max(pollingIntervalMillis, 6 s)` between polls and maps quota or chat-ended errors to friendly messages. |
| `src/chat/index.js` | Starts the three readers from the settings, keeps the last 150 messages per platform (so reloading a page isn't empty), and applies deletions. |
| `src/server.js` | Plain Node `http` server on 127.0.0.1. Serves the pages, an explicit allow-list of static files, and `/api/*`, and runs the `/ws` WebSocket that pushes chat and status. Security: Host allow-list (stops DNS rebinding), Origin check, (`Origin: null` refused for writes and the WebSocket), and a required `X-Deltastream: 1` header for writes (cross-site pages can't send it without a CORS preflight, which is never approved). The dashboard can't be framed. |
| `public/` | Plain HTML/CSS/JS, no framework. `index.html` + `dashboard.js` (dashboard), `chat.html` + `chat.js` (3 columns), `overlay.html` (single platform, transparent, CSS variables), `chat-render.js` (shared line rendering, DOM-only, no `innerHTML` with chat text). `app.css` holds all colors as CSS variables. |
| `scripts/e2e-relay.js` | Local end-to-end relay test (fake platforms, generated video). |
| `test/` | `node:test` unit tests plus fixtures (sample IRC lines, Pusher frames, YouTube API responses). |
| `docs/` | One-page project site for GitHub Pages. |

### Common chat event shape

Every reader emits the same shape, so the pages don't care which platform a message came from:

```js
{ type: 'message', platform: 'twitch'|'youtube'|'kick', id, user, userId, color,
  text, parts: [{type:'text',text} | {type:'emote',name,url}], action, badges, ts, superChat? }
{ type: 'delete', platform, id }          // one message removed by a moderator
{ type: 'delete_user', platform, userId } // user timed out / banned
{ type: 'clear', platform }               // chat cleared
```

### Key decisions

- **One ffmpeg with `tee` + `onfail=ignore`** instead of one ffmpeg per platform behind a local RTMP server. There are fewer moving parts and no extra server, and a failed platform doesn't stop the others. The downside: a platform that fails stays off until **Retry failed** restarts the relay, which briefly interrupts everyone. See the README design note.
- **Chat errors are contained.** Every socket handler is wrapped in try/catch, the chat manager ignores events from replaced readers, and the process-level error handler logs instead of shutting down. Bad data from a chat site can't stop the relay.
- **Chat connections live in Node, not in the browser.** The YouTube API key stays out of web pages, the Kick lookup avoids browser CORS limits, and the dock and overlay share one connection per platform.
- **Minimal dependencies:** `ws` (WebSockets) and `ffmpeg-static` (downloads an ffmpeg binary). Everything else is Node's standard library.
