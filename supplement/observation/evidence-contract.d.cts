type Point = {clock: string; ns: string};
export function evaluateWindow(input: {
  request?: Point | null;
  receive?: Point | null;
  end?: Point | null;
  boundary: string;
  deadlineMs: number;
}): 'WITHIN' | 'AFTER' | 'INTERRUPTED' | 'NOT_OBSERVED_BY_END' | 'UNKNOWN';
export function parseJournal(bytes: Uint8Array): Record<string, unknown>[];
