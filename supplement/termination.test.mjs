import assert from 'node:assert/strict';
import {test} from 'node:test';
import {targetContext} from './stage-t/contract.cjs';
import {inspect} from './termination.mjs';

const spec = {
  run_id: 'local-1', attempt: 1, test_id: 'case', operation_id: 'operation',
  runner_id: 'runner', targets: {runner: {kind: 'runner'}, page: {kind: 'page'},
    ctx: {kind: 'context'}, browserProcess: {kind: 'process'}},
  sources: {collector: {clock_domain: 'collector', scope: ['runner', 'page', 'ctx']},
    os: {clock_domain: 'os', scope: ['browserProcess']}},
};
const record = (event_type, target_id, source_seq, extra = {}) => ({
  run_id: spec.run_id, attempt: spec.attempt, test_id: spec.test_id, operation_id: spec.operation_id,
  event_type, target_id, source_seq, ...targetContext(spec, target_id), source_id: 'collector', source_mono_ns: String(source_seq * 1000),
  clock_domain: 'collector', phase: 'test', observation_status: 'OBSERVED', payload: {}, ...extra,
});
const bad = record('evidence.status', null, 1, {payload: {semanticResult: 'FAIL'}});
const page = record('page.close', 'page', 1);
const os = record('process.exit', 'browserProcess', 1,
  {source_id: 'os', clock_domain: 'os', source_mono_ns: '1', payload: {code: 0, signal: null}});
const decide = (rows, quality = 'COMPLETE') => inspect(rows.map((row, i) =>
  ({received_seq: i + 1, ...row})), quality, spec);

test('close request by itself proves no observed termination', () => {
  const result = decide([record('close.request', 'page', 1)]);
  assert.equal(result.requested.length, 1);
  assert.equal(result.observed.length, 0);
  assert.equal(result.cause, 'UNKNOWN');
});
test('an observed callback does not prove how the target ended', () => {
  const result = decide([page]);
  assert.equal(result.observed.length, 1);
  assert.equal(result.terminationKind, 'UNKNOWN');
});
test('inverting arrival order across clocks proves no first actual target', () => {
  for (const events of [[page, os], [os, page]]) {
    assert.equal(decide(events).firstActualTarget, 'UNKNOWN');
  }
});
test('known FAIL survives incomplete evidence and a later PASS', () => {
  assert.equal(decide([bad, record('evidence.status', null, 2,
    {payload: {semanticResult: 'PASS'}})], 'PARTIAL').semanticResult, 'FAIL');
  assert.equal(decide([bad], 'PARTIAL').evidence, 'UNKNOWN');
});
test('foreign run, operation, scope or clock cannot supply a termination', () => {
  for (const patch of [{run_id: 'foreign'}, {operation_id: 'foreign'}, {target_id: 'ctx'}, {clock_domain: 'os'}]) {
    const result = decide([{...page, ...patch}]);
    assert.equal(result.observed.length, 0);
    assert.equal(result.evidence, 'UNKNOWN');
  }
});
test('a duplicate and a sequence gap are evidence defects', () => {
  assert.equal(decide([page, page]).evidence, 'UNKNOWN');
  assert.equal(decide([record('page.close', 'page', 2)]).evidence, 'UNKNOWN');
});
test('cleanup exit cannot fill in the test phase termination kind', () => {
  const result = decide([{...os, phase: 'cleanup'}]);
  assert.equal(result.terminationKind, 'UNKNOWN');
  assert.equal(result.observed[0].phase, 'cleanup');
});
test('documents and signals cannot replace a missing operation result', () => {
  assert.equal(decide([page, os]).operation, 'UNKNOWN');
});

test('unavailable events cannot prove an observed termination or an operation result', () => {
  assert.equal(decide([{...page, observation_status: 'UNAVAILABLE'}]).observed.length, 0);
  assert.equal(decide([record('operation.result', 'runner', 1,
    {payload: {result: 'PASS'}, observation_status: 'NOT_OBSERVED'})]).operation, 'UNKNOWN');
});
test('wrong target ancestry and unrecognized operation outcomes are rejected', () => {
  assert.equal(decide([{...page, page_id: 'foreign-page'}]).observed.length, 0);
  assert.equal(decide([record('operation.result', 'runner', 1,
    {payload: {result: 'SUCCESS'}})]).operation, 'UNKNOWN');
});
