'use strict';

const eventTargets = {
  'work.switch.begin': 'page', 'work.switch.end': 'page',
  'evaluate.begin': 'page', 'evaluate.end': 'page', 'evaluate.error': 'page',
  'operation.result': 'runner', 'deadline.reached': 'runner',
  'cleanup.begin': 'runner', 'cleanup.end': 'runner',
  'close.request': 'closable', 'close.result': 'closable',
  'page.crash': 'page', 'page.close': 'page', 'page.pageerror': 'page',
  'page.worker': 'page', 'page.alive': 'page',
  'context.close': 'context', 'browser.disconnected': 'browser',
  'worker.close': 'worker', 'worker.delivery': 'worker',
  'external.stop.request': 'runner', 'external.stop.confirmed': 'runner',
  'process.start': 'process', 'process.exit': 'process', 'process.capture': 'process',
  'document.mount': 'page', 'document.dispose': 'page',
  'coverage.begin': null, 'coverage.end': null, 'coverage.gap': null, 'coverage.heartbeat': null,
  'evidence.status': null,
};

const aliases = {
  'switch.request': 'work.switch.begin', 'switch.complete': 'work.switch.end',
  'teardown.begin': 'cleanup.begin', 'teardown.end': 'cleanup.end',
  'cleanup.close.request': 'close.request', 'cleanup.close.result': 'close.result',
};

const parentKinds = {context: 'browser', page: 'context', worker: 'page'};
const terminations = {
  'page.crash': 'PAGE_CRASH_OBSERVED', 'page.close': 'PAGE_CLOSE_OBSERVED',
  'context.close': 'CONTEXT_CLOSE_OBSERVED', 'browser.disconnected': 'BROWSER_DISCONNECTED_OBSERVED',
  'worker.close': 'WORKER_CLOSE_OBSERVED',
};

const results = ['PASS', 'FAIL', 'TIMEOUT', 'INTERRUPTED', 'UNKNOWN', 'NOT_TESTED'];
const statuses = ['OBSERVED', 'NOT_OBSERVED', 'UNAVAILABLE', 'NOT_APPLICABLE', 'UNKNOWN'];
const id = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(value);
const ns = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,24})$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value ?? {}, key);

function validateSpec(spec) {
  if (!object(spec) || !id(spec.run_id) || !id(spec.test_id) || !id(spec.operation_id) ||
      !Number.isSafeInteger(spec.attempt) || spec.attempt < 1 ||
      !object(spec.targets) || !object(spec.sources) || !Object.keys(spec.sources).length ||
      !own(spec.targets, spec.runner_id) || spec.targets[spec.runner_id].kind !== 'runner') {
    throw new TypeError('invalid case manifest');
  }
  for (const [key, target] of Object.entries(spec.targets)) {
    if (!id(key) || !object(target) || !['runner', 'browser', 'context', 'page', 'worker', 'process'].includes(target.kind)) {
      throw new TypeError('invalid target');
    }
    if (target.kind === 'process' && target.affects != null &&
        (!own(spec.targets, target.affects) ||
         !['runner', 'browser', 'context', 'page'].includes(spec.targets[target.affects].kind))) {
      throw new TypeError('invalid process observation scope');
    }
    const parentKind = parentKinds[target.kind];
    if (parentKind ? !own(spec.targets, target.parent) || spec.targets[target.parent].kind !== parentKind
      : target.parent != null) throw new TypeError('invalid target ancestry');
  }
  for (const [key, source] of Object.entries(spec.sources)) {
    if (!id(key) || !object(source) || !id(source.clock_domain) ||
        !Array.isArray(source.scope) || !source.scope.length || new Set(source.scope).size !== source.scope.length ||
        source.scope.some(target => !own(spec.targets, target))) throw new TypeError('invalid observation source');
  }
}

function targetContext(spec, targetId) {
  const context = {runner_worker_id: spec.runner_id, browser_id: null, context_id: null, page_id: null, web_worker_id: null};
  const fields = {browser: 'browser_id', context: 'context_id', page: 'page_id', worker: 'web_worker_id'};
  for (let key = targetId; key != null; key = spec.targets[key].parent) {
    const field = fields[spec.targets[key].kind];
    if (field) context[field] = key;
  }
  return context;
}

function matchesTarget(spec, event) {
  if (!own(eventTargets, event.event_type)) return false;
  const expected = eventTargets[event.event_type];
  if (expected === null) return event.target_id === null;
  if (!own(spec.targets, event.target_id) || !spec.sources[event.source_id].scope.includes(event.target_id)) return false;
  const kind = spec.targets[event.target_id].kind;
  if (expected === 'runner') return event.target_id === spec.runner_id;
  return expected === 'closable' ? ['page', 'context', 'browser'].includes(kind) : kind === expected;
}

function before(a, b) {
  return a.clock_domain === b.clock_domain && BigInt(a.source_mono_ns) < BigInt(b.source_mono_ns);
}

function inTarget(spec, child, ancestor) {
  for (let key = child; key != null; key = spec.targets[key].parent) {
    if (key === ancestor) return true;
  }
  return false;
}

module.exports = {aliases, before, eventTargets, id, inTarget, matchesTarget, ns, object, own,
  results, statuses, targetContext, terminations, validateSpec};
