'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { StratumPoolConnection } = require('../src/lib/stratum-client');

test('emits notify with prevhash on a well-formed mining.notify line', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  let captured = null;
  conn.on('notify', (payload) => { captured = payload; });

  const notify = {
    id: null,
    method: 'mining.notify',
    params: ['job1', 'deadbeef'.repeat(8), '', '', [], '20000000', '1d00ffff', '5f5e100', true],
  };
  conn._handleChunk(Buffer.from(`${JSON.stringify(notify)}\n`), process.hrtime.bigint());

  assert.ok(captured);
  assert.equal(captured.prevhash, 'deadbeef'.repeat(8));
  assert.equal(captured.cleanJobs, true);
});

// Both clocks travel with the job: hrtime for the gaps between pools, the wall
// clock for when it happened, taken at the same instant the chunk arrived.
test('a notify carries the wall-clock time of its arrival', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  let captured = null;
  conn.on('notify', (payload) => { captured = payload; });
  const notify = { method: 'mining.notify', params: ['j', 'ab'.repeat(32), '', '', [], '', '', '', false] };
  conn._handleChunk(Buffer.from(`${JSON.stringify(notify)}\n`), process.hrtime.bigint(), 1789900000123);
  assert.equal(captured.receivedAtMs, 1789900000123);
});

// Which job is the pool's opening state dump and which one is an announcement
// is something only this end can tell, from the connection it arrived on - so
// the client says, and stratum-race.js decides what to do about it.
test('a notify says whether it is the first of its connection', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  const seen = [];
  conn.on('notify', (payload) => seen.push(payload.firstAfterConnect));

  const line = (hash) => `${JSON.stringify({ method: 'mining.notify', params: ['j', hash, '', '', [], '', '', '', true] })}\n`;
  conn._handleChunk(Buffer.from(line('ab'.repeat(32))), process.hrtime.bigint());
  conn._handleChunk(Buffer.from(line('cd'.repeat(32))), process.hrtime.bigint());

  assert.deepEqual(seen, [true, false]);

  // A reconnect starts the count over - 'connect' resets it - because the pool
  // dumps its current job to the new session exactly as it did to the first.
  conn.notifyCount = 0;
  conn._handleChunk(Buffer.from(line('ef'.repeat(32))), process.hrtime.bigint());
  assert.deepEqual(seen, [true, false, true]);
});

test('ignores malformed JSON lines without throwing', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  assert.doesNotThrow(() => conn._handleChunk(Buffer.from('{not json\n'), process.hrtime.bigint()));
});

test('a line that is valid JSON but no object is ignored, not a crash', () => {
  // "null" parses fine; reading .method off it used to throw inside the socket handler.
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  for (const line of ['null', '5', '"x"', 'true']) {
    assert.doesNotThrow(() => conn._handleChunk(Buffer.from(`${line}\n`), process.hrtime.bigint()));
  }
});

test('buffers a message split across two chunks', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  let captured = null;
  conn.on('notify', (payload) => { captured = payload; });

  const hash = 'a'.repeat(64);
  const notify = { method: 'mining.notify', params: ['j', hash, '', '', [], '', '', '', false] };
  const line = `${JSON.stringify(notify)}\n`;
  const mid = Math.floor(line.length / 2);

  conn._handleChunk(Buffer.from(line.slice(0, mid)), process.hrtime.bigint());
  assert.equal(captured, null, 'should not fire until the line is complete');
  conn._handleChunk(Buffer.from(line.slice(mid)), process.hrtime.bigint());

  assert.ok(captured);
  assert.equal(captured.prevhash, hash);
});

test('ignores non-notify methods', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  let fired = false;
  conn.on('notify', () => { fired = true; });
  conn._handleChunk(Buffer.from(`${JSON.stringify({ id: 1, result: true, error: null })}\n`), process.hrtime.bigint());
  assert.equal(fired, false);
});

test('emits authorizeResult for the mining.authorize response (id 2)', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  let captured = null;
  conn.on('authorizeResult', (payload) => { captured = payload; });

  conn._handleChunk(Buffer.from(`${JSON.stringify({ id: 2, result: true, error: null })}\n`), process.hrtime.bigint());
  assert.deepEqual(captured, { ok: true, error: null, rejections: 0, retryInMs: null });

  conn._handleChunk(Buffer.from(`${JSON.stringify({ id: 2, result: false, error: [24, 'unauthorized-worker', null] })}\n`), process.hrtime.bigint());
  assert.equal(captured.ok, false);
  assert.ok(captured.error);
  assert.equal(captured.rejections, 1);
  assert.ok(captured.retryInMs > 0);
});

test('a mining.notify whose prevhash is not a block hash is refused', () => {
  // The prevhash is an identity everything downstream trusts: it keys the open
  // race, the stratum_race row and the stale-job check. A pool is somebody
  // else's server, so the shape is checked here rather than assumed.
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  let fired = 0;
  let refused = 0;
  conn.on('notify', () => { fired += 1; });
  conn.on('protocolError', () => { refused += 1; });

  const send = (prevhash) => conn._handleChunk(
    Buffer.from(`${JSON.stringify({ method: 'mining.notify', params: ['j', prevhash, '', '', [], '', '', '', false] })}\n`),
    process.hrtime.bigint(),
  );

  send('not-a-hash');
  send('a'.repeat(63));
  send('a'.repeat(65));
  send('g'.repeat(64));
  send(null);
  send(12345);
  assert.equal(fired, 0, 'none of these open a race');
  assert.equal(refused, 6, 'and each one is reported rather than silently dropped');

  send('b'.repeat(64));
  assert.equal(fired, 1, 'a real one still gets through');
});

test('a pool that never sends a newline does not grow the buffer without limit', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  let reported = null;
  conn.on('protocolError', (info) => { reported = info; });
  // No socket assigned, so the destroy below is a no-op - what is under test
  // is that the buffer is released and the connection asked to go.
  for (let i = 0; i < 3; i += 1) {
    conn._handleChunk(Buffer.from('x'.repeat(64 * 1024)), process.hrtime.bigint());
  }

  assert.ok(reported, 'the pool is reported');
  assert.equal(reported.reason, 'line exceeds maximum size');
  assert.equal(conn.buffer.length, 0, 'and the buffer is not still holding it');
});

test('a single oversized line that arrives whole is refused too, not parsed', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  let reported = null;
  let parsed = 0;
  conn.on('protocolError', (info) => { reported = info; });
  conn.on('notify', () => { parsed += 1; });
  const huge = JSON.stringify({ method: 'mining.notify', params: ['x'.repeat(200 * 1024)] });
  conn._handleChunk(Buffer.from(huge + '\n'), process.hrtime.bigint());
  assert.ok(reported, 'the pool is reported');
  assert.equal(reported.reason, 'line exceeds maximum size');
  assert.equal(parsed, 0, 'and the line never reached the parser');
  assert.equal(conn.buffer.length, 0);
});

test('a long burst of complete lines is not mistaken for one oversized line', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  let fired = 0;
  let reported = 0;
  conn.on('notify', () => { fired += 1; });
  conn.on('protocolError', () => { reported += 1; });

  // Well over the limit in total, but every line is terminated.
  const line = `${JSON.stringify({ method: 'mining.notify', params: ['j', 'c'.repeat(64), '', '', [], '', '', '', false] })}\n`;
  conn._handleChunk(Buffer.from(line.repeat(2000)), process.hrtime.bigint());

  assert.equal(fired, 2000, 'every line is handled');
  assert.equal(reported, 0, 'and nothing is reported');
});

// ---- From upstream Peer Lab 1.1.0 ------------------------------------------

const notifyLine = (hash) => `${JSON.stringify({ method: 'mining.notify', params: ['j', hash, '', '', [], '', '', '', true] })}\n`;

test('a pool error of any shape reaches the log as short text (R-2611-05)', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  let got = null;
  conn.on('authorizeResult', (r) => { got = r; });
  const deep = { a: 'x'.repeat(5000), b: [[[[[{ c: 1 }]]]]] };
  conn._handleChunk(Buffer.from(`${JSON.stringify({ id: 2, result: false, error: deep })}\n`), process.hrtime.bigint());
  assert.equal(typeof got.error, 'string');
  assert.ok(got.error.length <= 200);
  conn._handleChunk(Buffer.from(`${JSON.stringify({ id: 2, result: true, error: null })}\n`), process.hrtime.bigint());
  assert.equal(got.error, null);
});

test('readySince is null until the connection brings its first job, then that job\'s time', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  conn._connectedAt = 1000;
  assert.equal(conn.readySince, null);
  conn._handleChunk(Buffer.from(notifyLine('ab'.repeat(32))), process.hrtime.bigint(), 5000);
  assert.equal(conn.readySince, 5000);
  conn._handleChunk(Buffer.from(notifyLine('cd'.repeat(32))), process.hrtime.bigint(), 9000);
  assert.equal(conn.readySince, 5000, 'the first job of the connection, not the latest');
});

test('silence: no job for five minutes is too long; the rhythm is learned from gaps of 5 s and more', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  const t0 = 1_000_000;
  conn._connectedAt = t0;
  assert.equal(conn.silentTooLong(t0 + 4 * 60_000), false, 'a slow login is given time');
  assert.equal(conn.silentTooLong(t0 + 6 * 60_000), true, 'no job at all for six minutes');
  // Jobs every 20 s, each followed by a burst 1 s later (not a rhythm).
  let t = t0;
  for (let i = 0; i < 4; i += 1) {
    conn._handleChunk(Buffer.from(notifyLine('ab'.repeat(32))), process.hrtime.bigint(), t);
    conn._handleChunk(Buffer.from(notifyLine('ab'.repeat(32))), process.hrtime.bigint(), t + 1000);
    t += 20_000;
  }
  assert.ok(conn._gaps.every((g) => g >= 5000), 'bursts are not gaps');
  assert.equal(conn.silenceLimitMs(), 76_000, 'four of its usual 19 s gaps');
  const last = conn._lastNotifyAt;
  assert.equal(conn.silentTooLong(last + 70_000), false);
  assert.equal(conn.silentTooLong(last + 80_000), true);
});

test('silence limit is never under a minute, and unlearned it waits 90 minutes after a first job', () => {
  const conn = new StratumPoolConnection({ host: 'example.invalid', port: 3333, label: 'test' });
  conn._connectedAt = 0;
  conn._handleChunk(Buffer.from(notifyLine('ab'.repeat(32))), process.hrtime.bigint(), 10);
  assert.equal(conn.silentTooLong(10 + 89 * 60_000), false);
  assert.equal(conn.silentTooLong(10 + 91 * 60_000), true);
  conn._gaps = [6000, 6000, 6000];
  assert.equal(conn.silenceLimitMs(), 60_000);
});

// A stand-in for net.connect, so the reconnect rules can be read exactly.
function withFakeSockets(fn) {
  const net = require('net');
  const { EventEmitter } = require('events');
  const sockets = [];
  const orig = net.connect;
  net.connect = () => {
    const s = new EventEmitter();
    Object.assign(s, {
      setNoDelay() {}, setKeepAlive() {}, setTimeout() {}, write() {},
      destroy() { setImmediate(() => s.emit('close')); },
    });
    sockets.push(s);
    return s;
  };
  try { return fn(sockets); } finally { net.connect = orig; }
}

test('reconnect: a connection that held is dialled again at once; one whose login was refused keeps its wait', () => {
  withFakeSockets((sockets) => {
    const conn = new StratumPoolConnection({ host: 'pool.example', port: 3333, label: 't' });
    const closed = [];
    conn.on('disconnect', (info) => closed.push(info));
    try {
    conn.start();
    sockets[0].emit('connect');
    conn._handleChunk(Buffer.from(notifyLine('ab'.repeat(32))), process.hrtime.bigint(), Date.now());
    conn._connectedAt = Date.now() - 120_000; // stood two minutes
    sockets[0].emit('end');
    sockets[0].emit('close');
    assert.equal(closed[0].nextTryMs, 0, 'held: no wait');
    assert.equal(closed[0].reason, 'closed by the pool');
    assert.equal(closed[0].jobs, 1);

    conn.reconnectDelayMs = 9000;
    conn._connect();
    const s = sockets.at(-1);
    s.emit('connect');
    conn._handleChunk(Buffer.from(`${JSON.stringify({ id: 2, result: false, error: 'Invalid address' })}\n`), process.hrtime.bigint());
    conn._connectedAt = Date.now() - 120_000;
    s.emit('close');
    assert.equal(closed[1].nextTryMs, 9000, 'refused login: the CashAddr fallback back-off stays');
    } finally {
      conn.stop();
    }
  });
});

test('reconnect: a connection closed for bringing no job waits at least a minute, and longer each time', () => {
  withFakeSockets((sockets) => {
    const conn = new StratumPoolConnection({ host: 'pool.example', port: 3333, label: 't' });
    const closed = [];
    conn.on('disconnect', (info) => closed.push(info));
    try {
      conn.start();
      for (let i = 0; i < 2; i += 1) {
        const s = sockets.at(-1);
        s.emit('connect');
        conn._connectedAt = Date.now() - 6 * 60_000;
        conn._closeReason = 'no job for 360 s';
        s.emit('close');
        if (i === 0) conn._connect(); // the redial, without waiting for it
      }
      assert.equal(closed[0].nextTryMs, 60_000, 'at least a minute, though it stood six');
      assert.equal(closed[1].nextTryMs, 60_000);
      assert.equal(conn.reconnectDelayMs, 120_000, 'then the wait doubles');
    } finally {
      conn.stop();
    }
  });
});
