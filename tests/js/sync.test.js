import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sync } from '../../web/static/js/shared/sync.js';

const memoryStorage = () => {
  const m = new Map();
  return { get: async (k) => structuredClone(m.get(k)), set: async (k, v) => void m.set(k, structuredClone(v)), m };
};

// A fake server applying tab.put / tab.close.
function fakeServer() {
  const srv = { rev: 0, tabs: {}, fail: 0, requests: [] };
  srv.client = {
    async request(method, path, body) {
      srv.requests.push(`${method} ${path}`);
      if (srv.fail) {
        srv.fail--;
        throw Object.assign(new Error('offline'), { status: 0 });
      }
      if (path === '/api/ops') {
        srv.rev++;
        for (const op of body.ops) {
          if (op.op === 'tab.put') srv.tabs[op.id] = { closed: 0, ...srv.tabs[op.id], id: op.id, url: op.url, rev: srv.rev };
          if (op.op === 'tab.close') srv.tabs[op.id] = { ...srv.tabs[op.id], closed: 1, rev: srv.rev };
        }
        return { rev: srv.rev };
      }
      const since = Number(path.split('=')[1]);
      return { rev: srv.rev, tabs: Object.values(srv.tabs).filter((t) => t.rev > since) };
    },
  };
  return srv;
}

test('enqueue applies locally, sends, pulls and persists', async () => {
  const srv = fakeServer();
  const storage = memoryStorage();
  const changes = [];
  const sync = await new Sync({ client: srv.client, storage, wsUrl: '', onChange: (_, c) => changes.push(c) }).load();
  await sync.enqueue({ op: 'tab.put', id: 'a', url: 'https://a.cz/' });
  assert.equal(sync.view().tabs.a.url, 'https://a.cz/', 'visible before the server answered');
  await sync.flushing;
  assert.equal(sync.outbox.length, 0);
  assert.equal(sync.state.rev, 1);
  assert.equal(sync.state.tabs.a.url, 'https://a.cz/');
  assert.deepEqual(storage.m.get('outbox'), []);
  assert.equal(storage.m.get('state').rev, 1);
  assert.equal(changes.length, 2); // local, then server
  assert.equal(changes[0], null);
  assert.ok(sync.status().online);

  const reloaded = await new Sync({ client: srv.client, storage, wsUrl: '' }).load();
  assert.equal(reloaded.state.tabs.a.url, 'https://a.cz/');
});

test('offline operations are kept and retried', async () => {
  const srv = fakeServer();
  srv.fail = 1;
  const storage = memoryStorage();
  const sync = await new Sync({ client: srv.client, storage, wsUrl: '' }).load();
  await sync.enqueue({ op: 'tab.put', id: 'a', url: 'https://a.cz/' });
  await sync.flushing;
  assert.equal(sync.outbox.length, 1);
  assert.equal(storage.m.get('outbox').length, 1);
  assert.equal(sync.status().online, false);
  assert.ok(sync.hasPending('a'));
  sync.retryDelay = 0;
  await sync.flush();
  assert.equal(sync.outbox.length, 0);
  assert.equal(sync.state.tabs.a.url, 'https://a.cz/');
  sync.stop();
});

test('unauthorized stops synchronization', async () => {
  let unauthorized = false;
  const client = { request: async () => { throw Object.assign(new Error('unauthorized'), { status: 401 }); } };
  const sync = await new Sync({ client, storage: memoryStorage(), wsUrl: '', onUnauthorized: () => { unauthorized = true; } }).load();
  await sync.flush();
  assert.ok(unauthorized);
  assert.ok(sync.stopped);
});

test('concurrent flushes share one run and pick up new operations', async () => {
  const srv = fakeServer();
  const sync = await new Sync({ client: srv.client, storage: memoryStorage(), wsUrl: '' }).load();
  const first = sync.enqueue({ op: 'tab.put', id: 'a', url: 'https://a.cz/' });
  const second = sync.enqueue({ op: 'tab.put', id: 'b', url: 'https://b.cz/' });
  await Promise.all([first, second]);
  await sync.flushing;
  assert.equal(sync.outbox.length, 0);
  assert.deepEqual(Object.keys(sync.state.tabs).sort(), ['a', 'b']);
});

test('a state stored by an older version gets the newer record kinds', async () => {
  const storage = memoryStorage();
  await storage.set('state', { rev: 3, tabs: { a: { id: 'a' } }, windows: {}, groups: {}, items: {} });
  const sync = await new Sync({ client: fakeServer().client, storage, wsUrl: '' }).load();
  assert.equal(sync.state.rev, 3);
  assert.deepEqual(sync.state.feeds, {});
  assert.deepEqual(sync.state.entries, {});
  assert.ok(sync.state.tabs.a);
});

test('a refused WebSocket keeps the app online while requests succeed', async (t) => {
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    constructor() { sockets.push(this); }
    close() { this.onclose?.(); }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });

  const srv = fakeServer();
  const statuses = [];
  const sync = await new Sync({ client: srv.client, storage: memoryStorage(), wsUrl: 'ws://x/api/ws', onStatus: (s) => statuses.push(s.online) }).load();
  await sync.flush();
  sync.connect();
  sockets[0].onclose(); // refused by a proxy
  assert.equal(sync.ws, null);
  await sync.flushing;
  assert.equal(sync.status().online, true, 'requests still work');
  assert.ok(!statuses.slice(1).includes(false), 'never reported offline');
  assert.equal(sync.wsDelay, 2000, 'WebSocket reconnects back off on their own');
  assert.equal(sync.retryDelay, 1000);

  srv.fail = 1; // the network is really gone
  sync.connect();
  sockets[1].onclose();
  await sync.flushing;
  assert.equal(sync.status().online, false);
  sync.stop();
});
