'use strict';

// From upstream Peer Lab 1.4.0 (test/sync-help.test.js), adapted: the rule's
// numbers are compared with this app's map instead of the peers service.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-synchelp-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const syncHelp = require('../src/lib/sync-help');
const queries = require('../src/lib/queries');

test.before(() => db.open());
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const MB = 1e6;
const at = Date.UTC(2026, 11, 11, 12, 0, 0);
const sec = at / 1000;
// A node at the tip that shares headers with us: sets the tip to 900000.
const tipPeer = { id: 1, addr: '192.0.2.1:8333', inbound: false, conntime: sec - 3600, synced_headers: 900000, synced_blocks: 900000, bytessent_per_msg: {} };
const syncing = (id, blockMb, opts = {}) => ({
  id, addr: '198.51.100.7:50000', inbound: true, network: 'onion', conntime: sec - 600,
  synced_headers: -1, synced_blocks: 120000, bytessent_per_msg: { block: blockMb * MB }, ...opts,
});

test('nothing to show before a node has synced', () => {
  syncHelp.note([tipPeer, syncing(2, 5)], at); // 5 MB: below the 20 MB floor
  assert.equal(syncHelp.summary(), null);
  assert.equal(queries.trafficDays(30, at).helped, null);
});

test('a syncing inbound peer is counted, with its block bytes as they grow', () => {
  syncHelp.note([tipPeer, syncing(3, 300)], at);
  syncHelp.note([tipPeer, syncing(3, 900)], at + 15000);
  const h = syncHelp.summary();
  assert.equal(h.nodes, 1);
  assert.equal(h.bytes, 900 * MB);
  assert.match(h.since, /^\d{4}-\d{2}-\d{2}$/);
});

test('after catching up its bytes still grow, but a peer at the tip from the start is not counted', () => {
  // Connection 3 has reached the tip: no longer "syncing", still followed.
  syncHelp.note([tipPeer, syncing(3, 950, { synced_blocks: 899990 })], at + 30000);
  // Connection 4 fetches fast but shares a block within a day of the tip.
  syncHelp.note([tipPeer, syncing(4, 800, { synced_blocks: 899950 })], at + 30000);
  // Connection 5 is outbound: never counted.
  syncHelp.note([tipPeer, syncing(5, 800, { inbound: false })], at + 30000);
  // Connection 6 took 30 MB over a day: too slow for a sync.
  syncHelp.note([tipPeer, syncing(6, 30, { conntime: sec - 86400 })], at + 30000);
  const h = syncHelp.summary();
  assert.equal(h.nodes, 1);
  assert.equal(h.bytes, 950 * MB);
});

test('a smaller reading never lowers the count, and no address is kept', () => {
  syncHelp.note([tipPeer, syncing(3, 100)], at + 45000);
  assert.equal(syncHelp.summary().bytes, 950 * MB);
  const cols = db.instance.prepare(`SELECT name FROM pragma_table_info('sync_help')`).all().map((c) => c.name);
  assert.deepEqual(cols.filter((c) => /addr/.test(c)), []);
  const rows = db.instance.prepare(`SELECT * FROM sync_help`).all();
  assert.ok(!JSON.stringify(rows).includes('198.51.100.7'));
});

test('a second syncing connection counts as a second node', () => {
  syncHelp.note([tipPeer, syncing(7, 2000, { conntime: sec - 1200 })], at + 60000);
  const t = queries.trafficDays(30, at + 60000);
  assert.equal(t.helped.nodes, 2);
  assert.equal(t.helped.bytes, 2950 * MB);
});

// Here the map (map/forks.go) has the rule: its "syncing" label and this
// count must not drift apart.
test('the rule has the same numbers as the map (map/forks.go)', () => {
  const go = fs.readFileSync(path.join(__dirname, '..', 'map', 'forks.go'), 'utf8');
  const val = (name) => Number(go.match(new RegExp(`${name}\\s*=\\s*([0-9_.]+)`))[1].replace(/_/g, ''));
  assert.equal(val('syncMinBytes'), syncHelp.SYNC_MIN_BYTES);
  assert.equal(val('syncMinPerMin'), syncHelp.SYNC_MIN_PER_MIN);
  assert.equal(val('syncBehind'), syncHelp.SYNC_BEHIND);
});

test('nothing new to count: no write at all (review 11.12.2026)', () => {
  // A long-lived inbound full node past 20 MB, at the tip: read, never written.
  const full = syncing(40, 500, { synced_blocks: 899999, conntime: sec - 86400 * 3 });
  const before = db.instance.prepare('SELECT total_changes() AS n').get().n;
  syncHelp.note([tipPeer, full], at + 60000);
  syncHelp.note([tipPeer, full], at + 75000);
  assert.equal(db.instance.prepare('SELECT total_changes() AS n').get().n, before);
});

test('the Traffic answer carries the count for the page', () => {
  const t = queries.trafficDays(30);
  assert.ok(t.helped && t.helped.nodes >= 1, 'the nodes counted above');
  assert.match(t.helped.since, /^\d{4}-\d{2}-\d{2}$/);
});
