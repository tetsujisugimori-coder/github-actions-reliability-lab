import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createReadStream, mkdirSync, statSync, writeFileSync} from 'node:fs';
import {extname, join, resolve, sep} from 'node:path';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {operationDeadline, visibilityBoundary} from './adapters.ts';

const [target, build, destination, engine, sourceCommit] = process.argv.slice(2);
assert.ok(['002', '016', '021'].includes(target) && ['chromium', 'webkit'].includes(engine));
assert.match(sourceCommit, /^[a-f0-9]{40}$/);
const root = resolve(build);
const result = resolve(destination);
mkdirSync(result);
const require = createRequire(import.meta.url);
const { [engine]: browserType } = require(process.env.STUDY_PLAYWRIGHT ?? 'playwright');
const mime = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml'};
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const prefix = '/Math-Art-Lab/';
  const relative = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length - 1) : url.pathname;
  const path = resolve(root, '.' + (relative === '/' ? '/index.html' : relative));
  if (!path.startsWith(root + sep) || !statSync(path, {throwIfNoEntry: false})?.isFile()) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, {'Content-Type': mime[extname(path)] ?? 'application/octet-stream'});
  createReadStream(path).pipe(response);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}/`;
const pretty = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
const executionId = randomUUID();
let browser;
const outcomes = [];

async function knot() {
  // The historical predecessor candidate is run in the same browser, a fresh context.
  const context = await browser.newContext({viewport: {width: 375, height: 950}, reducedMotion: 'reduce'});
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(2000);
    await page.goto(url);
    await page.locator('#experiment').selectOption('knot');
    const stage = page.locator('#knot-stage');
    await page.waitForFunction(() => document.querySelector('#knot-stage')?.dataset.mode === 'complete');
    assert.ok((await page.locator('canvas').screenshot()).length > 10000);
    await page.locator('#knot-preset').selectOption('three-five');
    await page.locator('#knot-math summary').click();
    await page.locator('[data-knot-guide="q"] button').click();
    assert.equal(await stage.getAttribute('data-guide'), 'q');
    await page.locator('#knot-torus').check();
    await page.locator('#knot-position').fill('0.25');
    assert.equal(await stage.getAttribute('data-mode'), 'paused');
    await page.locator('#knot-guide-clear').focus();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('[data-knot-guide="q"] button').evaluate(el => el === document.activeElement), true);
    await page.locator('#knot-restart').click();
    await page.waitForFunction(() => document.querySelector('#knot-stage')?.dataset.index === '0');
  } finally {await context.close();}
}

async function lesson(page, record) {
  await page.evaluate(() => {
    const button = document.querySelector('#harm-lesson-start');
    const actual = button.onclick;
    const probe = [];
    const sample = (event, data = {}) => probe.push({event, time: performance.now(), ...data});
    window.studyEvents = probe;
    button.addEventListener('click', event => sample('click.received', {trusted: event.isTrusted}), true);
    button.onclick = function(event) {
      sample('handler.begin');
      try {return actual.call(this, event);}
      finally {
        sample('handler.end', {expanded: button.getAttribute('aria-expanded'),
          panelHidden: document.querySelector('#lesson-panel').hidden});
        requestAnimationFrame(() => sample('frame.callback'));
      }
    };
    const observer = new MutationObserver(records => sample('dom.mutation', {count: records.length}));
    observer.observe(button, {attributes: true});
    observer.observe(document.querySelector('#lesson-panel'), {attributes: true, childList: true, subtree: true});
    window.stopStudy = () => observer.disconnect();
  });
  const button = page.locator('#harm-lesson-start');
  const beginning = process.hrtime.bigint();
  const trialDeadline = record.deadline;
  const confirmation = operationDeadline(beginning, trialDeadline, 30_000);
  record('actionability.begin', confirmation);
  assert.ok(confirmation.effectiveMs);
  await button.click({trial: true, timeout: confirmation.effectiveMs});
  record('actionability.confirmed');
  const time = operationDeadline(process.hrtime.bigint(), trialDeadline, 30_000);
  record('click.request', time);
  assert.ok(time.effectiveMs);
  await button.click({timeout: time.effectiveMs});
  record('click.returned');
  await page.locator('#lesson-next').click({timeout: 2000});
  for (const stage of [1, 2, 3, 4]) {
    await page.locator(`[data-lesson-stage="${stage}"]`).click({timeout: 2000});
    assert.equal(await page.locator('#lesson-caption').getAttribute('data-time'), '0.25');
    assert.equal(await page.locator('.lesson-formula:visible').count(), Math.min(stage, 3));
  }
  await page.locator('#lesson-next').focus();
  await page.keyboard.press('Escape');
  assert.equal(await button.evaluate(el => el === document.activeElement), true);
  assert.ok(await page.locator('#lesson-panel').isHidden());
  const observations = await page.evaluate(() => {
    window.stopStudy();
    return window.studyEvents;
  });
  assert.ok(observations.some(row => row.event === 'click.received' && row.trusted));
  assert.ok(observations.some(row => row.event === 'handler.end' && row.expanded === 'true' && !row.panelHidden));
  return observations;
}

async function lattice(page, record, diagnostic) {
  await page.locator('#experiment').selectOption('cooperation');
  const root = page.locator('main.cooperation');
  await page.locator('#cl-speed').fill('20');
  if (diagnostic) await page.evaluate(() => {
    const button = document.querySelector('#cl-play');
    const root = document.querySelector('main.cooperation');
    const actual = button.onclick;
    const events = [];
    window.studyEvents = events;
    window.__latticeStudy = entry => events.push({...entry, origin: 'view'});
    const sample = event => events.push({event, time: performance.now(), generation: Number(root.dataset.generation),
      playing: root.dataset.playing, drawn: document.querySelector('#cl-left').dataset.paintedGeneration});
    const watch = new MutationObserver(records => sample(records.some(row =>
      row.attributeName === 'data-generation' && row.oldValue !== root.dataset.generation) ? 'generation.changed' : 'drawn'));
    watch.observe(root, {attributeFilter: ['data-generation', 'data-playing'], attributeOldValue: true});
    watch.observe(document.querySelector('#cl-left'), {attributeFilter: ['data-painted-generation']});
    window.stopStudy = () => watch.disconnect();
    for (const type of ['pointerdown', 'pointerup', 'click']) {
      document.addEventListener(type, event => {
        if (events.length < 2000) events.push({event: 'document.' + type, time: performance.now(),
          trusted: event.isTrusted, target: event.target instanceof Element ? event.target.id || event.target.tagName : ''});
      }, true);
    }
    button.addEventListener('click', event => {if (event.isTrusted) sample('click.received');}, true);
    button.onclick = function(event) {
      sample('handler.begin');
      try {return actual.call(this, event);}
      finally {sample(root.dataset.playing === 'true' ? 'resume.accepted' : 'stop.accepted');}
    };
  });
  await page.locator('#cl-play').click();
  await page.waitForFunction(() => Number(document.querySelector('main.cooperation').dataset.generation) > 7);
  const stopStarted = performance.now();
  record('stop.request');
  await page.locator('#cl-play').click();
  record('stop.operation-returned');
  const acceptedBeforeHold = diagnostic ? await page.evaluate(() =>
    window.studyEvents.findLast(row => row.event === 'stop.accepted') ?? null) : null;
  if (diagnostic) record('stop.acceptance-sample', {acceptedBeforeHold});
  const paused = Number(await root.getAttribute('data-generation'));
  await page.waitForTimeout(200);
  const afterHold = Number(await root.getAttribute('data-generation'));
  const playingAfterHold = await root.getAttribute('data-playing');
  record('stop.window-sample', {paused, afterHold, playingAfterHold});
  assert.equal(afterHold, paused);
  assert.equal(playingAfterHold, 'false');
  record('stop.window-complete', {paused, sharedWindowMs: performance.now() - stopStarted});
  if (diagnostic) {
    await page.setViewportSize({width: 1180, height: 900});
    assert.equal(Number(await root.getAttribute('data-generation')), paused);
  }
  await page.locator('#cl-step').click();
  assert.equal(Number(await page.locator('#cl-left').getAttribute('data-painted-generation')), paused + 1);
  record('manual.accepted');
  if (!diagnostic) return [{event: 'endpoints', paused}];
  await page.locator('#cl-play').click();
  await page.waitForFunction(value => Number(document.querySelector('main.cooperation').dataset.generation) > value, paused + 1);
  await page.locator('#cl-play').click();
  const observations = await page.evaluate(() => {window.stopStudy(); return window.studyEvents;});
  const accepted = observations.findIndex(row => row.event === 'stop.accepted');
  assert.ok(accepted >= 0);
  assert.equal(observations[accepted].playing, 'false');
  assert.equal(observations[accepted].generation, paused);
  return observations;
}

async function constellation(page, record) {
  await page.locator('#experiment').selectOption('prime-constellation');
  const date = new Date('2026-12-01T10:00:00Z');
  await page.clock.install({time: date});
  await page.clock.pauseAt(new Date(date.getTime() + 1000));
  await page.locator('#prime-play').click();
  await page.clock.runFor(350);
  const selector = '[data-prime-atlas]';
  const read = () => page.evaluate(root => {
    const el = document.querySelector(root);
    return {elapsed: +el.dataset.elapsed, renders: +el.dataset.renders, clock: performance.now()};
  }, selector);
  const early = await read();
  await page.clock.runFor(48); // Positive comparison for the A6 pre-event interval.
  const boundary = await page.evaluate(root => {
    const el = document.querySelector(root);
    const sample = () => ({elapsed: +el.dataset.elapsed, renders: +el.dataset.renders, clock: performance.now()});
    let accepted = false;
    const before = sample();
    document.addEventListener('visibilitychange', event => {accepted = !event.isTrusted && document.hidden;}, {once: true});
    Object.defineProperty(document, 'hidden', {configurable: true, value: true});
    document.dispatchEvent(new Event('visibilitychange'));
    return {before, after: sample(), accepted};
  }, selector);
  await page.clock.runFor(3000);
  const held = await read();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {configurable: true, value: false});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.runFor(230);
  const resumed = await read();
  assert.ok(boundary.accepted);
  const verdict = visibilityBoundary({type: 'visibility.boundary', payload: {mode: 'synthetic', accepted: boundary.accepted,
    before: boundary.before.elapsed, after: boundary.after.elapsed, held: held.elapsed, resumed: resumed.elapsed}});
  assert.equal(verdict, 'PASS');
  record('visibility.boundary', {early, ...boundary, held, resumed, mode: 'synthetic', verdict});
  return [{early, ...boundary, held, resumed, verdict}];
}

try {
  browser = await browserType.launch({timeout: 7000,
    executablePath: engine === 'chromium' ? process.env.STUDY_CHROMIUM : undefined});
  for (const [offset, condition] of (target === '002' ? ['alone', 'predecessor', 'alone', 'predecessor'] :
    target === '016' ? ['baseline', 'diagnostic', 'diagnostic', 'baseline'] : ['synthetic', 'synthetic']).entries()) {
    const folder = join(result, `${offset + 1}-${condition}`);
    mkdirSync(folder);
    const timeline = [];
    const record = (event, data = {}) => timeline.push({event, timeNs: process.hrtime.bigint().toString(), ...data});
    const entry = {executionId, sourceCommit, target, engine, condition, index: offset + 1};
    const context = await browser.newContext({viewport: {width: 1280, height: 900},
      reducedMotion: target === '002' ? 'reduce' : 'no-preference'});
    const page = await context.newPage();
    page.setDefaultTimeout(2000);
    let trace = false;
    let guard;
    try {
      if (condition === 'predecessor') {
        record('predecessor.begin');
        await knot();
        record('predecessor.complete');
      }
      record.deadline = process.hrtime.bigint() + 30_000_000_000n;
      const execute = async () => {
        if ((offset === 0 && condition !== 'baseline') || (target === '016' && offset === 1)) {
          await context.tracing.start({screenshots: true, snapshots: true, sources: false});
          trace = true;
        }
        record('operation.begin');
        await page.goto(url);
        if (target === '002') return lesson(page, record);
        if (target === '016') return lattice(page, record, condition === 'diagnostic');
        return constellation(page, record);
      };
      const observations = await Promise.race([execute(), new Promise((_, reject) => {
        guard = setTimeout(() => reject(new Error('Trial deadline reached')), 30_000);
      })]);
      record('operation.complete');
      const report = {...entry, result: 'PASS', timeline, observations};
      pretty(join(folder, 'result.json'), report);
      outcomes.push(report);
    } catch (error) {
      const report = {...entry, result: 'FAIL', timeline, error: String(error).slice(0, 1000)};
      pretty(join(folder, 'result.json'), report);
      outcomes.push(report);
    } finally {
      clearTimeout(guard);
      const assets = {};
      for (const [kind, operation] of [
        ['page-events', async () => {
          const partial = await page.evaluate(() => window.studyEvents ?? null);
          if (partial === null) throw new Error('Page instrumentation unavailable');
          pretty(join(folder, 'page-events.json'), partial);
        }],
        ['dom', async () => writeFileSync(join(folder, 'page.html'), await page.content(), {flag: 'wx'})],
        ['screen', () => page.screenshot({path: join(folder, 'page.png'), timeout: 900})],
        ...(trace ? [['trace', () => context.tracing.stop({path: join(folder, 'trace.zip')})]] : []),
      ]) {
        let limit;
        try {
          await Promise.race([operation(), new Promise((_, reject) => {
            limit = setTimeout(() => reject(new Error('Evidence deadline')), 1500);
          })]);
          assets[kind] = 'OBSERVED';
        } catch (error) {assets[kind] = String(error).slice(0, 240);}
        finally {clearTimeout(limit);}
      }
      pretty(join(folder, 'recovery.json'), assets);
      await context.close();
    }
  }
} finally {
  try {await browser?.close();} finally {await new Promise(done => server.close(done));}
}
pretty(join(result, 'suite.json'), outcomes);
if (outcomes.some(outcome => outcome.result !== 'PASS')) process.exitCode = 1;
