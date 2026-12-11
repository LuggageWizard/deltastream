// chat/index.js — runs the three chat readers and keeps recent history.
//
// The browser pages never talk to Twitch/Kick/YouTube directly. This file does,
// then forwards every message to the pages over a local WebSocket. That way your
// YouTube API key stays inside the app, and the chat page + OBS overlay share one
// connection per platform.

'use strict';

const { EventEmitter } = require('node:events');
const { TwitchChat } = require('./twitch');
const { KickChat } = require('./kick');
const { YouTubeChat } = require('./youtube');

const HISTORY = 150; // messages kept per platform, so reloading the page isn't empty

class ChatManager extends EventEmitter {
  constructor({ getConfig, factories = {} }) {
    super();
    this.getConfig = getConfig;
    this.factories = {
      twitch: (c) => new TwitchChat({ channel: c.chat.twitch.channel }),
      kick: (c) => new KickChat({ channel: c.chat.kick.channel, chatroomId: c.chat.kick.chatroomId }),
      youtube: (c) =>
        new YouTubeChat({ apiKey: c.chat.youtube.apiKey, videoId: c.chat.youtube.videoId, channelId: c.chat.youtube.channelId }),
      ...factories,
    };
    this.readers = {};
    this.history = { twitch: [], youtube: [], kick: [] };
    this.statuses = {
      twitch: { state: 'stopped', message: '' },
      youtube: { state: 'stopped', message: '' },
      kick: { state: 'stopped', message: '' },
    };
  }

  start() {
    const config = this.getConfig();
    for (const platform of Object.keys(this.history)) {
      let reader;
      try {
        reader = this.factories[platform](config);
      } catch (err) {
        this.statuses[platform] = { state: 'error', message: err.message };
        continue;
      }
      this.readers[platform] = reader;
      // Only listen while this reader is the current one: after a restart, late
      // messages from an old reader (e.g. a YouTube poll still in flight) are ignored.
      const current = () => this.readers[platform] === reader;
      reader.on('status', (s) => {
        if (!current()) return;
        this.statuses[platform] = s;
        this.emit('status', { platform, ...s });
      });
      reader.on('event', (ev) => {
        if (!current()) return;
        try {
          this.onEvent(ev);
        } catch (err) {
          console.error(`[chat:${platform}] skipped a message: ${err.message}`);
        }
      });
      // Errors here are reported as a status; they can never reach the relay.
      try {
        Promise.resolve(reader.start()).catch((err) => current() && this.emit('status', { platform, state: 'error', message: err.message }));
      } catch (err) {
        this.emit('status', { platform, state: 'error', message: err.message });
      }
    }
  }

  onEvent(ev) {
    const list = this.history[ev.platform];
    if (!list) return;
    if (ev.type === 'message') {
      list.push(ev);
      if (list.length > HISTORY) list.shift();
    } else if (ev.type === 'delete') {
      this.history[ev.platform] = list.filter((m) => m.id !== ev.id);
    } else if (ev.type === 'delete_user') {
      this.history[ev.platform] = list.filter((m) => m.userId !== ev.userId);
    } else if (ev.type === 'clear') {
      this.history[ev.platform] = [];
    }
    this.emit('event', ev);
  }

  stop() {
    const old = Object.values(this.readers);
    this.readers = {};
    for (const r of old) {
      try {
        r.stop();
      } catch {
        /* ignore */
      }
      r.removeAllListeners();
      r.on('error', () => {}); // swallow any late 'error' event from an old reader
    }
  }

  /** Stop and start again with the latest settings (after saving settings). */
  restart() {
    this.stop();
    this.start();
  }

  snapshot() {
    return { history: this.history, statuses: this.statuses };
  }
}

module.exports = { ChatManager };
