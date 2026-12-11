// chat/youtube.js — reads a YouTube live chat with the official YouTube Data API v3.
//
// You need a free API key from Google Cloud (README explains how). YouTube has no
// "push" for chat with a plain API key, so we *poll*: ask "anything new?" every few
// seconds, waiting at least as long as YouTube tells us (pollingIntervalMillis).
//
// QUOTA WARNING: a Google project gets 10,000 "units" per day by default.
//   - videos.list (find chat from a video id)     ≈ 1 unit
//   - search.list (find live video from channel)  ≈ 100 units  (expensive!)
//   - liveChatMessages.list (each poll)           ≈ 5 units (check Google's quota calculator)
// At one poll every ~6 s that is roughly 3 hours of chat per day. We enforce a
// minimum poll gap (default 6 s) so a busy chat can't burn the quota faster.

'use strict';

const { EventEmitter } = require('node:events');

const API = 'https://www.googleapis.com/youtube/v3';

/** Pull a video id out of whatever was pasted: an id, a watch URL, youtu.be, /live/ … */
function parseVideoId(input) {
  const s = String(input || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  const m = s.match(/(?:v=|youtu\.be\/|\/live\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

/** Convert one liveChatMessages item to Deltastream's common event shape, or null. */
function normalizeYouTube(item) {
  if (!item || !item.snippet) return null;
  const sn = item.snippet;
  const author = item.authorDetails || {};
  if (sn.type === 'messageDeletedEvent') {
    return { type: 'delete', platform: 'youtube', id: sn.messageDeletedDetails?.deletedMessageId };
  }
  if (sn.type === 'userBannedEvent') {
    const id = sn.userBannedDetails?.bannedUserDetails?.channelId;
    return { type: 'delete_user', platform: 'youtube', userId: id, user: sn.userBannedDetails?.bannedUserDetails?.displayName };
  }
  const text = sn.displayMessage ?? sn.textMessageDetails?.messageText ?? '';
  if (!text) return null; // e.g. chatEndedEvent, sponsor events with no text
  const ts = Date.parse(sn.publishedAt);
  const badges = [];
  if (author.isChatOwner) badges.push('owner');
  if (author.isChatModerator) badges.push('moderator');
  if (author.isChatSponsor) badges.push('member');
  if (author.isVerified) badges.push('verified');
  return {
    type: 'message',
    platform: 'youtube',
    id: item.id,
    user: author.displayName || 'unknown',
    userId: author.channelId || sn.authorChannelId || '',
    color: '',
    text,
    parts: [{ type: 'text', text }],
    action: false,
    badges,
    superChat: sn.superChatDetails ? sn.superChatDetails.amountDisplayString : undefined,
    ts: Number.isFinite(ts) ? ts : Date.now(),
  };
}

class ApiError extends Error {
  constructor(status, reason, message) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

class YouTubeChat extends EventEmitter {
  constructor({ apiKey, videoId, channelId, fetchImpl = fetch, minPollMs = 6000 }) {
    super();
    this.apiKey = String(apiKey || '').trim();
    this.videoId = parseVideoId(videoId);
    this.channelId = String(channelId || '').trim();
    this.fetchImpl = fetchImpl;
    this.minPollMs = minPollMs;
    this.stopped = false;
    this.searchAttempts = 0;
  }

  async api(path, params) {
    const qs = new URLSearchParams({ ...params, key: this.apiKey });
    let res;
    try {
      res = await this.fetchImpl(`${API}/${path}?${qs}`);
    } catch (err) {
      throw new ApiError(0, 'network', `Network error talking to YouTube (${err.message})`);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const reason = body?.error?.errors?.[0]?.reason || '';
      const msg = body?.error?.message || `HTTP ${res.status}`;
      throw new ApiError(res.status, reason, msg.replace(this.apiKey, '***'));
    }
    return body;
  }

  start() {
    if (!this.apiKey) {
      this.emit('status', {
        state: 'not_configured',
        message: 'YouTube chat is optional. Add a YouTube Data API key and your live video link in the dashboard to turn it on.',
      });
      return;
    }
    if (!this.videoId && !this.channelId) {
      this.emit('status', { state: 'not_configured', message: 'Add your live video link (or channel id) in the dashboard.' });
      return;
    }
    this.findChat();
  }

  schedule(fn, ms) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(fn, ms);
  }

  async findChat() {
    if (this.stopped) return;
    this.emit('status', { state: 'connecting', message: 'Looking for your live chat…' });
    try {
      let videoId = this.videoId;
      if (!videoId) {
        // Expensive (≈100 units). Only a few tries, a few minutes apart.
        this.searchAttempts += 1;
        const s = await this.api('search', { part: 'id', channelId: this.channelId, eventType: 'live', type: 'video', maxResults: '1' });
        videoId = s.items?.[0]?.id?.videoId;
        if (!videoId) {
          if (this.searchAttempts >= 10) {
            this.emit('status', { state: 'error', message: 'No live stream found on that channel. Press "Reconnect chats" after you go live.' });
            return;
          }
          this.emit('status', { state: 'waiting', message: 'Channel is not live yet; checking again in 3 minutes.' });
          return this.schedule(() => this.findChat(), 180000);
        }
      }
      if (this.stopped) return;
      const v = await this.api('videos', { part: 'liveStreamingDetails', id: videoId });
      if (this.stopped) return;
      const liveChatId = v.items?.[0]?.liveStreamingDetails?.activeLiveChatId;
      if (!liveChatId) {
        this.emit('status', { state: 'waiting', message: 'That video has no active live chat yet; checking again in 30 s.' });
        return this.schedule(() => this.findChat(), 30000);
      }
      this.liveChatId = liveChatId;
      this.pageToken = undefined;
      this.emit('status', { state: 'connected', message: `video ${videoId}` });
      this.poll();
    } catch (err) {
      this.handleError(err, () => this.findChat());
    }
  }

  async poll() {
    if (this.stopped) return;
    try {
      const params = { liveChatId: this.liveChatId, part: 'snippet,authorDetails', maxResults: '200' };
      if (this.pageToken) params.pageToken = this.pageToken;
      const body = await this.api('liveChat/messages', params);
      if (this.stopped) return; // settings changed while we were waiting: drop late results
      this.pageToken = body.nextPageToken;
      for (const item of Array.isArray(body.items) ? body.items : []) {
        let ev = null;
        try {
          ev = normalizeYouTube(item);
        } catch {
          /* skip one odd item rather than stopping chat */
        }
        if (ev) this.emit('event', ev);
      }
      const wait = Math.max(Number(body.pollingIntervalMillis) || 0, this.minPollMs);
      this.schedule(() => this.poll(), wait);
    } catch (err) {
      this.handleError(err, () => this.poll());
    }
  }

  handleError(err, retry) {
    if (this.stopped) return;
    const r = err.reason;
    if (r === 'quotaExceeded' || r === 'dailyLimitExceeded') {
      this.emit('status', { state: 'error', message: 'YouTube API daily quota used up. It resets at midnight Pacific time.' });
    } else if (r === 'liveChatEnded') {
      this.emit('status', { state: 'error', message: 'The live chat has ended. Press "Reconnect chats" for your next stream.' });
    } else if (r === 'liveChatDisabled' || r === 'liveChatNotFound') {
      this.emit('status', { state: 'error', message: `Live chat unavailable (${r}).` });
    } else if (err.status === 400 || err.status === 403) {
      this.emit('status', { state: 'error', message: `YouTube rejected the request: ${err.message}` });
    } else {
      this.emit('status', { state: 'reconnecting', message: `${err.message}; retrying in 15 s` });
      this.schedule(retry, 15000);
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}

module.exports = { YouTubeChat, normalizeYouTube, parseVideoId };
