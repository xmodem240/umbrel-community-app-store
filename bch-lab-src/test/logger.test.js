'use strict';

// Upstream Peer Lab 1.1.0: a log line never ends the process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bchlab-logger-'));
process.env.LOG_LEVEL = 'info';

test('a value that cannot be written is said so instead of throwing', () => {
  const logger = require('../src/lib/logger').make('test');
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  const out = [];
  const orig = console.log;
  console.log = (t) => out.push(t);
  try {
    assert.doesNotThrow(() => logger.info('with a cycle', cyclic));
    assert.doesNotThrow(() => logger.info('with a BigInt', { n: 1n }));
  } finally {
    console.log = orig;
  }
  assert.match(out[0], /with a cycle \(details could not be written\)/);
  assert.match(out[1], /with a BigInt \(details could not be written\)/);
});
