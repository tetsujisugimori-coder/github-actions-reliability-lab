import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import test from 'node:test';
import {fork} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {recorder} from '../r6a/core.ts';
import {plans} from '../r6b/protocol.ts';
import {deadlineMs, replayTrial} from './replay.mjs';

const trial = (executionId = 'planned-execution') => ({target: 'browser', mode: 'browser', windowMs: deadlineMs,
  scope: 'planned-scope', identity: {experiment: 'R6-C-supervisor', executionId, testId: 'fixture',
    attempt: 1, commit: 'a'.repeat(40), tree: 'b'.repeat(40), environmentFingerprint: 'synthetic',
    mountId: 'fixture', operationId: 'normal-close'}});
const line = row => JSON.stringify(row) + '\n';
const receipt = (bytes, rows) => ({bytes: bytes.length, rows, sha256: createHash('sha256').update(bytes).digest('hex')});

function sample({arrive, end = 260, kind = 'CLEAN', operation, trialPlan = trial(), extra} = {}) {
  const journalRows = [];
  const indexRows = [];
  const {supervisor} = plans(trialPlan);
  let time = '0';
  const now = () => time;
  const log = recorder(supervisor, row => journalRows.push(line(row)), now);
  const index = recorder(supervisor, row => indexRows.push(line(row)), now);
  const record = (ms, type, payload, source = 'observer') => {
    time = String(1_000_000_000n + BigInt(ms) * 1_000_000n);
    log(source, trialPlan.target, type, {scope: trialPlan.scope, ...payload}, 'test',
      source === 'observer' ? '900000000000000000' : undefined);
    index('supervisor', trialPlan.target, 'checkpoint',
      receipt(Buffer.from(journalRows.join('')), journalRows.length));
  };
  record(0, 'request');
  if (arrive != null) record(arrive, 'received');
  if (operation != null) record(arrive ?? 1, 'operation.result', {ok: operation});
  if (end != null) record(end, 'observation.end', {kind}, 'supervisor');
  if (extra) record(end + 1, 'received');
  const journal = Buffer.from(journalRows.join(''));
  const indexBytes = Buffer.from(indexRows.join(''));
  return {journal, index: indexBytes, journalReceipt: receipt(journal, journalRows.length),
    indexReceipt: receipt(indexBytes, indexRows.length)};
}

for (const [name, input, expected] of [
  ['deadline is inclusive', {arrive: 250}, 'WITHIN'],
  ['late arrival', {arrive: 251}, 'AFTER'],
  ['no arrival with full clean coverage', {end: 250}, 'NOT_OBSERVED_BY_END'],
  ['early clean terminal', {end: 249}, 'UNKNOWN'],
  ['early cutoff', {end: 249, kind: 'CUTOFF'}, 'CUTOFF'],
  ['cutoff exactly at deadline', {end: 250, kind: 'CUTOFF'}, 'NOT_OBSERVED_BY_END'],
  ['interruption after deadline', {kind: 'INTERRUPTED'}, 'INTERRUPTED'],
  ['known arrival before interruption', {arrive: 23, kind: 'INTERRUPTED'}, 'WITHIN'],
]) {
  test(name, () => assert.equal(replayTrial(trial(), sample(input)).window, expected));
}

test('changed claim keeps byte integrity and reports a semantic contradiction', () => {
  const r = replayTrial(trial(), {...sample({arrive: 251}), claimedWindow: 'WITHIN'});
  assert.deepEqual(r.byteIntegrity, {journal: 'PASS', index: 'PASS'});
  assert.equal(r.window, 'UNKNOWN');
  assert.equal(r.derivedWindow, 'AFTER');
  assert.equal(r.path, 'PATH_ERROR');
  assert.equal(r.evidence, 'PARTIAL');
  assert.equal(r.originAuthenticity, 'UNKNOWN');
});

test('valid digest from an unrelated execution fails plan correlation', () => {
  const r = replayTrial(trial(), sample({trialPlan: trial('other')}));
  assert.equal(r.byteIntegrity.journal, 'PASS');
  assert.equal(r.path, 'PATH_ERROR');
});

test('valid index and digests cannot authorize an event after the terminal', () => {
  assert.equal(replayTrial(trial(), sample({extra: true})).window, 'UNKNOWN');
  assert.equal(replayTrial(trial(), sample({extra: true})).path, 'PATH_ERROR');
});

test('sealed bytes without observation terminal fail closed', () => {
  const r = replayTrial(trial(), sample({end: null}));
  assert.equal(r.path, 'PATH_ERROR');
  assert.equal(r.window, 'UNKNOWN');
});

test('checkpoint cannot predate the journal event on the same supervisor clock', () => {
  const f = sample({arrive: 25});
  const index = Buffer.from(f.index.toString().trimEnd().split('\n')
    .map((entry, i) => line({...JSON.parse(entry), sourceNs: String(i), receivedNs: String(i)})).join(''));
  const r = replayTrial(trial(), {...f, index, indexReceipt: receipt(index, f.indexReceipt.rows)});
  assert.equal(r.byteIntegrity.index, 'PASS');
  assert.equal(r.path, 'PATH_ERROR');
  assert.equal(r.window, 'UNKNOWN');
});

test('foreign hash or strict UTF-8 errors cannot pass', () => {
  const f = sample();
  const r = replayTrial(trial(), {...f, journal: Buffer.concat([f.journal, Buffer.from([255])])});
  assert.equal(r.byteIntegrity.journal, 'FAIL');
  assert.equal(r.path, 'PATH_ERROR');
  const malformed = Buffer.concat([f.journal, Buffer.from([255, 10])]);
  assert.equal(replayTrial(trial(), {...f, journal: malformed,
    journalReceipt: receipt(malformed, f.journalReceipt.rows + 1)}).path, 'PATH_ERROR');
});

test('checkpointed raw operation failure survives missing final receipts', () => {
  const r = replayTrial(trial(), {...sample({end: null, operation: false}), journalReceipt: null, indexReceipt: null});
  assert.equal(r.operation, 'FAIL');
  assert.equal(r.window, 'INTERRUPTED');
  assert.equal(r.evidence, 'PARTIAL');
});

const fixture = fileURLToPath(new URL('./supervisor-fixture.mjs', import.meta.url));
const output = process.env.R6C_FIXTURE_EVIDENCE;
for (const [gate, ackCount, recoveredRows, completion] of [
  ['before-journal-sync', 1, 1, 'PARTIAL'],
  ['after-journal-sync', 1, 1, 'PARTIAL'],
  ['after-index-write', 1, 2, 'PARTIAL'],
  ['after-index-sync', 1, 2, 'PARTIAL'],
  ['after-ack', 2, 2, 'PARTIAL'],
  ['partial-tail', 2, 2, 'PARTIAL'],
  ['before-final-receipts', 2, 4, 'PARTIAL'],
  ['sealed', 2, 4, 'COMPLETE'],
]) {
  test('supervisor gate: ' + gate, async () => {
    const folder = output ? join(output, gate) : mkdtempSync(join(tmpdir(), 'r6c-'));
    if (output) mkdirSync(folder, {mode: 0o700});
    try {
      const trialPlan = trial(randomUUID());
      const child = fork(fixture, [folder, gate, JSON.stringify(trialPlan)],
        {execArgv: ['--max-old-space-size=128'], stdio: ['ignore', 'ignore', 'pipe', 'ipc']});
      let stderr = '';
      child.stderr.on('data', bytes => {stderr += bytes.toString();});
      const messages = [];
      const exit = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        child.on('message', message => {
          messages.push(message);
          if (message.gate === gate && gate !== 'sealed') child.kill('SIGKILL');
        });
        child.once('error', error => {clearTimeout(timer); reject(error);});
        child.once('close', (code, signal) => {clearTimeout(timer); resolve({code, signal});});
      });
      const receiptsPath = join(folder, 'receipts.json');
      const receipts = existsSync(receiptsPath) ? JSON.parse(readFileSync(receiptsPath, 'utf8')) : {};
      const result = replayTrial(trialPlan, {...receipts,
        journal: readFileSync(join(folder, 'supervisor.jsonl')), index: readFileSync(join(folder, 'checkpoints.jsonl'))});
      writeFileSync(join(folder, 'external.json'), JSON.stringify({trialPlan, messages, exit, stderr, result}, null, 2) + '\n',
        {flag: 'wx', mode: 0o600});
      assert.deepEqual(exit, gate === 'sealed' ? {code: 0, signal: null} : {code: null, signal: 'SIGKILL'});
      assert.equal(messages.at(-1)?.gate, gate);
      assert.deepEqual(messages.filter(m => 'ack' in m).map(m => m.ack), [1, 2].slice(0, ackCount));
      assert.equal(result.checkpoint.verifiedRows, recoveredRows);
      assert.equal(result.evidence, completion);
      assert.equal(result.termination, gate === 'sealed' ? 'CLEAN' : 'INTERRUPTED');
      assert.equal(result.window, recoveredRows > 1 ? 'WITHIN' : 'INTERRUPTED');
    } finally {
      if (!output) rmSync(folder, {force: true, recursive: true});
    }
  });
}

test('an invalid fixed plan cannot authorize even matching journal identities', () => {
  const bad = trial();
  bad.identity.attempt = -1;
  assert.throws(() => replayTrial(bad, sample({trialPlan: bad})), /fixed 250 ms/);
});

test('duplicated JSON members with matching receipt remain invalid evidence', () => {
  const original = sample({arrive: 25});
  const journal = Buffer.from(original.journal.toString().replace('"type":"request"', '"type":"received","type":"request"'));
  const result = replayTrial(trial(), {...original, journal,
    journalReceipt: receipt(journal, original.journalReceipt.rows)});
  assert.equal(result.byteIntegrity.journal, 'PASS');
  assert.match(result.error, /noncanonical/);
  assert.equal(result.window, 'UNKNOWN');
});
