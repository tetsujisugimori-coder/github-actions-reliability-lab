'use strict';
const assert = require('node:assert/strict');
const {appendFileSync, readdirSync, readFileSync, statSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const playwright = require('/opt/study-modules/playwright');
const playwrightVersion = require('/opt/study-modules/playwright/package.json').version;
const destination = process.argv[2];

function descendants() {
  const pids = new Map();
  for (const pid of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      const items = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      if (items[0] !== 'Z') pids.set(Number(pid), Number(items[1]));
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error; }
  }
  const result = new Set([process.pid]);
  for (let size = 0; size !== result.size;) {
    size = result.size;
    for (const [pid, parent] of pids) if (result.has(parent)) result.add(pid);
  }
  result.delete(process.pid);
  return [...result];
}

async function smoke(engine) {
  const original = new Set(descendants());
  const journal = join(destination, engine + '.jsonl');
  let sequence = 0;
  const emit = (event, data = {}) => appendFileSync(journal,
    JSON.stringify({sequence: ++sequence, hostMs: performance.now(), event, ...data}) + '\n');
  const server = await playwright[engine].launchServer({timeout: 9000});
  const owned = server.process();
  const pid = owned.pid;
  let exit;
  owned.once('exit', (code, signal) => {
    exit = {code, signal, pid};
    emit('owned.process-exit', exit);
  });
  const state = {engine, playwrightVersion, node: process.version, pid};
  try {
    const endpoint = new URL(server.wsEndpoint());
    endpoint.hostname = '127.0.0.1';
    const browser = await playwright[engine].connect(endpoint.toString(), {timeout: 5000});
    state.browserVersion = browser.version();
    const context = await browser.newContext({viewport: {width: 1280, height: 900}, reducedMotion: 'reduce'});
    await context.route('**/*', (route) => route.abort());
    await context.tracing.start({screenshots: true, snapshots: true});
    const page = await context.newPage();
    page.setDefaultTimeout(2500);
    page.on('console', (e) => emit('browser.console', {message: e.text()}));
    page.on('close', () => emit('page.close'));
    context.on('close', () => emit('context.close'));
    browser.on('disconnected', () => emit('browser.disconnected'));
    await page.setContent('<button onclick="this.textContent=\'OK\';console.log(\'received\')">Start</button>');
    emit('click.request');
    await page.getByRole('button').click();
    assert.equal(await page.getByRole('button').textContent(), 'OK');
    emit('click.verified');
    const trace = join(destination, engine + '.trace.zip');
    await context.tracing.stop({path: trace});
    state.traceBytes = statSync(trace).size;
    assert.ok(state.traceBytes > 0);
    await context.close();
  } finally {
    await server.close();
  }
  for (let i = 0; i < 10 && descendants().some((pid) => !original.has(pid)); i++) {
    await new Promise((done) => setTimeout(done, 50));
  }
  state.exit = exit;
  state.newLiveChildren = descendants().filter((pid) => !original.has(pid));
  state.pass = exit?.code === 0 && exit?.signal === null && state.newLiveChildren.length === 0;
  return state;
}

(async () => {
  const results = [];
  for (const engine of ['chromium', 'webkit']) {
    try { results.push(await smoke(engine)); }
    catch (error) { results.push({engine, pass: false, error: String(error)}); }
  }
  writeFileSync(join(destination, 'smoke.json'), JSON.stringify(results, null, 2) + '\n', {flag: 'wx'});
  if (!results.every((item) => item.pass)) process.exitCode = 1;
})();
