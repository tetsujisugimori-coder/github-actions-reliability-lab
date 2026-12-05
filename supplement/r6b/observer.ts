import {createRequire} from 'node:module';
import {setTimeout as sleep} from 'node:timers/promises';
import {openJournal, recorder} from '../r6a/core.ts';
import {plans} from './protocol.ts';
import type {TrialPlan, Witness, Stage} from './protocol.ts';

const [out, planJson, engine] = process.argv.slice(2);
if (!out || !planJson || !['chromium', 'webkit'].includes(engine ?? '')) throw new Error('Observer arguments');
const trial = JSON.parse(planJson) as TrialPlan;
const fixture = trial.mode.startsWith('fixture-');
const primary = openJournal(out, trial.mode === 'fixture-save-error' ? 1 : undefined);
const append = recorder(plans(trial).primary, primary.append);
const pending = new Map<number, {
  confirm: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout;
}>();
const now = () => process.hrtime.bigint().toString();
let seq = 0;
let journalClosed = false;
process.on('message', (message: unknown) => {
  if (!message || typeof message !== 'object' || !('scope' in message) || message.scope !== trial.scope ||
    !('ack' in message) || typeof message.ack !== 'number') return;
  pending.get(message.ack)?.confirm();
});
process.on('disconnect', () => {
  for (const wait of pending.values()) wait.reject(new Error('Supervisor disconnected'));
});
function witness(stage: Stage, fields: Partial<Pick<Witness, 'ok' | 'listener' | 'code' | 'signal' | 'receipt'>> = {},
  monoNs = now()) {
  const index = ++seq;
  const row: Witness = {scope: trial.scope, seq: index, target: trial.target, stage, monoNs, ...fields};
  return new Promise<void>((resolve, reject) => {
    function clean() {clearTimeout(timer); pending.delete(index);}
    function failed(error: Error) {clean(); reject(error);}
    const timer = setTimeout(() => failed(new Error('Supervisor ACK deadline')), 2000);
    pending.set(index, {confirm: () => {clean(); resolve();}, reject: failed, timer});
    if (!process.send) {failed(new Error('Missing supervisor channel')); return;}
    process.send(row, error => {if (error) failed(error);});
  });
}

async function callback() {
  const callbackNs = now();
  await witness('received', {}, callbackNs);
  if (trial.mode === 'fixture-interrupt') process.exit(84);
  const notice = {scope: trial.scope, callbackNs};
  await witness('converted');
  try {
    append('observer', trial.target, 'notice', notice);
    primary.checkpoint();
  } catch (error) {
    await witness('write.error');
    return;
  }
  await witness('persisted');
}

async function finish() {
  const receipt = primary.close();
  journalClosed = true;
  if (receipt) await witness('complete', {receipt});
}
async function runFixture() {
  await witness('armed', {listener: trial.mode !== 'masked'});
  await witness('request');
  if (trial.mode === 'fixture-late') await sleep(trial.windowMs + 130);
  await callback();
  await witness('close.result', {ok: true});
  await finish();
  if (trial.mode === 'fixture-save-error') process.exitCode = 83;
}
async function runBrowser() {
  const require = createRequire(import.meta.url);
  const pw = require(process.env.STUDY_PLAYWRIGHT ?? 'playwright') as typeof import('playwright');
  const browserType = engine === 'webkit' ? pw.webkit : pw.chromium;
  const server = await browserType.launchServer({timeout: 5500,
    executablePath: engine === 'chromium' ? process.env.STUDY_CHROMIUM : undefined});
  const handle = server.process();
  const exited = new Promise<void>((resolve, reject) => {
    handle.once('exit', (code, signal) => {witness('browser.exit', {code, signal}).then(resolve, reject);});
  });
  void exited.catch(() => {});
  let receive: Promise<void> | undefined;
  const onNotice = () => {
    receive = callback();
    void receive.catch(() => {});
  };
  try {
    const browser = await browserType.connect(server.wsEndpoint(), {timeout: 2500});
    const context = await browser.newContext({viewport: {width: 800, height: 500}});
    const page = await context.newPage();
    await page.setContent('<title>Normal lifecycle control</title><button>Ready</button>');
    if (trial.mode !== 'masked') {
      if (trial.target === 'page') page.once('close', onNotice);
      if (trial.target === 'context') context.once('close', onNotice);
      if (trial.target === 'browser') browser.once('disconnected', onNotice);
    }
    await witness('armed', {listener: trial.mode !== 'masked'});
    await witness('request');
    const window = sleep(trial.windowMs + 80);
    let valid = true;
    try {
      if (trial.target === 'page') await page.close();
      else if (trial.target === 'context') await context.close();
      else if (trial.mode === 'server') await server.close();
      else await browser.close();
    } catch {
      valid = false;
    }
    await witness('close.result', {ok: valid});
    await window;
    if (trial.target === 'page') page.off('close', onNotice);
    if (trial.target === 'context') context.off('close', onNotice);
    if (trial.target === 'browser') browser.off('disconnected', onNotice);
    if (receive) await receive;
  } finally {
    try {await server.close();} catch {await server.kill();}
    await exited;
  }
  await finish();
}

try {
  if (fixture) await runFixture();
  else await runBrowser();
} catch (error) {
  process.stderr.write(String(error) + '\n');
  process.exitCode = 82;
} finally {
  if (!journalClosed) {
    try {primary.close();} catch {}
  }
  if (process.connected) process.disconnect?.();
}
