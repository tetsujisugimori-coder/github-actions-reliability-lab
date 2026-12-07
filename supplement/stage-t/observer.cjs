'use strict';

const {aliases, eventTargets, matchesTarget, own, targetContext, validateSpec} = require('./contract.cjs');

const subscriptionsByKind = {
  browser: {disconnected: 'browser.disconnected'},
  context: {close: 'context.close'},
  page: {crash: 'page.crash', close: 'page.close', pageerror: 'page.pageerror', worker: 'page.worker'},
  worker: {close: 'worker.close'},
};

function createObserver(manifest, journal, {
  clock = () => process.hrtime.bigint(), wall = () => new Date().toISOString(),
  localClockDomain = 'collector',
} = {}) {
  validateSpec(manifest);
  const spec = structuredClone(manifest);
  const sourceSeq = new Map();
  const subscriptions = new Map();
  const emitterIds = new Map();
  let received = 0;
  let finished = false;
  function ingest(sourceId, input) {
    if (finished) throw new Error('observer finished');
    if (!own(spec.sources, sourceId)) throw new TypeError('unregistered source');
    const type = own(aliases, input.event_type) ? aliases[input.event_type] : input.event_type;
    const targetId = input.target_id ?? null;
    const source = spec.sources[sourceId];
    if (!matchesTarget(spec, {event_type: type, target_id: targetId, source_id: sourceId})) {
      throw new TypeError('invalid observation target or event');
    }
    const now = clock().toString();
    const local = source.clock_domain === localClockDomain;
    if (!local && (input.source_seq === undefined || input.source_mono_ns === undefined)) {
      throw new TypeError('remote source requires its own sequence and clock');
    }
    // All remote sequence numbers remain as sent, even when late or missing.
    const seq = input.source_seq ?? (sourceSeq.get(sourceId) ?? 0) + 1;
    sourceSeq.set(sourceId, Math.max(sourceSeq.get(sourceId) ?? 0, seq));
    return journal.append({
      schema_version: 1, run_id: spec.run_id, attempt: spec.attempt, test_id: spec.test_id,
      ...targetContext(spec, targetId),
      document_id: input.document_id ?? null, mount_generation: input.mount_generation ?? null,
      source_id: sourceId, source_seq: seq, source_mono_ns: input.source_mono_ns ?? now,
      received_seq: ++received, received_mono_ns: now, utc: wall(), clock_domain: source.clock_domain,
      event_type: type, phase: input.phase ?? 'test', operation_id: input.operation_id ?? spec.operation_id,
      target_id: targetId, evidence_ref: input.evidence_ref ?? null,
      payload: input.payload ?? {}, observation_status: input.observation_status ?? 'OBSERVED',
    });
  }
  function attach(sourceId, targetId, emitter, {workers = new Map(), phase = () => 'test'} = {}) {
    if (finished || !own(spec.targets, targetId) || !own(spec.sources, sourceId) ||
        spec.sources[sourceId].clock_domain !== localClockDomain ||
        !spec.sources[sourceId].scope.includes(targetId) || subscriptions.has(targetId) || emitterIds.has(emitter)) {
      throw new TypeError('invalid or duplicate subscription');
    }
    const kind = spec.targets[targetId].kind;
    const types = subscriptionsByKind[kind];
    if (!types || typeof emitter.on !== 'function' || typeof emitter.off !== 'function') {
      throw new TypeError('invalid lifecycle emitter');
    }
    const off = [];
    function observeWorker(worker) {
      const workerId = workers.get(worker);
      if (!own(spec.targets, workerId) || spec.targets[workerId].kind !== 'worker' ||
          spec.targets[workerId].parent !== targetId) {
        ingest(sourceId, {event_type: 'coverage.gap', payload: {reason: 'UNMAPPED_WORKER'}});
        return;
      }
      const known = subscriptions.get(workerId);
      if (known) {
        if (known.emitter !== worker) {
          ingest(sourceId, {event_type: 'coverage.gap', payload: {reason: 'DUPLICATE_WORKER_ID'}});
        }
        return;
      }
      attach(sourceId, workerId, worker, {phase});
      ingest(sourceId, {event_type: 'page.worker', target_id: targetId, phase: phase(), payload: {worker_id: workerId}});
    }
    try {
      for (const [name, type] of Object.entries(types)) {
        const handler = value => {
          if (finished || !subscriptions.has(targetId)) return;
          try {
            if (type === 'page.worker') observeWorker(value);
            else ingest(sourceId, {event_type: type, target_id: targetId, phase: phase(),
              payload: type === 'page.pageerror' ? {message: String(value?.message ?? value).slice(0, 300)} : {}});
          } catch {
            ingest(sourceId, {event_type: 'coverage.gap', payload: {reason: 'SUBSCRIPTION_CALLBACK_FAILED'}});
          }
        };
        emitter.on(name, handler);
        off.push(() => emitter.off(name, handler));
      }
      subscriptions.set(targetId, {off, emitter});
      emitterIds.set(emitter, targetId);
      if (kind === 'page') for (const worker of emitter.workers?.() ?? []) observeWorker(worker);
    } catch (error) {
      subscriptions.delete(targetId);
      emitterIds.delete(emitter);
      detachAll(off);
      ingest(sourceId, {event_type: 'coverage.gap', payload: {reason: 'SUBSCRIPTION_FAILED'}});
      throw error;
    }
  }
  function coverage(sourceId, type, details = {}) {
    if (!own(eventTargets, type) || !type.startsWith('coverage.')) throw new TypeError('invalid coverage event');
    return ingest(sourceId, {...details, event_type: type,
      payload: {scope: spec.sources[sourceId]?.scope, ...details.payload}});
  }
  function detachAll(off) {
    for (const detach of off) {
      try { detach(); } catch { journal.markLoss('OBSERVATION_DETACH_FAILED'); }
    }
  }
  return {ingest, attach, coverage, finish() {
    finished = true;
    for (const {off} of subscriptions.values()) detachAll(off);
    subscriptions.clear();
    emitterIds.clear();
    return journal.finish();
  }};
}
module.exports = {createObserver};
