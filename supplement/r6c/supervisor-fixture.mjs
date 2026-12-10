import {appendFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {openJournal, recorder} from '../r6a/core.ts';
import {plans} from '../r6b/protocol.ts';

const [folder, gate, encodedTrial] = process.argv.slice(2);
const trial = JSON.parse(encodedTrial);
const {supervisor} = plans(trial);
const journalPath = join(folder, 'supervisor.jsonl');
const indexPath = join(folder, 'checkpoints.jsonl');
const journal = openJournal(journalPath);
const index = openJournal(indexPath);
let now = '1000000000';
const clock = () => now;
const log = recorder(supervisor, journal.append, clock);
const checkpoint = recorder(supervisor, index.append, clock);

function send(message) {
  return new Promise((resolve, reject) => {
    process.send(message, error => error ? reject(error) : resolve());
  });
}

async function stopAt(step) {
  if (gate !== step) return;
  const stop = new Promise(resolve => process.once('disconnect', resolve));
  process.on('message', () => {});
  await send({gate: step});
  await stop;
  process.exit(2);
}

function save() {
  checkpoint('supervisor', trial.target, 'checkpoint', journal.checkpoint());
  index.checkpoint();
}

function observe(type, payload = {}) {
  log('observer', trial.target, type, {scope: trial.scope, ...payload}, 'test', '5');
}

observe('request');
save();
await send({ack: 1});

now = '1020000000';
observe('received');
await stopAt('before-journal-sync');
const second = journal.checkpoint();
await stopAt('after-journal-sync');
checkpoint('supervisor', trial.target, 'checkpoint', second);
await stopAt('after-index-write');
index.checkpoint();
await stopAt('after-index-sync');
await send({ack: 2});
await stopAt('after-ack');
if (gate === 'partial-tail') {
  appendFileSync(journalPath, '{"partial":');
  appendFileSync(indexPath, '{"partial":');
  await stopAt(gate);
}

now = '1030000000';
observe('operation.result', {ok: true});
save();
now = '1260000000';
log('supervisor', trial.target, 'observation.end', {scope: trial.scope, kind: 'CLEAN'});
save();
await stopAt('before-final-receipts');
const receipts = {journalReceipt: journal.close(), indexReceipt: index.close()};
writeFileSync(join(folder, 'receipts.json'), JSON.stringify(receipts) + '\n', {flag: 'wx', mode: 0o600});
await send({gate: 'sealed'});
process.disconnect();
