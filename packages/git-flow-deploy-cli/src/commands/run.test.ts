import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '@oclif/core';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeployJobsResult, DeployManifest } from '@cpdevtools/git-flow-deploy';

// The deploy primitives are stubbed so the run path's order can be checked
// without a swarm: every call is recorded in `steps`.
const steps: string[] = [];
let manifest: DeployManifest;
let jobsResult: DeployJobsResult;

vi.mock('@cpdevtools/git-flow-deploy', () => ({
  parseDeployYml: vi.fn(async () => manifest),
  checkSwarmPlacement: vi.fn((opts: { jobs?: { name: string }[] }) => {
    steps.push(`placement ${(opts.jobs ?? []).map((j) => j.name).join(',')}`);
    return { ok: true };
  }),
  describePlacementCheck: vi.fn(() => []),
  declaresSharedStorage: vi.fn(() => true),
  sharedStorageDir: vi.fn(() => '/storage/svc'),
  prepareSharedStorage: vi.fn(async () => {
    steps.push('shared-storage');
  }),
  prepareStorageMigrations: vi.fn(async () => {}),
  declaresSeedStorage: vi.fn(() => false),
  prepareSeedStorage: vi.fn(async () => {}),
  runDeployJobs: vi.fn(async (m: DeployManifest) => {
    steps.push(`jobs ${(m.jobs ?? []).map((j) => j.name).join(',')}`);
    return jobsResult;
  }),
  runDeploy: vi.fn(async (m: { deployCommand: string }) => {
    steps.push(`deploy ${m.deployCommand}`);
    return 0;
  }),
  waitForSwarmConvergence: vi.fn(async () => {
    steps.push('converge');
    return { state: 'converged', timedOut: false };
  }),
  waitForSwarmJobCompletion: vi.fn(),
}));

vi.mock('../secrets.js', () => ({
  readSecret: vi.fn(async () => {
    throw new Error('no token');
  }),
}));

const { default: Run } = await import('./run.js');

// An oclif root with no commands: loading the real package would require
// every command from source, and the test only needs this one.
let oclifRoot: string;

/** Run `deploy-gateway run` and return its exit code. */
async function run(): Promise<number> {
  const config = await Config.load(oclifRoot);
  const command = new Run(['--work-dir', '/bundle', '--shared-storage-base', '/storage'], config);
  vi.spyOn(command, 'log').mockImplementation(() => {});
  try {
    await command.run();
    return 0;
  } catch (err) {
    const exit = (err as { oclif?: { exit?: number } }).oclif?.exit;
    if (exit === undefined) throw err;
    return exit;
  }
}

const base: DeployManifest = {
  name: '@org/svc',
  version: '2.0.0',
  repo: 'https://github.com/org/svc',
  releaseId: 7,
  method: 'swarm',
  deployCommand: 'deploy-svc',
  swarmService: 'org_svc',
};

const jobs = [
  { name: 'migrate', deployCommand: 'start-migrate', swarmService: 'org_svc_migrate' },
  { name: 'seed', deployCommand: 'start-seed', swarmService: 'org_svc_seed' },
];

describe('deploy-gateway run', () => {
  beforeEach(() => {
    oclifRoot = mkdtempSync(join(tmpdir(), 'deploy-gateway-run-test-'));
    writeFileSync(
      join(oclifRoot, 'package.json'),
      JSON.stringify({ name: 'deploy-gateway-test', version: '0.0.0', oclif: {} }),
    );
    steps.length = 0;
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(oclifRoot, { recursive: true, force: true });
  });

  it('runs the jobs after the placement check and shared storage, before deployCommand', async () => {
    manifest = { ...base, jobs };
    jobsResult = { ok: true, completed: ['migrate', 'seed'] };
    expect(await run()).toBe(0);
    expect(steps).toEqual([
      'placement migrate,seed',
      'shared-storage',
      'jobs migrate,seed',
      'deploy deploy-svc',
      'converge',
    ]);
  });

  it('exits 1 without running deployCommand when a job fails', async () => {
    manifest = { ...base, jobs };
    jobsResult = {
      ok: false,
      completed: [],
      failed: { name: 'migrate', reason: 'failed (0/1 complete)' },
    };
    expect(await run()).toBe(1);
    expect(steps).toEqual(['placement migrate,seed', 'shared-storage', 'jobs migrate,seed']);
  });

  it('deploys as before when the bundle has no jobs', async () => {
    manifest = { ...base };
    expect(await run()).toBe(0);
    expect(steps).toEqual(['placement ', 'shared-storage', 'deploy deploy-svc', 'converge']);
  });
});
