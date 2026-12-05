import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {openJournal, observe, recorder, replay, targetVerdict} from './core.ts';
import type {Event, Plan, Receipt} from './core.ts';
import {operationDeadline, stopGeneration, termination, visibilityBoundary} from './adapters.ts';

const plan: Plan = {
  identity: {experiment: 'test', executionId: 'r1', testId: 'e', attempt: 1, commit: 'c',
    tree: 't', environmentFingerprint: 'f', mountId: 'm', operationId: 'stop'},
  profile: 'full', execution: 'ran', receiverClock: 'host',
  sources: {host: {clock: 'host', targets: ['browser', 'other', 'operation']},
    process: {clock: 'exit', targets: ['owned']}},
};

function fixture() {
  const events: Event[] = [];
  let tick = 0;
  const emit = recorder(plan, row => events.push(row), () => String(++tick));
  const request = () => emit('host', 'browser', 'stop.request');
  const notice = () => emit('host', 'browser', 'browser.disconnected');
  const exit = (code = 0) => emit('process', 'owned', 'process.exit', {code, signal: null}, 'test', '18000');
  const data = (complete = true, override?: Receipt, replayPlan = plan) => {
    const bytes = Buffer.from(events.map(row => JSON.stringify(row) + '\n').join(''));
    return replay(replayPlan, bytes, complete ? override ??
      {bytes: bytes.length, rows: events.length, sha256: createHash('sha256').update(bytes).digest('hex')} : null);
  };
  return {events, emit, request, notice, exit, data};
}

test('OS exit only preserves independent target PASS and evidence FAIL', () => {
  const f = fixture(); f.request(); f.exit();
  assert.deepEqual(termination(plan, f.data(), 'zero'), {
    os: 'PASS', notification: 'MISSING', observationCompleteness: 'FAIL',
    operation: 'UNKNOWN', firstActualTarget: 'UNKNOWN', cause: 'UNKNOWN'});
});
test('disconnect alone leaves OS UNKNOWN', () => {
  const f = fixture(); f.request(); f.notice();
  assert.equal(termination(plan, f.data(), 'zero').os, 'UNKNOWN');
  assert.equal(termination(plan, f.data(), 'zero').observationCompleteness, 'PASS');
});
test('callback observed by supervisor but no persisted record is incomplete', () => {
  const f = fixture(); f.request(); f.exit();
  assert.equal(termination(plan, f.data(false), 'zero').notification, 'INTERRUPTED');
  assert.equal(termination(plan, f.data(false), 'zero').os, 'UNKNOWN');
});
test('deadline classifies both late and missing through the window', () => {
  const f = fixture(); f.request(); f.exit();
  assert.equal(termination(plan, f.data(), 'zero', '2').notification, 'DEADLINE');
  f.notice();
  assert.equal(termination(plan, f.data(), 'zero', '2').notification, 'DEADLINE');
  assert.equal(termination(plan, f.data(), 'zero', '3').notification, 'OBSERVED');
});
test('other browser is ignored and a foreign operation makes the journal invalid', () => {
  const f = fixture(); f.request(); f.emit('host', 'other', 'browser.disconnected');
  assert.equal(termination(plan, f.data(), 'zero').notification, 'MISSING');
  f.notice(); f.events[2]!.identity = {...plan.identity, operationId: 'other-op'};
  assert.equal(termination(plan, f.data(), 'zero').notification, 'PATH_ERROR');
});
test('without a request, or with only a preceding callback, correlation is not established', () => {
  const f = fixture(); f.notice();
  assert.equal(termination(plan, f.data(), 'zero').observationCompleteness, 'UNKNOWN');
  f.request();
  assert.equal(termination(plan, f.data(), 'zero').notification, 'MISSING');
});
test('duplicate disconnect is a path fault', () => {
  const f = fixture(); f.request(); f.notice(); f.notice();
  assert.equal(termination(plan, f.data(), 'zero').notification, 'PATH_ERROR');
});
test('source-clock numerals never determine which target ended first', () => {
  const f = fixture(); f.request(); f.notice(); f.exit();
  assert.equal(termination(plan, f.data(), 'zero').firstActualTarget, 'UNKNOWN');
});
test('known target fail survives observer interruption', () => {
  const f = fixture(); f.request(); f.exit(37);
  assert.equal(termination(plan, f.data(false), 'zero').os, 'FAIL');
});
test('abnormal operation and complete notification coexist', () => {
  const f = fixture(); f.request(); f.exit(37); f.notice();
  assert.equal(termination(plan, f.data(), 'zero').os, 'FAIL');
  assert.equal(termination(plan, f.data(), 'zero').observationCompleteness, 'PASS');
});
test('recovery receipt mismatch is evidence failure', () => {
  const f = fixture(); f.request(); f.notice();
  const outcome = termination(plan, f.data(true, {bytes: 1, rows: 2, sha256: 'bad'}), 'zero');
  assert.equal(outcome.notification, 'PATH_ERROR');
  assert.equal(outcome.observationCompleteness, 'FAIL');
});
test('off has an OS endpoint but lacks disconnect capability', () => {
  const f = fixture(); f.request(); f.exit();
  const off = {...plan, profile: 'off'} as const;
  const outcome = termination(off, f.data(true, undefined, off), 'zero');
  assert.equal(outcome.os, 'PASS');
  assert.equal(outcome.notification, 'UNSUPPORTED');
});
test('malformed exit cannot prove either success or failure', () => {
  const f = fixture(); f.request(); f.emit('process', 'owned', 'process.exit',
    {code: '0', signal: null}, 'test', '2');
  assert.equal(termination(plan, f.data(), 'zero').os, 'UNKNOWN');
});
test('execution and applicability are independent', () => {
  const f = fixture();
  const query = {source: 'host', target: 'browser', type: 'event', applicable: false};
  assert.equal(observe(f.data(), plan, query).coverage, 'NOT_APPLICABLE');
  const blocked = {...plan, execution: 'blocked'} as const;
  assert.equal(targetVerdict(blocked, observe(f.data(), blocked, query), () => true), 'BLOCKED');
  assert.equal(termination({...plan, execution: 'not-tested'}, f.data(), 'zero').os, 'NOT_TESTED');
});
test('disk journal requires exclusive creation, closes the fd and validates exact bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r6a-'));
  try {
    const path = join(dir, 'log');
    const journal = openJournal(path);
    const emit = recorder(plan, journal.append);
    emit('host', 'browser', 'stop.request');
    const receipt = journal.close();
    assert.equal(replay(plan, readFileSync(path), receipt).storage, 'OBSERVED');
    assert.throws(() => emit('host', 'browser', 'browser.disconnected'));
    assert.throws(() => openJournal(path));
    const small = openJournal(join(dir, 'tiny'), 1);
    assert.throws(() => recorder(plan, small.append)('host', 'browser', 'stop.request'));
    assert.equal(small.close(), null);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
test('stop ignores earlier generations and redraw, requires a witnessed window, flags updates', () => {
  const f = fixture();
  f.emit('host', 'operation', 'generation.changed', {previous: 1, current: 2});
  f.emit('host', 'operation', 'stop.accepted');
  f.emit('host', 'operation', 'drawn', {generation: 2});
  assert.equal(stopGeneration(f.data(),  'host', 'operation'), 'UNKNOWN');
  f.emit('host', 'operation', 'stop.window-complete');
  f.emit('host', 'operation', 'manual.accepted');
  f.emit('host', 'operation', 'generation.changed', {previous: 2, current: 3});
  assert.equal(stopGeneration(f.data(),  'host', 'operation'), 'PASS');
  f.events[2]!.type = 'generation.changed';
  f.events[2]!.payload = {previous: 2, current: 3};
  assert.equal(stopGeneration(f.data(),  'host', 'operation'), 'FAIL');
});
test('synchronous visibility boundary and distinct trial deadline', () => {
  const f = fixture();
  f.emit('host', 'operation', 'visibility.boundary',
    {mode: 'synthetic', accepted: true, before: 352, after: 352, held: 352, resumed: 410});
  assert.equal(visibilityBoundary(f.events[0]!), 'PASS');
  assert.deepEqual(operationDeadline(29_900_000_000n, 30_000_000_000n, 1000),
    {availableMs: 100, effectiveMs: 100, limit: 'trial'});
});

test('missing request cannot tie a failure to an interrupted operation', () => {
  const f = fixture(); f.exit(37);
  assert.equal(termination(plan, f.data(false), 'zero').os, 'UNKNOWN');
});
test('an unaccepted manual request does not end the observation window', () => {
  const f = fixture();
  f.emit('host', 'operation', 'stop.accepted');
  f.emit('host', 'operation', 'manual.request');
  f.emit('host', 'operation', 'generation.changed', {previous: 1, current: 2});
  f.emit('host', 'operation', 'stop.window-complete');
  assert.equal(stopGeneration(f.data(), 'host', 'operation'), 'FAIL');
});
test('deadline retains sub-millisecond ordering and refuses a zero Playwright timeout', () => {
  assert.equal(operationDeadline(0n, 3_900_000n, 3).limit, 'operation');
  assert.equal(operationDeadline(0n, 900_000n, 3).effectiveMs, null);
});

test('different plan cannot borrow a valid replay', () => {
  const f = fixture(); f.request(); f.exit(); f.notice();
  const other = {...plan, identity: {...plan.identity, executionId: 'other'}};
  assert.equal(termination(other, f.data(), 'zero').os, 'UNKNOWN');
  assert.equal(termination(other, f.data(), 'zero').observationCompleteness, 'UNKNOWN');
});
test('adapter payloads require their actual types', () => {
  const f = fixture();
  f.request();
  f.emit('host', 'operation', 'operation.result', {status: 'INVALID'});
  f.emit('host', 'operation', 'stop.accepted');
  f.emit('host', 'operation', 'generation.changed', {previous: 1, current: null});
  f.emit('host', 'operation', 'stop.window-complete');
  f.emit('host', 'operation', 'visibility.boundary',
    {mode: ['synthetic'], accepted: true, before: 1, after: 1, held: 1, resumed: 2});
  assert.equal(termination(plan, f.data(), 'zero').operation, 'UNKNOWN');
  assert.equal(stopGeneration(f.data(), 'host', 'operation'), 'UNKNOWN');
  assert.equal(visibilityBoundary(f.events.at(-1)!), 'UNKNOWN');
});
