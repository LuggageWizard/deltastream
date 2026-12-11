<p align="center"><img src="docs/icon.svg" width="96" alt="Deltastream icon"></p>

# Deltastream

**Stream once from OBS, go live on YouTube, Twitch and Kick at the same time, and read all three chats side by side.**
It's a free, open-source, Restream-style relay that runs on your own Windows PC.

Made by [LuggageWizard](https://github.com/LuggageWizard) · MIT License · Project page: <https://luggagewizard.github.io/deltastream/>

---

## Why I built this

I'm a new streamer: a pixel-art PNGtuber with no camera, playing games like Magic: The Gathering. I wanted to go live on YouTube, Twitch and Kick at the same time without paying for a cloud service.

I also wanted one place to read all three chats side by side, while showing **only Twitch chat on stream**, to respect Twitch's simulcasting rules.

And I wanted to understand how tools like Restream actually work under the hood: RTMP ingest, fanning one stream out with ffmpeg without re-encoding, and the platforms' rules. So I built my own, with automated tests, an end-to-end relay test and an independent security review.

**Honest status:** for my own streams I currently use established free tools, because they're battle-tested:

- [obs-multi-rtmp](https://github.com/sorayuki/obs-multi-rtmp), an OBS plugin, for multistreaming
- [Social Stream Ninja](https://github.com/steveseguin/social_stream) for combined chat

Deltastream is a learning and portfolio project. It **hasn't yet been tested on Windows against the live platforms**. If you want something proven today, use those two. If you want to see (or learn) how the pieces fit, read on.

— LuggageWizard

## Contents

1. [What it does](#what-it-does)
2. [The honest trade-off (read this first)](#the-honest-trade-off-read-this-first)
3. [Quick start on Windows, from zero](#quick-start-on-windows-from-zero)
4. [Point OBS at Deltastream](#point-obs-at-deltastream)
5. [Recommended OBS output settings](#recommended-obs-output-settings)
6. [Set up chat](#set-up-chat)
7. [Add the chat to OBS (dock + Twitch overlay)](#add-the-chat-to-obs-dock--twitch-overlay)
8. [Platform rules you should know](#platform-rules-you-should-know)
9. [Privacy and security](#privacy-and-security)
10. [Troubleshooting](#troubleshooting)
11. [Why one ffmpeg?](#why-one-ffmpeg-design-note)
12. [Known limitations](#known-limitations)
13. [For developers: running the tests](#for-developers-running-the-tests)

---

## What it does

When it's running, you get three pages in your browser and a relay in the background:

1. **Dashboard** at <http://localhost:3939>: paste your stream keys (shown masked), switch YouTube/Twitch/Kick on or off, press **Go Live**, and watch each platform's status, the bitrate and the uptime.
2. **3-column chat** at <http://localhost:3939/chat>: Twitch | YouTube | Kick side by side, private to you (works as an OBS dock).
3. **Twitch chat overlay** at <http://localhost:3939/overlay/twitch>: a transparent chat box for your stream.
4. **The relay:** OBS streams once to Deltastream, and Deltastream forwards that identical stream to every platform you switched on.

In more detail:

- **Relay:** OBS sends **one** stream to Deltastream on your PC (`rtmp://127.0.0.1:1935/live`). Deltastream forwards that same stream to YouTube, Twitch and Kick, each with an on/off switch. It **doesn't re-encode** (it copies the video packets as they are), so it uses almost no CPU and the quality is exactly what OBS sends.
- **Keeps going if one platform fails:** if Kick (say) refuses the connection, YouTube and Twitch keep streaming.
- **Auto-restart:** if the relay stops while you're "Live" (for example when you stop and restart streaming in OBS), it restarts itself and waits for OBS again.
- **Dashboard** at <http://localhost:3939>: save your stream keys (stored only on your PC, shown masked like `••••a1b2`), switch platforms on and off, Go Live / Stop, see each platform's status, the bitrate and the uptime.
- **3-column chat** at <http://localhost:3939/chat>: Twitch | YouTube | Kick side by side, newest at the bottom. It's for **you** to read (for example as a panel docked inside OBS), not for showing on stream.
- **Twitch chat overlay** at <http://localhost:3939/overlay/twitch>: a see-through chat box you can put on your stream as an OBS Browser source.

## The honest trade-off (read this first)

Cloud services like Restream take **one** upload from you and copy it to each platform on *their* servers.
**Deltastream runs on your own PC, so your PC uploads one full copy per platform.**
Streaming at 6,000 kbps to three platforms uploads about 3 × 6 = **18 Mbps** (plus a little for audio).

With an ~800 Mbps upload over ethernet that's no problem at all. On slow internet (say under 25 Mbps upload) it would be.

What you *do* get compared with streaming to each platform separately:

- **One OBS output.** You don't need plugins or several encoders. OBS encodes once.
- **No re-encoding.** Every platform gets the identical stream, with no extra CPU or GPU load and no quality loss.
- **One place** for keys, on/off switches and status.
- **One combined chat window**, free and private.

## Quick start on Windows, from zero

You'll do steps 1–2 once. After that, starting Deltastream is just a double-click.

### 1. Install Node.js (the engine Deltastream runs on)

**What is Node.js?** Deltastream is written in JavaScript, the language web pages use. Node.js is a free program that lets JavaScript run on your computer outside a browser. It also comes with **npm**, a tool that downloads the small extra pieces (called "packages") that Deltastream needs.

1. Go to <https://nodejs.org>.
2. Click the big **LTS** button ("Long-Term Support", the stable version). Deltastream needs version 20 or newer.
3. Run the downloaded `.msi` installer. Click **Next** through it and keep the default options (leave "Add to PATH" checked). You don't need the optional "Tools for Native Modules".
4. To check it worked, open a terminal (see the box below), type `node -v` and press Enter. You should see something like `v22.x.x`.

> **How to open a terminal:** a terminal is a window where you type commands instead of clicking.
> Press the **Windows key**, type **Terminal** and press Enter (on Windows 11 this opens Windows Terminal running PowerShell).
> Even handier: in File Explorer, open the Deltastream folder, **right-click on empty space** inside it and pick **Open in Terminal**. The terminal then starts *in that folder*.

### 2. Download Deltastream

1. On the GitHub page (<https://github.com/LuggageWizard/deltastream>), click the green **Code** button, then **Download ZIP**.
2. Find the ZIP in your Downloads folder. Right-click it, choose **Extract All…**, and pick a place you'll remember, for example `Documents\deltastream`. (Spaces in the folder path are fine.)

### 3. Start it

**The easy way:** double-click **`start.bat`** in the Deltastream folder.

- The first time, it runs `npm ci`, which downloads the packages, including a copy of **ffmpeg** (the video tool that does the actual relaying). This takes a minute.
- Then the app starts and your browser opens the dashboard.
- Windows may show a blue "Windows protected your PC" box for a downloaded `.bat` file. Click **More info → Run anyway**.
- **Keep the black window open while you stream.** Closing it (or pressing **Ctrl+C** in it) stops Deltastream and its ffmpeg cleanly.

**The terminal way** (does the same thing): open a terminal in the Deltastream folder and run

```
npm ci
npm start
```

`npm ci` is only needed the first time (and after updating Deltastream). It installs the exact package versions recorded in `package-lock.json`. After that, `npm start` is enough. (`npm install` also works.)

> **About the ffmpeg download:** the `ffmpeg-static` package downloads a ready-made ffmpeg program from its GitHub releases page over HTTPS during install. npm doesn't check that file against a known fingerprint (checksum). If you'd rather use an ffmpeg you downloaded and checked yourself, see "Use your own ffmpeg" in [Troubleshooting](#troubleshooting).

**Optional: a desktop icon.** Right-click `create-shortcut.ps1` and choose **Run with PowerShell**. It puts a "Deltastream" shortcut with the app icon on your Desktop. If PowerShell refuses to run scripts, you can skip this and just use `start.bat`.

### 4. Enter your stream keys in the dashboard

Open <http://localhost:3939> (start.bat opens it for you). For each platform you want:

| Platform | Where to find it | What to paste |
|---|---|---|
| **YouTube** | YouTube Studio → **Create → Go live** → Stream settings | **Stream key**. Leave the server as `rtmps://a.rtmps.youtube.com:443/live2` (encrypted). |
| **Twitch** | twitch.tv → **Creator Dashboard → Settings → Stream** → Primary Stream key → Copy | **Stream key**. Server: leave "Automatic, encrypted" (`rtmps://live.twitch.tv:443/app`), or click **Load list** and pick a server near you. |
| **Kick** | kick.com → **Dashboard → Settings → Stream URL & Key** | Paste **both** the **Stream URL** (starts with `rtmps://`) and the **Stream key**. Kick gives each account its own server, so there's no default. |

Tick **Stream to …** for each platform you want, then click **Save settings**.

> A stream key is like a password: anyone who has it can stream to your channel. Deltastream only saves keys in `data\config.json` inside its folder, never shows them in full again, and never sends them anywhere except the platform's own server. If you think a key leaked, reset it on the platform's site.

### 5. Go live

1. In the dashboard, click **Go Live**. The status changes to **waiting for OBS**.
2. In OBS, click **Start Streaming**.
3. Each platform's badge should go **connecting → live** within a few seconds.
4. To end: click **Stop Streaming** in OBS, then **Stop** in the dashboard.

## Point OBS at Deltastream

You do this once in OBS Studio:

1. **Settings → Stream**
2. **Service:** `Custom...`
3. **Server:** `rtmp://127.0.0.1:1935/live`
4. **Stream Key:** `obs` (any word works, as long as it matches the "OBS stream key" under Advanced in the dashboard)
5. Click **OK**.

`127.0.0.1` means "this computer". OBS sends to Deltastream on your own PC, and Deltastream sends on to the platforms.

## Recommended OBS output settings

**Settings → Output**, set **Output Mode: Advanced**, then the **Streaming** tab:

| Setting | Value | Why |
|---|---|---|
| Video Encoder | **NVIDIA NVENC H.264** | Uses your graphics card, not your CPU. Kick accepts **H.264 only**, and since every platform gets the same stream, H.264 it is (not HEVC/AV1). |
| Rate Control | **CBR** | Constant bitrate is what platforms expect. |
| Bitrate | **6000 Kbps** | A good 1080p60 / 1080p30 value that all three platforms accept. Kick's maximum is 8000 Kbps. Twitch generally recommends staying at or under 6000 for non-partners. |
| Keyframe Interval | **2 s** | All three platforms want 2 seconds. |
| Preset | P5 or P6 (Quality / Slower) | Better picture at the same bitrate. |
| Profile | high | |

Audio (**Settings → Audio** / Output → Audio): AAC, 160 kbps, 48 kHz.

Video (**Settings → Video**): Output resolution 1920×1080 (or 1280×720 at lower bitrates), 30 or 60 FPS.

**Twitch rule:** Twitch requires your Twitch stream to be **at least as good** as what you send elsewhere. Deltastream sends the **identical** stream to every platform, so this is automatically met.

## Set up chat

Chat settings are in the dashboard's **Chat settings** card. Click **Save settings** after changing them. The chat page is <http://localhost:3939/chat>. Each column shows its own status ("connected", "not configured", and so on).

### Twitch (easy, no login)

Type your Twitch channel name (for example `luggagewizard`). Deltastream reads chat anonymously and read-only, the same way Twitch's own "view as guest" works. It can't post.

### Kick (unofficial, may break)

Type your Kick channel name. Deltastream looks up the channel's chat room and connects to it the same way kick.com's own website does.

> **Heads-up:** Kick has **no official public chat API** for this. Deltastream uses the same behind-the-scenes connection kick.com's website uses (a "Pusher" WebSocket and the `kick.com/api/v2/channels/…` address). Kick can change these at any time, and then Kick chat will stop working until Deltastream is updated.

**Finding your Kick chatroom id** (only if the column says the lookup was refused). Kick's site often blocks automated requests with Cloudflare bot protection. Your normal browser usually gets through:

1. In your browser, open `https://kick.com/api/v2/channels/YOURNAME` (put your channel name in place of YOURNAME).
2. You'll see a page of text (JSON, a simple data format). Press **Ctrl+F** and search for `"chatroom"`.
3. Just after it you'll see `"id":` followed by a number, for example `"chatroom":{"id":1234567,...`. Copy that number.
4. Paste it into **Kick chatroom id** in the dashboard and Save.

### YouTube (optional, needs a free API key)

YouTube chat uses Google's **official** YouTube Data API, which needs an API key. An API key is a code that identifies your app to Google.

1. Go to <https://console.cloud.google.com/> and sign in with your Google account.
2. At the top, click the project picker → **New Project** → name it `deltastream` → **Create**. Make sure it's selected.
3. Open **APIs & Services → Library**, search **YouTube Data API v3**, and click **Enable**.
4. Open **APIs & Services → Credentials → Create credentials → API key**. Copy the key.
5. Recommended: click the key → **API restrictions → Restrict key → YouTube Data API v3** → Save.
6. In the Deltastream dashboard, paste the key into **YouTube Data API key**.
7. After you start a YouTube live stream, paste its **link** (for example `https://youtube.com/live/abc123xyz00`) into **YouTube live video link or id**, then Save. (You can copy the link from YouTube Studio's live control room → Share.)

**Daily quota:** Google gives each project a free budget of **10,000 "units" per day**. Each chat check costs units (about 5 per check at the time of writing, see Google's quota calculator), and Deltastream checks at most every 6 seconds. That's roughly **3 hours of YouTube chat per day**. If the column says "quota used up", it resets at midnight Pacific time.

The **channel id** box finds your current live stream automatically, but each search costs **100 units**. Deltastream only searches every 3 minutes, at most 10 times. Pasting the video link is much cheaper.

If you leave the API key empty, the YouTube column just shows a friendly "not configured" note.

## Add the chat to OBS (dock + Twitch overlay)

### Private 3-column chat as an OBS dock (only you see it)

1. In OBS: **Docks → Custom Browser Docks…**
2. **Dock Name:** `Chat`, **URL:** `http://localhost:3939/chat` → **Apply**.
3. A new panel appears. Drag it wherever you like. If it's narrow, the columns stack.

Scrolling: the chat follows new messages. If you scroll up to read, it stops moving and shows **"New messages ↓"**. Click that to jump back down.

### Twitch chat on your stream (Browser source)

1. In your scene: **Sources → + → Browser**, name it `Twitch chat`.
2. **URL:** `http://localhost:3939/overlay/twitch`
3. Width `500`, Height `600` (adjust to taste). Leave "Custom CSS" as is for now. The page background is already transparent.
4. OK, then position it.

Optional settings go on the end of the URL:

- `?fade=30` hides each message 30 seconds after it arrives
- `?max=15` shows at most 15 messages
- `?time=1` shows timestamps
- They combine: `http://localhost:3939/overlay/twitch?fade=30&max=15`

**Restyling:** put this in the Browser source's **Custom CSS** box and change the values:

```css
:root {
  --font: 'Segoe UI', sans-serif;
  --font-size: 24px;
  --text: #ffffff;
  --line-bg: rgba(0, 0, 0, .45);   /* dark box behind each line */
}
```

Messages deleted by Twitch moderators also disappear from the overlay.

## Platform rules you should know

This is a summary, not legal advice. The platforms' current rules always win.

- **Twitch simulcasting** is allowed (Twitch updated its rules in 2023), with conditions:
  - Your Twitch stream must be of **equal or better quality** than elsewhere. Deltastream sends the identical stream, so you're covered.
  - **No on-stream links, mentions or calls to action pointing viewers to the other platforms** while live on Twitch.
  - **Don't show a merged/combined chat** from other platforms on your Twitch stream. That's why the on-stream overlay is Twitch-only, and the 3-column chat is a private dock.
  - Twitch-specific features (raids, extensions, and so on) stay on Twitch.
- **Kick:** H.264 video only, max 8000 kbps bitrate.
- **YouTube:** keep the bitrate in YouTube's recommended range (6000 kbps for 1080p is fine). YouTube may take 10–20 seconds to show you "live".
- **Partner/affiliate contracts:** if you sign an exclusivity contract with any platform later, it may forbid simulcasting. Check it.

## Privacy and security

- Deltastream's web server listens **only on 127.0.0.1** (this computer). Other devices on your network can't open it.
- It checks the `Host` and `Origin` of every request and needs a special header for any change. This stops random websites in your browser from controlling it or reading anything.
- **Encrypted ingest by default:** YouTube and Twitch default to `rtmps://` (RTMP inside TLS, the same encryption as `https://`), and Kick is always rtmps. Your stream key isn't sent across the internet in plain text.
- **Certificate checks:** for `rtmps://` destinations, Deltastream tells ffmpeg to verify the server's certificate (`tls_verify=1`) against the trusted-authority list that ships with Node.js (written to `data\ca-bundle.pem` at startup). This makes sure you're really talking to YouTube/Twitch/Kick. If your ffmpeg build can't verify certificates and rtmps destinations fail with "TLS certificate check failed", you can untick **Advanced → Check platform TLS certificates**. The dashboard then shows a red warning. Your stream stays encrypted, but a fake server on a hostile network (like a malicious public Wi-Fi) could capture your key. Turn it back on when you can.
- **Which ffmpeg runs can't be changed from the web page**, only with the `DELTASTREAM_FFMPEG` environment variable. That variable must be a full local path to a file named `ffmpeg.exe`/`ffmpeg`, and network paths (`\\server\...`) are refused.
- Chat errors (odd data from a chat site) are caught and logged. They can't stop the relay or the app.
- Keys are stored in `data\config.json` in the Deltastream folder. That folder is excluded from Git (`.gitignore`), so keys won't be uploaded if you publish your copy. On Linux/macOS the file is readable only by your user.
- Keys are **masked** in the dashboard and **removed from all log output** (ffmpeg likes to print full URLs, so Deltastream scrubs them).
- Keys are only sent to the platform server you configured. Chat readers never use your stream keys.
- To move the settings file somewhere else, set the environment variable `DELTASTREAM_DATA_DIR` to a folder path before starting.

## Troubleshooting

| Problem | What to try |
|---|---|
| `start.bat` says Node.js isn't installed | Install Node.js LTS (step 1), then **close and reopen** any terminal or try start.bat again. Restart Windows if it still isn't found. |
| `npm ci` / `npm install` fails | Check your internet connection. Some antivirus tools block the ffmpeg download. Try again, or use your own ffmpeg (next row). |
| Dashboard says "ffmpeg NOT working" / **Use your own ffmpeg** | Run `npm ci` again. Or download ffmpeg yourself (for example from <https://www.gyan.dev/ffmpeg/builds/>, "release essentials", which publishes SHA-256 checksums you can compare), extract it, then start Deltastream from a terminal with the path set: in PowerShell, `$env:DELTASTREAM_FFMPEG="C:\ffmpeg\bin\ffmpeg.exe"; npm start`. The path must be a full local path to `ffmpeg.exe`. Spaces are fine, network paths aren't. |
| "no rtmps support" | Your ffmpeg can't do encrypted RTMP, which Kick (and the default YouTube/Twitch servers) need. Use an ffmpeg build that has it (the gyan.dev builds do), as in the row above. |
| A platform fails with "TLS certificate check failed" | First check the server URL is right (a typo'd host also fails this check). If every rtmps platform fails this way, your ffmpeg build may not support certificate checks. Untick **Advanced → Check platform TLS certificates** (read the warning), or use a different ffmpeg build. |
| OBS says "Failed to connect to server" | Click **Go Live** in the dashboard *before* Start Streaming in OBS. Check the OBS server is exactly `rtmp://127.0.0.1:1935/live`. |
| "Port 3939/1935 is already in use" | Deltastream is probably already running in another window. Close it. Or another app uses that port: change **OBS ingest port** in Advanced (and in OBS). |
| One platform shows **error** | Read the message under it. A wrong key usually shows as an I/O error or connection refused. Fix the key, Save, then press **Retry failed**. (Retry restarts the relay. OBS reconnects automatically after a few seconds if **Settings → Advanced → Automatically Reconnect** is on, which it is by default.) |
| Kick is **error** right away | Check that you pasted the **Stream URL** from Kick (starts with `rtmps://`), not the kick.com page address, and the matching key. |
| Twitch is live but YouTube shows nothing | YouTube can lag 10–20 s. In YouTube Studio, check the stream is set to start automatically ("Auto-start"). |
| Changed settings while live | Relay settings apply on the next Go Live or after **Retry failed**. Chat settings apply immediately on Save. |
| Chat column says "not configured" | Fill in that platform's chat settings and Save. |
| Kick chat: "refused the lookup … Cloudflare" | Paste your chatroom id manually (see [Finding your Kick chatroom id](#kick-unofficial-may-break)). |
| YouTube chat: "quota used up" | Wait until midnight Pacific time. To use less quota, paste the video link instead of the channel id. |
| Windows Firewall pops up | Deltastream only uses this computer (127.0.0.1). You can click **Cancel**/deny for public networks and it still works. |
| Uptime/bitrate stay at 0 while "waiting for OBS" | Normal. They start counting once OBS is actually streaming to Deltastream. |
| See what's happening | Open **Advanced → Relay log** in the dashboard (keys hidden), or watch the black start.bat window. |

## Why one ffmpeg? (design note)

Deltastream runs **one** ffmpeg process that listens for OBS and uses ffmpeg's `tee` output to write the same packets to every platform:

```
ffmpeg -listen 1 -i rtmp://127.0.0.1:1935/live/obs -c copy -map 0 -f tee \
  "[f=flv:onfail=ignore:tls_verify=1:ca_file=…]rtmps://…youtube…/KEY|[…]rtmps://…twitch…/KEY|[…]rtmps://…kick…/KEY"
```

`onfail=ignore` means a platform that fails is dropped while the others continue.

**Why this way:** no extra software (no separate RTMP server), one process to start and kill, packets read once from OBS, and nothing can drift out of sync. That matters most for a beginner-friendly app.

**The cost:** a platform that drops mid-stream stays off until the relay restarts ("Retry failed"), and that restart briefly interrupts the other platforms too (OBS reconnects automatically within a few seconds).
The alternative, one ffmpeg per platform reading from a local RTMP server, could reconnect platforms individually, but it needs a bundled RTMP server and more moving parts. For now, simplicity wins. See [ARCHITECTURE.md](ARCHITECTURE.md).

## Known limitations

- **Kick chat is unofficial.** It uses kick.com's own behind-the-scenes connection, which can change without notice. The chatroom lookup is often blocked by Cloudflare (you can paste the id instead).
- **YouTube chat needs an API key** and has a daily quota, roughly 3 hours of chat per day.
- **A platform that drops mid-stream stays off until you press "Retry failed"**, and retrying briefly interrupts all platforms (OBS reconnects automatically in a few seconds).
- **Per-platform status is a best guess** from ffmpeg's messages. "live" means "connected and data is flowing", not "the platform confirmed you're live".
- **It doesn't save upload bandwidth** the way cloud Restream does (see [the trade-off](#the-honest-trade-off-read-this-first)).
- **Not yet tested on Windows against the real platforms.** It's tested on Linux with local fake platforms (see below).

## For developers: running the tests

```
npm test            # unit tests (config, masking, ffmpeg arguments, chat parsing, local API security)
npm run test:e2e    # end-to-end relay test, all on this machine (needs no accounts or keys)
```

The end-to-end test starts three fake "platforms" (local ffmpeg RTMP servers, one reached over rtmps through a local TLS proxy), pushes a generated test video through Deltastream, checks all three receive it, kills one, and checks the others keep receiving. It also checks certificate verification both ways: the rtmps server is accepted when its certificate is trusted, and refused when it isn't. No real Twitch/YouTube/Kick servers are contacted by any test.

Code layout: see [ARCHITECTURE.md](ARCHITECTURE.md).

## License

MIT © [LuggageWizard](https://github.com/LuggageWizard). See [LICENSE](LICENSE).
ffmpeg (downloaded by the `ffmpeg-static` package) is a separate project under its own license (GPL for the bundled builds).
Deltastream isn't affiliated with YouTube, Twitch, Kick, Restream or OBS.
