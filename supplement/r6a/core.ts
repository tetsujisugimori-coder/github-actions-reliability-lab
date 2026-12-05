import {createHash} from 'node:crypto';
import {closeSync, fdatasyncSync, openSync, writeSync} from 'node:fs';

export type Verdict = 'PASS' | 'FAIL' | 'UNKNOWN' | 'NOT_TESTED' | 'BLOCKED';
export type Coverage = 'OBSERVED' | 'MISSING' | 'PATH_ERROR' | 'UNSUPPORTED' |
  'DEADLINE' | 'INTERRUPTED' | 'NOT_APPLICABLE' | 'NOT_TESTED';
export type Profile = 'off' | 'minimal' | 'full' | 'targeted-trace';
export type Phase = 'setup' | 'test' | 'cleanup' | 'recovery';
type Json = null | boolean | number | string | Json[] | {[key: string]: Json};
export type Payload = Record<string, Json>;

export interface Identity {
  experiment: string;
  executionId: string;
  testId: string;
  attempt: number;
  commit: string;
  tree: string;
  environmentFingerprint: string;
  mountId: string;
  operationId: string;
}

export interface Plan {
  identity: Identity;
  profile: Profile;
  execution: 'ran' | 'not-tested' | 'blocked';
  receiverClock: string;
  sources: Readonly<Record<string, {clock: string; targets: readonly string[]}>>;
}

export interface Event {
  version: 'r6a-1';
  identity: Identity;
  source: string;
  target: string;
  type: string;
  phase: Phase;
  sourceClock: string;
  sourceNs: string;
  sourceSeq: number;
  receiverClock: string;
  receivedNs: string;
  receivedSeq: number;
  payload: Payload;
}

export interface Receipt {
  bytes: number;
  rows: number;
  sha256: string;
}

const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const ns = (value: unknown): value is string =>
  typeof value === 'string' && /^(0|[1-9][0-9]{0,29})$/.test(value);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const exactIdentity = (value: unknown, identity: Identity) =>
  record(value) && Object.keys(value).length === Object.keys(identity).length &&
  Object.entries(identity).every(([key, expected]) => Object.hasOwn(value, key) && value[key] === expected);

export function openJournal(path: string, byteLimit = 1024 * 1024) {
  if (!Number.isSafeInteger(byteLimit) || byteLimit < 1) throw new Error('Invalid journal limit');
  const file = openSync(path, 'wx', 0o600);
  const hash = createHash('sha256');
  let bytes = 0;
  let rows = 0;
  let closed = false;
  let failed = false;
  return {
    append(event: Event) {
      if (closed || failed) throw new Error('Journal is unavailable');
      try {
        const line = Buffer.from(JSON.stringify(event) + '\n');
        if (bytes + line.length > byteLimit) throw new Error('Journal byte limit exceeded');
        let offset = 0;
        while (offset < line.length) {
          const written = writeSync(file, line, offset, line.length - offset);
          if (written <= 0) throw new Error('Journal write made no progress');
          offset += written;
        }
        bytes += line.length;
        rows += 1;
        hash.update(line);
      } catch (error) {
        failed = true;
        throw error;
      }
    },
    checkpoint(): Receipt {
      if (closed || failed) throw new Error('Journal is unavailable');
      try {
        fdatasyncSync(file);
      } catch (error) {
        failed = true;
        throw error;
      }
      return {bytes, rows, sha256: hash.copy().digest('hex')};
    },
    close(): Receipt | null {
      if (closed) throw new Error('Journal already closed');
      closed = true;
      try {
        fdatasyncSync(file);
      } finally {
        closeSync(file);
      }
      return failed ? null : {bytes, rows, sha256: hash.digest('hex')};
    },
  };
}

export function recorder(plan: Plan, append: (row: Event) => void,
  now = () => process.hrtime.bigint().toString()) {
  let receivedSeq = 0;
  const sequences = new Map<string, number>();
  return (source: string, target: string, type: string, payload: Payload = {},
    phase: Phase = 'test', sourceNs?: string) => {
    const registered = Object.hasOwn(plan.sources, source) ? plan.sources[source] : undefined;
    if (!registered?.targets.includes(target)) throw new Error('Invalid source or target');
    const receivedNs = now();
    if (sourceNs === undefined && registered.clock !== plan.receiverClock) {
      throw new Error('Source clock sample required');
    }
    const sourceSeq = (sequences.get(source) ?? 0) + 1;
    sequences.set(source, sourceSeq);
    append({version: 'r6a-1', identity: plan.identity, source, target, type, phase,
      sourceClock: registered.clock, sourceNs: sourceNs ?? receivedNs, sourceSeq,
      receiverClock: plan.receiverClock, receivedNs, receivedSeq: ++receivedSeq, payload});
  };
}

export function replay(plan: Plan, bytes: Buffer, receipt: Receipt | null) {
  const rows: Event[] = [];
  const errors: string[] = [];
  const bySource = new Map<string, Event>();
  const lines = bytes.toString('utf8').split('\n');
  if (lines.pop() !== '') errors.push('unfinished line');
  let prior: Event | undefined;
  for (const [index, line] of lines.entries()) {
    let row: Event;
    try { row = JSON.parse(line); } catch { errors.push('invalid JSON'); continue; }
    const registered = row && typeof row.source === 'string' && Object.hasOwn(plan.sources, row.source)
      ? plan.sources[row.source] : undefined;
    if (!row || row.version !== 'r6a-1' || !exactIdentity(row.identity, plan.identity) ||
      !registered || !registered.targets.includes(row.target) || row.sourceClock !== registered.clock ||
      row.receiverClock !== plan.receiverClock || !ns(row.sourceNs) || !ns(row.receivedNs) ||
      !Number.isSafeInteger(row.sourceSeq) || row.sourceSeq < 1 || row.receivedSeq !== index + 1 ||
      !['setup', 'test', 'cleanup', 'recovery'].includes(row.phase) || !record(row.payload) ||
      typeof row.type !== 'string' || !row.type) {
      errors.push('foreign or malformed event');
      continue;
    }
    const priorSource = bySource.get(row.source);
    if ((prior && BigInt(row.receivedNs) < BigInt(prior.receivedNs)) ||
      (priorSource && (row.sourceSeq <= priorSource.sourceSeq ||
        BigInt(row.sourceNs) < BigInt(priorSource.sourceNs)))) {
      errors.push('nonmonotonic source or receiver');
      continue;
    }
    if (row.sourceSeq !== (priorSource?.sourceSeq ?? 0) + 1) errors.push('source sequence gap');
    prior = row;
    bySource.set(row.source, row);
    rows.push(row);
  }
  return {plan: structuredClone(plan), rows, errors, storage: errors.length ? 'PATH_ERROR' as const :
    receipt === null ? 'INTERRUPTED' as const :
    receipt.bytes === bytes.length && receipt.rows === lines.length &&
    receipt.sha256 === digest(bytes) ? 'OBSERVED' as const : 'PATH_ERROR' as const};
}

export function samePlan(a: Plan, b: Plan) {
  return exactIdentity(a.identity, b.identity) && a.profile === b.profile &&
    a.execution === b.execution && a.receiverClock === b.receiverClock &&
    Object.keys(a.sources).length === Object.keys(b.sources).length &&
    Object.entries(a.sources).every(([key, aSource]) => {
      const bSource = Object.hasOwn(b.sources, key) ? b.sources[key] : undefined;
      return bSource?.clock === aSource.clock && bSource.targets.length === aSource.targets.length &&
        aSource.targets.every(target => bSource.targets.includes(target));
    });
}

export interface Requirement {
  source: string;
  target: string;
  type: string;
  phase?: Phase;
  cardinality?: 'one' | 'many';
  enabled?: boolean;
  applicable?: boolean;
  deadlineNs?: string;
  afterReceiveSeq?: number;
}

export function observe(data: ReturnType<typeof replay>, plan: Plan, query: Requirement) {
  if (!samePlan(data.plan, plan)) return {rows: [] as Event[], coverage: 'PATH_ERROR' as const};
  const phase = query.phase ?? 'test';
  const matching = data.rows.filter(row => row.source === query.source && row.target === query.target &&
    row.type === query.type && row.phase === phase &&
    row.receivedSeq > (query.afterReceiveSeq ?? 0));
  const base = {rows: matching};
  let coverage: Coverage;
  if (plan.execution !== 'ran') coverage = 'NOT_TESTED';
  else if (query.applicable === false) coverage = 'NOT_APPLICABLE';
  else if (query.enabled === false || !Object.hasOwn(plan.sources, query.source) ||
    !plan.sources[query.source]?.targets.includes(query.target)) coverage = 'UNSUPPORTED';
  else if (data.storage === 'PATH_ERROR' || (query.cardinality !== 'many' && matching.length > 1)) {
    coverage = 'PATH_ERROR';
  } else if (data.storage === 'INTERRUPTED') coverage = 'INTERRUPTED';
  else if (!matching.length && query.deadlineNs && data.rows.some(row =>
    row.receiverClock === plan.receiverClock && BigInt(row.receivedNs) >= BigInt(query.deadlineNs!))) {
    coverage = 'DEADLINE';
  } else if (!matching.length) coverage = 'MISSING';
  else if (query.deadlineNs && matching.every(row => BigInt(row.receivedNs) > BigInt(query.deadlineNs!))) {
    coverage = 'DEADLINE';
  } else coverage = 'OBSERVED';
  return {...base, coverage};
}

export function targetVerdict(plan: Plan, result: ReturnType<typeof observe>,
  expected: (row: Event) => boolean | undefined): Verdict {
  if (plan.execution === 'blocked') return 'BLOCKED';
  if (plan.execution === 'not-tested') return 'NOT_TESTED';
  if (result.rows.length !== 1) return 'UNKNOWN';
  const row = result.rows[0];
  if (!row) return 'UNKNOWN';
  const matches = expected(row);
  // A complete, well-formed prefix can retain a witnessed failure after interruption.
  if (matches === false && ['OBSERVED', 'INTERRUPTED'].includes(result.coverage)) return 'FAIL';
  if (matches === true && result.coverage === 'OBSERVED') return 'PASS';
  return 'UNKNOWN';
}
