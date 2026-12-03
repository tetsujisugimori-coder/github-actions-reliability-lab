import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync, statSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve, join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {createObserver} from './stage-t/observer.cjs';
import {matchesTarget, ns, object, results as operationResults, statuses, targetContext} from './stage-t/contract.cjs';
import {openJournal, readJournal} from './stage-t/journal.cjs';

const require = createRequire(import.meta.url);
const bound = async (fn, milliseconds = 1500) => {
  const timer = new AbortController();
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      wait(milliseconds, null, {signal: timer.signal, ref: false})
        .then(() => { throw new Error('RECOVERY_DEADLINE'); }),
    ]);
  } finally { timer.abort(); }
};
const msg = (error) => String(error).slice(0, 450);
const pretty = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
const git = (arg) => execFileSync('git', ['rev-parse', arg], {cwd: new URL('.', import.meta.url),
  encoding: 'utf8', timeout: 3000}).trim();
const targets = {runner: {kind: 'runner'}, browser: {kind: 'browser'},
  ctx: {kind: 'context', parent: 'browser'}, page: {kind: 'page', parent: 'ctx'},
  worker: {kind: 'worker', parent: 'page'},
  browserProcess: {kind: 'process', affects: 'browser'}, child: {kind: 'process', affects: 'runner'}};
const sources = {
  collector: {clock_domain: 'collector', scope: ['runner', 'browser', 'ctx', 'page', 'worker']},
  browserProcess: {clock_domain: 'owned-browser-wait-callback', scope: ['browserProcess']},
  child: {clock_domain: 'owned-child-wait-callback', scope: ['child']},
  document: {clock_domain: 'document-performance', scope: ['page', 'worker']},
};
const ends = new Set(['page.close', 'page.crash', 'context.close', 'browser.disconnected',
  'process.exit', 'worker.close']);

export function inspect(rows, quality, spec) {
  const last = new Map();
  const events = [];
  let invalid = false;
  let previousReceipt = 0;
  for (const row of rows) {
    if (!row || row.run_id !== spec.run_id || row.attempt !== spec.attempt || row.test_id !== spec.test_id ||
        row.operation_id !== spec.operation_id || !Object.hasOwn(spec.sources, row.source_id) ||
        row.clock_domain !== spec.sources[row.source_id].clock_domain || !matchesTarget(spec, row) ||
        !ns(row.source_mono_ns) || !Number.isSafeInteger(row.source_seq) || row.source_seq < 1 ||
        !statuses.includes(row.observation_status) || !['test', 'cleanup'].includes(row.phase) ||
        !object(row.payload) || !Number.isSafeInteger(row.received_seq) ||
        row.received_seq <= previousReceipt ||
        (row.event_type === 'operation.result' && !operationResults.includes(row.payload.result)) ||
        Object.entries(targetContext(spec, row.target_id)).some(([field, value]) => row[field] !== value)) {
      invalid = true;
      continue;
    }
    if (row.received_seq !== previousReceipt + 1) invalid = true;
    previousReceipt = row.received_seq;
    const prior = last.get(row.source_id);
    if (row.source_seq !== (prior?.source_seq ?? 0) + 1) invalid = true;
    if (prior && (row.source_seq <= prior.source_seq ||
        BigInt(row.source_mono_ns) < BigInt(prior.source_mono_ns))) {
      invalid = true;
      continue;
    }
    last.set(row.source_id, row);
    if (row.observation_status === 'OBSERVED') events.push(row);
    else invalid = true;
  }
  const observed = events.filter((row) => ends.has(row.event_type))
    .map((row) => ({target: row.target_id, type: row.event_type, source: row.source_id, phase: row.phase}));
  const requested = events.filter((row) => ['close.request', 'external.stop.request'].includes(row.event_type))
    .map((row) => ({target: row.target_id, type: row.event_type, stimulus: row.payload.stimulus, requestedSubject: row.payload.target ?? row.target_id}));
  const operation = events.find((row) => row.event_type === 'operation.result');
  const known = events.some((row) => row.event_type === 'evidence.status' &&
    row.payload.semanticResult === 'FAIL' && row.observation_status === 'OBSERVED');
  const coverage = quality === 'COMPLETE' && !invalid &&
    !events.some((row) => row.event_type === 'coverage.gap') ? 'PASS' : 'UNKNOWN';
  const diagnosticExit = events.find((row) => row.event_type === 'process.exit' && row.phase === 'test');
  const terminationKind = diagnosticExit?.payload.signal || diagnosticExit?.payload.code > 0 ?
    'ABNORMAL_EXIT_OBSERVED' : diagnosticExit?.payload.code === 0 ? 'ZERO_EXIT_OBSERVED' : 'UNKNOWN';
  return {observed, requested, evidence: coverage,
    firstActualTarget: 'UNKNOWN', cause: 'UNKNOWN', terminationKind,
    operation: operation?.payload.result ?? 'UNKNOWN',
    semanticResult: known ? 'FAIL' : 'UNKNOWN'};
}

const plan = [
  ['E01', 'page'], ['E02', 'ctx'], ['E03', 'browser'],
  ['E04', 'page', 'during'], ['E05', 'ctx', 'during'], ['E06', 'browser', 'during'],
  ['E07', 'child'], ['E08', 'page'], ['E09', 'browser', 'during'],
  ['E10', 'page', 'during'], ['E11', 'observer'], ['E12', 'page'],
  ['E13', 'crash', 'during'], ['E14', 'worker'], ['E15', 'timeout', 'during'],
  ['E16', 'pageerror'], ['E17', 'browser'],
];

function backstop(processHandle, target, emit, phase) {
  // Node's handle comes only from this case. PID-only termination is never used.
  const pid = processHandle.pid;
  let seq = 0;
  const write = (event_type, payload) => emit(target, {event_type, target_id: target,
    source_seq: ++seq, source_mono_ns: process.hrtime.bigint().toString(),
    phase: phase(), payload: {pid, ...payload}});
  let snapshot = null;
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    snapshot = {state: fields[0], ppid: Number(fields[1]), startTicks: fields[19]};
  } catch (error) { snapshot = {error: msg(error)}; }
  write('process.start', {ownership: 'direct-child-handle', snapshot});
  let result;
  const ended = new Promise((done) => {
    processHandle.once('exit', (code, signal) => {
      result = {code, signal, pid};
      write('process.exit', result);
      done(result);
    });
    processHandle.once('error', (error) => {
      write('process.capture', {error: msg(error)});
      done(null);
    });
  });
  return {ended, result: () => result};
}

async function execute(pw, engine, directory, [id, target, when], executionId) {
  const dest = join(directory, id);
  mkdirSync(dest);
  const raw = join(dest, 'events.jsonl');
  const spec = {run_id: executionId, attempt: 1, test_id: id, operation_id: 'exercise',
    runner_id: 'runner', targets, sources};
  const observer = createObserver(spec, openJournal(raw));
  const push = (source, row) => observer.ingest(source, row);
  const emit = (event_type, target_id = null, payload = {}, phase = 'test') =>
    push('collector', {event_type, target_id, payload, phase});
  const coverage = (type, reason) => observer.coverage('collector', 'coverage.' + type,
    {payload: {reason}});
  const assets = {};
  let phase = 'test';
  let server, browser, ctx, page, owned, child, childWatch;
  const signal = (handle) => {
    if (!handle || handle.exitCode !== null || handle.signalCode !== null) return false;
    return handle.kill('SIGKILL');
  };
  const capture = async (kind, fn) => {
    try {
      const bytes = await bound(fn);
      assets[kind] = {status: 'PASS', ...(Number.isInteger(bytes) ? {bytes} : {})};
    } catch (error) {
      assets[kind] = {status: 'UNKNOWN', error: msg(error)};
    }
    emit('evidence.status', null, {kind, ...assets[kind]}, phase);
  };
  const attach = (name, object) => observer.attach('collector', name, object, {phase: () => phase});
  const stop = async (identity, invoke, suppressRequest = false) => {
    if (!suppressRequest) emit('close.request', identity, {stimulus: 'explicit API'});
    try {
      await bound(invoke, 2400);
      if (!suppressRequest) emit('close.result', identity, {result: 'PASS'});
    } catch (error) {
      if (!suppressRequest) emit('close.result', identity, {result: 'UNKNOWN', error: msg(error)});
      throw error;
    }
  };
  let unexpected;
  let launched = false;
  let workerError;
  let disconnected;
  try {
    coverage('begin', 'case start');
    server = await pw[engine].launchServer({timeout: 10000,
      executablePath: engine === 'chromium' ? process.env.SYNTHETIC_CHROMIUM : undefined});
    owned = backstop(server.process(), 'browserProcess', push, () => phase);
    browser = await pw[engine].connect(server.wsEndpoint(), {timeout: 5000});
    attach('browser', browser);
    disconnected = new Promise((done) => browser.once('disconnected', done));
    ctx = await browser.newContext({viewport: {width: 800, height: 500}, serviceWorkers: 'block'});
    attach('ctx', ctx);
    await ctx.route('**/*', (route) => {
      const url = route.request().url();
      if (url === 'http://termination.invalid/') {
        return route.fulfill({contentType: 'text/html', body: '<!doctype html><title>Termination control</title>'});
      }
      // Chromium may associate a dedicated worker request with the owning page.
      if (url === 'http://termination.invalid/worker.js') {
        return route.fulfill({contentType: 'text/javascript',
          body: "onmessage=()=>{throw Error('isolated worker fault')}"});
      }
      return route.abort();
    });
    await ctx.tracing.start({screenshots: true, snapshots: true, sources: false});
    await ctx.tracing.startChunk({title: 'pre-termination'});
    page = await ctx.newPage();
    page.setDefaultTimeout(1500);
    if (id === 'E14') observer.attach('collector', 'page', page, {
      phase: () => phase, workers: {get: (worker) =>
        new URL(worker.url()).pathname === '/worker.js' ? 'worker' : undefined},
    });
    else if (id !== 'E08') attach('page', page);
    else coverage('gap', 'page lifecycle observer deliberately unavailable');
    let documentSequence = 0;
    let gate;
    const channel = new Promise((done) => { gate = done; });
    page.on('console', (event) => {
      let content;
      try { content = JSON.parse(event.text()); } catch { content = null; }
      if (content?.channel !== 'isolated-specimen') {
        emit('evidence.status', null, {kind: 'console', text: event.text().slice(0, 300)}, phase);
        return;
      }
      push('document', {event_type: 'document.mount', target_id: 'page',
        source_seq: ++documentSequence, source_mono_ns: content.clock,
        payload: {marker: content.marker}, phase});
      if (content.marker === 'operation-running') gate();
    });
    await page.goto('http://termination.invalid/');
    const initial = await page.evaluate(() => {
      document.body.innerHTML = '<button id="status">Ready</button>';
      document.querySelector('button').onclick = () => { document.querySelector('button').textContent = 'Active'; };
      console.log(JSON.stringify({channel: 'isolated-specimen', marker: 'mounted',
        clock: String(Math.round(performance.now() * 1000000))}));
      return document.querySelector('button').textContent;
    });
    assert.equal(initial, 'Ready');
    await page.getByRole('button').click();
    assert.equal(await page.locator('button').textContent(), 'Active');
    emit('page.alive', 'page', {lastGood: 'Active'});
    launched = true;
    await capture('pre-trace', async () => {
      const path = join(dest, 'before.trace.zip');
      await ctx.tracing.stopChunk({path});
      return statSync(path).size;
    });
    await capture('pre-screen', async () => {
      const path = join(dest, 'before.png');
      await page.screenshot({path, timeout: 850});
      return statSync(path).size;
    });
    await capture('pre-dom', async () => {
      const html = await page.content();
      writeFileSync(join(dest, 'before.html'), html, {flag: 'wx'});
      return Buffer.byteLength(html);
    });
    await ctx.tracing.startChunk({title: 'termination'});
    if (id === 'E10') {
      const dom = await page.evaluate(() => (document.querySelector('button').textContent = 'Wrong'));
      assert.equal(dom, 'Wrong');
      emit('evidence.status', null, {semanticResult: 'FAIL', firstBad: dom, expected: 'Active'});
    }
    if (when === 'during') {
      emit('evaluate.begin', 'page');
      const pending = bound(() => page.evaluate(() => {
        console.log(JSON.stringify({channel: 'isolated-specimen', marker: 'operation-running',
          clock: String(Math.round(performance.now() * 1000000))}));
        return new Promise(() => {});
      }), target === 'timeout' ? 550 : 3800).then(
        () => ({result: 'PASS'}), (error) => ({result: msg(error).includes('RECOVERY_DEADLINE') ?
          'TIMEOUT' : 'INTERRUPTED', error: msg(error)}));
      await bound(() => channel, 1200);
      if (target === 'page') await stop('page', () => page.close());
      if (target === 'ctx') await stop('ctx', () => ctx.close());
      if (target === 'browser') {
        emit('external.stop.request', 'runner', {stimulus: 'owned browser server kill', target: 'browserProcess'});
        await bound(() => server.kill(), 2600);
      }
      if (target === 'crash') {
        const session = await ctx.newCDPSession(page);
        emit('external.stop.request', 'runner', {stimulus: 'Chromium Page.crash'});
        void session.send('Page.crash').catch(() => {});
      }
      const outcome = await pending;
      emit('operation.result', 'runner', outcome);
      if (outcome.result === 'TIMEOUT') emit('deadline.reached', 'runner', {stage: 'evaluate'});
    } else if (target === 'child' || target === 'observer') {
      const nested = join(dest, 'observation-child.jsonl');
      child = target === 'child' ? spawn(process.execPath, ['-e', 'process.exit(37)']) :
        spawn(process.execPath, [new URL('./observer-child.cjs', import.meta.url).pathname, nested],
          {stdio: ['ignore', 'pipe', 'pipe']});
      childWatch = backstop(child, 'child', push, () => phase);
      if (target === 'observer') {
        await bound(() => new Promise((done, reject) => {
          child.stdout.once('data', (data) => data.toString().startsWith('READY') ?
            done() : reject(new Error('Observer did not acknowledge journal')));
        }));
        emit('external.stop.request', 'runner', {stimulus: 'owned observational child SIGKILL', target: 'child'});
        assert.ok(signal(child));
        coverage('gap', 'subordinate observation journal terminated without footer');
      }
      await bound(() => childWatch.ended);
    } else if (target === 'worker') {
      // Obtain the real Worker handle, then subscribe before triggering its failure.
      const workerReady = page.waitForEvent('worker', {timeout: 1300});
      await page.evaluate(() => {
        window.studyWorker = new Worker('/worker.js');
        window.studyWorker.onerror = (event) => { window.workerFault = event.message; };
      });
      await workerReady;
      await page.evaluate(() => window.studyWorker.postMessage('trigger'));
      await page.waitForFunction(() => String(window.workerFault).includes('isolated worker fault'), undefined, {timeout: 1200});
      workerError = await page.evaluate(() => window.workerFault);
      emit('evidence.status', null, {kind: 'worker-error', message: workerError});
      await page.evaluate(() => window.studyWorker.terminate());
      await wait(80);
    } else if (target === 'page') {
      await stop('page', () => page.close(), id === 'E12');
    } else if (target === 'ctx') {
      await stop('ctx', () => ctx.close());
    } else if (target === 'browser') {
      if (id === 'E03') {
        // A normal client detach and a graceful server shutdown are explicit
        // separate stimuli. E17 exercises independent server-first teardown.
        emit('close.request', 'browser', {stimulus: 'explicit protocol client close', target: 'client'});
        await bound(() => browser.close());
        await bound(() => disconnected);
        emit('close.result', 'browser', {result: 'PASS', target: 'client'});
      }
      await stop('browser', () => server.close());
      await bound(() => disconnected, 500).catch(() =>
        coverage('gap', 'Browser disconnect callback was not observed in the test phase'));
    } else if (target === 'pageerror') {
      const seen = page.waitForEvent('pageerror', {timeout: 1200});
      await page.evaluate(() => { setTimeout(() => { throw new Error('isolated page error control'); }, 0); });
      assert.match(String(await seen), /isolated page error control/);
    }
    if (id === 'E12') coverage('gap', 'termination kind evidence withheld by design');
    if (id === 'E09') coverage('gap', 'no ordering bridge across callback and process clock domains');
  } catch (error) {
    unexpected = msg(error);
    coverage('gap', unexpected);
  } finally {
    if (launched) {
      await capture('screen', async () => {
        const path = join(dest, 'after.png');
        await page.screenshot({path, timeout: 850});
        return statSync(path).size;
      });
      await capture('dom', async () => {
        const html = await page.content();
        writeFileSync(join(dest, 'after.html'), html, {flag: 'wx'});
        return Buffer.byteLength(html);
      });
      await capture('post-trace', async () => {
        const path = join(dest, 'after.trace.zip');
        await ctx.tracing.stopChunk({path});
        return statSync(path).size;
      });
    }
    if (server && owned && ['E03', 'E06', 'E09', 'E17'].includes(id)) {
      await bound(() => owned.ended).catch((error) => coverage('gap', msg(error)));
    }
    phase = 'cleanup';
    emit('cleanup.begin', 'runner', {}, phase);
    try { if (ctx) await bound(() => ctx.close()); } catch (error) { coverage('gap', msg(error)); }
    if (server && !owned?.result()) {
      try { await bound(() => server.close()); }
      catch (error) {
        coverage('gap', msg(error));
        signal(server.process());
      }
    }
    signal(child);
    if (owned) await bound(() => owned.ended).catch((error) => coverage('gap', msg(error)));
    if (childWatch) await bound(() => childWatch.ended).catch((error) => coverage('gap', msg(error)));
    emit('cleanup.end', 'runner', {}, phase);
    coverage('end', 'case completed');
  }
  const receipt = observer.finish();
  const {events, quality} = readJournal(raw, receipt);
  const finding = inspect(events, quality, spec);
  const is = (type, target, phaseFilter = 'test') =>
    finding.observed.some((row) => row.type === type && row.target === target && row.phase === phaseFilter);
  const expected = {
    E01: () => is('page.close', 'page'), E02: () => is('context.close', 'ctx'),
    E03: () => is('browser.disconnected', 'browser') && is('process.exit', 'browserProcess') &&
      finding.terminationKind === 'ZERO_EXIT_OBSERVED',
    E04: () => finding.operation === 'INTERRUPTED' && is('page.close', 'page'),
    E05: () => finding.operation === 'INTERRUPTED' && is('context.close', 'ctx'),
    E06: () => finding.operation === 'INTERRUPTED' && is('browser.disconnected', 'browser') &&
      is('process.exit', 'browserProcess'),
    E07: () => is('process.exit', 'child') && childWatch.result().code === 37,
    E08: () => !is('page.close', 'page') && finding.evidence === 'UNKNOWN',
    E09: () => is('browser.disconnected', 'browser') && is('process.exit', 'browserProcess') &&
      finding.firstActualTarget === 'UNKNOWN',
    E10: () => finding.semanticResult === 'FAIL' && finding.operation === 'INTERRUPTED',
    E11: () => is('process.exit', 'child') && childWatch.result().signal === 'SIGKILL' &&
      finding.evidence === 'UNKNOWN',
    E12: () => is('page.close', 'page') && finding.terminationKind === 'UNKNOWN' && finding.cause === 'UNKNOWN' &&
      finding.requested.length === 0,
    E13: () => is('page.crash', 'page') && ['INTERRUPTED', 'TIMEOUT'].includes(finding.operation),
    E14: () => is('worker.close', 'worker') && !!workerError,
    E15: () => finding.operation === 'TIMEOUT' && finding.firstActualTarget === 'UNKNOWN',
    E16: () => events.some((r) => r.event_type === 'page.pageerror' && r.target_id === 'page' &&
      r.payload.message.includes('isolated page error control')),
    E17: () => is('process.exit', 'browserProcess') && finding.terminationKind === 'ZERO_EXIT_OBSERVED' &&
      (is('browser.disconnected', 'browser') || finding.evidence === 'UNKNOWN'),
  };
  const trial = !unexpected && expected[id]() && assets['pre-trace']?.status === 'PASS' &&
    !!owned?.result() && quality === 'COMPLETE' ? 'PASS' : 'FAIL';
  const result = {spec, id, engine, stimulus: target, when, trial, unexpected, assets, receipt, quality,
    finding, browserProcess: owned?.result(), child: childWatch?.result(), workerError};
  pretty(join(dest, 'result.json'), result);
  return result;
}

async function main() {
  const [engine, destination] = process.argv.slice(2);
  assert.ok(['chromium', 'webkit'].includes(engine) && destination);
  const output = resolve(destination);
  mkdirSync(output);
  const pw = require(process.env.SYNTHETIC_PLAYWRIGHT || 'playwright');
  const executionId = randomUUID();
  const results = [];
  for (const item of plan) {
    if (item[0] === 'E13' && engine === 'webkit') {
      results.push({id: item[0], trial: 'NOT_TESTED', reason: 'Chromium CDP crash endpoint unavailable'});
      continue;
    }
    const result = await execute(pw, engine, output, item, executionId);
    results.push(result);
    console.log(engine, result.id, result.trial, result.unexpected ?? '');
  }
  pretty(join(output, 'suite.json'), {engine, executionId, head: git('HEAD'),
    tree: git('HEAD^{tree}'), results});
  if (results.some((r) => r.trial === 'FAIL')) process.exitCode = 1;
}
if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) await main();
