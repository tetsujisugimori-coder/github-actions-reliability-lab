import {createHash} from 'node:crypto';
import {evaluateWindow} from '../observation/evidence-contract.cjs';
import {observe, replay, targetVerdict} from '../r6a/core.ts';
import type {Identity, Plan, Receipt} from '../r6a/core.ts';

export type Target = 'page' | 'context' | 'browser';
export type Mode = 'browser' | 'server' | 'masked' | 'fixture-interrupt' | 'fixture-late' | 'fixture-save-error';
export type Stage = 'armed' | 'request' | 'received' | 'converted' | 'persisted' |
  'close.result' | 'browser.exit' | 'write.error' | 'complete';
const stages: readonly Stage[] = ['armed', 'request', 'received', 'converted', 'persisted',
  'close.result', 'browser.exit', 'write.error', 'complete'];
const rank: readonly Stage[] = ['armed', 'request', 'received', 'converted', 'persisted'];
const allowedBeforeComplete: readonly Stage[] = ['close.result', 'browser.exit', 'write.error'];
const milestone = (stage: Stage) => rank.includes(stage);
const before = (stage: Stage) => rank[rank.indexOf(stage) - 1];
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const object = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

// The initial archived pilot predates the explicit listener witness.
const pilotCommit = 'cac3f45388880ef3bb84afe4507c47efa1f149b1';
const pilotTree = 'c4ade1896a643f706c454ac3b11bf920b4eec0ff';

export interface TrialPlan {
  scope: string;
  identity: Identity;
  target: Target;
  mode: Mode;
  windowMs: number;
}

export interface Witness {
  scope: string;
  seq: number;
  monoNs: string;
  stage: Stage;
  target: Target;
  ok?: boolean;
  listener?: boolean;
  code?: number | null;
  signal?: string | null;
  receipt?: Receipt;
}

export function plans(trial: TrialPlan) {
  const base = {identity: trial.identity, profile: 'full', execution: 'ran'} as const;
  const supervisor: Plan = {...base, receiverClock: 'supervisor-monotonic', sources: {
    observer: {clock: 'observer-monotonic', targets: [trial.target]},
    supervisor: {clock: 'supervisor-monotonic', targets: [trial.target]},
  }};
  const primary: Plan = {...base, receiverClock: 'observer-monotonic', sources: {
    observer: {clock: 'observer-monotonic', targets: [trial.target]},
  }};
  return {supervisor, primary};
}

export function wireGuard(trial: TrialPlan) {
  return witnessGuard(trial, false);
}

function witnessGuard(trial: TrialPlan, legacyPilot: boolean) {
  let seq = 0;
  let mono = 0n;
  const seen = new Set<Stage>();
  return (candidate: unknown): Witness => {
    const row = candidate;
    if (!object(row) || row.scope !== trial.scope || row.target !== trial.target ||
      row.seq !== seq + 1 || typeof row.monoNs !== 'string' || !/^[0-9]{1,25}$/.test(row.monoNs) ||
      BigInt(row.monoNs) < mono || typeof row.stage !== 'string' || !stages.includes(row.stage as Stage)) {
      throw new Error('Invalid witness scope, sequence, clock or stage');
    }
    const stage = row.stage as Stage;
    if (trial.mode === 'masked' && ['received', 'converted', 'persisted'].includes(stage)) {
      throw new Error('Witness from a disabled listener');
    }
    const predecessor = before(stage);
    if (seen.has(stage) || seen.has('complete') ||
      (milestone(stage) && predecessor !== undefined && !seen.has(predecessor)) ||
      (allowedBeforeComplete.includes(stage) && !seen.has('request') && stage !== 'write.error') ||
      (stage === 'complete' && !seen.has('close.result'))) throw new Error('Invalid witness order');
    if (stage === 'armed' && row.listener !== (trial.mode !== 'masked') &&
      !(legacyPilot && !Object.hasOwn(row, 'listener'))) throw new Error('Invalid listener capability');
    if (stage === 'close.result' && typeof row.ok !== 'boolean') throw new Error('Invalid close result');
    if (stage === 'browser.exit' && !(
      (typeof row.code === 'number' && Number.isSafeInteger(row.code) && row.signal === null) ||
      (row.code === null && typeof row.signal === 'string' && /^SIG[A-Z0-9]+$/.test(row.signal))
    )) throw new Error('Invalid browser exit');
    if (stage === 'complete') {
      const receipt = row.receipt;
      if (!object(receipt) || typeof receipt.bytes !== 'number' || !Number.isSafeInteger(receipt.bytes) ||
        receipt.bytes < 0 || typeof receipt.rows !== 'number' || !Number.isSafeInteger(receipt.rows) ||
        receipt.rows < 0 || typeof receipt.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.sha256)) {
        throw new Error('Invalid primary journal receipt');
      }
    }
    seq += 1;
    mono = BigInt(row.monoNs);
    seen.add(stage);
    return row as unknown as Witness;
  };
}

export function noticeVerdict(trial: TrialPlan, supervisorBytes: Buffer, supervisorReceipt: Receipt | null,
  primaryBytes: Buffer, primaryReceipt: Receipt | null, {legacyPilot = false} = {}) {
  if (legacyPilot && (trial.identity.experiment !== 'R6-B-supervisor' ||
    trial.identity.commit !== pilotCommit || trial.identity.tree !== pilotTree)) {
    throw new Error('Legacy replay requires the initial R6-B pilot identity');
  }
  const {supervisor, primary} = plans(trial);
  const ledger = replay(supervisor, supervisorBytes, supervisorReceipt);
  const local = replay(primary, primaryBytes, primaryReceipt);
  const observeWitness = (stage: Stage) => observe(ledger, supervisor,
    {source: 'observer', target: trial.target, type: stage});
  const close = observeWitness('close.result');
  const requested = observeWitness('request');
  const received = observeWitness('received');
  const converted = observeWitness('converted');
  const persisted = observeWitness('persisted');
  const primaryNotice = observe(local, primary, {source: 'observer', target: trial.target, type: 'notice'});
  const observerExit = observe(ledger, supervisor, {source: 'supervisor', target: trial.target, type: 'observer.exit'});
  const validateWire = witnessGuard(trial, legacyPilot);
  let legacyListener = false;
  let invalidWire = ledger.rows.some(row => row.phase !== 'test' ||
    ['wire.rejected', 'supervisor.timeout', 'ack.error'].includes(row.type));
  const supervisorExits = ledger.rows.filter(row => row.source === 'supervisor' && row.type === 'observer.exit');
  const exitSequence = supervisorExits[0]?.receivedSeq ?? Infinity;
  if (supervisorExits.length > 1) invalidWire = true;
  for (const row of ledger.rows.filter(event => event.source === 'observer')) {
    if (row.receivedSeq > exitSequence) invalidWire = true;
    const {bytes, rows, sha256, ...witnessPayload} = row.payload;
    try {
      const witness = validateWire({...witnessPayload, stage: row.type, target: row.target, monoNs: row.sourceNs,
        ...(row.type === 'complete' ? {receipt: {bytes, rows, sha256}} : {})});
      if (witness.stage === 'armed' && !Object.hasOwn(witness, 'listener')) legacyListener = true;
    } catch {invalidWire = true;}
  }
  const exitBeforeComplete = observerExit.rows.length === 1 && !ledger.rows.some(row => row.type === 'complete');
  const callbackNs = received.rows[0]?.sourceNs;
  const windows = ledger.rows.filter(row => row.source === 'supervisor' && row.type === 'window.elapsed');
  if ((requested.rows.length === 1 && windows.length !== 1) ||
    windows.some(row => row.payload.windowMs !== trial.windowMs)) invalidWire = true;
  const actual = !invalidWire && requested.coverage === 'OBSERVED'
    ? targetVerdict(supervisor, close, row => typeof row.payload.ok === 'boolean' ? row.payload.ok : undefined)
    : 'UNKNOWN';
  const browserExit = observeWitness('browser.exit');
  const browserExitedNormally = invalidWire ? 'UNKNOWN' : targetVerdict(supervisor, browserExit, row =>
    row.payload.code === 0 && row.payload.signal === null);
  const completed = observeWitness('complete');
  const receiptMatchesWitness = primaryReceipt !== null && completed.coverage === 'OBSERVED' &&
    completed.rows[0]?.payload.bytes === primaryReceipt.bytes &&
    completed.rows[0]?.payload.rows === primaryReceipt.rows &&
    completed.rows[0]?.payload.sha256 === primaryReceipt.sha256 &&
    primaryReceipt.sha256 === digest(primaryBytes);
  const matchedNotice = primaryNotice.coverage === 'OBSERVED' && callbackNs !== undefined &&
    primaryNotice.rows[0]?.payload.scope === trial.scope &&
    primaryNotice.rows[0]?.payload.callbackNs === callbackNs;
  const request = requested.rows[0];
  const arrival = received.rows[0];
  const exit = supervisorExits[0];
  const window = windows[0];
  const point = (row: typeof request) => row && ({clock: row.receiverClock, ns: row.receivedNs});
  // Once the listener exits, the supervisor timer alone cannot extend its coverage.
  const boundary = exit && (!window || exit.receivedSeq < window.receivedSeq) ? 'INTERRUPTED' : 'CLEAN';
  const end = boundary === 'INTERRUPTED' ? exit : ledger.rows.at(-1);
  const timing = ledger.storage === 'OBSERVED' && !invalidWire
    ? evaluateWindow({request: point(request), receive: point(arrival), end: point(arrival ? ledger.rows.at(-1) : end),
      boundary, deadlineMs: trial.windowMs}) : 'UNKNOWN';
  const withinDeadline = timing === 'WITHIN';
  let path: string;
  if (ledger.storage !== 'OBSERVED' || invalidWire || local.storage === 'PATH_ERROR') path = 'PATH_ERROR';
  else if (trial.mode === 'masked') path = 'DISABLED_CONTROL';
  else if (observeWitness('write.error').coverage === 'OBSERVED') path = 'PRIMARY_WRITE_ERROR';
  else if (exitBeforeComplete) path = callbackNs === undefined ? 'OBSERVER_ENDED_BEFORE_WITNESS' :
    (persisted.coverage === 'OBSERVED' ? 'OBSERVER_ENDED_WITHOUT_FINAL_RECEIPT' : 'WITNESS_BEFORE_PRIMARY_LOSS');
  else if (!callbackNs) path = timing === 'NOT_OBSERVED_BY_END' && window && request &&
    BigInt(window.receivedNs) - BigInt(request.receivedNs) >= BigInt(trial.windowMs) * 1_000_000n
    ? 'WITNESS_DEADLINE' : timing === 'INTERRUPTED' ? 'WITNESS_INTERRUPTED' : 'WITNESS_UNKNOWN';
  else if (!withinDeadline) path = 'WITNESS_LATE';
  else if (converted.coverage !== 'OBSERVED' || persisted.coverage !== 'OBSERVED' ||
    !receiptMatchesWitness || !matchedNotice) path = 'PRIMARY_UNVERIFIED';
  else path = 'COMPLETE';
  return {targetApi: actual, browserOwnedExit: browserExitedNormally, observerExit: observerExit.rows[0]?.payload ?? null,
    path, supervisorStorage: ledger.storage, primaryStorage: local.storage,
    withinDeadline, matchedNotice, receiptMatchesWitness, firstActualTarget: 'UNKNOWN', cause: 'UNKNOWN',
    ...(legacyListener && !invalidWire && ledger.storage === 'OBSERVED' ? {listenerCapability: 'LEGACY_UNVERIFIED' as const} : {})};
}
