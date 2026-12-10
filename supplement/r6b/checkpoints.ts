import {createHash} from 'node:crypto';
import {replay} from '../r6a/core.ts';
import type {Receipt} from '../r6a/core.ts';
import {plans} from './protocol.ts';
import type {TrialPlan} from './protocol.ts';

export function verifyCheckpoints(trial: TrialPlan, journal: Buffer, index: Buffer, receipt: Receipt | null) {
  // A supervisor crash can leave only the last index row torn. A final
  // receipt, when present, always requires an exact match of all bytes.
  const completeIndex = receipt === null ? index.subarray(0, index.lastIndexOf(10) + 1) : index;
  const ledger = replay(plans(trial).supervisor, completeIndex, receipt);
  if (ledger.storage === 'PATH_ERROR') return {status: 'PATH_ERROR', verifiedRows: 0, verifiedBytes: 0};
  let verifiedRows = 0;
  let verifiedBytes = 0;
  const hash = createHash('sha256');
  for (const row of ledger.rows) {
    const {bytes, rows, sha256} = row.payload;
    if (row.type !== 'checkpoint' || row.source !== 'supervisor' || row.target !== trial.target ||
      typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= verifiedBytes ||
      bytes > journal.length || rows !== verifiedRows + 1 || typeof sha256 !== 'string') {
      return {status: 'PATH_ERROR', verifiedRows, verifiedBytes};
    }
    const chunk = journal.subarray(verifiedBytes, bytes);
    if (chunk.indexOf(10) !== chunk.length - 1 || hash.update(chunk).copy().digest('hex') !== sha256) {
      return {status: 'PATH_ERROR', verifiedRows, verifiedBytes};
    }
    verifiedRows += 1;
    verifiedBytes = bytes;
  }
  return {status: ledger.storage === 'OBSERVED' && verifiedBytes === journal.length && verifiedRows > 0
    ? 'COMPLETE' : verifiedRows ? 'VERIFIED_PREFIX' : 'UNAVAILABLE', verifiedRows, verifiedBytes};
}
