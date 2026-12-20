import type { MeasurementRound } from '../shared/studio-launch-history';

// run_arm_round emits an exit before it checks for invalid, retryable trials.
// A retry updates that report in place. Never forward the log or error strings.
export function observedRounds(logs: string | undefined, names: string[], attempts: number, cases: number) {
  if (!logs) return;
  const reports = new Map(names.map((name) => [name, [] as MeasurementRound[]]));
  for (const line of logs.split('\n').slice(0, -1)) {
    const event = /^(?:\[([a-z][a-z0-9-]{0,39})\] )?\[round (\d{1,3})\] (.*)$/.exec(line.replace(/\r$/, ''));
    if (!event) continue;
    const [, prefix, number, body] = event;
    if (!/^(?:harbor (?:resume )?exit|re-running |retry left )/.test(body)) continue;
    if (names.length === 1 ? prefix !== undefined : !prefix) return;
    const rounds = reports.get(prefix ?? 'current');
    const index = Number(number);
    if (!rounds || index < 1 || index > attempts || String(index) !== number) return;
    const last = rounds[rounds.length - 1];
    const exit = /^harbor exit (-?\d{1,4}) after \d{1,7}s$/.exec(body);
    if (exit) {
      if (index !== rounds.length + 1 || last?.state === 'retrying') return;
      rounds.push({ state: exit[1] === '0' ? 'reported' : 'error' });
      continue;
    }
    if (!last || index !== rounds.length) return;
    const retry = /^re-running ([1-9]\d{0,2}) excluded trials \(([\w., ]{1,512})\)$/.exec(body);
    if (retry) {
      const excluded = Number(retry[1]);
      if ('excluded' in last || excluded > cases) return;
      rounds[index - 1] = {
        state: 'retrying',
        excluded,
        reason: retry[2] === 'SandboxBuildFailedError' ? 'sandbox' : 'other',
        ...(last.state === 'error' && { initialError: true }),
      };
      continue;
    }
    const remaining = /^retry left ([1-9]\d{0,2}) excluded trials$/.exec(body);
    if (remaining) {
      if (!('excluded' in last) || last.state === 'retrying' || last.remaining || Number(remaining[1]) > last.excluded)
        return;
      last.remaining = Number(remaining[1]);
      continue;
    }
    const resume = /^harbor resume exit (-?\d{1,4})$/.exec(body);
    if (!resume || last.state !== 'retrying') return;
    last.state = resume[1] === '0' && !last.initialError ? 'retried' : 'error';
  }
  return reports;
}
