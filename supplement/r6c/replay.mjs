import {createHash} from 'node:crypto';
import {replay} from '../r6a/core.ts';
import {verifyCheckpoints} from '../r6b/checkpoints.ts';
import {plans} from '../r6b/protocol.ts';
import webkit from '../observation/evidence-contract.cjs';

export const deadlineMs = 250;
const limit = 96 * 1024;
const endKinds = new Set(['CLEAN', 'CUTOFF', 'INTERRUPTED']);
const sources = new Map([
  ['request', 'observer'],
  ['received', 'observer'],
  ['operation.result', 'observer'],
  ['observation.end', 'supervisor'],
]);

function completeLines(bytes) {
  return bytes.subarray(0, bytes.lastIndexOf(10) + 1);
}

function fileReceipt(bytes, receipt) {
  if (receipt == null) return 'UNKNOWN';
  const lines = bytes.reduce((count, byte) => count + Number(byte === 10), 0);
  const exact = receipt.bytes === bytes.length && receipt.rows === lines &&
    receipt.sha256 === createHash('sha256').update(bytes).digest('hex');
  return exact ? 'PASS' : 'FAIL';
}

function canonicalRows(bytes) {
  const rows = webkit.parseJournal(bytes);
  const canonical = rows.map(row => JSON.stringify(row) + '\n').join('');
  if (!bytes.equals(Buffer.from(canonical))) throw new Error('noncanonical R6-C journal');
  return rows;
}

function terminalReplay(plan, trial, bytes) {
  canonicalRows(bytes);
  const ledger = replay(plan, bytes, null);
  if (ledger.errors.length) throw new Error(ledger.errors[0]);
  const events = new Map();
  for (const row of ledger.rows) {
    const known = sources.get(row.type);
    if (!known || known !== row.source || row.phase !== 'test' || row.payload.scope !== trial.scope ||
        events.has(row.type) || events.has('observation.end') ||
        (row.type !== 'request' && !events.has('request')) ||
        (row.source === 'supervisor' && row.sourceNs !== row.receivedNs) ||
        (row.type === 'operation.result' && typeof row.payload.ok !== 'boolean') ||
        (row.type === 'observation.end' && !endKinds.has(row.payload.kind))) {
      throw new Error('invalid R6-C event or terminal order');
    }
    events.set(row.type, row);
  }
  return {events, rows: ledger.rows};
}

// The caller supplies the prior trial plan. Reports are inputs to compare, never
// sources of timing, operation, or checkpoint evidence.
export function replayTrial(trial, {journal, journalReceipt = null, index, indexReceipt = null, claimedWindow = null}) {
  const {identity} = trial;
  const labels = ['executionId', 'testId', 'environmentFingerprint', 'mountId', 'operationId'];
  const hash = /^[a-f0-9]{40}$/;
  if (trial.windowMs !== deadlineMs || typeof trial.scope !== 'string' || !trial.scope ||
      !['page', 'context', 'browser'].includes(trial.target) ||
      identity?.experiment !== 'R6-C-supervisor' ||
      !Number.isSafeInteger(identity.attempt) || identity.attempt < 1 ||
      typeof identity.commit !== 'string' || !hash.test(identity.commit) ||
      typeof identity.tree !== 'string' || !hash.test(identity.tree) ||
      !labels.every(key => typeof identity[key] === 'string' && identity[key].trim())) {
    throw new Error('R6-C requires its own prior plan and fixed 250 ms window');
  }
  if (![journal, index].every(bytes => Buffer.isBuffer(bytes) && bytes.length <= limit)) {
    throw new Error('R6-C journal or index exceeds the input limit');
  }
  const byteIntegrity = {journal: fileReceipt(journal, journalReceipt), index: fileReceipt(index, indexReceipt)};
  let checkpoint = {status: 'UNAVAILABLE', verifiedRows: 0, verifiedBytes: 0};
  let operation = 'UNKNOWN';
  let derivedWindow = 'UNKNOWN';
  let termination = 'UNKNOWN';
  let path = 'INTERRUPTED';
  let evidence = 'PARTIAL';
  let error = null;
  try {
    if (Object.values(byteIntegrity).includes('FAIL')) throw new Error('file receipt mismatch');
    const checkpointRows = canonicalRows(indexReceipt ? index : completeLines(index));
    if (journalReceipt) canonicalRows(journal);
    checkpoint = verifyCheckpoints(trial, journal, index, indexReceipt);
    if (checkpoint.status === 'PATH_ERROR') throw new Error('checkpoint index mismatch');
    const sealed = checkpoint.status === 'COMPLETE' &&
      Object.values(byteIntegrity).every(status => status === 'PASS');
    const trusted = journal.subarray(0, checkpoint.verifiedBytes);
    const {events, rows} = terminalReplay(plans(trial).supervisor, trial, trusted);
    if (rows.some((row, i) => {
      const entry = checkpointRows[i];
      const clock = BigInt(entry.receivedNs);
      const next = rows[i + 1];
      return entry.phase !== 'test' || entry.sourceNs !== entry.receivedNs ||
        clock < BigInt(row.receivedNs) || (next && clock > BigInt(next.receivedNs));
    })) throw new Error('checkpoint precedes its journal event or has contradictory clock samples');
    const request = events.get('request');
    const receive = events.get('received');
    const terminal = events.get('observation.end');
    const result = events.get('operation.result');
    const point = row => row && ({clock: row.receiverClock, ns: row.receivedNs});
    if (sealed && !terminal) throw new Error('missing observation terminal');
    termination = sealed ? terminal.payload.kind : 'INTERRUPTED';
    derivedWindow = webkit.evaluateWindow({request: point(request), receive: point(receive),
      end: point(terminal ?? rows.at(-1)), boundary: termination === 'CUTOFF' ? 'CLEAN' : termination, deadlineMs});
    if (derivedWindow === 'UNKNOWN' && termination === 'CUTOFF') derivedWindow = 'CUTOFF';
    if (result?.payload.ok === false) operation = 'FAIL';
    else if (result?.payload.ok === true && sealed && termination === 'CLEAN') operation = 'PASS';
    evidence = sealed ? 'COMPLETE' : 'PARTIAL';
    path = sealed && termination !== 'INTERRUPTED' ? 'VERIFIED' : 'INTERRUPTED';
    if (claimedWindow !== null && derivedWindow !== claimedWindow) throw new Error('reported window disagrees with replay');
  } catch (failure) {
    path = 'PATH_ERROR';
    evidence = 'PARTIAL';
    error = failure.message;
  }
  return {window: path === 'PATH_ERROR' ? 'UNKNOWN' : derivedWindow, derivedWindow, claimedWindow,
    termination, operation, path, evidence, byteIntegrity, checkpoint, error,
    internalEmission: 'UNKNOWN', originAuthenticity: 'UNKNOWN', cause: 'UNKNOWN'};
}
