(() => {
  const {fault, mode, period, operations} = window.syntheticConfig;
  const detailed = mode === 'full';
  const observed = mode !== 'off';
  const button = (id) => document.getElementById(id);
  const output = button('status');
  let running = false;
  let generation = 0;
  let timer = null;
  let nextTimer = 0;
  let operation = operations.initial;
  let stopAccepted = false;
  let sequence = 0;
  let missed = 0;
  let pending = [];
  const captures = Object.create(null);

  const internal = () => ({running, generation, timer: timer?.id ?? null});
  const dom = () => ({
    running: output.dataset.running === 'true',
    generation: Number(output.dataset.generation),
    stepDisabled: button('step').disabled,
    control: output.textContent,
  });

  function emit(event_name, data = {}, operation_id = operation) {
    if (!observed) return;
    const sequence_number = ++sequence;
    if (fault === 'drop-receipt' && event_name === 'received' && operation_id === operations.stop) {
      return;
    }
    const sent = window.recordSynthetic({
      event_name, data: detailed ? {...data, view: {
        visibility: document.visibilityState,
        readyState: document.readyState,
        dom: dom(),
      }} : data, operation_id, sequence_number,
      monotonic_timestamp: performance.now(),
    });
    pending.push(sent.catch(() => { missed++; }));
  }

  if (observed) {
    document.addEventListener('click', (event) => {
      const target = event.target.id;
      if (!target) return;
      const count = (captures[operation] ?? 0) + 1;
      captures[operation] = count;
      emit('input-route', {target, trusted: event.isTrusted, count});
    }, true);
  }

  function render(projected = running) {
    const text = projected ? 'Running' : 'Stopped';
    output.value = text;
    output.dataset.running = String(projected);
    output.dataset.generation = String(generation);
    button('step').disabled = projected;
    if (observed) emit('render', {observed: dom()});
  }

  function transition(value) {
    const before = observed ? internal() : null;
    running = value;
    if (observed) emit('state', {state_before: before, state_after: internal()});
  }

  function advance(by, cause, timerId = null) {
    const before = observed ? internal() : null;
    generation += by;
    if (observed) emit('advance', {
      cause, timer_id: timerId, state_before: before, state_after: internal(), generation,
    });
    render();
  }

  function schedule(faulty = false) {
    const id = ++nextTimer;
    const owner = operation;
    timer = {id, handle: setTimeout(() => {
      timer = null;
      if (observed) emit('timer-fire', {timer_id: id, owner});
      if (!running && !faulty) {
        if (observed) emit('timer-guard', {timer_id: id, owner, blocked: true});
        return;
      }
      const prior = generation;
      advance(1, 'automatic', id);
      if (fault === 'advance-restore' && !running) {
        generation = prior;
        if (observed) emit('restore-generation', {generation, timer_id: id});
        render();
      }
      if (running) schedule();
    }, period)};
    if (observed) emit('timer-reserve', {timer_id: id, faulty});
  }

  function clear() {
    if (!timer) return;
    const {handle, id} = timer;
    clearTimeout(handle);
    timer = null;
    if (observed) emit('timer-clear', {timer_id: id, state_after: internal()});
  }

  function stop() {
    if (!running && stopAccepted) return;
    if (fault === 'state' || fault === 'dom-only' || fault === 'freeze') {
      if (observed) emit('state', {state_before: internal(), state_after: internal()});
      if (fault === 'freeze') clear();
      render(fault === 'dom-only' ? false : running);
      return;
    }
    transition(false);
    stopAccepted = true;
    if (fault !== 'leak') clear();
    render(fault === 'dom' ? true : running);
    if (fault === 'auto' || fault === 'advance-restore') schedule(true);
  }

  const handlers = {
    start() {
      if (running) return;
      transition(true);
      stopAccepted = false;
      clear();
      render();
      schedule();
    },
    stop,
    step() {
      if (!running) advance(fault === 'step-many' ? 2 : 1, 'manual');
    },
    reset() {
      clear();
      generation = 0;
      transition(false);
      stopAccepted = false;
      render();
    },
  };
  for (const [target, handler] of Object.entries(handlers)) {
    button(target).addEventListener('click', (event) => {
      if (observed) {
        emit('received', {target: event.target.id, currentTarget: event.currentTarget.id,
          trusted: event.isTrusted});
        emit('handler-start', {target, state_before: internal()});
      }
      handler();
      if (observed) emit('handler-end', {target, state_after: internal()});
    });
  }

  async function checkpoint(label) {
    const snapshot = {label, operation, clock: performance.now(), internal: internal(), dom: dom()};
    if (observed) emit('checkpoint', {
      label, internal: snapshot.internal, dom: snapshot.dom, captures: captures[operation] ?? 0,
      ...(detailed ? {documentVisibility: document.visibilityState, output: output.outerHTML} : {}),
    });
    const browserSequence = sequence;
    const batch = pending;
    pending = [];
    await Promise.all(batch);
    return {...snapshot, browserSequence, transportErrors: missed};
  }

  window.synthetic = {
    arm(id) {
      operation = id;
    },
    checkpoint,
    sameGenerationRender: render,
  };
  button('shield').hidden = fault !== 'delivery';
  // The shield only intercepts the intended Stop coordinate.
  if (fault === 'delivery') {
    const {offsetLeft, offsetWidth, offsetTop, offsetHeight} = button('stop');
    Object.assign(button('shield').style, {inset: 'auto', left: offsetLeft + 'px',
      top: offsetTop + 'px', width: offsetWidth + 'px', height: offsetHeight + 'px'});
  }
  render();
})();
