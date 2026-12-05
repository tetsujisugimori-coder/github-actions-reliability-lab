import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openJournal, recorder} from '../r6a/core.ts';
import type {Payload, Receipt} from '../r6a/core.ts';
import {noticeVerdict, plans, wireGuard} from './protocol.ts';
import {verifyCheckpoints} from './checkpoints.ts';
import type {Target, Mode, TrialPlan} from './protocol.ts';

const [engine, folder, selection, commit, tree, fingerprint] = process.argv.slice(2);
assert.ok(engine === 'webkit' || engine === 'chromium');
assert.ok(folder && commit && tree && fingerprint);
assert.ok(selection === 'pilot' || selection === 'bounded');
const root = resolve(folder);
mkdirSync(root);
const executionId = randomUUID();
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
async function run(target: Target, mode: Mode, windowMs: number, attempt: number) {
  const path = join(root, `${attempt}-${target}-${mode}`);
  mkdirSync(path);
  const trial: TrialPlan = {scope: randomUUID(), target, mode, windowMs, identity: {
    experiment: 'R6-B-supervisor', executionId, testId: `${target}-${mode}`, attempt,
    commit: commit!, tree: tree!, environmentFingerprint: fingerprint!, mountId: randomUUID(),
    operationId: 'normal-close',
  }};
  const parentFile = join(path, 'supervisor.jsonl');
  const childFile = join(path, 'primary.jsonl');
  const checkpointFile = join(path, 'checkpoints.jsonl');
  const parentJournal = openJournal(parentFile, 96 * 1024);
  const checkpointIndex = openJournal(checkpointFile, 96 * 1024);
  const {supervisor} = plans(trial);
  const log = recorder(supervisor, parentJournal.append);
  const index = recorder(supervisor, checkpointIndex.append);
  const saveCheckpoint = () => {
    index('supervisor', target, 'checkpoint', {...parentJournal.checkpoint()});
    checkpointIndex.checkpoint();
  };
  const validate = wireGuard(trial);
  const began = process.hrtime.bigint();
  write(join(path, 'plan.json'), trial);
  const child = fork(fileURLToPath(new URL('./observer.ts', import.meta.url)), [childFile, JSON.stringify(trial), engine!],
    {execArgv: ['--max-old-space-size=192'], stdio: ['ignore', 'ignore', 'pipe', 'ipc']});
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    if (stderr.length < 8000) stderr += chunk.slice(0, 8000 - stderr.length);
  });
  let primaryReceipt: Receipt | null = null;
  let supervisorError: string | null = null;
  let windowTimer: NodeJS.Timeout | undefined;
  let releaseWindow: (() => void) | undefined;
  let waitingForWindow: Promise<void> | undefined;
  function logOwn(stage: string, payload: Payload = {}) {
    try {
      log('supervisor', target, stage, payload);
      saveCheckpoint();
    } catch (error) {supervisorError ??= String(error);}
  }
  child.on('message', value => {
    try {
      const row = validate(value);
      const payload: Payload = {scope: row.scope, seq: row.seq};
      if (row.ok !== undefined) payload.ok = row.ok;
      if (row.listener !== undefined) payload.listener = row.listener;
      if (row.code !== undefined) payload.code = row.code;
      if (row.signal !== undefined) payload.signal = row.signal;
      if (row.receipt !== undefined) Object.assign(payload, row.receipt);
      log('observer', target, row.stage, payload, 'test', row.monoNs);
      saveCheckpoint();
      if (row.stage === 'complete') primaryReceipt = row.receipt ?? null;
      if (row.stage === 'request') {
        waitingForWindow = new Promise<void>(done => {releaseWindow = done;});
        windowTimer = setTimeout(() => {
          logOwn('window.elapsed', {windowMs});
          releaseWindow?.();
        }, windowMs);
      }
      if (child.connected) child.send({scope: row.scope, ack: row.seq}, error => {
        if (error) logOwn('ack.error', {seq: row.seq, error: String(error).slice(0, 240)});
      });
    } catch (error) {
      logOwn('wire.rejected', {message: String(error).slice(0, 240)});
    }
  });
  const limit = setTimeout(() => {
    logOwn('supervisor.timeout', {milliseconds: 12_000});
    child.kill('SIGKILL');
  }, 12_000);
  await new Promise<void>(done => {
    child.on('error', error => {logOwn('observer.error', {message: String(error)});});
    child.once('close', (code, signal) => {
      logOwn('observer.exit', {code, signal});
      done();
    });
  });
  clearTimeout(limit);
  await waitingForWindow;
  clearTimeout(windowTimer);
  let receipt: Receipt | null = null;
  let checkpointReceipt: Receipt | null = null;
  try {receipt = parentJournal.close();} catch (error) {supervisorError ??= String(error);}
  try {checkpointReceipt = checkpointIndex.close();} catch (error) {supervisorError ??= String(error);}
  let primary = Buffer.alloc(0);
  try {primary = Buffer.from(readFileSync(childFile));} catch (error) {
    logMissingPrimary(path, error);
  }
  const parent = readFileSync(parentFile);
  const verdict = noticeVerdict(trial, parent, receipt, primary, primaryReceipt);
  const checkpoints = verifyCheckpoints(trial, parent, readFileSync(checkpointFile), checkpointReceipt);
  const result = {trial, receipt, checkpointReceipt, checkpoints, primaryReceipt, supervisorError, stderr, verdict,
    supervisorElapsedMs: Number(process.hrtime.bigint() - began) / 1e6};
  write(join(path, 'result.json'), result);
  return result;
}

function logMissingPrimary(path: string, error: unknown) {
  write(join(path, 'primary-unavailable.json'), {error: String(error)});
}

const results = [];
const targets: Target[] = ['page', 'context', 'browser'];
const windowSizes = selection === 'pilot' ? [150] : [100, 500, 500, 100, 100, 500];
for (const [cycle, windowMs] of windowSizes.entries()) {
  for (const target of targets)
    results.push(await run(target, 'browser', windowMs, cycle + 1));
  results.push(await run('browser', 'server', windowMs, cycle + 1));
}
for (const mode of ['masked', 'fixture-interrupt', 'fixture-late', 'fixture-save-error'] as const)
  results.push(await run('browser', mode, 100, 1));
write(join(root, 'suite.json'), {engine, selection, results});
