import {operationIds as ids, stopWindowMs} from './cases.mjs';

const scopeKeys = [
  'schema_version', 'experiment_id', 'execution_id', 'test_id', 'run_id', 'run_attempt',
  'job_id', 'actions_identity_status', 'project', 'commit_sha', 'tree_sha',
  'environment_fingerprint', 'mount_id',
];
const streams = {
  host: new Set(['request', 'driver-return', 'receipt', 'closed', 'error', 'complete']),
  browser: new Set(['input-route', 'render', 'state', 'advance', 'restore-generation',
    'timer-reserve', 'timer-clear', 'timer-fire', 'timer-guard', 'received', 'handler-start',
    'handler-end', 'checkpoint']),
};
const stages = ['request', 'delivery', 'handler', 'state', 'timer', 'dom', 'auto',
  'maintenance', 'step', 'restart', 'reset', 'evidence'];

function internalIs(value) {
  return typeof value?.running === 'boolean' &&
    Number.isSafeInteger(value.generation) && value.generation >= 0 &&
    (value.timer === null || (Number.isSafeInteger(value.timer) && value.timer > 0));
}

function domIs(value) {
  return typeof value?.running === 'boolean' && Number.isSafeInteger(value.generation) &&
    value.generation >= 0 && typeof value.stepDisabled === 'boolean' &&
    typeof value.control === 'string';
}

const sameInternal = (a, b) => internalIs(a) && internalIs(b) &&
  a.running === b.running && a.generation === b.generation && a.timer === b.timer;
const sameDom = (a, b) => domIs(a) && domIs(b) &&
  a.running === b.running && a.generation === b.generation &&
  a.stepDisabled === b.stepDisabled && a.control === b.control;
const rendered = (d, running, generation) => domIs(d) &&
  d.running === running && d.generation === generation &&
  d.stepDisabled === running && d.control === (running ? 'Running' : 'Stopped');

function rowDataIs(row) {
  const d = row.data;
  if (d === null || typeof d !== 'object' || Array.isArray(d)) return false;
  const timerId = Number.isSafeInteger(d.timer_id) && d.timer_id > 0;
  switch (row.event_name) {
    case 'checkpoint':
      return typeof d.label === 'string' && internalIs(d.internal) && domIs(d.dom) &&
        Number.isSafeInteger(d.captures) && d.captures >= 0;
    case 'receipt':
      return typeof d.label === 'string' && internalIs(d.internal) && domIs(d.dom) &&
        Number.isSafeInteger(d.browserSequence) && d.browserSequence >= 0 &&
        Number.isSafeInteger(d.transportErrors) && d.transportErrors >= 0;
    case 'input-route':
      return typeof d.target === 'string' && typeof d.trusted === 'boolean' &&
        Number.isSafeInteger(d.count) && d.count > 0;
    case 'received':
      return typeof d.target === 'string' && typeof d.currentTarget === 'string' &&
        typeof d.trusted === 'boolean';
    case 'handler-start':
      return typeof d.target === 'string' && internalIs(d.state_before);
    case 'handler-end':
      return typeof d.target === 'string' && internalIs(d.state_after);
    case 'render':
      return domIs(d.observed);
    case 'state':
      return internalIs(d.state_before) && internalIs(d.state_after);
    case 'advance':
      return (d.cause === 'automatic' ? timerId : d.cause === 'manual' && d.timer_id === null) &&
        internalIs(d.state_before) && internalIs(d.state_after) &&
        d.generation === d.state_after.generation;
    case 'timer-clear':
      return timerId && internalIs(d.state_after) && d.state_after.timer === null;
    case 'timer-fire':
      return timerId && Object.values(ids).includes(d.owner);
    case 'timer-guard':
      return timerId && Object.values(ids).includes(d.owner) && typeof d.blocked === 'boolean';
    case 'timer-reserve':
      return timerId;
    case 'restore-generation':
      return timerId && Number.isSafeInteger(d.generation) && d.generation >= 0;
    case 'request':
      return ['start', 'stop', 'step', 'reset'].includes(d.control) &&
        Number.isSafeInteger(d.clickIndex) && d.clickIndex > 0;
    default:
      return true;
  }
}

function scan(rows, scope, parseErrors) {
  const valid = {host: [], browser: []};
  const missing = [...parseErrors];
  const invalid = [];
  const markers = {host: {seq: 0, time: 0}, browser: {seq: 0, time: 0}};
  for (const row of rows) {
    const channel = row?.event_source;
    if (!Object.hasOwn(streams, channel) || !scopeKeys.every((k) =>
      Object.hasOwn(row, k) && row[k] === scope[k]) ||
      !Object.values(ids).includes(row.operation_id) ||
      row.clock_origin !== (channel === 'host' ? 'node-performance' : 'page-performance') ||
      !streams[channel].has(row.event_name) || row.evidence_status !== 'recorded' ||
      !rowDataIs(row)) {
      invalid.push('Envelope, scope or event payload invalid');
      continue;
    }
    const {sequence_number: seq, monotonic_timestamp: time} = row;
    const previous = markers[channel];
    if (!Number.isSafeInteger(seq) || seq <= previous.seq ||
      !Number.isFinite(time) || time < previous.time) {
      invalid.push(channel + ' sequence duplicate/reversal or non-monotonic timestamp');
      continue;
    }
    if (seq !== previous.seq + 1) missing.push(channel + ' sequence gap');
    markers[channel] = {seq, time};
    valid[channel].push(row);
  }
  return {...valid, missing, invalid};
}

const action = (rows, op, name, predicate = () => true) =>
  rows.filter((r) => r.operation_id === op && r.event_name === name && predicate(r.data));
const earlier = (a, b) => a?.event_source === b?.event_source && !!b &&
  a.sequence_number < b.sequence_number;

export function judge(rows, scope, plan, parseErrors = []) {
  const {host, browser, missing, invalid} = scan(rows, scope, parseErrors);
  const issues = Object.fromEntries(stages.map((name) => [name, []]));
  const check = (name, status, reason) => issues[name].push({status, reason});
  const require = (name, condition, reason) =>
    issues[name].push({status: condition ? 'PASS' : 'UNKNOWN', reason, positive: true});
  const violation = (name, condition, reason) =>
    check(name, condition ? 'FAIL' : 'PASS', reason);
  const h = (op, event, test) => action(host, op, event, test);
  const b = (op, event, test) => action(browser, op, event, test);
  const baseline = b(ids.stop, 'checkpoint', (d) => d.label === 'before-stop')[0];
  const immediate = b(ids.stop, 'checkpoint', (d) => d.label === 'after-stop')[0];
  const restart = b(ids.restart, 'state', (d) =>
    d.state_before.running === false && d.state_after.running === true)[0];
  const window = b(ids.stop, 'checkpoint', (d) => d.label === 'window-end')[0];
  const finish = host.filter((r) => r.event_name === 'complete');
  if (finish.length > 1) invalid.push('Multiple run completions');
  if (!finish.length) missing.push('Run completion missing');
  if (host.some((r) => ['closed', 'error'].includes(r.event_name))) {
    missing.push('An observation channel closed or errored before completion');
  }

  const allowed = {
    [ids.initial]: ['mounted'], [ids.start]: ['after-start', 'active'],
    [ids.stop]: ['before-stop', 'after-stop', 'window-end'],
    [ids.step]: plan.step ? ['after-step'] : [],
    [ids.restart]: plan.restart ? ['after-restart'] : [],
    [ids.reset]: plan.reset ? ['after-reset'] : [],
  };
  const receiptsInOrder = [];
  const pointsInOrder = [];
  for (const [op, labels] of Object.entries(allowed)) {
    for (const label of labels) {
      const receipts = h(op, 'receipt', (d) => d.label === label);
      const points = b(op, 'checkpoint', (d) => d.label === label);
      if (!receipts.length || !points.length) missing.push('Missing checkpoint or receipt ' + label);
      if (receipts.length > 1 || points.length > 1) invalid.push('Duplicate checkpoint or receipt ' + label);
      const [receipt] = receipts;
      const [point] = points;
      if (receipt) receiptsInOrder.push(receipt);
      if (point) pointsInOrder.push(point);
      if (receipt?.data.transportErrors) missing.push('Browser reported evidence transport errors');
      if (point && receipt && (point.sequence_number !== receipt.data.browserSequence ||
        !sameInternal(point.data.internal, receipt.data.internal) ||
        !sameDom(point.data.dom, receipt.data.dom))) {
        invalid.push('Checkpoint does not match its host receipt ' + label);
      }
    }
  }
  for (const ordered of [receiptsInOrder, pointsInOrder]) {
    if (ordered.some((r, i) => i > 0 && !earlier(ordered[i - 1], r))) {
      invalid.push('Semantic checkpoint order differs from test plan');
    }
  }
  for (const r of [...host, ...browser].filter((r) => ['receipt', 'checkpoint'].includes(r.event_name))) {
    if (!allowed[r.operation_id].includes(r.data.label)) invalid.push('Unexpected checkpoint identity');
  }
  if (finish.length === 1 && (finish[0] !== host.at(-1) ||
    receiptsInOrder.some((receipt) => !earlier(receipt, finish[0])))) {
    invalid.push('Completion came before the last host record');
  }
  const requests = host.filter((r) => r.event_name === 'request');
  const expectedRequests = [[ids.start, 'start', 1],
    ...Array.from({length: plan.stopClicks}, (_, i) => [ids.stop, 'stop', i + 1])];
  if (plan.restart) expectedRequests.push([ids.restart, 'start', 1]);
  if (plan.step) expectedRequests.push([ids.step, 'step', 1]);
  if (plan.reset) expectedRequests.push([ids.reset, 'reset', 1]);
  for (const [i, row] of requests.entries()) {
    const expected = expectedRequests[i];
    if (!expected || expected[0] !== row.operation_id || expected[1] !== row.data.control ||
      expected[2] !== row.data.clickIndex) invalid.push('Operation order differs from test plan');
  }
  if (finish.length && requests.length !== expectedRequests.length) missing.push('Operation requests missing');
  const limitsByControl = {
    [ids.start]: ['mounted', 'after-start'], [ids.stop]: ['before-stop', 'after-stop'],
    [ids.restart]: ['window-end', 'after-restart'], [ids.step]: ['window-end', 'after-step'],
    [ids.reset]: ['after-step', 'after-reset'],
  };
  let priorReturn;
  for (const request of requests) {
    const [lower, upper] = limitsByControl[request.operation_id] ?? [];
    const low = receiptsInOrder.find((r) => r.data.label === lower);
    const high = receiptsInOrder.find((r) => r.data.label === upper);
    const matching = h(request.operation_id, 'driver-return', (d) =>
      d.control === request.data.control && d.clickIndex === request.data.clickIndex);
    const [returned] = matching;
    if (matching.length !== 1) missing.push('Driver-return evidence incomplete');
    if ((priorReturn && !earlier(priorReturn, request)) ||
      (low && !earlier(low, request)) ||
      (returned && (!earlier(request, returned) || (high && !earlier(returned, high)))) ||
      (high && !earlier(request, high)) || matching.length > 1) {
      invalid.push('Host request, acknowledgment and checkpoints disagree on operation order');
    }
    priorReturn = returned;
  }
  const mounted = b(ids.initial, 'checkpoint', (d) => d.label === 'mounted')[0];
  const active = b(ids.start, 'checkpoint', (d) => d.label === 'active')[0];
  const initialStart = b(ids.start, 'received', (d) =>
    d.target === 'start' && d.currentTarget === 'start' && d.trusted)[0];
  const started = b(ids.start, 'state', (d) => !d.state_before.running && d.state_after.running)[0];
  require('evidence', earlier(mounted, initialStart) && earlier(initialStart, started) &&
    earlier(started, active) && active.data.internal.running &&
    active.data.internal.generation > mounted.data.internal.generation &&
    rendered(active.data.dom, true, active.data.internal.generation),
  'The fixture started and made automatic progress before the Stop request');
  const deliveries = b(ids.stop, 'received', (d) => d.target === 'stop' &&
    d.currentTarget === 'stop' && d.trusted);
  const routes = b(ids.stop, 'input-route', (d) => d.trusted);
  const handlers = b(ids.stop, 'handler-start', (d) => d.target === 'stop');
  const exits = b(ids.stop, 'handler-end', (d) => d.target === 'stop');
  const states = b(ids.stop, 'state');
  const accepted = states.find((r) => r.data.state_before.running && !r.data.state_after.running);
  const controlRequests = h(ids.stop, 'request', (d) => d.control === 'stop');
  require('request', controlRequests.length === plan.stopClicks, 'Expected host Stop requests');
  violation('request', controlRequests.length > plan.stopClicks, 'Unexpected extra Stop request');

  const capturesComplete = immediate && immediate.data.captures === routes.length &&
    routes.every((r, i) => r.data.count === i + 1 && earlier(baseline, r) && earlier(r, immediate));
  const blockedDelivery = capturesComplete && routes.length === plan.stopClicks &&
    routes.every((r) => r.data.target !== 'stop') && deliveries.length === 0;
  violation('delivery', blockedDelivery || deliveries.length > plan.stopClicks,
    'Independent capture establishes misdelivery or surplus Stop receptions');
  require('delivery', capturesComplete && deliveries.length === plan.stopClicks &&
    routes.length === plan.stopClicks && deliveries.every((r, i) =>
      routes[i].data.target === 'stop' && earlier(routes[i], r) && earlier(r, handlers[i])),
  'Trusted click reception matches the independent capture witness');
  if (deliveries.length === plan.stopClicks && handlers.length === plan.stopClicks &&
    deliveries.some((r, i) => !earlier(r, handlers[i]))) {
    invalid.push('Stop handler starts before matching reception');
  }
  if (blockedDelivery) {
    check('handler', 'NOT_TESTED', 'No Stop event reached its handler');
    check('state', 'NOT_TESTED', 'No Stop event reached its handler');
  } else {
    if (deliveries.length && handlers.length < deliveries.length && !missing.length) {
      check('handler', 'FAIL', 'Delivered click did not start its handler');
    }
    require('handler', handlers.length === plan.stopClicks && exits.length === plan.stopClicks &&
      handlers.every((r, i) => earlier(r, exits[i]) && earlier(exits[i], immediate)),
    'Stop handlers started and completed');
    violation('state', states.some((r) => r.data.state_after.running) ||
      (exits.length > 0 && exits.some((r) => r.data.state_after.running)),
    'A completed Stop left the internal running flag set');
    require('state', !!accepted && accepted.data.state_before.generation ===
      accepted.data.state_after.generation && earlier(handlers[0], accepted) &&
      earlier(accepted, exits[0]) && immediate?.data.internal.running === false &&
      baseline?.data.internal.running === true,
    'Internal transition recorded within the first Stop handler');
  }

  if (accepted) {
    const value = accepted.data.state_after.generation;
    const id = accepted.data.state_before.timer;
    const clearEvents = b(ids.stop, 'timer-clear', (d) => d.timer_id === id)
      .filter((r) => earlier(accepted, r) && earlier(r, exits[0]));
    const reserved = browser.filter((r) => r.event_name === 'timer-reserve' &&
      r.data.timer_id === id && earlier(r, accepted));
    const restartRequest = h(ids.restart, 'request', (d) => d.control === 'start')[0];
    const restartClick = b(ids.restart, 'received', (d) =>
      d.target === 'start' && d.currentTarget === 'start' && d.trusted)[0];
    const restartHandler = b(ids.restart, 'handler-start', (d) => d.target === 'start')[0];
    const restartExit = b(ids.restart, 'handler-end', (d) => d.target === 'start')[0];
    const explicitRestart = !!restartRequest && earlier(immediate, restartClick) &&
      earlier(restartClick, restartHandler) && earlier(restartHandler, restart) && earlier(restart, restartExit);
    const stepBoundary = b(ids.step, 'received', (d) =>
      d.target === 'step' && d.currentTarget === 'step' && d.trusted)[0];
    const timeBound = plan.restart ? (explicitRestart ? restart : undefined) :
      earlier(window, stepBoundary) ? stepBoundary : window;
    const during = (r) => earlier(accepted, r) && (!timeBound || earlier(r, timeBound));
    const timerEvents = browser.filter(during);
    violation('timer', (immediate?.data.internal.timer != null) ||
      timerEvents.some((r) => r.event_name === 'timer-reserve' || r.event_name === 'timer-fire'),
    'A timer remained, was scheduled, or fired while stopped');
    require('timer', id !== null && reserved.length === 1 && clearEvents.length === 1 &&
      immediate?.data.internal.timer === null,
    'Original pending reservation was cleared and the internal handle is null');

    const renderEvents = b(ids.stop, 'render').filter((r) =>
      earlier(accepted, r) && earlier(r, exits[0]));
    violation('dom', renderEvents.some((r) => !rendered(r.data.observed, false, value)) ||
      (immediate && !rendered(immediate.data.dom, false, immediate.data.internal.generation)),
    'DOM projection disagreed during or immediately after Stop');
    const laterRenders = b(ids.stop, 'render').filter((r) =>
      earlier(immediate, r) && earlier(r, window));
    if (plan.redraw) require('dom', laterRenders.some((r) => rendered(r.data.observed, false, value)),
      'A same-generation repaint was actually observed');
    require('dom', renderEvents.length > 0 && !!immediate &&
      rendered(immediate.data.dom, false, immediate.data.internal.generation), 'Immediate DOM shows stopped generation');

    let internalGeneration = value;
    for (const record of timerEvents) {
      const {event_name, data} = record;
      if (event_name === 'advance' || event_name === 'state') internalGeneration = data.state_after.generation;
      if (event_name === 'restore-generation') internalGeneration = data.generation;
      if (event_name === 'render') {
        violation('dom', !rendered(data.observed, false, internalGeneration),
          'An intermediate render disagreed with the independently observed internal state');
      }
    }
    const advanced = timerEvents.some((r) => r.event_name === 'advance' && r.data.cause === 'automatic');
    const intervalMutation = timerEvents.some(({event_name, data}) =>
      event_name === 'advance' ||
      (event_name === 'state' && (data.state_after.running || data.state_after.generation !== value)) ||
      (event_name === 'restore-generation' && data.generation !== value));
    const restartTiming = restart && restart.monotonic_timestamp - accepted.monotonic_timestamp;
    const endMatches = window && window.data.internal.running === false &&
      window.data.internal.generation === value;
    violation('dom', endMatches && !rendered(window.data.dom, false, value),
    'DOM did not preserve the stopped projection at the observation boundary');
    const fullWindow = window && earlier(accepted, window) &&
      window.monotonic_timestamp - accepted.monotonic_timestamp >= stopWindowMs;
    const provenWindow = plan.restart ? explicitRestart &&
      (restartTiming >= stopWindowMs ? fullWindow && endMatches : true) &&
      restart.data.state_before.generation === value : fullWindow && endMatches;
    const observedBoundary = plan.restart && restartTiming < stopWindowMs ?
      b(ids.restart, 'checkpoint', (d) => d.label === 'after-restart')[0] : window;
    const completePrefix = observedBoundary && browser.filter((r) => earlier(r, observedBoundary))
      .length === observedBoundary.sequence_number - 1 &&
      receiptsInOrder.some((r) => r.data.label === observedBoundary.data.label &&
        r.data.browserSequence === observedBoundary.sequence_number && r.data.transportErrors === 0);
    violation('auto', advanced, 'Automatic advance observed within the stopped interval');
    require('auto', provenWindow && completePrefix, 'Complete stopped interval with no automatic advance');
    violation('maintenance', intervalMutation || (window && !endMatches) ||
      (restart && restart.data.state_before.generation !== value),
    'Stopped state or generation changed before the interval ended');
    require('maintenance', provenWindow && completePrefix, 'Stopped state maintained for the required interval');

    if (plan.restart) {
      const resumed = b(ids.restart, 'advance', (d) => d.cause === 'automatic')
        .some((r) => earlier(restart, r) && r.data.state_after.generation > value);
      require('restart', explicitRestart && resumed, 'A separate trusted Start resumed automatic work');
    }

    if (plan.step && h(ids.step, 'request').length) {
      const stepClick = b(ids.step, 'received', (d) =>
        d.target === 'step' && d.currentTarget === 'step' && d.trusted)[0];
      const stepStart = b(ids.step, 'handler-start', (d) => d.target === 'step')[0];
      const stepEnd = b(ids.step, 'handler-end', (d) => d.target === 'step')[0];
      const stepPoint = b(ids.step, 'checkpoint', (d) => d.label === 'after-step')[0];
      const stepInterval = browser.filter((r) => earlier(stepClick, r) && (!stepPoint || earlier(r, stepPoint)));
      const moves = stepInterval.filter((r) => r.event_name === 'advance');
      const before = stepStart?.data.state_before.generation;
      const unexpectedTransition = stepInterval.some((r) =>
        r.event_name === 'state' || r.event_name === 'restore-generation');
      violation('step', unexpectedTransition || moves.length > 1 ||
        moves.some((r) => r.operation_id !== ids.step || r.data.cause !== 'manual' ||
        r.data.state_after.generation - r.data.state_before.generation !== 1 ||
        (stepStart && !sameInternal(r.data.state_before, stepStart.data.state_before)) ||
        (stepEnd && !sameInternal(r.data.state_after, stepEnd.data.state_after))) ||
        (stepEnd && stepStart && stepEnd.data.state_after.generation !== before + 1) ||
        (stepPoint && stepStart && (!rendered(stepPoint.data.dom, false, before + 1) ||
          stepPoint.data.internal.generation !== before + 1 || stepPoint.data.internal.running)),
      'Step did not preserve stopped state and advance exactly one generation');
      require('step', earlier(window, stepClick) && earlier(stepClick, stepStart) &&
        moves.length === 1 && earlier(stepStart, moves[0]) && earlier(moves[0], stepEnd) &&
        earlier(stepEnd, stepPoint) && before === window?.data.internal.generation &&
        stepStart.data.state_before.running === false,
      'Trusted manual input produced exactly one correlated update');
    } else if (plan.step) {
      check('step', 'NOT_TESTED', 'Step was never requested');
    }
  } else if (plan.step && !h(ids.step, 'request').length) {
    check('step', 'NOT_TESTED', 'Step was never requested');
  }

  if (plan.reset) {
    const resetPoint = b(ids.reset, 'checkpoint', (d) => d.label === 'after-reset')[0];
    const resetClick = b(ids.reset, 'received', (d) =>
      d.target === 'reset' && d.currentTarget === 'reset' && d.trusted)[0];
    require('reset', h(ids.reset, 'request').length === 1 && earlier(resetClick, resetPoint),
      'Trusted Reset and its observed result');
    violation('reset', resetPoint && (resetPoint.data.internal.running ||
      resetPoint.data.internal.generation !== 0 || resetPoint.data.internal.timer !== null ||
      !rendered(resetPoint.data.dom, false, 0)), 'Reset did not return to initial state');
  }

  for (const problem of missing) check('evidence', 'UNKNOWN', problem);
  for (const problem of invalid) check('evidence', 'FAIL', problem);
  require('evidence', !missing.length && !invalid.length, 'Required evidence complete');

  const applicable = Object.keys(issues).filter((name) =>
    !['step', 'restart', 'reset'].includes(name) || plan[name]);
  // A clean subcheck never substitutes for the required positive proof of its stage.
  const verdicts = Object.fromEntries(applicable.map((name) => {
    const entries = issues[name];
    const has = (status) => entries.some((item) => item.status === status);
    const positive = entries.some((entry) => entry.positive && entry.status === 'PASS');
    const status = has('FAIL') ? 'FAIL' : has('UNKNOWN') ? 'UNKNOWN' :
      has('NOT_TESTED') ? 'NOT_TESTED' : positive ? 'PASS' : 'UNKNOWN';
    return [name, {status, checks: entries}];
  }));
  const statuses = Object.values(verdicts).map((stage) => stage.status);
  return {status: statuses.includes('FAIL') ? 'FAIL' :
    statuses.every((s) => s === 'PASS') ? 'PASS' : 'UNKNOWN', stages: verdicts};
}
export function parseEvents(text) {
  const rows = [];
  const errors = [];
  const lines = text.split('\n');
  if (lines.pop() !== '') errors.push('Unterminated log tail');
  for (const [i, line] of lines.entries()) {
    try { rows.push(JSON.parse(line)); }
    catch { errors.push('Invalid JSON at line ' + (i + 1)); }
  }
  return {rows, errors};
}
