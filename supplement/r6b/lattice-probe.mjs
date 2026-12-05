import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {appendFileSync, createReadStream, mkdirSync, statSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {extname, join, resolve, sep} from 'node:path';
import {randomUUID} from 'node:crypto';
import {stopFinding} from './stop-evidence.mjs';

const [input, dest, mode, sourceCommit, sourceTree] = process.argv.slice(2);
assert.ok(input && dest && sourceCommit && sourceTree && ['pilot', 'bounded'].includes(mode));
mkdirSync(dest);
const root = resolve(input);
const safePrefix = '/Math-Art-Lab/';
const contentType = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml'};
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const relative = url.pathname.startsWith(safePrefix) ? url.pathname.slice(safePrefix.length) : '';
  const path = resolve(root, relative || 'index.html');
  if (!path.startsWith(root + sep) || !statSync(path, {throwIfNoEntry: false})?.isFile()) {
    return response.writeHead(404).end();
  }
  response.writeHead(200, {'Content-Type': contentType[extname(path)] ?? 'application/octet-stream'});
  createReadStream(path).pipe(response);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}${safePrefix}`;
const require = createRequire(import.meta.url);
const {webkit} = require(process.env.STUDY_PLAYWRIGHT ?? 'playwright');
const execution = randomUUID();
const out = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
let browser;
const results = [];

async function trial(index, condition) {
  const id = randomUUID();
  const dir = join(dest, `${index}-${condition}`);
  mkdirSync(dir);
  const raw = join(dir, 'document-events.jsonl');
  writeFileSync(raw, '', {flag: 'wx'});
  const timeline = [];
  const record = (stage, detail = {}) => timeline.push({stage, ...detail, ns: process.hrtime.bigint().toString()});
  const context = await browser.newContext({viewport: {width: 1280, height: 900}});
  let page;
  let report = {execution, id, index, condition, sourceCommit, sourceTree, timeline};
  let captureComplete = false;
  const consoleEvents = [];
  let trace = false;
  const token = 'lattice:' + id + ':';
  try {
    if (index <= 3) {
      await context.tracing.start({screenshots: true, snapshots: true, sources: false});
      trace = true;
    }
    page = await context.newPage();
    page.setDefaultTimeout(2500);
    page.on('console', message => {
      const text = message.text();
      if (!text.startsWith(token) || consoleEvents.length >= 256) return;
      const entry = JSON.parse(text.slice(token.length));
      consoleEvents.push(entry);
      appendFileSync(raw, JSON.stringify(entry) + '\n');
    });
    await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
    await page.goto(url, {timeout: 6500});
    await page.locator('#experiment').selectOption('cooperation');
    await page.locator('#cl-speed').fill('20');
    await page.evaluate(({token, condition}) => {
      const main = document.querySelector('main.cooperation');
      const control = document.querySelector('#cl-play');
      const realHandler = control.onclick;
      const fields = () => ({generation: Number(main.dataset.generation),
        playing: main.dataset.playing === 'true'});
      let seq = 0;
      let armed = false;
      const events = [];
      function emit(kind, detail = {}) {
        if (events.length >= 250) return;
        const observation = {seq: ++seq, ms: performance.now(), kind, ...detail, ...fields()};
        events.push(observation);
        console.log(token + JSON.stringify(observation));
      }
      for (const kind of ['pointerdown', 'pointerup', 'click']) {
        document.addEventListener(kind, event => {
          const element = event.target instanceof Element ? event.target : null;
          const onStop = element?.closest('#cl-play') === control;
          emit(kind, {target: element?.id || element?.tagName || '', trusted: event.isTrusted,
            onStop, x: event.clientX, y: event.clientY});
          if (armed && condition === 'handler-held' && kind === 'click' && onStop) {
            emit('fixture.blocked');
            event.stopImmediatePropagation();
          }
        }, true);
      }
      control.onclick = function(event) {
        emit('handler.begin');
        try {return realHandler.call(this, event);}
        finally {emit('handler.end');}
      };
      const monitor = new MutationObserver(records => {
        if (records.some(row => row.attributeName === 'data-generation' || row.attributeName === 'data-playing')) emit('dom');
      });
      monitor.observe(main, {attributes: true});
      window.latticeForStudy = {
        begin() {
          armed = true;
          const r = control.getBoundingClientRect();
          const x = r.x + r.width / 2, y = r.y + r.height / 2;
          const hit = document.elementFromPoint(x, y);
          emit('probe.begin', {x, y, scrollY, centerMatches: hit?.closest('#cl-play') === control});
        },
        hold() {
          emit('hold.end');
          monitor.disconnect();
          return events;
        },
      };
    }, {token, condition});
    await page.locator('#cl-play').click();
    await page.waitForFunction(() => Number(document.querySelector('main.cooperation').dataset.generation) > 7);
    await page.evaluate(() => window.latticeForStudy.begin());
    record('stop.request');
    try {
      if (condition === 'other-target') {
        await page.locator('main.cooperation h1').click();
      } else {
        await page.locator('#cl-play').click();
      }
      record('stop.returned');
    } catch (error) {
      record('stop.error', {reason: String(error).slice(0, 600)});
    }
    await page.waitForTimeout(200);
    const observed = await page.evaluate(() => window.latticeForStudy.hold());
    captureComplete = observed.length > 0 &&
      JSON.stringify(consoleEvents) === JSON.stringify(observed);
    out(join(dir, 'page-events.json'), observed);
    report = {...report, captureComplete, finding: stopFinding(observed, captureComplete)};
  } catch (error) {
    report = {...report, captureComplete, finding: 'EVIDENCE_UNKNOWN', error: String(error).slice(0, 900)};
  } finally {
    if (page && (index <= 3 || report.finding !== 'ACCEPTED_STABLE')) {
      try {await page.screenshot({path: join(dir, 'after.png'), timeout: 800});}
      catch (error) {record('screenshot.unavailable', {detail: String(error).slice(0, 240)});}
      try {writeFileSync(join(dir, 'after.html'), await page.content(), {flag: 'wx'});}
      catch (error) {record('dom.unavailable', {detail: String(error).slice(0, 240)});}
    }
    if (trace) {
      try {await context.tracing.stop({path: join(dir, 'trace.zip')});}
      catch (error) {record('trace.unavailable', {detail: String(error).slice(0, 240)});}
    }
    await context.close();
  }
  out(join(dir, 'result.json'), report);
  return report;
}

try {
  browser = await webkit.launch({timeout: 6500});
  const conditions = mode === 'pilot' ? ['locator', 'other-target', 'handler-held'] :
    Array.from({length: 4}, () => ['locator', 'other-target', 'locator', 'handler-held', 'locator']).flat();
  for (const [index, condition] of conditions.entries()) results.push(await trial(index + 1, condition));
} finally {
  try {await browser?.close();} finally {
    await new Promise(done => server.close(done));
  }
}
out(join(dest, 'suite.json'), results);
