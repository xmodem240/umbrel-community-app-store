'use strict';

// Per-peer rows of blocks older than the relay retention go; every block,
// every First, and the lifetime counts stay (0.8.0, from upstream Peer Lab
// 1.2.0, R-0312-02 3A).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bchlab-retention-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const queries = require('../src/lib/queries');
const { blockDetail } = require('../src/lib/queries/blocks');
const maintenance = require('../src/lib/queries/maintenance');

const DAY = 24 * 60 * 60 * 1000;
const stats = () => db.instance.prepare('SELECT peer_id AS id, eligible, first FROM peer_relay_stats ORDER BY peer_id').all();
const rowsOf = (raceId) => db.instance.prepare('SELECT peer_id AS id, first FROM relay_observation WHERE race_id = ? ORDER BY peer_id').all(raceId);

test.before(() => db.open());

function seed() {
  const a = db.getOrCreatePeer('198.51.100.1:8333').id;
  const b = db.getOrCreatePeer('198.51.100.2:8333').id;
  const race = db.instance.prepare('INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)');
  const obs = db.instance.prepare('INSERT INTO relay_observation (race_id, peer_id, eligible, first) VALUES (?, ?, 1, ?)');
  const ids = [];
  // Three blocks 100 days old, two from today; a first on the old ones, b on the new.
  for (const [i, at] of [[1, Date.now() - 100 * DAY], [2, Date.now() - 99 * DAY], [3, Date.now() - 98 * DAY], [4, Date.now() - DAY], [5, Date.now()]].entries()) {
    const id = Number(race.run(`b${at[0]}`.padEnd(64, '0'), at[1]).lastInsertRowid);
    ids.push(id);
    obs.run(id, a, i < 3 ? 1 : 0);
    obs.run(id, b, i < 3 ? 0 : 1);
  }
  return { a, b, ids };
}

test('old blocks keep their First, their number of peers and the lifetime counts', () => {
  const { a, ids } = seed();
  const before = stats();
  assert.deepEqual(before.map((r) => [r.eligible, r.first]), [[5, 3], [5, 2]]);

  const removed = queries.pruneOldRelayRows({ days: 90 });
  assert.equal(removed, 3, 'b\'s three rows on the old blocks');
  assert.deepEqual(stats(), before, 'the counts stand as they were');
  assert.deepEqual(rowsOf(ids[0]), [{ id: a, first: 1 }], 'the old block keeps its First');
  assert.equal(rowsOf(ids[4]).length, 2, 'a new block keeps every row');
  assert.equal(blockDetail(ids[0]).eligible, 2, 'and still says two peers were there');
  assert.equal(queries.pruneOldRelayRows({ days: 90 }), 0, 'nothing more the next day');

  // A row of a block inside the retention still lowers the counts on delete.
  db.instance.prepare('DELETE FROM relay_observation WHERE race_id = ? AND peer_id = ?').run(ids[4], a);
  assert.deepEqual(stats()[0], { id: a, eligible: 4, first: 3 });
});

test('a database from before gets the guarded delete trigger once', () => {
  db.instance.exec(`DROP TRIGGER trg_relay_observation_delete;
    CREATE TRIGGER trg_relay_observation_delete AFTER DELETE ON relay_observation BEGIN
      UPDATE peer_relay_stats SET eligible = eligible - 1, first = first - OLD.first WHERE peer_id = OLD.peer_id; END;`);
  db.guardDeleteTrigger();
  const sql = db.instance.prepare(`SELECT sql FROM sqlite_schema WHERE name = 'trg_relay_observation_delete'`).get().sql;
  assert.match(sql, /relay_kept_from_race/);
});

test('a reset of the peer data forgets the line and keeps the guarded trigger', () => {
  db.resetPeerData();
  assert.equal(db.instance.prepare(`SELECT 1 FROM meta WHERE key = 'relay_kept_from_race'`).get(), undefined);
  assert.match(db.instance.prepare(`SELECT sql FROM sqlite_schema WHERE name = 'trg_relay_observation_delete'`).get().sql, /relay_kept_from_race/);
});

test('a never-first peer whose rows the retention took is still removed, and does not block the others', () => {
  maintenance._setMaxRowsPerStep(2);
  try {
    const old = Date.now() - 200 * DAY;
    const peer = (addr) => {
      const id = db.getOrCreatePeer(addr).id;
      db.instance.prepare('UPDATE peer SET first_seen_at = ? WHERE id = ?').run(old, id);
      return id;
    };
    const big = peer('203.0.113.10:8333');
    const small = peer('203.0.113.11:8333');
    // Counts with no rows behind them, as after the retention: above the
    // step size for one, within it for the other.
    db.instance.prepare('INSERT INTO peer_relay_stats (peer_id, eligible, first) VALUES (?, 5, 0), (?, 1, 0)').run(big, small);
    const removed = queries.pruneNeverFirstPeers({ days: 30 });
    assert.equal(removed, 2, 'both go; before, the big one stood first in every step and nothing went');
  } finally {
    maintenance._setMaxRowsPerStep(20000);
  }
});

test('the recorded block carries its number of peers', () => {
  const relay = require('../src/relay-profiler');
  assert.equal(typeof relay.recordRace, 'function');
  const id = relay.recordRace({
    blockHash: 'cd'.repeat(32), detectedAtMs: Date.now(),
    peers: [{ id: 1, addr: '192.0.2.1:8333' }, { id: 2, addr: '192.0.2.2:8333' }, { id: 3, addr: '192.0.2.3:8333' }],
    firstIds: new Set([1]),
  });
  assert.equal(db.instance.prepare('SELECT peers_n AS n FROM relay_race WHERE id = ?').get(id).n, 3);
});
