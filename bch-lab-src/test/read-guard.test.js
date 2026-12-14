'use strict';

// The read guard (upstream Peer Lab 1.3.0, R-0712-06) and the limits that came
// with it (R-1012-02). Another app on Umbrel's Docker network reaches this
// port directly; it must read no peer data and write nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bchlab-readguard-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';
process.env.PEERMAP_HEALTH_URL = 'off';

const db = require('../src/lib/db');
const { server, setWriteSourceForTest } = require('../src/dashboard-server');

let baseUrl;
// Every request here comes from 127.0.0.1; this stands in for the source
// check, so a request can be made to look like it came from another app.
let fromOutside = false;
const check = async () => !fromOutside;
check.describe = () => ({ from: fromOutside ? '10.21.0.42' : '127.0.0.1' });

test.before(async () => {
  db.open();
  setWriteSourceForTest(check);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server.close());
test.afterEach(() => { fromOutside = false; delete process.env.READ_GUARD; });

const GUARDED = ['/api/status', '/api/peers/ranking', '/api/logs', '/api/node', '/api/rotation', '/api/pools',
  '/api/blocks/latest', '/api/storage', '/api/traffic', '/api/events', '/map/api/peers'];

test('from another app: every read of peer data is refused with a message the page can show', async () => {
  fromOutside = true;
  for (const p of GUARDED) {
    // eslint-disable-next-line no-await-in-loop
    const res = await fetch(baseUrl + p);
    assert.equal(res.status, 403, p);
    // eslint-disable-next-line no-await-in-loop
    const body = await res.json();
    assert.match(body.error, /read guard/, p);
    assert.match(body.error, /READ_GUARD/, `${p}: says how to switch it off`);
  }
});

test('from another app: the health check, the widget and the page files stay open', async () => {
  fromOutside = true;
  for (const p of ['/api/health', '/api/widget/traffic', '/', '/app.js']) {
    // eslint-disable-next-line no-await-in-loop
    const res = await fetch(baseUrl + p);
    assert.notEqual(res.status, 403, p);
    // eslint-disable-next-line no-await-in-loop
    await res.arrayBuffer();
  }
});

test('from Umbrel\'s proxy or this container: reads go through, and JSON is never cached', async () => {
  const res = await fetch(`${baseUrl}/api/rotation`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  await res.json();
});

test('READ_GUARD=off lets the same outside read through (the way back)', async () => {
  fromOutside = true;
  process.env.READ_GUARD = 'off';
  const res = await fetch(`${baseUrl}/api/rotation`);
  assert.equal(res.status, 200);
  await res.json();
  process.env.READ_GUARD = 'OFF';
  assert.equal((await fetch(`${baseUrl}/api/rotation`).then((r) => { r.arrayBuffer(); return r; })).status, 200, 'any case');
  process.env.READ_GUARD = 'no';
  assert.equal((await fetch(`${baseUrl}/api/rotation`).then((r) => { r.arrayBuffer(); return r; })).status, 403, 'only "off" switches it off');
});

test('READ_GUARD=off does not open writes from another app', async () => {
  fromOutside = true;
  process.env.READ_GUARD = 'off';
  const res = await fetch(`${baseUrl}/api/rotation/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(res.status, 403);
  await res.arrayBuffer();
});

test('a write with neither Sec-Fetch-Site nor Origin is refused, even from inside', async () => {
  const res = await fetch(`${baseUrl}/api/rotation/toggle`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }),
  });
  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /own page/);
  const row = db.instance.prepare(`SELECT value FROM meta WHERE key = 'peer_rotation_enabled'`).get();
  assert.equal(row, undefined, 'the switch was not touched');
});

test('more than eight bodies at once: the ninth is told to wait (503), and the slots come back', { timeout: 15000 }, async () => {
  const { port } = server.address();
  // Eight writes that send their headers and then hold the body open.
  const held = [];
  for (let i = 0; i < 8; i += 1) {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/api/rotation/toggle',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', 'Content-Length': '100' },
    });
    req.on('error', () => {});
    req.write('{"enabled":');
    held.push(req);
  }
  try {
    await new Promise((r) => setTimeout(r, 200));
    const ninth = await fetch(`${baseUrl}/api/rotation/toggle`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify({ enabled: false }),
    });
    assert.equal(ninth.status, 503);
    await ninth.arrayBuffer();
  } finally {
    for (const req of held) req.destroy();
  }
  await new Promise((r) => setTimeout(r, 200));
  const after = await fetch(`${baseUrl}/api/rotation/toggle`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify({ enabled: false }),
  });
  assert.equal(after.status, 200, 'closed connections give their slot back');
  await after.arrayBuffer();
});

test('a page file is served the same, gzipped or not, and still found after the first read', async () => {
  const plain = await fetch(`${baseUrl}/app.js`, { headers: { 'Accept-Encoding': 'identity' } });
  const a = await plain.text();
  const zipped = await fetch(`${baseUrl}/app.js`); // fetch asks for gzip and unpacks it
  assert.equal(zipped.headers.get('content-encoding'), 'gzip');
  assert.equal(await zipped.text(), a);
  const again = await fetch(`${baseUrl}/app.js`);
  assert.equal(await again.text(), a);
  assert.equal((await fetch(`${baseUrl}/nope.js`).then((r) => { r.arrayBuffer(); return r; })).status, 404);
});
