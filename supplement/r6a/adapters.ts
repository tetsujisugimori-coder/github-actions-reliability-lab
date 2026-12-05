import {observe, targetVerdict} from './core.ts';
import type {Event, Plan, Verdict, replay} from './core.ts';

type Replay = ReturnType<typeof replay>;
export const profilePolicy = {
  off: {endpoints: true, events: false, details: false, trace: false},
  minimal: {endpoints: true, events: true, details: false, trace: false},
  full: {endpoints: true, events: true, details: true, trace: false},
  'targeted-trace': {endpoints: true, events: true, details: true, trace: true},
} as const;

export function termination(plan: Plan, data: Replay, expectedExit: 'zero' | 'abnormal', deadlineNs?: string) {
  const baseline = observe(data, plan, {source: 'host', target: 'browser', type: 'stop.request'});
  const afterReceiveSeq = baseline.rows.length === 1 ? baseline.rows[0]?.receivedSeq : undefined;
  const exit = observe(data, plan, {source: 'process', target: 'owned', type: 'process.exit',
    afterReceiveSeq, applicable: true});
  const disconnect = observe(data, plan, {source: 'host', target: 'browser', type: 'browser.disconnected',
    afterReceiveSeq, deadlineNs, enabled: profilePolicy[plan.profile].events});
  const operation = observe(data, plan, {source: 'host', target: 'operation', type: 'operation.result',
    afterReceiveSeq, enabled: profilePolicy[plan.profile].events});
  const correlated = baseline.rows.length === 1;
  function exitMatches(row: Event): boolean | undefined {
    const {code, signal} = row.payload;
    if (code === 0 && signal === null) return expectedExit === 'zero';
    if ((typeof code === 'number' && Number.isInteger(code) && code > 0 && signal === null) ||
       (code === null && typeof signal === 'string' && signal.startsWith('SIG'))) {
      return expectedExit === 'abnormal';
    }
    return undefined;
  }
  const os: Verdict = correlated || plan.execution !== 'ran'
    ? targetVerdict(plan, exit, exitMatches) : 'UNKNOWN';
  const observedOperation = operation.rows[0]?.payload.status;
  const operationStatus = correlated && operation.rows.length === 1 &&
    ['OBSERVED', 'INTERRUPTED'].includes(operation.coverage) &&
    (observedOperation === 'PASS' || observedOperation === 'FAIL' ||
      observedOperation === 'INTERRUPTED' || observedOperation === 'TIMEOUT') ? observedOperation : 'UNKNOWN';
  const completeness: Verdict = plan.execution === 'blocked' ? 'BLOCKED' :
    plan.execution === 'not-tested' ? 'NOT_TESTED' : !correlated ? 'UNKNOWN' :
    disconnect.coverage === 'OBSERVED' ? 'PASS' : disconnect.coverage === 'UNSUPPORTED' ? 'UNKNOWN' : 'FAIL';
  return {os, notification: correlated ? disconnect.coverage : 'UNKNOWN',
    observationCompleteness: completeness,
    operation: operationStatus,
    firstActualTarget: 'UNKNOWN', cause: 'UNKNOWN'} as const;
}

export function stopGeneration(data: Replay, source: string, target: string) {
  if (data.storage === 'PATH_ERROR') return 'UNKNOWN';
  const scope = data.rows.filter(row => row.source === source && row.target === target && row.phase === 'test');
  const stop = scope.find(row => row.type === 'stop.accepted');
  if (!stop) return 'UNKNOWN';
  const interval = scope.filter(row => row.sourceClock === stop.sourceClock && row.sourceSeq > stop.sourceSeq);
  const authorized = interval.find(row => ['manual.accepted', 'resume.accepted'].includes(row.type));
  const held = interval.find(row => row.type === 'stop.window-complete');
  const boundary = Math.min(authorized?.sourceSeq ?? Infinity, held?.sourceSeq ?? Infinity);
  const changes = interval.filter(row => row.sourceSeq < boundary && row.type === 'generation.changed');
  const validGeneration = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const validChanges = changes.filter(row => validGeneration(row.payload.previous) && validGeneration(row.payload.current));
  if (validChanges.some(row => row.payload.previous !== row.payload.current)) return 'FAIL';
  if (validChanges.length !== changes.length) return 'UNKNOWN';
  return held && held.sourceSeq < (authorized?.sourceSeq ?? Infinity) && data.storage === 'OBSERVED'
    ? 'PASS' : 'UNKNOWN';
}

export function visibilityBoundary(row: Event) {
  const {mode, before, after, held, resumed, accepted} = row.payload;
  if (row.type !== 'visibility.boundary' || (mode !== 'synthetic' && mode !== 'native') ||
    accepted !== true || typeof before !== 'number' || typeof after !== 'number' ||
    typeof held !== 'number' || typeof resumed !== 'number' ||
    ![before, after, held, resumed].every(value => Number.isFinite(value) && value >= 0)) return 'UNKNOWN';
  return before === after && after === held && resumed > held ? 'PASS' : 'FAIL';
}

export function operationDeadline(startNs: bigint, trialDeadlineNs: bigint, ownTimeoutMs: number) {
  const remaining = trialDeadlineNs - startNs;
  if (!Number.isSafeInteger(ownTimeoutMs) || ownTimeoutMs < 1) throw new Error('Invalid operation timeout');
  const availableMs = Math.max(0, Number(remaining) / 1_000_000);
  return {availableMs, effectiveMs: availableMs < 1 ? null : Math.min(Math.floor(availableMs), ownTimeoutMs),
    limit: remaining <= BigInt(ownTimeoutMs) * 1_000_000n ? 'trial' : 'operation'};
}
