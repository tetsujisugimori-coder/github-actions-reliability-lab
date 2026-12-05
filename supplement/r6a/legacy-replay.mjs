import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {readJournal} from '../stage-t/journal.cjs';
import {inspect} from '../termination.mjs';
import {recorder, replay} from './core.ts';
import {termination} from './adapters.ts';

const [directory, ...selected] = process.argv.slice(2);
if (!directory || selected.length === 0) throw new Error('Usage: legacy-replay.mjs SUITE E06 E09');
const suite = JSON.parse(readFileSync(join(directory, 'suite.json'), 'utf8'));
const types = new Map([
  ['external.stop.request', ['host', 'browser', 'stop.request']],
  ['close.request', ['host', 'browser', 'stop.request']],
  ['process.exit', ['process', 'owned', 'process.exit']],
  ['browser.disconnected', ['host', 'browser', 'browser.disconnected']],
  ['operation.result', ['host', 'operation', 'operation.result']],
]);

for (const id of selected) {
  const folder = join(directory, id);
  const result = JSON.parse(readFileSync(join(folder, 'result.json'), 'utf8'));
  const {events, quality} = readJournal(join(folder, 'events.jsonl'), result.receipt);
  const inspection = inspect(events, quality, result.spec);
  const plan = {profile: 'full', execution: 'ran', receiverClock: 'legacy-receipt-order',
    identity: {experiment: 'legacy-R5B', executionId: result.spec.run_id, testId: id,
      attempt: result.spec.attempt, commit: suite.head, tree: suite.tree, environmentFingerprint: 'legacy-suite',
      mountId: result.spec.test_id, operationId: result.spec.operation_id},
    sources: {
      host: {clock: 'legacy-receipt-order', targets: ['browser', 'operation']},
      process: {clock: 'legacy-process-source', targets: ['owned']},
    }};
  if (quality !== 'COMPLETE') {
    console.log(JSON.stringify({id, oldTrial: result.trial, quality, outcome: 'UNKNOWN'}));
    continue;
  }
  let receiptOrder = 0;
  const rows = [];
  const append = recorder(plan, row => rows.push(row), () => String(++receiptOrder));
  for (const event of events) {
    if (event.observation_status !== 'OBSERVED' || event.run_id !== plan.identity.executionId ||
      event.attempt !== plan.identity.attempt || event.test_id !== id ||
      event.operation_id !== plan.identity.operationId) continue;
    const labels = types.get(event.event_type);
    if (!labels || (event.event_type === 'process.exit' && event.target_id !== 'browserProcess') ||
      (event.event_type === 'external.stop.request' && event.payload.target !== 'browserProcess') ||
      (event.event_type === 'close.request' && event.target_id !== 'browser') ||
      (event.event_type === 'browser.disconnected' && event.target_id !== 'browser')) continue;
    const [source, target, type] = labels;
    append(source, target, type, {...event.payload, ...(type === 'operation.result' ?
      {status: event.payload.result} : {})}, event.phase, source === 'process' ? event.source_mono_ns : undefined);
  }
  // A derived projection of the original validated journal. Legacy receipt order
  // has no duration semantics and cannot show where the notification was lost.
  const data = replay(plan, Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join('')), null);
  if (data.errors.length) throw new Error('Invalid projection: ' + data.errors.join(', '));
  const outcome = termination(plan, {...data, storage: 'OBSERVED'}, 'abnormal');
  console.log(JSON.stringify({id, oldTrial: result.trial, oldCoverage: inspection.evidence,
    originalJournal: quality, outcome}));
}
