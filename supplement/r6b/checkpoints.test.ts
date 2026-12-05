import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {recorder} from '../r6a/core.ts';
import type {Event} from '../r6a/core.ts';
import {plans} from './protocol.ts';
import type {TrialPlan} from './protocol.ts';
import {verifyCheckpoints} from './checkpoints.ts';

test('a synchronized prefix remains verifiable after a lost final index receipt', () => {
  const trial: TrialPlan = {scope: 'a', mode: 'browser', windowMs: 100, target: 'page', identity: {
    experiment: 'test', executionId: '1', testId: '2', attempt: 1, commit: 'x', tree: 'y',
    environmentFingerprint: 'z', mountId: 'm', operationId: 'o',
  }};
  const parent = Buffer.from('{"complete":true}\n');
  const sha256 = createHash('sha256').update(parent).digest('hex');
  const index: Event[] = [];
  recorder(plans(trial).supervisor, row => index.push(row))('supervisor', 'page', 'checkpoint',
    {rows: 1, bytes: parent.length, sha256});
  const packed = Buffer.from(JSON.stringify(index[0]) + '\n');
  assert.deepEqual(verifyCheckpoints(trial, Buffer.concat([parent, Buffer.from('partial')]), packed, null),
    {status: 'VERIFIED_PREFIX', verifiedRows: 1, verifiedBytes: parent.length});
  assert.equal(verifyCheckpoints(trial, parent, Buffer.concat([packed, Buffer.from('{torn')]), null).status,
    'VERIFIED_PREFIX');
  const changed = Buffer.from(parent);
  changed[1] = 33;
  assert.equal(verifyCheckpoints(trial, changed, packed, null).status, 'PATH_ERROR');
  const corrupt = Buffer.from(packed);
  corrupt[1] = 33;
  assert.equal(verifyCheckpoints(trial, parent, corrupt, null).status, 'PATH_ERROR');
});
