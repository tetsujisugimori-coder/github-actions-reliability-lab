import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {openJournal, recorder, replay} from '../r6a/core.ts';
import {noticeVerdict, plans, wireGuard} from './protocol.ts';
import type {Mode, Stage, TrialPlan} from './protocol.ts';
import type {Payload, Event, Receipt} from '../r6a/core.ts';

const makeTrial = (mode: Mode = 'browser'): TrialPlan => ({
  scope: 'scope1', windowMs: 100, target: 'browser', mode,
  identity: {experiment: 'r6b', executionId: 'run1', testId: 'b', attempt: 1,
    commit: 'base', tree: 'tree', environmentFingerprint: 'env', mountId: 'mount', operationId: 'close'},
});
const pack = (rows: readonly Event[]) => {
  const bytes = Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join(''));
  return {bytes, receipt: {rows: rows.length, bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex')}};
};
function fixture(trial = makeTrial(), listener: Payload = {listener: trial.mode !== 'masked'}) {
  const plan = plans(trial);
  const parent: Event[] = [], local: Event[] = [];
  let receiverNs = 0n;
  let sourceNs = 1000;
  let wire = 0;
  const emit = recorder(plan.supervisor, row => parent.push(row),
    () => String(receiverNs += 1_000_000n));
  const write = recorder(plan.primary, row => local.push(row), () => String(sourceNs));
  let windowSeen = false;
  const own = (stage: string, payload: Payload = {}) => {
    if (stage === 'window.elapsed') {
      windowSeen = true;
      payload = {windowMs: trial.windowMs, ...payload};
    }
    emit('supervisor', trial.target, stage, payload);
  };
  const log = (stage: Stage, payload: Payload = {}) =>
    emit('observer', trial.target, stage, {scope: trial.scope, seq: ++wire, ...payload}, 'test', String(++sourceNs));
  log('armed', listener);
  log('request');
  const capture = () => {
    log('received');
    const callbackNs = String(sourceNs);
    log('converted');
    write('observer', trial.target, 'notice', {scope: trial.scope, callbackNs});
    log('persisted');
  };
  const close = () => log('close.result', {ok: true});
  const finish = () => {
    const {receipt} = pack(local);
    log('complete', {...receipt});
    own('observer.exit', {code: 0, signal: null});
    if (!windowSeen) own('window.elapsed');
    return receipt;
  };
  const verdict = (receipt: Receipt | null = null, legacyPilot = false) => {
    const result = pack(parent);
    return noticeVerdict(trial, result.bytes, result.receipt, pack(local).bytes, receipt, {legacyPilot});
  };
  return {capture, close, finish, verdict, log, own, local, parent,
    jump: (deltaNs: bigint) => {receiverNs += deltaNs;}};
}
test('complete notice requires matching receipt, verified primary rows and notice in the window', () => {
  const c = fixture(); c.capture(); c.close(); const rec = c.finish();
  assert.equal(c.verdict(rec).path, 'COMPLETE');
  assert.equal(c.verdict(rec).firstActualTarget, 'UNKNOWN');
  assert.equal(c.verdict(rec).targetApi, 'PASS');
  assert.equal(c.verdict().path, 'PRIMARY_UNVERIFIED');
  c.local[0]!.payload.callbackNs = '99';
  assert.equal(c.verdict(rec).path, 'PATH_ERROR');
});
test('observer exit after durable receive distinguishes loss of its primary writer', () => {
  const c = fixture(); c.log('received'); c.own('observer.exit', {code: 84, signal: null});
  c.own('window.elapsed');
  const verdict = c.verdict();
  assert.equal(verdict.path, 'WITNESS_BEFORE_PRIMARY_LOSS');
  assert.equal(verdict.targetApi, 'UNKNOWN');
  assert.equal(verdict.primaryStorage, 'INTERRUPTED');
});
test('OS exit, target closure and missing notification are independent', () => {
  const c = fixture(); c.close(); c.log('browser.exit', {code: 0, signal: null});
  c.jump(100_000_000n); c.own('window.elapsed'); const result = c.verdict(c.finish());
  assert.equal(result.path, 'WITNESS_DEADLINE');
  assert.equal(result.browserOwnedExit, 'PASS');
  assert.equal(result.targetApi, 'PASS');
});
test('late child delivery remains late even if the full primary file is present', () => {
  const c = fixture(); c.jump(150_000_000n); c.capture(); c.close();
  const result = c.verdict(c.finish());
  assert.equal(result.matchedNotice, true);
  assert.equal(result.path, 'WITNESS_LATE');
});
test('intentionally disabled listener is distinct from a missing witness', () => {
  const c = fixture(makeTrial('masked')); c.close(); c.own('window.elapsed');
  assert.equal(c.verdict(c.finish()).path, 'DISABLED_CONTROL');
});
test('explicit primary write error is distinguishable from process interruption', () => {
  const c = fixture(); c.log('received'); c.log('converted'); c.log('write.error'); c.close();
  c.own('observer.exit', {code: 83, signal: null});
  c.own('window.elapsed');
  assert.equal(c.verdict().path, 'PRIMARY_WRITE_ERROR');
});
test('rejects wrong run, impossible order, duplicate receipt and wrong target', () => {
  const guard = wireGuard(makeTrial());
  const row = {scope: 'scope1', target: 'browser', seq: 1, monoNs: '11', listener: true, stage: 'armed'};
  assert.throws(() => guard({...row, scope: 'unrelated'}));
  assert.throws(() => guard({...row, target: 'page'}));
  assert.equal(guard(row).stage, 'armed');
  assert.throws(() => guard({...row, seq: 2, stage: 'persisted'}));
  assert.throws(() => guard({...row, seq: 2}));
  assert.throws(() => guard({...row, seq: 2, monoNs: '10', stage: 'request'}));
  assert.equal(guard({...row, seq: 2, stage: 'request'}).stage, 'request');
});
test('offline replay rejects impossible stage order after a valid transport receipt', () => {
  const c = fixture();
  c.log('persisted');
  c.close();
  assert.equal(c.verdict(c.finish()).path, 'PATH_ERROR');
});
test('interim checkpoint covers exact old prefix and later close covers all bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r6b-checkpoint-'));
  try {
    const path = join(dir, 'journal');
    const {primary} = plans(makeTrial());
    const journal = openJournal(path);
    const emit = recorder(primary, journal.append);
    emit('observer', 'browser', 'notice');
    const before = journal.checkpoint();
    emit('observer', 'browser', 'test');
    const done = journal.close();
    const bytes = readFileSync(path);
    assert.equal(replay(primary, bytes.subarray(0, before.bytes), before).storage, 'OBSERVED');
    assert.equal(replay(primary, bytes, before).storage, 'PATH_ERROR');
    assert.equal(replay(primary, bytes, done).storage, 'OBSERVED');
    assert.throws(() => journal.checkpoint());
  } finally {rmSync(dir, {recursive: true, force: true});}
});

test('rejects milestone after observer exit even with a valid hash', () => {
  const c = fixture();
  c.own('observer.exit', {code: 0, signal: null});
  c.capture(); c.close();
  const outcome = c.verdict(c.finish());
  assert.equal(outcome.path, 'PATH_ERROR');
  assert.equal(outcome.targetApi, 'UNKNOWN');
});
test('disabled listener cannot send a received witness', () => {
  const c = fixture(makeTrial('masked'));
  c.capture(); c.close();
  const outcome = c.verdict(c.finish());
  assert.equal(outcome.path, 'PATH_ERROR');
  assert.equal(outcome.targetApi, 'UNKNOWN');
});

test('window mismatch cannot convert late receive into an apparent success', () => {
  const c = fixture();
  c.jump(150_000_000n);
  c.capture(); c.close(); c.own('window.elapsed', {windowMs: 500});
  const outcome = c.verdict(c.finish());
  assert.equal(outcome.path, 'PATH_ERROR');
  assert.equal(outcome.targetApi, 'UNKNOWN');
});

function pilotTrial(mode: Mode = 'browser') {
  const trial = makeTrial(mode);
  Object.assign(trial.identity, {
    experiment: 'R6-B-supervisor',
    commit: 'cac3f45388880ef3bb84afe4507c47efa1f149b1',
    tree: 'c4ade1896a643f706c454ac3b11bf920b4eec0ff',
  });
  return trial;
}

test('initial pilot replay reads a missing listener flag without certifying capability', () => {
  const trial = pilotTrial();
  const c = fixture(trial, {});
  c.capture(); c.close();
  const receipt = c.finish();
  assert.equal(c.verdict(receipt).path, 'PATH_ERROR');
  const result = c.verdict(receipt, true);
  assert.equal(result.path, 'COMPLETE');
  assert.equal(result.listenerCapability, 'LEGACY_UNVERIFIED');
  assert.throws(() => wireGuard(trial)({scope: trial.scope, target: trial.target, seq: 1,
    monoNs: '11', stage: 'armed'}), /listener capability/);
});

test('an unrelated identity cannot opt in and an explicit contradiction still fails', () => {
  assert.throws(() => fixture(makeTrial(), {}).verdict(null, true), /initial R6-B pilot/);
  for (const listener of [false, null, 'true']) {
    const c = fixture(pilotTrial(), {listener});
    c.capture(); c.close();
    assert.equal(c.verdict(c.finish(), true).path, 'PATH_ERROR');
  }
  const masked = fixture(pilotTrial('masked'), {});
  masked.capture(); masked.close();
  assert.equal(masked.verdict(masked.finish(), true).path, 'PATH_ERROR');
});

test('timer flags cannot prove the receiver reached its deadline', () => {
  const c = fixture(); c.close(); c.own('window.elapsed');
  assert.equal(c.verdict(c.finish()).path, 'WITNESS_UNKNOWN');
});
test('the supervisor timer does not extend an exited listener', () => {
  const c = fixture(); c.close();
  c.log('complete', pack([]).receipt);
  c.own('observer.exit', {code: 0, signal: null});
  c.jump(100_000_000n); c.own('window.elapsed');
  assert.equal(c.verdict(pack([]).receipt).path, 'WITNESS_INTERRUPTED');
});

test('cleanup timers and setup arrivals cannot prove a test-phase observation', () => {
  for (const phase of ['setup', 'cleanup'] as const) {
    const c = fixture();
    if (phase === 'setup') c.capture();
    c.close(); c.jump(100_000_000n); c.own('window.elapsed');
    const rec = c.finish();
    const altered = c.parent.find(row => row.type === (phase === 'setup' ? 'received' : 'window.elapsed'));
    altered!.phase = phase;
    assert.equal(c.verdict(rec).path, 'PATH_ERROR');
  }
});
