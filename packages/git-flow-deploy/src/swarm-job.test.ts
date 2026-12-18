import { describe, expect, it } from 'vitest';
import {
  jobTasksStarting,
  serviceJobStatus,
  waitForSwarmJobCompletion,
  type DockerResult,
  type DockerRunner,
} from './swarm-rollout.js';

/** A replicated job's line in `docker service ls --format '{{.Name}} {{.Replicas}}'`. */
const svcStatus = (desired: number, running: number, completed: number): string =>
  `batch ${running}/${desired} (${completed}/${desired} completed)\n`;

const ok = (stdout: string): DockerResult => ({ status: 0, stdout, stderr: '' });

/** One poll: the service list's answer, and the task list's (`DesiredState CurrentState` lines). */
interface Poll {
  ls: string | null;
  ps?: string;
}

/**
 * A fake docker that answers each `docker service ls` with the next queued poll,
 * for the service asked about, holding on the last once the queue is drained, and `docker service ps` with
 * that poll's tasks (none by default). A `null` list simulates a docker failure.
 */
function statusSequence(polls: Array<string | null | Poll>): {
  run: DockerRunner;
  calls: () => number;
} {
  let i = 0;
  let current: Poll = { ls: null };
  const run: DockerRunner = (args) => {
    if (args[1] === 'ps') return ok(current.ps ?? '');
    const next = polls[Math.min(i, polls.length - 1)];
    i += 1;
    current = next !== null && typeof next === 'object' ? next : { ls: next };
    if (current.ls === null) return { status: 1, stdout: '', stderr: 'error during connect' };
    // Answer for the service that was asked about (`--filter name=<service>`).
    const asked = args[3]?.replace(/^name=/, '') ?? 'batch';
    return ok(current.ls.replace(/^batch /, `${asked} `));
  };
  return { run, calls: () => i };
}

/** A controllable clock: `sleep` advances `now` by the requested delay. */
function fakeClock(): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number): Promise<void> => {
      t += ms;
    },
  };
}

describe('serviceJobStatus', () => {
  it('reads the counts from docker service ls, not docker service inspect', () => {
    const calls: string[][] = [];
    serviceJobStatus('batch', (args) => {
      calls.push(args);
      return ok(svcStatus(1, 0, 1));
    });
    expect(calls).toEqual([
      ['service', 'ls', '--filter', 'name=batch', '--format', '{{.Name}} {{.Replicas}}'],
    ]);
  });

  // The lines below are what Docker 29.10.2 printed for real jobs.
  it('parses a running replicated job', () => {
    expect(serviceJobStatus('batch', () => ok('batch 1/1 (0/1 completed)\n'))).toEqual({
      desired: 1,
      running: 1,
      completed: 0,
    });
  });

  it('parses a finished replicated job', () => {
    expect(serviceJobStatus('batch', () => ok('batch 0/1 (1/1 completed)\n'))).toEqual({
      desired: 1,
      running: 0,
      completed: 1,
    });
  });

  it('takes desired from the total, so a finished global job is complete', () => {
    // A global job's middle number only counts the tasks still to finish.
    expect(serviceJobStatus('batch', () => ok('batch 0/0 (1/1 completed)\n'))).toEqual({
      desired: 1,
      running: 0,
      completed: 1,
    });
  });

  it('parses a job that needs several completions', () => {
    expect(serviceJobStatus('batch', () => ok('batch 2/2 (3/5 completed)\n'))).toEqual({
      desired: 5,
      running: 2,
      completed: 3,
    });
  });

  it('requires the exact name, since the filter is a prefix match', () => {
    const out = 'batch-v2 0/1 (1/1 completed)\nbatch 1/1 (0/1 completed)\n';
    expect(serviceJobStatus('batch', () => ok(out))).toEqual({
      desired: 1,
      running: 1,
      completed: 0,
    });
  });

  it('returns null when the service is not listed', () => {
    expect(serviceJobStatus('batch', () => ok('batch-v2 0/1 (1/1 completed)\n'))).toBeNull();
  });

  it('returns null for a service that is not a job', () => {
    expect(serviceJobStatus('batch', () => ok('batch 2/2\n'))).toBeNull();
  });

  it('returns null on a docker failure', () => {
    expect(
      serviceJobStatus('batch', () => ({ status: 1, stdout: '', stderr: 'error during connect' })),
    ).toBeNull();
  });

  it('rejects an invalid service name without shelling out', () => {
    let called = false;
    serviceJobStatus('bad name; rm -rf', () => {
      called = true;
      return ok('null');
    });
    expect(called).toBe(false);
  });
});

describe('jobTasksStarting', () => {
  it('counts tasks that still want Complete but have not run yet', () => {
    // `docker service ps --format '{{.DesiredState}} {{.CurrentState}}'`, as Docker prints it.
    const out = [
      'Complete Pending 5 seconds ago',
      'Complete Preparing 2 seconds ago',
      'Complete Running 1 second ago',
      'Complete Complete 3 minutes ago',
      'Shutdown Failed 16 seconds ago',
    ].join('\n');
    expect(jobTasksStarting('batch', () => ok(out))).toBe(2);
  });

  it('counts none for a failed task', () => {
    expect(jobTasksStarting('batch', () => ok('Shutdown Failed 16 seconds ago\n'))).toBe(0);
  });

  it('returns null on a docker failure', () => {
    expect(
      jobTasksStarting('batch', () => ({ status: 1, stdout: '', stderr: 'no such service' })),
    ).toBeNull();
  });

  it('rejects an invalid service name without shelling out', () => {
    let called = false;
    jobTasksStarting('bad name; rm -rf', () => {
      called = true;
      return ok('');
    });
    expect(called).toBe(false);
  });
});

describe('waitForSwarmJobCompletion', () => {
  it('completes a global job, whose desired count drops to 0 as it finishes', async () => {
    const { run } = statusSequence(['batch 1/1 (0/1 completed)\n', 'batch 0/0 (1/1 completed)\n']);
    const result = await waitForSwarmJobCompletion('batch', { ...fakeClock() }, run);
    expect(result.state).toBe('completed');
  });

  it('waits for a task that is pending or pulling instead of failing it', async () => {
    // Nothing running and nothing complete, like a failed task, but the task list
    // says it is on its way.
    const pending: Poll = { ls: svcStatus(1, 0, 0), ps: 'Complete Pending 1 second ago\n' };
    const { run } = statusSequence([pending, pending, pending, pending, svcStatus(1, 1, 0), svcStatus(1, 0, 1)]);
    const result = await waitForSwarmJobCompletion(
      'batch',
      { ...fakeClock(), failStabilityPolls: 2 },
      run,
    );
    expect(result.state).toBe('completed');
  });

  it('times out on a task that never starts', async () => {
    const pending: Poll = { ls: svcStatus(1, 0, 0), ps: 'Complete Pending 1 second ago\n' };
    const { run } = statusSequence([pending]);
    const result = await waitForSwarmJobCompletion(
      'batch',
      { ...fakeClock(), timeoutMs: 20_000, intervalMs: 5_000, failStabilityPolls: 2 },
      run,
    );
    expect(result.state).toBe('timed-out');
  });

  it('fails a task that failed', async () => {
    const failed: Poll = { ls: svcStatus(1, 0, 0), ps: 'Shutdown Failed 1 second ago\n' };
    const { run } = statusSequence([svcStatus(1, 1, 0), failed]);
    const result = await waitForSwarmJobCompletion(
      'batch',
      { ...fakeClock(), failStabilityPolls: 2 },
      run,
    );
    expect(result.state).toBe('failed');
  });

  it('completes when running hits 0 and completed meets desired', async () => {
    const { run } = statusSequence([svcStatus(1, 1, 0), svcStatus(1, 0, 1)]);
    const result = await waitForSwarmJobCompletion('batch', { ...fakeClock() }, run);
    expect(result.state).toBe('completed');
    expect(result.timedOut).toBe(false);
    expect(result.status).toEqual({ desired: 1, running: 0, completed: 1 });
  });

  it('completes a replicated-job once all replicas finish', async () => {
    const { run } = statusSequence([svcStatus(3, 3, 0), svcStatus(3, 1, 2), svcStatus(3, 0, 3)]);
    const result = await waitForSwarmJobCompletion('migrate', { ...fakeClock() }, run);
    expect(result.state).toBe('completed');
  });

  it('fails when tasks settle unmet for the stability window', async () => {
    // active → then running 0 with completed < desired, stable for 2 polls.
    const { run } = statusSequence([svcStatus(1, 1, 0), svcStatus(1, 0, 0), svcStatus(1, 0, 0)]);
    const result = await waitForSwarmJobCompletion(
      'batch',
      { ...fakeClock(), failStabilityPolls: 2 },
      run,
    );
    expect(result.state).toBe('failed');
    expect(result.timedOut).toBe(false);
  });

  it('waits through a retry instead of failing (a live task resets the streak)', async () => {
    const { run } = statusSequence([
      svcStatus(1, 1, 0), // active
      svcStatus(1, 0, 0), // task exited non-zero, streak 1
      svcStatus(1, 1, 0), // swarm retried — streak resets
      svcStatus(1, 0, 1), // retry succeeded
    ]);
    const result = await waitForSwarmJobCompletion(
      'batch',
      { ...fakeClock(), failStabilityPolls: 2 },
      run,
    );
    expect(result.state).toBe('completed');
  });

  it('times out when tasks never complete', async () => {
    const { run } = statusSequence([svcStatus(1, 1, 0)]); // forever running
    const result = await waitForSwarmJobCompletion(
      'batch',
      { ...fakeClock(), timeoutMs: 20_000, intervalMs: 5_000 },
      run,
    );
    expect(result.state).toBe('timed-out');
    expect(result.timedOut).toBe(true);
  });

  it("does not mistake a prior iteration's completed counts for this run", async () => {
    // Leftover complete counts before the forced iteration registers, then the
    // new run starts and completes. Must NOT return on the first poll.
    const { run, calls } = statusSequence([
      svcStatus(1, 0, 1), // leftover from last deploy — within grace, hold
      svcStatus(1, 0, 1), // still not started — hold
      svcStatus(1, 1, 0), // new iteration registers
      svcStatus(1, 0, 1), // new iteration completes
    ]);
    const result = await waitForSwarmJobCompletion(
      'batch',
      { ...fakeClock(), startGraceMs: 100_000, intervalMs: 5_000 },
      run,
    );
    expect(result.state).toBe('completed');
    // It held through the leftover polls rather than returning immediately.
    expect(calls()).toBeGreaterThanOrEqual(4);
  });

  it('emits a progress line each poll so the gateway log-inactivity timer never trips', async () => {
    const { run } = statusSequence([svcStatus(1, 1, 0), svcStatus(1, 0, 1)]);
    const lines: string[] = [];
    await waitForSwarmJobCompletion('batch', { ...fakeClock(), onLine: (l) => lines.push(l) }, run);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((l) => l.includes('batch'))).toBe(true);
  });
});
