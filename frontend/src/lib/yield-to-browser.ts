// A resolved import can run module evaluation and its continuation in the
// same task. Give pending input a turn before doing more synchronous work.
export function yieldToBrowser(): Promise<void> {
  const { scheduler } = window as Window & { scheduler?: { yield?: () => Promise<void> } };
  return scheduler?.yield?.() ?? new Promise(resolve => window.setTimeout(resolve, 0));
}
