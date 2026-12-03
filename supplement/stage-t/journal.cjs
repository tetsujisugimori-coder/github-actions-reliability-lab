'use strict';

const fs = require('node:fs');
const {createHash} = require('node:crypto');

const MAX_BYTES = 1024 * 1024;
const MAX_ROW_BYTES = 8192;
const FOOTER_RESERVE = 256;
const RECORDED_LOSSES = ['JOURNAL_LIMIT', 'OBSERVATION_DETACH_FAILED'];

function openJournal(path, {maxBytes = MAX_BYTES} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 512 || maxBytes > MAX_BYTES) {
    throw new RangeError('invalid journal limit');
  }
  const fd = fs.openSync(path, 'wx', 0o600);
  let bytes = 0;
  let rows = 0;
  let loss = null;
  let state = 'OPEN';
  let sha256 = null;
  const hash = createHash('sha256');
  function write(value) {
    const line = Buffer.from(JSON.stringify(value) + '\n');
    let offset = 0;
    while (offset < line.length) {
      const count = fs.writeSync(fd, line, offset, line.length - offset);
      if (count <= 0) throw new Error('short journal write');
      offset += count;
      bytes += count;
    }
    fs.fdatasyncSync(fd);
    hash.update(line);
  }
  return {
    append(event) {
      if (state !== 'OPEN') throw new Error('journal closed');
      if (loss) return false;
      try {
        const size = Buffer.byteLength(JSON.stringify(event)) + 1;
        if (size > MAX_ROW_BYTES || bytes + size > maxBytes - FOOTER_RESERVE) {
          loss = 'JOURNAL_LIMIT';
          return false;
        }
        write(event);
        rows++;
        return true;
      } catch {
        loss = 'JOURNAL_WRITE_FAILED';
        return false;
      }
    },
    markLoss(reason) {
      if (state !== 'OPEN' || !RECORDED_LOSSES.includes(reason)) throw new TypeError('invalid journal loss');
      loss ??= reason;
    },
    finish() {
      if (state !== 'OPEN') return {state, loss, rows, bytes, sha256};
      try {
        // A failed write may have left an incomplete line. Leave it untouched.
        if (loss !== 'JOURNAL_WRITE_FAILED') {
          write({journal_end: true, rows, loss});
          sha256 = hash.digest('hex');
        }
        state = loss ? 'PARTIAL' : 'FLUSHED';
      } catch {
        loss = 'JOURNAL_FLUSH_FAILED';
        state = 'PARTIAL';
      } finally {
        try { fs.closeSync(fd); } catch {
          loss = 'JOURNAL_CLOSE_FAILED';
          state = 'PARTIAL';
        }
      }
      return {state, loss, rows, bytes, sha256};
    },
  };
}

function readJournal(path, receipt) {
  const fd = fs.openSync(path, 'r');
  const buffer = Buffer.alloc(MAX_BYTES + 1);
  let size = 0;
  try {
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (size > MAX_BYTES) return {events: [], quality: 'INVALID', reason: 'JOURNAL_LIMIT'};
  const bytes = buffer.subarray(0, size);
  const lines = bytes.toString('utf8').split('\n');
  const fragment = lines.pop();
  const events = [];
  let footer;
  for (const line of lines) {
    if (footer || Buffer.byteLength(line) + 1 > MAX_ROW_BYTES) {
      return {events, quality: 'INVALID', reason: 'JOURNAL_STRUCTURE'};
    }
    try {
      const row = JSON.parse(line);
      if (row?.journal_end === true) footer = row;
      else events.push(row);
    } catch {
      return {events, quality: 'INVALID', reason: 'INVALID_JSONL'};
    }
  }
  if (footer && (fragment || footer.rows !== events.length ||
      ![null, ...RECORDED_LOSSES].includes(footer.loss))) {
    return {events, quality: 'INVALID', reason: 'JOURNAL_FOOTER'};
  }
  if (!footer || footer.loss) return {events, quality: 'PARTIAL', reason: receipt?.loss ?? footer?.loss ?? 'JOURNAL_UNTERMINATED'};
  if (receipt?.state !== 'FLUSHED') {
    return {events, quality: 'PARTIAL', reason: receipt?.loss ?? 'JOURNAL_RECEIPT_MISSING'};
  }
  if (receipt.loss !== null || receipt.rows !== events.length || receipt.bytes !== size ||
      receipt.sha256 !== createHash('sha256').update(bytes).digest('hex')) {
    return {events, quality: 'INVALID', reason: 'JOURNAL_RECEIPT_MISMATCH'};
  }
  return {events, quality: 'COMPLETE', reason: null};
}

module.exports = {openJournal, readJournal};
