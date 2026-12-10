function generation(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function stopFinding(rows, captureComplete) {
  const boundary = rows.filter(row => row.kind === 'probe.begin');
  const holds = rows.filter(row => row.kind === 'hold.end');
  if (!captureComplete || boundary.length !== 1 || holds.length !== 1 ||
    !rows.every((row, i) => row.seq === i + 1 && Number.isFinite(row.ms) &&
      (i === 0 || rows[i - 1].ms <= row.ms))) return 'EVIDENCE_UNKNOWN';
  const hold = holds[0];
  if (!generation(hold.generation) || typeof hold.playing !== 'boolean' ||
    hold.seq <= boundary[0].seq) return 'EVIDENCE_UNKNOWN';
  const window = rows.filter(row => row.seq > boundary[0].seq && row.seq < hold.seq);
  const clicks = window.filter(row => row.kind === 'click' && row.trusted === true);
  const handlers = window.filter(row => row.kind === 'handler.begin');
  const completions = window.filter(row => row.kind === 'handler.end');
  if (clicks.length > 1 || handlers.length > 1 || completions.length > 1) return 'EVIDENCE_UNKNOWN';
  const click = clicks[0], handler = handlers[0], accepted = completions[0];
  if (!click) return 'STOP_CLICK_UNOBSERVED';
  if (click.onStop === false) return 'OTHER_CLICK_TARGET';
  if (click.onStop !== true) return 'EVIDENCE_UNKNOWN';
  if (!handler || !accepted || handler.playing !== true || accepted.playing !== false || handler.seq <= click.seq ||
    accepted.seq <= handler.seq || !generation(accepted.generation)) return 'STOP_NOT_ACCEPTED';
  const afterAcceptance = window.filter(row => row.seq > accepted.seq && row.kind === 'dom');
  if (afterAcceptance.some(row => !generation(row.generation) || typeof row.playing !== 'boolean')) {
    return 'EVIDENCE_UNKNOWN';
  }
  return hold.playing === false && hold.generation === accepted.generation &&
    afterAcceptance.every(row => row.playing === false && row.generation === accepted.generation)
    ? 'ACCEPTED_STABLE' : 'AFTER_ACCEPTANCE_CHANGE';
}
