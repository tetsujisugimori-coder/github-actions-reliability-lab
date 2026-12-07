const standard = {mode: 'full', fault: 'none', step: true, stopClicks: 1};
const scenario = (id, options = {}) => ({...standard, id, ...options});

export const browserCases = [
  scenario('C01'),
  scenario('C02-input', {fault: 'delivery', step: false}),
  scenario('C02-log', {fault: 'drop-receipt'}),
  scenario('C03', {fault: 'state', step: false}),
  scenario('C04', {fault: 'dom', step: false}),
  scenario('C05', {fault: 'leak'}),
  scenario('C06', {fault: 'auto'}),
  scenario('C07', {redraw: true}),
  scenario('C08-double', {stopClicks: 2}),
  scenario('C08-restart', {restart: true, step: false}),
  scenario('C09-close', {close: true, step: true}),
  scenario('C09-fail-close', {fault: 'dom', close: true, step: true}),
  scenario('C01-reset', {reset: true}),
  scenario('B07-recover', {fault: 'advance-restore'}),
  scenario('B08-dom-only', {fault: 'dom-only', step: false}),
  scenario('B09-freeze', {fault: 'freeze', step: false}),
  scenario('B10-step-many', {fault: 'step-many'}),
];

export const benchmarkCases = Array.from({length: 3}, (_, repetition) => {
  const modes = ['off', 'minimal', 'full'];
  const rotated = [...modes.slice(repetition), ...modes.slice(0, repetition)];
  return rotated.flatMap((mode) => [
    scenario('C10-normal-' + mode + '-' + (repetition + 1), {mode, benchmark: 'normal'}),
    scenario('C10-extra-' + mode + '-' + (repetition + 1), {
      mode, benchmark: 'extra', fault: 'auto',
    }),
  ]);
}).flat();

export const operationIds = Object.freeze({
  initial: 'mount', start: 'start-1', stop: 'stop-1', step: 'step-1',
  restart: 'start-2', reset: 'reset-1',
});

export const stopWindowMs = 200;
export const periodMs = 50;
