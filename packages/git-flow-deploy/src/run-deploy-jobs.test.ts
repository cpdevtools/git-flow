import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runDeployJobs } from './run-deploy-jobs.js';
import type { JobCompletionResult } from './swarm-rollout.js';
import type { DeployJob } from './types.js';

const job = (name: string): DeployJob => ({
  name,
  deployCommand: `start-${name}`,
  swarmService: `shop_svc_${name}`,
});

const completed = (service: string): JobCompletionResult => ({
  service,
  state: 'completed',
  status: { desired: 1, running: 0, completed: 1 },
  timedOut: false,
});

/** Records every step, in order, and answers from the given outcomes. */
function harness(
  exitCodes: Record<string, number> = {},
  results: Record<string, JobCompletionResult> = {},
) {
  const steps: string[] = [];
  const lines: string[] = [];
  return {
    steps,
    lines,
    onLine: (line: string) => lines.push(line),
    options: {
      runCommand: async (m: { deployCommand: string }) => {
        steps.push(`run ${m.deployCommand}`);
        return exitCodes[m.deployCommand] ?? 0;
      },
      waitForJob: async (service: string) => {
        steps.push(`wait ${service}`);
        return results[service] ?? completed(service);
      },
    },
  };
}

describe('runDeployJobs', () => {
  it('returns ok at once when the manifest has no jobs', async () => {
    const h = harness();
    expect(await runDeployJobs({}, '/bundle', h.onLine, h.options)).toEqual({
      ok: true,
      completed: [],
    });
    expect(h.steps).toEqual([]);
    expect(h.lines).toEqual([]);
  });

  it('runs each job and waits for it before starting the next, in the order listed', async () => {
    const h = harness();
    const result = await runDeployJobs(
      { jobs: [job('migrate'), job('seed')] },
      '/bundle',
      h.onLine,
      h.options,
    );
    expect(result).toEqual({ ok: true, completed: ['migrate', 'seed'] });
    expect(h.steps).toEqual([
      'run start-migrate',
      'wait shop_svc_migrate',
      'run start-seed',
      'wait shop_svc_seed',
    ]);
    expect(h.lines).toContain('▸ Job 1/2: migrate');
    expect(h.lines).toContain('▸ Running: start-migrate');
    expect(h.lines).toContain('▸ Waiting for shop_svc_migrate job to complete…');
    expect(h.lines).toContain('✓ Job seed completed.');
  });

  it('stops at the first job whose command fails and runs none after it', async () => {
    const h = harness({ 'start-a': 0, 'start-b': 3 });
    const result = await runDeployJobs(
      { jobs: [job('a'), job('b'), job('c')] },
      '/bundle',
      h.onLine,
      h.options,
    );
    expect(result).toEqual({
      ok: false,
      completed: ['a'],
      failed: { name: 'b', reason: 'command exited 3' },
    });
    expect(h.steps).toEqual(['run start-a', 'wait shop_svc_a', 'run start-b']);
    expect(h.lines.at(-1)).toBe(
      '✗ Job b command exited 3. The service is not deployed; nothing was changed.',
    );
  });

  it('stops at the first job whose run fails', async () => {
    const h = harness(
      {},
      {
        shop_svc_a: {
          service: 'shop_svc_a',
          state: 'failed',
          status: { desired: 1, running: 0, completed: 0 },
          timedOut: false,
        },
      },
    );
    const result = await runDeployJobs(
      { jobs: [job('a'), job('b')] },
      '/bundle',
      h.onLine,
      h.options,
    );
    expect(result.ok).toBe(false);
    expect(result.failed).toEqual({ name: 'a', reason: 'failed (0/1 complete)' });
    expect(h.steps).toEqual(['run start-a', 'wait shop_svc_a']);
  });

  it('stops at a job that does not complete within the timeout', async () => {
    const h = harness(
      {},
      { shop_svc_a: { service: 'shop_svc_a', state: 'timed-out', timedOut: true } },
    );
    const result = await runDeployJobs({ jobs: [job('a')] }, '/bundle', h.onLine, h.options);
    expect(result.failed).toEqual({
      name: 'a',
      reason: 'did not complete within the timeout (no status)',
    });
  });

  it('counts a command that cannot be started as that job failing', async () => {
    const h = harness();
    const result = await runDeployJobs({ jobs: [job('a')] }, '/bundle', h.onLine, {
      ...h.options,
      runCommand: () => Promise.reject(new Error('spawn sh ENOENT')),
    });
    expect(result.failed).toEqual({ name: 'a', reason: 'could not start: spawn sh ENOENT' });
  });

  describe('with the real command runner', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'run-deploy-jobs-test-'));
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('runs the command from the bundle dir with the extra env and streams its output', async () => {
      const lines: string[] = [];
      const result = await runDeployJobs(
        {
          jobs: [
            {
              name: 'migrate',
              deployCommand: 'echo "$JOB_TOKEN" > ran.txt && echo started',
              swarmService: 'shop_svc_migrate',
            },
          ],
        },
        dir,
        (line) => lines.push(line),
        { env: { JOB_TOKEN: 'from-env' }, waitForJob: async (s) => completed(s) },
      );
      expect(result.ok).toBe(true);
      expect(await readFile(join(dir, 'ran.txt'), 'utf-8')).toBe('from-env\n');
      expect(lines).toContain('started');
    });
  });
});
