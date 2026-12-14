'use strict';

const { loginForms } = require('./address-format');

const net = require('net');
const { EventEmitter } = require('events');

// How often a still-connected pool with no notify data emits a 'heartbeat'
// diagnostic event - turns "the race just doesn't work" into visible,
// per-pool log data (connected how long, authorized or not, how many
// notifies seen) instead of total silence, since pool connectivity can't be
// tested from outside the user's own network.
const HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000;

// A pool is somebody else's server, and the only thing keeping this buffer
// from growing without limit is that server choosing to send a newline. One
// that never does - broken, or hostile - would otherwise grow it until the
// worker dies of memory exhaustion, and Docker would restart it into the same
// stream again.
//
// 128 KiB is far beyond any real Stratum message. A mining.notify carries a
// coinbase and a merkle branch and lands in the low kilobytes; the largest
// thing seen from the eight pre-configured pools is well under 8 KiB. Anything
// past this is not a message that arrived in pieces, it is a stream with no
// message in it, so the connection goes rather than the line: the reconnect
// path below is already the right answer to a pool that has stopped making
// sense, and it backs off on its own.
const MAX_STRATUM_LINE_BYTES = 128 * 1024;

// Bitcoin block hashes are 32 bytes, and Stratum sends them as hex. Anything
// else in the prevhash slot is not a block this node will ever hear about, and
// letting it through means a stranger's socket can mint rows in stratum_race
// and timers in the worker at whatever rate it likes, one per string it makes
// up. Checked here, at the edge, because everything downstream treats a
// prevhash as an identity.
const PREVHASH_RE = /^[0-9a-fA-F]{64}$/;

// A value from a pool, for a log line: flat text, at most 200 characters. A
// deeply nested error parses fine and then overflowed the stack when it was
// logged, which ended the worker (upstream Peer Lab 1.1.0, R-2611-05).
function shortText(v) {
  let t;
  try {
    t = typeof v === 'string' ? v : JSON.stringify(v);
  } catch {
    t = '(unreadable)';
  }
  return String(t).slice(0, 200);
}

/**
 * Minimal, read-mostly Stratum V1 client used purely for timing purposes.
 * It sends `mining.subscribe` and `mining.authorize` (the same first steps
 * any miner takes) and then just listens - it never submits shares. `data`
 * events are timestamped by the caller (see stratum-race.js) at the moment
 * they arrive, before any JSON parsing, so parsing cost never pollutes
 * timing.
 *
 * Emits:
 *   'notify' ({ prevhash, cleanJobs, receivedAtHr }) - a parsed mining.notify
 *   'authorizeResult' ({ ok, error }) - response to our own mining.authorize
 *   'heartbeat' ({ connectedMs, notifyCount, authorized }) - periodic status
 *   'connect' / 'disconnect' ({ reason, heldMs, jobs, nextTryMs })
 */
// How long a connection has to last before the reconnect wait starts over.
const HELD_MS = 60_000;

// A connection that has gone quiet (upstream Peer Lab 1.1.0). Pools send fresh
// work on a rhythm of their own - a ckpool every 20 seconds, public pools every
// half minute to a few minutes - so a connection silent for several of its own
// rhythms is no longer working, whatever the socket says. Upstream saw a ckpool
// drop the client while the socket looked open, and two to three minutes pass
// before anything noticed: a block in that window found the pool with its job
// ready and no way to send it here. Replaced after four of its usual gaps,
// never sooner than a minute, and only once a few gaps have been seen: a pool
// that sends work only on a new block learns a ten-minute rhythm and is left
// alone for forty.
const SILENCE_MIN_MS = 60_000;
const SILENCE_FACTOR = 4;
const SILENCE_GAPS_NEEDED = 3;
const SILENCE_GAPS_KEPT = 20;
const SILENCE_CHECK_MS = 10_000;
// Several jobs within seconds of each other are one burst (a new block, then
// the template filling), not the pool's rhythm. Only longer gaps teach it.
const SILENCE_GAP_MIN_MS = 5_000;
// A connection that has brought no job yet gets at least this long: a ckpool
// took up to two minutes to authorise a new connection.
const SILENCE_FIRST_JOB_MS = 5 * 60_000;
// After a first job, before the rhythm is learned: long, but not endless.
const SILENCE_UNLEARNED_MS = 90 * 60 * 1000;

class StratumPoolConnection extends EventEmitter {
  constructor({ host, port, label, idleTimeoutMs = 6 * 60 * 60 * 1000, authorizeAddress = '1BitcoinEaterAddressDontSendf59kuE' }) {
    super();
    this.host = host;
    this.port = port;
    this.label = label;
    this.socket = null;
    this.buffer = '';
    this.stopped = false;
    this.reconnectDelayMs = 2000;
    // Deliberately generous (6h default) - block gaps well over an hour are
    // rare but expected (exponential distribution, no upper bound), and
    // this is only a backstop; setKeepAlive below is the fast path for
    // detecting an actually-dead socket. See config.js for the full math.
    this.idleTimeoutMs = idleTimeoutMs;
    this.authorizeAddress = authorizeAddress;
    // Pools differ on which spelling of the login address they take: 2Miners'
    // BCH pools want CashAddr and answer legacy with "Invalid address",
    // Kryptex takes legacy. After a rejection the next connection offers the
    // other spelling, and whichever is accepted is kept.
    this.loginForms = loginForms(authorizeAddress);
    this.loginFormIndex = 0;
    this.rejections = 0;
    this.notifyCount = 0;
    this.authorized = null; // null = no response yet, true/false = pool's answer
    this._connectedAt = null;
    this._readyAt = null;
    this._heartbeatTimer = null;
    // Gaps between this pool's jobs (kept across reconnects: the rhythm is
    // the pool's), and when the current connection last brought one.
    this._gaps = [];
    this._lastNotifyAt = null;
    this._silenceTimer = null;
    // Why the current connection ended, for the log: set by whoever ends it.
    this._closeReason = null;
  }

  start() {
    this.stopped = false;
    this._connect();
  }

  // When the open connection was made, null while there is none: a pool with
  // no connection when a race ran is not charged a miss for it.
  get connectedSince() {
    return this._connectedAt;
  }

  // When the open connection brought its first job, null until it has. A pool
  // may accept the socket and take its time to authorise, and a block inside
  // that wait is no miss of the pool's (upstream Peer Lab 1.1.0).
  get readySince() {
    return this._readyAt;
  }

  // How long this pool may stay quiet before its connection is replaced,
  // null while its rhythm is not known yet.
  silenceLimitMs() {
    if (this._gaps.length < SILENCE_GAPS_NEEDED) return null;
    const sorted = [...this._gaps].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    return Math.max(SILENCE_MIN_MS, SILENCE_FACTOR * median);
  }

  // Measured from the last job or, with none yet, from when it opened: a pool
  // that accepts the socket and never sends a job would otherwise only be
  // noticed by the six-hour idle timeout, which any other line resets.
  silentTooLong(now = Date.now()) {
    const limit = this.silenceLimitMs();
    if (this._lastNotifyAt == null) {
      return this._connectedAt != null && now - this._connectedAt > Math.max(limit || 0, SILENCE_FIRST_JOB_MS);
    }
    return now - this._lastNotifyAt > (limit == null ? SILENCE_UNLEARNED_MS : limit);
  }

  stop() {
    this.stopped = true;
    this._connectedAt = null;
    this._readyAt = null;
    clearInterval(this._silenceTimer);
    this._silenceTimer = null;
    clearTimeout(this._reconnectTimer);
    if (this.socket) this.socket.destroy();
  }

  _connect() {
    if (this.stopped) return;
    const socket = net.connect({ host: this.host, port: this.port });
    this.socket = socket;

    socket.setNoDelay(true);
    // TCP-level keepalive: the real, fast way we notice a connection has
    // actually died (peer gone, NAT/firewall silently dropped the mapping,
    // half-open socket after a network blip) - it works entirely at the OS
    // level and needs no application data, so it isn't fooled by Bitcoin
    // just taking a while between blocks. First probe after 30s idle, then
    // OS-default probe interval/retry count (Linux default: ~9 probes,
    // ~75s apart) - typically well under 15 minutes to detect a truly dead
    // peer, independent of the app-level idleTimeoutMs backstop below.
    socket.setKeepAlive(true, 30_000);
    // NOTE: this used to be a flat 30000ms, which destroyed and reconnected
    // every pool socket roughly every 30 seconds - long before a real block
    // (average ~10 minutes apart) had a chance to arrive. That churn is the
    // most likely reason the race looked like it wasn't working: connections
    // rarely stayed open long enough to ever witness a genuine mining.notify.
    // It is now a generous last-resort backstop (see idleTimeoutMs above),
    // not the primary dead-connection detector - that job belongs to
    // setKeepAlive just above, which doesn't get confused by a genuinely
    // long gap between blocks.
    socket.setTimeout(this.idleTimeoutMs);

    socket.on('connect', () => {
      // The retry delay is NOT reset here: a pool that rejects our login drops
      // the connection straight away, and resetting on connect made that a
      // retry every two seconds forever. It resets once the pool proves it is
      // talking to us (an accepted login or a job), below.
      this.buffer = '';
      this.notifyCount = 0;
      this.authorized = null;
      this._connectedAt = Date.now();
      this._readyAt = null;
      this._lastNotifyAt = null;
      this._closeReason = null;
      const subscribe = JSON.stringify({ id: 1, method: 'mining.subscribe', params: ['bitcoin-cash-lab/1.0'] });
      socket.write(`${subscribe}\n`);
      // Many stratum servers - solo-mining ckpool-based ones especially,
      // which is what GoBrrr Pool and most public solo pools run - only
      // broadcast mining.notify to a session that has successfully
      // authorized, AND validate the authorize username as a real Bitcoin
      // address (since solo payouts go straight to whoever finds the
      // block). A bare subscribe, or an authorize with a made-up
      // non-address username, both leave us subscribed but silent forever -
      // this was very likely the actual reason the race produced no data
      // even after the idle-timeout fix kept connections open. We never
      // submit shares, so the address doesn't need to be ours - see
      // config.js stratumAuthorizeAddress for why this specific one.
      // The worker name is a common one, not the app's: ".bchlab" told every
      // pool which of its connections ran Bitcoin Cash Lab.
      const authorize = JSON.stringify({ id: 2, method: 'mining.authorize', params: [`${this.loginForms[this.loginFormIndex]}.worker1`, 'x'] });
      socket.write(`${authorize}\n`);
      this.emit('connect');
      this._startHeartbeat();
      this._silenceTimer = setInterval(() => {
        if (!this.silentTooLong()) return;
        const since = this._lastNotifyAt != null ? this._lastNotifyAt : this._connectedAt;
        const usual = this.silenceLimitMs();
        this._closeReason = `${this._lastNotifyAt != null ? 'silent' : 'no job'} for ${Math.round((Date.now() - since) / 1000)} s${usual != null ? `, usually every ${Math.round(usual / SILENCE_FACTOR / 1000)} s` : ''}`;
        socket.destroy();
      }, SILENCE_CHECK_MS);
      this._silenceTimer.unref?.();
    });

    // IMPORTANT: the timestamp is captured here, at the raw 'data' event,
    // before any buffering/JSON parsing happens.
    socket.on('data', (chunk) => {
      const receivedAtHr = process.hrtime.bigint();
      // The wall clock at the same instant. hrtime says how far apart two
      // pools' jobs arrived; this says WHEN, on the clock Bitcoin Cash Lab's other
      // processes stamp their own events with - which is what lets a race be
      // laid next to the moment BCHN announced the block.
      const receivedAtMs = Date.now();
      this._handleChunk(chunk, receivedAtHr, receivedAtMs);
    });

    socket.on('timeout', () => socket.destroy(new Error('idle timeout')));
    socket.on('error', (err) => {
      if (!this._closeReason) this._closeReason = err.message;
      this.emit('socketError', err);
    });
    socket.on('end', () => {
      if (!this._closeReason) this._closeReason = 'closed by the pool';
    });
    socket.on('close', () => {
      this._stopHeartbeat();
      clearInterval(this._silenceTimer);
      this._silenceTimer = null;
      const heldMs = this._connectedAt ? Date.now() - this._connectedAt : 0;
      // A connection that held is dialled again at once (upstream Peer Lab
      // 1.1.0): it worked a moment ago, and every second without it is a
      // second a block can fall into. Not one closed for bringing no job,
      // however long it stood, and not one whose login the pool refused:
      // those keep their growing wait (the refusal back-off is ours, for the
      // CashAddr/legacy login fallback).
      const noJob = this._lastNotifyAt == null && /^no job/.test(this._closeReason || '');
      const held = heldMs >= HELD_MS && !noJob && this.authorized !== false;
      const waitMs = this.stopped ? null
        : held ? 0
          : noJob ? Math.max(this.reconnectDelayMs, 60_000) : this.reconnectDelayMs;
      this.emit('disconnect', {
        reason: this._closeReason || (this.stopped ? 'stopped' : 'connection lost'),
        heldMs,
        jobs: this.notifyCount,
        nextTryMs: waitMs,
      });
      if (!this.stopped) {
        this._connectedAt = null;
        this._readyAt = null;
        this._lastNotifyAt = null;
        clearTimeout(this._reconnectTimer);
        // Spread a little: pools cut off together (this node's line went
        // down) would otherwise retry in step for good.
        const jittered = waitMs ? Math.round(waitMs * (0.8 + 0.4 * Math.random())) : 0;
        this._reconnectTimer = setTimeout(() => this._connect(), jittered);
        this.reconnectDelayMs = held ? 2000
          : noJob ? Math.min(Math.max(this.reconnectDelayMs * 2, 60_000), 30 * 60_000)
            : this._nextDelayMs();
      }
    });
  }

  // 2 s growing by half each time. A pool that has refused every spelling of
  // our login is not going to change its mind, so it is asked far less often
  // (10 minutes) - still often enough to notice if it does.
  _nextDelayMs() {
    const cap = this.rejections >= 2 * this.loginForms.length ? 10 * 60 * 1000 : 30000;
    return Math.min(this.reconnectDelayMs * 1.5, cap);
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(() => {
      this.emit('heartbeat', {
        connectedMs: Date.now() - this._connectedAt,
        notifyCount: this.notifyCount,
        authorized: this.authorized,
      });
    }, HEARTBEAT_INTERVAL_MS);
    this._heartbeatTimer.unref?.();
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _handleChunk(chunk, receivedAtHr, receivedAtMs) {
    this.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      // The same limit for a line that arrived whole in one chunk: before,
      // only an unterminated rest was measured, and a terminated line of any
      // size went to JSON.parse (from Peer Lab 1.0.1).
      if (Buffer.byteLength(line, 'utf8') > MAX_STRATUM_LINE_BYTES) {
        this._tooLong();
        return;
      }
      this._handleLine(line, receivedAtHr, receivedAtMs);
    }
    // Checked after the loop, so a legitimate burst of complete lines in one
    // chunk is never the thing that trips it. What is left here is one
    // unterminated line, and only that is measured.
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_STRATUM_LINE_BYTES) this._tooLong();
  }

  _tooLong() {
    this.buffer = '';
    this.emit('protocolError', {
      reason: 'line exceeds maximum size',
      limitBytes: MAX_STRATUM_LINE_BYTES,
    });
    this.socket?.destroy(new Error('stratum line exceeds maximum size'));
  }

  _handleLine(line, receivedAtHr, receivedAtMs) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // ignore malformed/partial lines from misbehaving pools
    }
    if (!msg || typeof msg !== 'object') return; // "null", a bare number: not a message
    if (msg.method === 'mining.notify' && Array.isArray(msg.params) && msg.params.length >= 9) {
      const [, prevhash, , , , , , , cleanJobs] = msg.params;
      if (typeof prevhash !== 'string' || !PREVHASH_RE.test(prevhash)) {
        this.emit('protocolError', { reason: 'mining.notify without a usable prevhash' });
        return;
      }
      this.notifyCount += 1;
      this.rejections = 0;
      this.reconnectDelayMs = 2000;
      if (this.notifyCount === 1) this._readyAt = receivedAtMs;
      if (this._lastNotifyAt != null && receivedAtMs - this._lastNotifyAt >= SILENCE_GAP_MIN_MS) {
        this._gaps.push(receivedAtMs - this._lastNotifyAt);
        if (this._gaps.length > SILENCE_GAPS_KEPT) this._gaps.shift();
      }
      this._lastNotifyAt = receivedAtMs;
      this.emit('notify', {
        prevhash,
        cleanJobs: Boolean(cleanJobs),
        receivedAtHr,
        receivedAtMs,
        // The first job of a connection is the one the pool is already working
        // on - sent because somebody just subscribed, not because anything
        // happened. Its arrival is timed from our own handshake, so it cannot
        // be raced; stratum-race.js has the full argument. notifyCount is
        // reset on every 'connect', so this is per connection, not per process.
        firstAfterConnect: this.notifyCount === 1,
      });
      return;
    }
    if (msg.id === 2) {
      // Response to our own mining.authorize call - purely informational.
      // Some pools don't require it at all and notify regardless; a
      // rejection here is only useful for debugging, never fatal.
      this.authorized = Boolean(msg.result);
      if (this.authorized) {
        this.rejections = 0;
        this.reconnectDelayMs = 2000;
      } else {
        this.rejections += 1;
        // Offer the other spelling next time, if there is one.
        this.loginFormIndex = (this.loginFormIndex + 1) % this.loginForms.length;
      }
      this.emit('authorizeResult', {
        ok: this.authorized,
        error: msg.error == null ? null : shortText(msg.error),
        // How many times in a row, so the caller can stop repeating itself.
        rejections: this.rejections,
        retryInMs: this.authorized ? null : this._nextDelayMs(),
      });
    }
  }
}

module.exports = { StratumPoolConnection };
