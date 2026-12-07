import {closeSync, fdatasyncSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync,
  writeSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import os from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {benchmarkCases, browserCases, operationIds as ids, periodMs, stopWindowMs} from './cases.mjs';
import {judge, parseEvents} from './judge.mjs';
import {sampler} from './resources.mjs';

const args = process.argv.slice(2);
if (args.length < 2 || args.length > 3 || ![undefined, 'load-only'].includes(args[2]) || !['chromium', 'webkit'].includes(args[0])) {
  throw new Error('Usage: node run.mjs <chromium|webkit> <new-output-directory> [load-only]');
}
const [engine, destination, study] = args;
const loadOnly = study === 'load-only';
const expectedRepetitions = process.env.SYNTHETIC_REPETITIONS ?? '20';
if (loadOnly && !['2', '20'].includes(expectedRepetitions)) throw new Error('Use 2 pilot or 20 final blocks');
const output = resolve(destination);
mkdirSync(output);
const json = (file, object) => writeFileSync(join(output, file),
  JSON.stringify(object, null, 2) + '\n', {flag: 'wx'});
const git = (...argv) => {
  const command = spawnSync('git', argv, {cwd: new URL('.', import.meta.url),
    encoding: 'utf8', timeout: 5000});
  if (command.status !== 0) throw new Error('Unable to identify fixed Git source');
  return command.stdout.trim();
};
if (git('status', '--porcelain', '--', '.')) throw new Error('Commit the harness before running');
const executionId = randomUUID();
const require = createRequire(import.meta.url);
const playwright = require(process.env.SYNTHETIC_PLAYWRIGHT ?? 'playwright');
const playwrightPackage = process.env.SYNTHETIC_PLAYWRIGHT ?
  join(process.env.SYNTHETIC_PLAYWRIGHT, 'package.json') : 'playwright/package.json';
const playwrightVersion = require(playwrightPackage).version;
const executablePath = engine === 'chromium' ? process.env.SYNTHETIC_CHROMIUM : undefined;
const limits = {cases: loadOnly ? Number(expectedRepetitions) * 6 : 35, workers: 1, operationMs: 2500, caseMs: 6500, launchMs: 12000,
  suiteMs: loadOnly ? 220000 : 150000, logBytesPerCase: 131072, sampledRssMiB: 1400, stopWindowMs, periodMs,
  sampleIntervalMs: 80};
const environment = {
  executionPlace: process.env.SYNTHETIC_EXECUTION_PLACE ?? 'local-isolated',
  os: readFileSync('/etc/os-release', 'utf8'),
  node: process.version, playwright: playwrightVersion, browser: engine,
  executable: executablePath ?? playwright[engine].executablePath(),
  kernel: os.release(), arch: os.arch(), cpu: os.cpus()[0]?.model,
  logicalCPU: os.availableParallelism(), memoryBytes: os.totalmem(), limits,
};
const identity = {
  schema_version: '0.2-draft', experiment_id: 'issue-2-r3-r4', execution_id: executionId,
  run_id: null, run_attempt: null, job_id: null, actions_identity_status: 'not_applicable',
  project: 'github-actions-reliability-lab', commit_sha: git('rev-parse', 'HEAD'),
  tree_sha: git('rev-parse', 'HEAD^{tree}'),
};
const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const html = readFileSync(new URL('./app.html', import.meta.url), 'utf8');
const javascript = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const url = 'http://synthetic.invalid';
// Each condition appears once per block. A fixed seed Fisher–Yates shuffle
// changes position within blocks without changing the six-condition mix.
function loadPlan(repetitions) {
  let seed = 27042026;
  return Array.from({length: repetitions}, (_, block) => {
    const units = benchmarkCases.slice(0, 6).map((item) => ({
      ...item, id: item.id.replace(/-1$/, '-' + (block + 1)), block: block + 1,
    }));
    for (let i = units.length - 1; i > 0; i--) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [units[i], units[j]] = [units[j], units[i]];
    }
    return units;
  }).flat();
}
const plans = loadOnly ? loadPlan(Number(expectedRepetitions)) : [...browserCases, ...benchmarkCases];
if (loadOnly) json('load-plan.json', {seed: 27042026, plans});

function logger(path, scope) {
  const fd = openSync(path, 'wx');
  let hostSequence = 0;
  let size = 0;
  const append = (source, fields) => {
    const entry = JSON.stringify({...scope, ...fields, event_source: source,
      clock_origin: source === 'host' ? 'node-performance' : 'page-performance',
      evidence_status: 'recorded'}) + '\n';
    size += Buffer.byteLength(entry);
    if (size > limits.logBytesPerCase) throw new Error('Event log size limit exceeded');
    writeSync(fd, entry);
  };
  return {
    browser: ({event_name, data, operation_id, sequence_number, monotonic_timestamp}) =>
      append('browser', {event_name, data, operation_id, sequence_number, monotonic_timestamp}),
    host: (operation_id, event_name, data = {}) => append('host', {operation_id, event_name,
      data, sequence_number: ++hostSequence, monotonic_timestamp: performance.now()}),
    sync: () => fdatasyncSync(fd),
    close() { try { fdatasyncSync(fd); } finally { closeSync(fd); } },
  };
}

function externalVerdict(points) {
  const active = points.active;
  const stopped = points['after-stop'];
  const end = points['window-end'];
  const step = points['after-step'];
  if (![active, stopped, end, step].every(Boolean)) return 'UNKNOWN';
  if (end.clock - stopped.clock < stopWindowMs) return 'UNKNOWN';
  const generation = stopped.internal.generation;
  const matches = (point, expected) => !point.internal.running && !point.dom.running &&
    point.internal.generation === expected && point.dom.generation === expected &&
    point.dom.stepDisabled === false;
  return active.internal.running && active.dom.running && matches(stopped, generation) &&
    matches(end, generation) && matches(step, generation + 1) ? 'PASS' : 'FAIL';
}

async function runCase(browser, plan, environment_fingerprint) {
  const path = join(output, plan.id + '.jsonl');
  const scope = {...identity, test_id: plan.id, environment_fingerprint, mount_id: randomUUID()};
  json(plan.id + '.meta.json', {scope, plan});
  const log = logger(path, scope);
  const points = {};
  const durations = [];
  let clockBracket;
  const usage = sampler();
  let sampling;
  let context;
  let page;
  let closing = false;
  let triggeredLimit = null;
  let collectorError = null;
  let activeOperation = ids.initial;
  const started = performance.now();
  let closeDeadline;
  let processUsage;
  let error;
  let diagnostics;
  const closeForLimit = (reason) => {
    if (triggeredLimit) return;
    triggeredLimit = reason;
    if (context) void context.close().catch(() => {});
  };
  const lifecycle = (subject, type) => {
    if (!closing) log.host(activeOperation, 'closed', {subject, type});
  };
  const disconnected = () => lifecycle('browser', 'disconnected');

  try {
    context = await browser.newContext({viewport: {width: 800, height: 500}, serviceWorkers: 'block'});
    closeDeadline = setTimeout(() => closeForLimit('Case wall deadline'), limits.caseMs);
    sampling = setInterval(() => {
      try {
        if (usage.read() > limits.sampledRssMiB) closeForLimit('Sampled RSS ceiling');
      } catch (sampleError) {
        closeForLimit(String(sampleError));
      }
    }, limits.sampleIntervalMs);
    await context.route('**/*', (route) => {
      const address = route.request().url();
      if (address === url + '/') return route.fulfill({contentType: 'text/html', body: html});
      if (address === url + '/app.js') {
        return route.fulfill({contentType: 'text/javascript', body: javascript});
      }
      return route.abort();
    });
    if (plan.mode !== 'off') {
      await context.exposeBinding('recordSynthetic', ({page: sender, frame}, event) => {
        if (sender !== page || frame !== page.mainFrame()) throw new Error('Unexpected browser source');
        try { log.browser(event); }
        catch (cause) { collectorError = String(cause); throw cause; }
      });
    }
    await context.addInitScript((config) => { window.syntheticConfig = config; }, {
      fault: plan.fault, mode: plan.mode, period: periodMs, operations: ids,
    });
    page = await context.newPage();
    page.setDefaultTimeout(limits.operationMs);
    page.on('close', () => lifecycle('page', 'close'));
    page.on('crash', () => lifecycle('page', 'crash'));
    context.on('close', () => lifecycle('context', 'close'));
    browser.on('disconnected', disconnected);
    await page.goto(url + '/', {timeout: limits.operationMs});

    const arm = async (op) => {
      activeOperation = op;
      await page.evaluate((id) => window.synthetic.arm(id), op);
    };
    const point = async (label) => {
      const snapshot = await page.evaluate((name) => window.synthetic.checkpoint(name), label);
      if (snapshot.operation !== activeOperation) throw new Error('Unexpected checkpoint operation');
      points[label] = snapshot;
      log.host(activeOperation, 'receipt', snapshot);
      log.sync();
      return snapshot;
    };
    const act = async (control, clickIndex = 1) => {
      const button = page.getByRole('button', {name: control, exact: false});
      const box = control === 'stop' && plan.fault === 'delivery' ? await button.boundingBox() : null;
      if (loadOnly && control === 'stop') {
        const hostStart = performance.now();
        const pageClock = await page.evaluate(() => performance.now());
        const hostEnd = performance.now();
        clockBracket = {hostStart, hostEnd, pageClock};
      }
      log.host(activeOperation, 'request', {control, clickIndex});
      const start = performance.now();
      if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      else await button.click();
      const durationMs = performance.now() - start;
      durations.push({control, durationMs});
      log.host(activeOperation, 'driver-return', {control, clickIndex, durationMs});
    };

    await point('mounted');
    await arm(ids.start);
    await act('start');
    await point('after-start');
    await wait(3 * periodMs + 15);
    await point('active');
    await arm(ids.stop);
    await point('before-stop');
    for (let i = 1; i <= plan.stopClicks; i++) await act('stop', i);
    await point('after-stop');
    if (plan.close) {
      await page.close();
      await point('window-end'); // Record the real acquisition failure outside the page.
    }
    if (plan.redraw) await page.evaluate(() => window.synthetic.sameGenerationRender());
    if (plan.restart) {
      await point('window-end');
      await arm(ids.restart);
      await act('start');
      await wait(2 * periodMs + 15);
      await point('after-restart');
    } else {
      await wait(stopWindowMs + 8);
      await point('window-end');
    }
    if (plan.step) {
      await arm(ids.step);
      await act('step');
      await point('after-step');
    }
    if (plan.reset) {
      await arm(ids.reset);
      await act('reset');
      await point('after-reset');
    }
    if (collectorError) throw new Error(collectorError);
    log.host(activeOperation, 'complete');
  } catch (cause) {
    error = {message: String(cause), limit: triggeredLimit};
    log.host(activeOperation, 'error', error);
  } finally {
    closing = true;
    browser.off('disconnected', disconnected);
    clearInterval(sampling);
    clearTimeout(closeDeadline);
    try {
      processUsage = usage.finish();
      if (!plan.benchmark && (plan.fault !== 'none' || plan.close)) {
        diagnostics = {screenshot: 'UNKNOWN', dom: 'UNKNOWN', trace: 'NOT_TESTED'};
        if (page && !page.isClosed() && !triggeredLimit) {
          try {
            writeFileSync(join(output, plan.id + '.diagnostic.html'), await Promise.race([
              page.content(), wait(800, undefined, {ref: false}).then(() => { throw new Error('DOM deadline'); }),
            ]), {flag: 'wx'});
            diagnostics.dom = 'PASS';
          } catch (cause) { diagnostics.domError = String(cause); }
          try {
            writeFileSync(join(output, plan.id + '.diagnostic.png'),
              await page.screenshot({timeout: 800}), {flag: 'wx'});
            diagnostics.screenshot = 'PASS';
          } catch (cause) { diagnostics.screenshotError = String(cause); }
        } else {
          diagnostics.reason = 'No live page available after the failure';
        }
      }
    } finally {
      try { if (context) await context.close(); }
      finally { log.close(); }
    }
  }

  const {rows, errors} = parseEvents(readFileSync(path, 'utf8'));
  const assessment = plan.mode === 'off' ? {status: 'NOT_TESTED', stages: {}} :
    judge(rows, scope, plan, errors);
  const begin = points['after-start'];
  const active = points.active;
  const startAdvances = rows.filter((e) => e.event_name === 'advance' &&
    e.operation_id === ids.start && e.data.cause === 'automatic');
  const handlerStart = rows.find((e) => e.event_name === 'handler-start' && e.operation_id === ids.stop);
  const handlerEnd = rows.find((e) => e.event_name === 'handler-end' && e.operation_id === ids.stop);
  const stopRequest = rows.find((e) => e.event_name === 'request' && e.operation_id === ids.stop);
  const stopReception = rows.find((e) => e.event_name === 'received' && e.operation_id === ids.stop);
  const requestToReceptionMs = clockBracket && stopReception && stopRequest ? (() => {
    const difference = stopReception.monotonic_timestamp - clockBracket.pageClock -
      stopRequest.monotonic_timestamp;
    // Add one millisecond on either side for timestamp quantization. The local
    // rate is assumed effectively equal for this short bracket, never synced globally.
    return [Math.max(0, difference + clockBracket.hostStart - 1), difference + clockBracket.hostEnd + 1];
  })() : null;
  const reservations = new Map();
  const timerDelayMs = [];
  for (const row of rows) {
    if (row.event_name === 'timer-reserve') reservations.set(row.data.timer_id, row.monotonic_timestamp);
    if (row.event_name === 'timer-fire' && reservations.has(row.data.timer_id)) {
      timerDelayMs.push(row.monotonic_timestamp - reservations.get(row.data.timer_id) - periodMs);
    }
  }
  const elapsedBrowser = (a, b) => a && b ? b.monotonic_timestamp - a.monotonic_timestamp : null;
  const result = {
    scope, plan, assessment, error, diagnostics,
    external: plan.benchmark ? externalVerdict(points) : null,
    observationIntervalMs: points['window-end'] && points['after-stop'] ?
      points['window-end'].clock - points['after-stop'].clock : null,
    metrics: {
      durationMs: performance.now() - started, durations, ...processUsage, bytes: statSync(path).size,
      ...(loadOnly ? {clockBracket, requestToReceptionMs, timerDelayMs, traceBytes: null} : {}),
      activeGenerationPeriodMs: active && begin && active.internal.generation > begin.internal.generation ?
        (active.clock - begin.clock) / (active.internal.generation - begin.internal.generation) : null,
      directGenerationIntervalsMs: startAdvances.slice(1).map((r, i) => elapsedBrowser(startAdvances[i], r)),
      stopHandlerMs: elapsedBrowser(handlerStart, handlerEnd),
      hostCheckpoints: Object.keys(points).length,
      browserEvidenceComplete: plan.mode === 'off' ? null : assessment.stages.evidence.status === 'PASS',
    },
  };
  json(plan.id + '.result.json', result);
  console.log(plan.id, assessment.status, result.external ?? '-', assessment.stages.evidence?.status ?? '-');
  if (triggeredLimit || collectorError || (error && !plan.close)) {
    throw new Error('Stopped after ' + plan.id + ': ' + (triggeredLimit ?? collectorError ?? error.message));
  }
}

let browser;
try {
  if (plans.length > limits.cases) throw new Error('Case count ceiling exceeded');
  const start = performance.now();
  try {
    browser = await playwright[engine].launch({timeout: limits.launchMs, executablePath,
      args: engine === 'chromium' ? ['--disable-background-networking', '--disable-component-update',
        '--no-first-run', '--disable-dev-shm-usage'] : []});
  } catch (error) {
    json('environment.json', environment);
    json('suite.json', {status: 'BLOCKED', executed: 0, requested: plans.length, error: String(error)});
    process.exitCode = 2;
  }
  if (browser) {
    environment.browserVersion = browser.version();
    const digest = fingerprint(environment);
    json('environment.json', {...environment, fingerprint: digest});
    let executed = 0;
    try {
      for (const plan of plans) {
        if (performance.now() - start > limits.suiteMs) throw new Error('Suite wall deadline');
        await runCase(browser, plan, digest);
        executed++;
      }
      json('suite.json', {status: 'EXECUTED', executed, requested: plans.length});
    } catch (error) {
      json('suite.json', {status: 'BLOCKED', executed, requested: plans.length, error: String(error)});
      process.exitCode = 2;
    }
  }
} finally {
  if (browser) await browser.close();
}
