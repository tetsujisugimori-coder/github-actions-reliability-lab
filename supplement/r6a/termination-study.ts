import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join, resolve} from 'node:path';
import {performance, monitorEventLoopDelay} from 'node:perf_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {openJournal, recorder, replay} from './core.ts';
import type {Plan, Receipt} from './core.ts';
import {termination} from './adapters.ts';

// Resolve the caller's pinned Playwright only at this entry point.
const require = createRequire(import.meta.url);
const pw = require(process.env.STUDY_PLAYWRIGHT ?? 'playwright') as typeof import('playwright');
const engine = process.argv[2];
const destination = resolve(process.argv[3] ?? '.');
const mode = process.argv[4];
assert.ok(engine === 'webkit' || engine === 'chromium');
assert.ok(mode === 'pilot' || mode === 'bounded');
const browserType = pw[engine];
const [commit, tree, environmentFingerprint] = process.argv.slice(5);
assert.ok(commit && tree && environmentFingerprint);
mkdirSync(destination);
const run = randomUUID();
const output = (path: string, value: unknown) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
const mono = () => process.hrtime.bigint().toString();

async function trial(testId: string, attempt: number, windowMs: number) {
  const path = join(destination, `${testId}-${attempt}`);
  mkdirSync(path);
  const plan: Plan = {profile: 'full', execution: 'ran', receiverClock: 'collector-monotonic',
    identity: {experiment: 'R5-B3', executionId: run, testId, attempt,
      commit: commit!, tree: tree!, environmentFingerprint: environmentFingerprint!, mountId: randomUUID(),
      operationId: 'owned-stop'},
    sources: {
      host: {clock: 'collector-monotonic', targets: ['browser', 'operation', 'observer', 'context', 'page']},
      process: {clock: 'process-exit-callback', targets: ['owned']},
      document: {clock: 'document-performance', targets: ['page']},
    }};
  output(join(path, 'plan.json'), {plan, windowMs});
  const journalFile = join(path, 'events.jsonl');
  const journal = openJournal(journalFile);
  const log = recorder(plan, journal.append);
  let journalError: string | null = null;
  const capture: typeof log = (...args) => {
    try { log(...args); } catch (error) { journalError ??= String(error); }
  };
  const started = performance.now();
  const cpu = process.cpuUsage();
  const loop = monitorEventLoopDelay({resolution: 5});
  loop.enable();
  let server: Awaited<ReturnType<typeof browserType.launchServer>> | undefined;
  let handle: ReturnType<NonNullable<typeof server>['process']> | undefined;
  let exited: Promise<void> | undefined;
  const graph: {callbackNs?: string; closeNs?: string; switchedNs?: string} = {};
  let browser: Awaited<ReturnType<typeof browserType.connect>> | undefined;
  let deadlineNs: string | undefined;
  let receipt: Receipt | null = null;
  let error: string | null = null;
  let detached = false;
  const bound = async <T,>(promise: Promise<T>, capMs = 2200) => {
    const abort = new AbortController();
    try {
      return await Promise.race([promise, sleep(capMs, undefined, {signal: abort.signal}).then(() => {
        throw new Error('Supervisor operation exceeded deadline');
      })]);
    } finally {abort.abort();}
  };
  const onDisconnect = () => {
    graph.callbackNs = mono();
    capture('host', 'browser', 'browser.disconnected', {callbackNs: graph.callbackNs}, detached ? 'cleanup' : 'test');
  };
  try {
    server = await browserType.launchServer({timeout: 7000,
      executablePath: engine === 'chromium' ? process.env.STUDY_CHROMIUM : undefined});
    handle = server.process();
    exited = new Promise<void>(done => handle!.once('exit', (code, signal) => {
      capture('process', 'owned', 'process.exit', {code, signal}, detached ? 'cleanup' : 'test', mono());
      done();
    }));
    server.once('close', () => {
      graph.closeNs = mono();
      capture('host', 'browser', 'server.close.callback');
    });
    browser = await browserType.connect(server.wsEndpoint(), {timeout: 3000});
    browser.on('disconnected', onDisconnect);
    capture('host', 'browser', 'listener.attached', {}, 'setup');
    const context = await browser.newContext();
    context.once('close', () => capture('host', 'context', 'context.close', {}, detached ? 'cleanup' : 'test'));
    const page = await context.newPage();
    page.once('close', () => capture('host', 'page', 'page.close', {}, detached ? 'cleanup' : 'test'));
    await page.setContent('<!doctype html><title>Owned browser control</title><button>Ready</button>');
    capture('host', 'page', 'active', {}, 'setup');
    if (mode === 'pilot') {
      await page.screenshot({path: join(path, 'before.png'), timeout: 900});
      writeFileSync(join(path, 'before.html'), await page.content(), {flag: 'wx'});
    }
    let markReady!: () => void;
    const startedInPage = new Promise<void>(ready => {markReady = ready;});
    let pending: Promise<void> | undefined;
    if (testId !== 'E17-control') {
      page.once('console', message => {
        if (/^[0-9]+$/.test(message.text())) {
          capture('document', 'page', 'operation.active', {}, 'test', message.text());
          markReady();
        }
      });
      capture('host', 'operation', 'operation.request');
      pending = page.evaluate(() => {
        console.log(String(Math.round(performance.now() * 1_000_000)));
        return new Promise<void>(() => {});
      }).then(() => capture('host', 'operation', 'operation.result', {status: 'PASS'}),
        failure => capture('host', 'operation', 'operation.result',
          {status: 'INTERRUPTED', error: String(failure).slice(0, 380)}));
      await Promise.race([startedInPage, sleep(1000, undefined, {ref: false}).then(() => {
        throw new Error('Operation was not observed active');
      })]);
    }
    capture('host', 'browser', 'stop.request', {expected: pending ? 'abnormal' : 'zero'});
    deadlineNs = (process.hrtime.bigint() + BigInt(windowMs) * 1_000_000n).toString();
    const window = sleep(windowMs);
    capture('host', 'browser', 'stop.invoke');
    await bound(pending ? server.kill() : server.close());
    capture('host', 'browser', 'stop.resolved');
    if (pending) await bound(pending);
    await bound(exited);
    await window;
    capture('host', 'observer', 'window.ended', {deadlineNs});
    graph.switchedNs = mono();
    detached = true;
    browser.off('disconnected', onDisconnect);
    capture('host', 'browser', 'listener.detached', {}, 'cleanup');
  } catch (failure) {
    error = String(failure);
    capture('host', 'observer', 'coverage.gap', {error}, 'recovery');
  } finally {
    detached = true;
    if (browser) browser.off('disconnected', onDisconnect);
    if (server && handle && exited && handle.exitCode === null && handle.signalCode === null) {
      try {
        await bound(server.kill());
        await bound(exited);
      } catch (failure) {
        handle.kill('SIGKILL');
        try {await bound(exited);} catch {error ??= String(failure);}
      }
    }
    loop.disable();
    capture('host', 'observer', 'journal.closing', {}, 'cleanup');
    try { receipt = journal.close(); } catch (failure) { journalError ??= String(failure); }
  }

  const saved = replay(plan, readFileSync(journalFile), journalError ? null : receipt);
  const report = {testId, attempt, windowMs, deadlineNs, graph, journalError, error, receipt,
    journalClosedAtNs: mono(), storage: saved.storage, reparseErrors: saved.errors,
    verdict: termination(plan, saved, testId === 'E17-control' ? 'zero' : 'abnormal', deadlineNs),
    elapsedMs: performance.now() - started, collectorCpuUs: process.cpuUsage(cpu),
    collectorMaxRssKiB: process.resourceUsage().maxRSS,
    collectorEventLoopP99Ms: loop.percentile(99) / 1e6, exitCode: handle?.exitCode ?? null,
    exitSignal: handle?.signalCode ?? null};
  output(join(path, 'result.json'), report);
  return report;
}

const findings = [];
if (mode === 'pilot') {
  for (const testId of ['E06', 'E09', 'E17-control']) findings.push(await trial(testId, 1, 100));
} else {
  // E06/E09 have the same stimulus. Labels retain the historical reporting strata.
  for (let attempt = 1; attempt <= 20; attempt++) {
    for (const testId of ['E06', 'E09']) {
      const shortWindow = (attempt + Number(testId === 'E09')) % 2 === 0;
      findings.push(await trial(testId, attempt, shortWindow ? 30 : 250));
    }
    if (attempt % 5 === 0) findings.push(await trial('E17-control', attempt, 100));
  }
}
output(join(destination, 'suite.json'), findings);
