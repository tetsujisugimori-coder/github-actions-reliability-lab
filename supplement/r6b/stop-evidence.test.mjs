import assert from 'node:assert/strict';
import {test} from 'node:test';
import {stopFinding} from './stop-evidence.mjs';

const row = (kind, fields = {}) => ({kind, ...fields});
const begin = row('probe.begin'), click = row('click', {onStop: true, trusted: true});
const enter = row('handler.begin', {playing: true}), accepted = row('handler.end', {generation: 10, playing: false});
const hold = row('hold.end', {generation: 10, playing: false});
function evaluate(rows, complete = true) {
  return stopFinding(rows.map((event, index) => ({...event, seq: index + 1, ms: index})), complete);
}
test('pre-accept movement and equivalent redraw are allowed', () => {
  assert.equal(evaluate([begin, row('dom', {generation: 9}), click, enter, accepted,
    row('dom', {generation: 10, playing: false}), hold]), 'ACCEPTED_STABLE');
});
test('different trusted target and callback missing are identified separately', () => {
  assert.equal(evaluate([begin, row('click', {onStop: false, trusted: true}), hold]), 'OTHER_CLICK_TARGET');
  assert.equal(evaluate([begin, click, hold]), 'STOP_NOT_ACCEPTED');
  assert.equal(evaluate([begin, hold]), 'STOP_CLICK_UNOBSERVED');
});
test('temporary post-accept advance is a failure even if endpoint regresses back', () => {
  assert.equal(evaluate([begin, click, enter, accepted, row('dom', {generation: 11, playing: false}), hold]), 'AFTER_ACCEPTANCE_CHANGE');
});
test('incomplete capture and impossible chronology are never accepted', () => {
  assert.equal(evaluate([begin, click, enter, accepted, hold], false), 'EVIDENCE_UNKNOWN');
  assert.equal(evaluate([begin, enter, accepted, click, hold]), 'STOP_NOT_ACCEPTED');
  assert.equal(evaluate([begin, click, enter, accepted]), 'EVIDENCE_UNKNOWN');
});

test('multiple trusted stop clicks cannot reuse a single receipt', () => {
  assert.equal(evaluate([begin, click, enter, accepted, click, hold]), 'EVIDENCE_UNKNOWN');
});
test('click recorded after the hold cannot be attributed to the stop', () => {
  assert.equal(evaluate([begin, hold, click, enter, accepted]), 'STOP_CLICK_UNOBSERVED');
});

test('a handler that began while already stopped does not prove a new stop', () => {
  assert.equal(evaluate([begin, click, row('handler.begin', {playing: false}), accepted, hold]),
    'STOP_NOT_ACCEPTED');
});
