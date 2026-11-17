// Synchronization engine shared by the web app and the extension (copy in extension/shared).
//
// Keeps the server state and an outbox of pending operations in a storage ({get(key), set(key, value)}),
// sends the outbox, pulls changes and listens for new revisions on a WebSocket.

import { applyChanges, applyOps, emptyState } from './model.js';

const BATCH = 500;
const PING = 20_000; // keeps the WebSocket (and an extension service worker) alive

export class Sync {
  // client: {request(method, path, body)}; wsUrl: WebSocket URL; wsToken: sent as the first message (extension) or null (cookie).
  // onChange(sync, changes) is called after server changes were merged (changes = null for local operations).
  // onStatus(status) receives {online, pending, error}.
  constructor({ client, storage, wsUrl, wsToken = null, onChange = () => {}, onStatus = () => {}, onUnauthorized = () => {} }) {
    Object.assign(this, { client, storage, wsUrl, wsToken, onChange, onStatus, onUnauthorized });
    this.state = emptyState();
    this.outbox = [];
    this.sent = []; // sent, but not pulled back yet: still applied to the view
    this.online = false;
    this.error = '';
    this.flushing = null;
    this.pulling = null;
    this.retryDelay = 1000; // of failed requests
    this.wsDelay = 1000; // of WebSocket reconnects
    this.ws = null;
    this.stopped = false;
  }

  async load() {
    this.state = { ...emptyState(), ...(await this.storage.get('state')) }; // older states lack newer record kinds
    this.outbox = (await this.storage.get('outbox')) || [];
    return this;
  }

  // The state with pending operations applied.
  view() {
    const pending = this.pending();
    return pending.length ? applyOps(this.state, pending) : this.state;
  }

  pending() {
    return this.sent.length ? [...this.sent, ...this.outbox] : this.outbox;
  }

  hasPending(id) {
    return this.pending().some((op) => op.id === id || op.ids?.includes(id));
  }

  status() {
    return { online: this.online, pending: this.outbox.length, error: this.error };
  }

  // Queues operations (applied locally at once) and sends them.
  async enqueue(...ops) {
    if (!ops.length) return;
    this.outbox.push(...ops);
    await this.storage.set('outbox', this.outbox);
    this.onChange(this, null);
    this.onStatus(this.status());
    this.flush();
  }

  // Sends the outbox, then pulls. Concurrent calls share one run; a failure is retried with backoff.
  flush() {
    if (this.flushing) {
      this.flushAgain = true;
      return this.flushing;
    }
    this.flushing = (async () => {
      try {
        do {
          this.flushAgain = false;
          while (this.outbox.length) {
            const batch = this.outbox.slice(0, BATCH);
            await this.client.request('POST', '/api/ops', { ops: batch });
            this.sent.push(...batch);
            this.outbox = this.outbox.slice(batch.length);
            await this.storage.set('outbox', this.outbox);
          }
          await this.pull();
          this.sent = [];
        } while (this.flushAgain);
        this.retryDelay = 1000;
        this.setOnline(true, '');
      } catch (e) {
        this.failed(e);
      } finally {
        this.flushing = null;
        this.onStatus(this.status());
      }
    })();
    return this.flushing;
  }

  failed(e) {
    if (e.status === 401) {
      this.stop();
      this.onUnauthorized();
      return;
    }
    this.setOnline(false, e.message);
    clearTimeout(this.retryTimer);
    if (!this.stopped) this.retryTimer = setTimeout(() => this.flush(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 60_000);
  }

  setOnline(online, error) {
    this.online = online;
    this.error = error;
    this.onStatus(this.status());
  }

  // Pulls the changes since the known revision (concurrent calls share one request).
  pull() {
    if (!this.pulling) {
      this.pulling = (async () => {
        try {
          const changes = await this.client.request('GET', `/api/changes?since=${this.state.rev}`);
          const nothing = !changes.reset && changes.rev === this.state.rev;
          if (nothing) return;
          this.state = applyChanges(this.state, changes);
          await this.storage.set('state', this.state);
          this.onChange(this, changes);
        } finally {
          this.pulling = null;
        }
      })();
    }
    return this.pulling;
  }

  // Connects the WebSocket; reconnects with backoff until stop().
  connect() {
    if (this.stopped || this.ws) return;
    const ws = this.ws = new WebSocket(this.wsUrl);
    let ping;
    ws.onopen = () => {
      if (this.wsToken) ws.send(JSON.stringify({ token: this.wsToken }));
      ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), PING);
    };
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.error === 'unauthorized') {
        this.stop();
        this.onUnauthorized();
      } else if (msg.rev !== this.state.rev || this.outbox.length) {
        this.wsDelay = 1000;
        this.flush();
      } else {
        this.wsDelay = this.retryDelay = 1000;
        this.setOnline(true, '');
      }
    };
    // A lost WebSocket only means no notifications (e.g. a proxy refusing it): whether the server is
    // reachable is decided by the requests, so a flush follows instead of going offline.
    ws.onclose = () => {
      clearInterval(ping);
      this.ws = null;
      if (this.stopped) return;
      this.flush();
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), this.wsDelay);
      this.wsDelay = Math.min(this.wsDelay * 2, 60_000);
    };
  }

  // Reconnects at once (e.g. the network came back or the app became visible).
  reconnect() {
    this.retryDelay = this.wsDelay = 1000;
    if (!this.ws) {
      clearTimeout(this.reconnectTimer);
      this.connect();
    }
    this.flush();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }
}

// API client. base: server URL ('' = same origin); token: bearer token, or null to use the cookie.
export function createClient(base, token = null) {
  return {
    async request(method, path, body, { raw = false } = {}) {
      const headers = { 'X-Capsa': '1' };
      if (token) headers.Authorization = `Bearer ${token}`;
      let payload;
      if (body instanceof Blob) {
        payload = body;
      } else if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      let res;
      try {
        res = await fetch(base + path, { method, headers, body: payload, credentials: token ? 'omit' : 'same-origin', cache: 'no-store' });
      } catch {
        throw Object.assign(new Error('offline'), { status: 0 });
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw Object.assign(new Error(data.error || res.statusText || `HTTP ${res.status}`), { status: res.status });
      }
      return raw ? res : res.json();
    },
  };
}
