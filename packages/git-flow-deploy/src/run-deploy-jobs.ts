import { runDeploy } from './run-deploy.js';
import {
  waitForSwarmJobCompletion,
  type JobCompletionResult,
  type JobWaitOptions,
} from './swarm-rollout.js';
import type { DeployJob, DeployManifest } from './types.js';

export interface DeployJobsResult {
  /** True when every job completed (or there were none). */
  ok: boolean;
  /** Names of the jobs that completed, in the order they ran. */
  completed: string[];
  /** The job that failed, when one did. Jobs after it were not run. */
  failed?: { name: string; reason: string };
}

export interface RunDeployJobsOptions {
  /** Extra environment for each job's command (as for runDeploy). */
  env?: Record<string, string>;
  /** Options for the wait on each job (timeout, interval, …). */
  wait?: Omit<JobWaitOptions, 'onLine'>;
  /** Runs a job's command; injected in tests. Defaults to runDeploy. */
  runCommand?: typeof runDeploy;
  /** Waits for a job's run to finish; injected in tests. Defaults to waitForSwarmJobCompletion. */
  waitForJob?: (service: string, options: JobWaitOptions) => Promise<JobCompletionResult>;
}

function describeFailure(result: JobCompletionResult): string {
  const counts = result.status
    ? `${result.status.completed}/${result.status.desired} complete`
    : 'no status';
  return result.timedOut ? `did not complete within the timeout (${counts})` : `failed (${counts})`;
}

/**
 * Run a bundle's jobs (`manifest.jobs`) before its deployCommand: each job's
 * command from the bundle dir, then a wait until the job's swarm service has
 * finished its run. Jobs run one at a time, in the order listed. The first job
 * whose command exits non-zero, or whose run fails or times out, stops it: the
 * jobs after it are not run and the result says which one failed. The caller
 * then must not run deployCommand, so the running version stays as it was.
 *
 * A manifest without jobs returns `ok` at once. Never throws for a failed job;
 * a command that cannot be started at all counts as that job failing.
 */
export async function runDeployJobs(
  manifest: Pick<DeployManifest, 'jobs'>,
  workDir: string,
  onLine: (line: string) => void,
  options: RunDeployJobsOptions = {},
): Promise<DeployJobsResult> {
  const jobs: DeployJob[] = manifest.jobs ?? [];
  const runCommand = options.runCommand ?? runDeploy;
  const waitForJob =
    options.waitForJob ?? ((service, opts) => waitForSwarmJobCompletion(service, opts));
  const completed: string[] = [];

  const fail = (name: string, reason: string): DeployJobsResult => {
    onLine(`✗ Job ${name} ${reason}. The service is not deployed; nothing was changed.`);
    return { ok: false, completed, failed: { name, reason } };
  };

  for (const [i, job] of jobs.entries()) {
    onLine(`▸ Job ${i + 1}/${jobs.length}: ${job.name}`);
    onLine(`▸ Running: ${job.deployCommand}`);
    let exitCode: number;
    try {
      exitCode = await runCommand(job, workDir, onLine, options.env);
    } catch (err) {
      return fail(job.name, `could not start: ${(err as Error).message}`);
    }
    if (exitCode !== 0) return fail(job.name, `command exited ${exitCode}`);

    onLine(`▸ Waiting for ${job.swarmService} job to complete…`);
    const result = await waitForJob(job.swarmService, { ...options.wait, onLine });
    if (result.state !== 'completed') return fail(job.name, describeFailure(result));
    onLine(`✓ Job ${job.name} completed.`);
    completed.push(job.name);
  }

  return { ok: true, completed };
}
