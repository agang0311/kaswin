/** Offline transport behavior only. FakeSocket never opens a real network connection. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {connectNetwork} from '../../scripts/round/network.mjs';
import {TN10} from '../../scripts/chain/tn10.mjs';

const PRIMARY = 'ws://primary.invalid/';
const BACKUP = 'ws://backup.invalid/';
const info = {networkId: TN10.networkId, isSynced: true, hasUtxoIndex: true, serverVersion: 'fake', virtualDaaScore: '42'};

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return {promise, resolve};
}

function transport(onRequest = () => {}) {
  const sockets = [], requests = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(text) {
      const request = JSON.parse(text);
      requests.push({url: this.url, socket: this, ...request});
      const reply = params => queueMicrotask(() => {
        if (this.readyState === 1) this.onmessage?.({data: JSON.stringify({id: request.id, params})});
      });
      if (onRequest(this, request, reply) === true) return;
      if (request.method === 'getServerInfo') reply(info);
      else if (request.method === 'getBlockDagInfo') reply({network: TN10.networkId});
      else reply({source: this.url, method: request.method});
    }
    disconnect(event = 'close') {
      this.readyState = 3;
      this[`on${event}`]?.({});
    }
    close() { this.readyState = 3; }
  }
  return {FakeSocket, sockets, requests};
}

const connect = (fixture, urls = [PRIMARY]) => connectNetwork(urls, {net: TN10, WebSocketImpl: fixture.FakeSocket, timeoutMs: 2000});
const calls = (fixture, method) => fixture.requests.filter(r => r.method === method);
const disconnected = e => e?.code === 'NODE_DISCONNECTED' && e?.safeCode === 'NODE_DISCONNECTED';

test('read reconnects and retries after an in-flight WebSocket onclose', async t => {
  let dropped = false;
  const f = transport((ws, req) => {
    if (req.method === 'getSink' && !dropped) {
      dropped = true;
      queueMicrotask(() => ws.disconnect());
      return true;
    }
  });
  const rpc = await connect(f);
  t.after(() => rpc.close());
  assert.deepEqual(await rpc.call('getSink', {marker: 'read'}), {source: PRIMARY, method: 'getSink'});
  assert.equal(f.sockets.length, 2);
  assert.deepEqual(calls(f, 'getSink').map(r => [r.url, r.params.marker]), [[PRIMARY, 'read'], [PRIMARY, 'read']]);
});

test('concurrent reads share one failover after repeated disconnects', async t => {
  const backupProbeStarted = deferred(), releaseBackupProbe = deferred();
  const pendingBySocket = new Map();
  const f = transport((ws, req, reply) => {
    if (ws.url === BACKUP && req.method === 'getServerInfo' && !backupProbeStarted.started) {
      backupProbeStarted.started = true;
      backupProbeStarted.resolve();
      releaseBackupProbe.promise.then(() => reply(info));
      return true;
    }
    if (ws.url === PRIMARY && req.method === 'getSink') {
      const n = (pendingBySocket.get(ws) ?? 0) + 1;
      pendingBySocket.set(ws, n);
      if (n === 2) queueMicrotask(() => ws.disconnect());
      return true;
    }
  });
  const rpc = await connect(f, [PRIMARY, BACKUP]);
  t.after(() => { releaseBackupProbe.resolve(); rpc.close(); });
  const events = [];
  rpc.on('failover', event => events.push(event));
  rpc.supportsCovenantRpc = true;
  rpc.supportsTxByAccepting = true;
  const reads = Promise.all([rpc.call('getSink', {id: 'a'}), rpc.call('getSink', {id: 'b'})]);
  await backupProbeStarted.promise;
  // Let both failed calls reach the shared failover while the probe is blocked.
  await new Promise(resolve => setImmediate(resolve));
  releaseBackupProbe.resolve();
  assert.deepEqual(await reads, [
    {source: BACKUP, method: 'getSink'}, {source: BACKUP, method: 'getSink'},
  ]);
  assert.deepEqual(events, [{url: BACKUP, from: PRIMARY}]);
  assert.equal(rpc.url, BACKUP);
  assert.equal(rpc.supportsCovenantRpc, undefined);
  assert.equal(rpc.supportsTxByAccepting, undefined);
  assert.equal(calls(f, 'getServerInfo').filter(r => r.url === BACKUP).length, 1);
  assert.equal(f.sockets.filter(ws => ws.url === BACKUP).length, 2); // probe, then active connection
  for (const id of ['a', 'b']) {
    assert.deepEqual(calls(f, 'getSink').filter(r => r.params.id === id).map(r => r.url), [PRIMARY, PRIMARY, BACKUP]);
  }
});

test('submitTransaction is sent once and never retried or failed over on disconnect', async t => {
  const f = transport((ws, req) => {
    if (req.method === 'submitTransaction') {
      queueMicrotask(() => ws.disconnect());
      return true;
    }
  });
  const rpc = await connect(f, [PRIMARY, BACKUP]);
  t.after(() => rpc.close());
  const events = [];
  rpc.on('failover', event => events.push(event));
  await assert.rejects(rpc.call('submitTransaction', {transaction: {fixture: 'unsigned'}, allowOrphan: false}), disconnected);
  assert.equal(calls(f, 'submitTransaction').length, 1);
  assert.equal(calls(f, 'submitTransaction')[0].url, PRIMARY);
  assert.equal(f.sockets.length, 1);
  assert.equal(rpc.url, PRIMARY);
  assert.deepEqual(events, []);
});

for (const event of ['close', 'error']) {
  test(`in-flight raw RPC gets NODE_DISCONNECTED safeCode on WebSocket ${event}`, async t => {
    const f = transport((ws, req) => {
      if (req.method === 'getSink') {
        queueMicrotask(() => ws.disconnect(event));
        return true;
      }
    });
    const rpc = await connect(f);
    t.after(() => rpc.close());
    await assert.rejects(rpc.rawCall('getSink'), disconnected);
    assert.equal(rpc.pending.size, 0);
  });
}

test('explicit close preserves its safeCode; default close supplies only NODE_CLOSED message', async t => {
  const f = transport((ws, req) => req.method === 'getSink');
  const rpc = await connect(f);
  t.after(() => rpc.close());
  const reason = Object.assign(new Error('shutdown'), {safeCode: 'CUSTOM_CLOSE'});
  let sent = deferred();
  const originalSend = rpc.ws.send.bind(rpc.ws);
  rpc.ws.send = text => { originalSend(text); sent.resolve(); };
  const first = rpc.rawCall('getSink');
  await sent.promise;
  rpc.close(reason);
  await assert.rejects(first, e => e === reason && e.safeCode === 'CUSTOM_CLOSE');

  await rpc.connect();
  sent = deferred();
  const secondSend = rpc.ws.send.bind(rpc.ws);
  rpc.ws.send = text => { secondSend(text); sent.resolve(); };
  const second = rpc.rawCall('getSink');
  await sent.promise;
  rpc.close();
  await assert.rejects(second, e => e.message === 'NODE_CLOSED' && e.safeCode === undefined);
});
