'use strict';

/**
 * How many nodes caught up from this one, and how many bytes of blocks they
 * took: "Helped 3 nodes sync · 41 GB of blocks since 14 Dec 2026" in the
 * Traffic card. From upstream Peer Lab 1.4.0 (0.8.0 here).
 *
 * A connection counts once it meets upstream's "syncing" rule: inbound, 20 MB
 * of blocks or more, at 1 MB a minute or faster over its whole stay, and its
 * last shared block more than 144 blocks (a day, on Bitcoin Cash as on
 * Bitcoin) behind the tip. From then on its block bytes are followed until it
 * goes, so the blocks it fetched after catching up count too - a few MB
 * beside GB.
 *
 * BCHN's getpeerinfo has every field this reads: id, inbound, conntime,
 * synced_headers, synced_blocks and bytessent_per_msg (BCHN's JSON-RPC docs,
 * getpeerinfo). It has no `network`, so that column stays empty on BCHN.
 *
 * Kept in its own table, not in peer_session: sessions are pruned with age,
 * this is a count since the first day. No address is stored - only BCHN's
 * connection id with its start time to tell connections apart, the network
 * and the bytes - as the per-peer traffic was dropped on purpose (1.25.1).
 * A node is counted per connection: one that comes back to finish its sync
 * counts twice.
 */

const db = require('./db');

const SYNC_MIN_BYTES = 20_000_000;
const SYNC_MIN_PER_MIN = 1_000_000;
const SYNC_BEHIND = 144;

const blockBytes = (p) => {
  const b = p && p.bytessent_per_msg && p.bytessent_per_msg.block;
  return Number.isFinite(b) ? b : 0;
};

// The highest header any peer shares: this node's tip, as its peers know it.
function tipOf(peers) {
  let tip = 0;
  for (const p of peers) {
    if (p && Number.isFinite(p.synced_headers) && p.synced_headers > tip) tip = p.synced_headers;
  }
  return tip;
}

// Does this peer meet the "syncing" rule right now?
function isSyncing(p, tip, nowSec) {
  const b = blockBytes(p);
  if (!p.inbound || b < SYNC_MIN_BYTES || !(p.conntime > 0)) return false;
  if (Number.isFinite(p.synced_blocks) && p.synced_blocks >= 0 && tip > 0 && tip - p.synced_blocks < SYNC_BEHIND) return false;
  const secs = nowSec - p.conntime;
  return secs >= 1 && b / (secs / 60) >= SYNC_MIN_PER_MIN;
}

function note(peers, atMs = Date.now()) {
  if (!Array.isArray(peers)) return;
  const tip = tipOf(peers);
  const nowSec = Math.floor(atMs / 1000);
  // Only inbound peers that took 20 MB can be or have been syncing; with none
  // there is nothing to write, and no write lock is taken.
  const big = peers.filter((p) => p && p.inbound && blockBytes(p) >= SYNC_MIN_BYTES && typeof p.conntime === 'number');
  if (!big.length) return;
  const database = db.instance;
  const add = database.prepare(
    `INSERT INTO sync_help (conn, network, started_at, block_bytes, seen_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(conn) DO UPDATE SET block_bytes = MAX(block_bytes, excluded.block_bytes), seen_at = excluded.seen_at
     WHERE excluded.block_bytes > block_bytes`,
  );
  const grow = database.prepare(`UPDATE sync_help SET block_bytes = ?, seen_at = ? WHERE conn = ? AND block_bytes < ?`);
  // What is already counted, read first: a long-lived inbound full node is
  // past 20 MB on every poll, and a write lock for nothing is still a lock.
  // Written only where a row is new or has grown.
  const known = new Map();
  const has = database.prepare('SELECT block_bytes AS b FROM sync_help WHERE conn = ?');
  const todo = [];
  for (const p of big) {
    const conn = `${p.id}|${p.conntime}`;
    const b = blockBytes(p);
    const row = has.get(conn);
    if (row) known.set(conn, row.b);
    if (row ? b > row.b : isSyncing(p, tip, nowSec)) todo.push({ p, conn, b });
  }
  if (!todo.length) return;
  database.transaction(() => {
    for (const { p, conn, b } of todo) {
      if (known.has(conn)) grow.run(b, atMs, conn, b);
      else add.run(conn, p.network || null, p.conntime * 1000, b, atMs);
    }
  }).immediate();
}

/** { nodes, bytes, since } since counting began, or null while no node has synced yet. */
function summary() {
  const row = db.instance.prepare(`SELECT COUNT(*) AS nodes, COALESCE(SUM(block_bytes), 0) AS bytes FROM sync_help`).get();
  if (!row || !row.nodes) return null;
  const since = db.instance.prepare(`SELECT value FROM meta WHERE key = 'sync_help_since'`).get();
  return { nodes: row.nodes, bytes: row.bytes, since: since ? since.value : null };
}

module.exports = { note, summary, isSyncing, tipOf, SYNC_MIN_BYTES, SYNC_MIN_PER_MIN, SYNC_BEHIND };
