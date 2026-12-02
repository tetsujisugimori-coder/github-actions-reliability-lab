import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {browserCases, benchmarkCases, operationIds as ids} from './cases.mjs';
import {judge, parseEvents} from './judge.mjs';

const [input, destination] = process.argv.slice(2);
if (!input || !destination) throw new Error('Usage: node verify.mjs <run directory> <new report.json>');
const read = (name) => readFileSync(join(input, name), 'utf8');
const load = (id) => {
  const {scope, plan} = JSON.parse(read(id + '.meta.json'));
  return {...parseEvents(read(id + '.jsonl')), scope, plan};
};
const expected = {
  C01: ['PASS', {auto: 'PASS', maintenance: 'PASS', step: 'PASS'}],
  'C02-input': ['FAIL', {delivery: 'FAIL', handler: 'NOT_TESTED', evidence: 'PASS'}],
  'C02-log': ['UNKNOWN', {delivery: 'UNKNOWN', state: 'PASS', evidence: 'UNKNOWN'}],
  C03: ['FAIL', {delivery: 'PASS', state: 'FAIL'}],
  C04: ['FAIL', {state: 'PASS', dom: 'FAIL', auto: 'PASS'}],
  C05: ['FAIL', {timer: 'FAIL', auto: 'PASS', maintenance: 'PASS'}],
  C06: ['FAIL', {auto: 'FAIL', dom: 'PASS'}],
  C07: ['PASS', {auto: 'PASS', dom: 'PASS'}],
  'C08-double': ['PASS', {delivery: 'PASS'}],
  'C08-restart': ['PASS', {restart: 'PASS', auto: 'PASS'}],
  'C09-close': ['UNKNOWN', {evidence: 'UNKNOWN', step: 'NOT_TESTED', auto: 'UNKNOWN'}],
  'C09-fail-close': ['FAIL', {dom: 'FAIL', evidence: 'UNKNOWN', step: 'NOT_TESTED'}],
  'C01-reset': ['PASS', {reset: 'PASS'}],
  'B07-recover': ['FAIL', {auto: 'FAIL'}],
  'B08-dom-only': ['FAIL', {state: 'FAIL'}],
  'B09-freeze': ['FAIL', {state: 'FAIL'}],
  'B10-step-many': ['FAIL', {step: 'FAIL'}],
};
const checks = [];
function test(id, check) {
  try {
    const actual = check();
    checks.push({id, status: 'PASS', actual});
  } catch (error) {
    checks.push({id, status: 'FAIL', error: String(error)});
  }
}

for (const {id} of browserCases) {
  test(id, () => {
    const {rows, errors, scope, plan} = load(id);
    const result = JSON.parse(read(id + '.result.json'));
    const verdict = judge(rows, scope, plan, errors);
    assert.deepEqual(result.assessment, verdict);
    const [status, stages] = expected[id];
    assert.equal(verdict.status, status);
    for (const [stage, value] of Object.entries(stages)) assert.equal(verdict.stages[stage].status, value, stage);
    if (id === 'C05') {
      const accepted = rows.find((e) => e.operation_id === ids.stop && e.event_name === 'state');
      const fire = rows.find((e) => e.event_name === 'timer-fire' &&
        e.sequence_number > accepted.sequence_number && e.data.timer_id === accepted.data.state_before.timer);
      assert.ok(fire && rows.some((e) => e.event_name === 'timer-guard' &&
        e.sequence_number > fire.sequence_number && e.data.timer_id === fire.data.timer_id && e.data.blocked));
    }
    if (id.startsWith('C09')) {
      assert.ok(rows.some((e) => e.event_name === 'closed' && e.data.subject === 'page'));
      assert.equal(result.diagnostics?.dom, 'UNKNOWN');
    }
    return {target: status, stages};
  });
}

for (const {id, mode, benchmark} of benchmarkCases) {
  test(id, () => {
    const result = JSON.parse(read(id + '.result.json'));
    const expectedCommon = benchmark === 'normal' ? 'PASS' : 'FAIL';
    assert.equal(result.external, expectedCommon);
    assert.equal(result.assessment.status, mode === 'off' ? 'NOT_TESTED' : expectedCommon);
    return {common: result.external, observed: result.assessment.status};
  });
}

const base = load('C01');
const {scope, plan} = base;
const index = (rows, name, op = ids.stop) => rows.findIndex((r) =>
  r.event_name === name && r.operation_id === op);
const changed = (rows, i, apply) => { assert.ok(i >= 0); apply(rows[i], i); };
const remove = (name, op) => (rows) => changed(rows, index(rows, name, op), (_, i) => rows.splice(i, 1));
const mutations = [
  ['B01-missing', 'UNKNOWN', remove('received')],
  ['B02-causal-order', 'FAIL', (rows) => {
    const a = index(rows, 'received');
    const b = index(rows, 'handler-start');
    for (const k of ['event_name', 'data']) [rows[a][k], rows[b][k]] = [rows[b][k], rows[a][k]];
  }],
  ['B03-duplicate-sequence', 'FAIL', (rows) => changed(rows, index(rows, 'received'),
    (record, i) => rows.splice(i, 0, structuredClone(record)))],
  ['B04-foreign-operation', 'FAIL', (rows) => changed(rows, index(rows, 'received'),
    (record) => {record.operation_id = 'other-operation';})],
  ['B05-stale-mount', 'FAIL', (rows) => changed(rows, index(rows, 'received'),
    (record) => {record.mount_id = 'old-mount';})],
  ['B05x-foreign-execution', 'FAIL', (rows) => changed(rows, index(rows, 'state'),
    (record) => {record.execution_id = 'another-execution';})],
  ['B06-mixed-normal-abnormal', 'FAIL', (rows) => {
    const accepted = index(rows, 'state');
    const matching = rows.findIndex((r, i) => i > accepted && r.event_name === 'render' &&
      r.operation_id === ids.stop);
    changed(rows, matching, (record) => {record.data.observed.running = true;});
  }],
  ['B11-clear-without-state', 'UNKNOWN', remove('state')],
  ['B12-result-without-raw', 'UNKNOWN', (rows) => rows.splice(0)],
  ['B13-ended-no-followup', 'UNKNOWN', (rows) => {
    const last = rows.findIndex((r) => r.event_name === 'receipt' && r.data.label === 'after-stop');
    rows.splice(last + 1);
  }],
  ['B14-invalid-clock-reversal', 'FAIL', (rows) => changed(rows, index(rows, 'received'),
    (record) => {record.monotonic_timestamp = 0;})],
  ['B15-incomplete-record-tail', 'UNKNOWN', (_, errors) => errors.push('Injected truncated tail')],
  ['B17-unrequested-generation-mutation', 'FAIL', (rows) => {
    const accepted = index(rows, 'state');
    const window = rows.findIndex((r) => r.event_name === 'checkpoint' && r.data.label === 'window-end');
    changed(rows, accepted, (entry) => {
      const inserted = structuredClone(entry);
      inserted.monotonic_timestamp = rows[window].monotonic_timestamp;
      inserted.sequence_number = rows[window].sequence_number;
      inserted.data.state_before = structuredClone(entry.data.state_after);
      inserted.data.state_after = {...inserted.data.state_before, generation:
        inserted.data.state_before.generation + 1};
      for (const record of rows.slice(window)) {
        if (record.event_source === 'browser') record.sequence_number++;
        if (record.event_name === 'receipt') record.data.browserSequence++;
      }
      rows.splice(window, 0, inserted);
    });
  }],
  ['B16-manual-generation-contradiction', 'FAIL', (rows) => changed(rows,
    index(rows, 'advance', ids.step), (record) => {
      record.data.state_before.generation += 700;
      record.data.state_after.generation += 700;
      record.data.generation += 700;
    })],
];
for (const [id, want, mutate] of mutations) {
  test(id, () => {
    const rows = structuredClone(base.rows);
    const errors = [];
    mutate(rows, errors);
    const actual = judge(rows, scope, plan, errors);
    assert.equal(actual.status, want);
    return {target: actual.status, stages: Object.fromEntries(
      Object.entries(actual.stages).map(([key, stage]) => [key, stage.status]))};
  });
}
const passed = checks.filter(({status}) => status === 'PASS').length;
writeFileSync(destination, JSON.stringify({passed, total: checks.length, checks}, null, 2) + '\n',
  {flag: 'wx'});
console.log(passed + '/' + checks.length, 'expectations matched');
if (passed < checks.length) {
  for (const result of checks.filter((r) => r.status === 'FAIL')) console.error(result.id, result.error);
  process.exitCode = 1;
}
