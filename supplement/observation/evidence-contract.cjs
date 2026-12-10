'use strict';

const fs = require('node:fs');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');

const isClock = (value) => typeof value === 'string' && /^(0|[1-9]\d{0,29})$/.test(value);

function readEvidenceFile(filename) {
  const maximum = 2 * 1024 * 1024;
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maximum) throw new Error('invalid evidence file or size limit exceeded');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== stat.size) throw new Error('evidence size changed during read');
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function describe(bytes) {
  return {bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')};
}

function parseJournal(bytes) {
  const contents = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  if (contents === '') return [];
  const rows = contents.split('\n');
  if (rows.pop() !== '') throw new Error('journal contains an unfinished line');
  return rows.map((line) => {
    const row = JSON.parse(line);
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('invalid journal row');
    return row;
  });
}

function checkReceipt(receipt, {manifest, identity, primary, rows}) {
  if (!receipt) return {bytes: 'UNKNOWN', identity: 'UNKNOWN', errors: ['RECEIPT_UNAVAILABLE']};
  const errors = [];
  const validBytes = manifest && primary && Object.values(manifest).every(Boolean) &&
    isDeepStrictEqual(manifest, receipt.capture?.manifest) &&
    primary.bytes === receipt.bytes && primary.sha256 === receipt.sha256;
  const missing = !manifest || !primary || !Object.values(manifest).every(Boolean);
  if (missing) errors.push('REQUIRED_FILE_UNAVAILABLE');
  else if (!validBytes) errors.push('RECEIPT_BYTES_MISMATCH');
  const validIdentity = rows === receipt.rows && Object.entries(identity).every(([key, value]) =>
    typeof value === 'string' && value.length > 0 && receipt[key] === value);
  if (!validIdentity) errors.push('RECEIPT_IDENTITY_MISMATCH');
  return {bytes: missing ? 'UNKNOWN' : validBytes ? 'PASS' : 'FAIL', identity: validIdentity ? 'PASS' : 'FAIL', errors};
}

function evaluateWindow({request, receive, end, boundary, deadlineMs}) {
  const sameClock = (point) => point && request && typeof request.clock === 'string' && request.clock &&
    point.clock === request.clock && isClock(point.ns);
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || !sameClock(request)) return 'UNKNOWN';
  if (end && (!sameClock(end) || BigInt(end.ns) < BigInt(request.ns))) return 'UNKNOWN';
  const limit = BigInt(request.ns) + BigInt(deadlineMs) * 1_000_000n;
  if (receive) {
    if (!sameClock(receive) || !end || BigInt(receive.ns) < BigInt(request.ns) ||
        BigInt(receive.ns) > BigInt(end.ns)) return 'UNKNOWN';
    return BigInt(receive.ns) <= limit ? 'WITHIN' : 'AFTER';
  }
  if (boundary === 'INTERRUPTED') return 'INTERRUPTED';
  if (!end || boundary !== 'CLEAN' || BigInt(end.ns) < limit) return 'UNKNOWN';
  return 'NOT_OBSERVED_BY_END';
}

module.exports = {checkReceipt, describe, evaluateWindow, isClock, parseJournal, readEvidenceFile};
