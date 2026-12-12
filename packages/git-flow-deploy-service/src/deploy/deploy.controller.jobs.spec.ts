import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── Mocks ────────────────────────────────────────────────────────────────────
// Keep the real slot helpers but stub the side-effecting deploy primitives, so
// the order of jobs, teardown and deploy can be checked without a swarm.
jest.mock('@cpdevtools/git-flow-deploy', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@cpdevtools/git-flow-deploy',
  );
  return {
    __esModule: true,
    ...actual,
    fetchDeployBundle: jest.fn(),
    prepareSharedStorage: jest.fn(),
    runDeploy: jest.fn(),
    runDeployJobs: jest.fn(),
  };
});

jest.mock('../version.js', () => ({
  __esModule: true,
  getServiceInfo: jest.fn(() => ({
    name: '@cpdevtools/git-flow-deploy-service',
    version: '9.9.9',
  })),
}));

import {
  fetchDeployBundle,
  runDeploy,
  runDeployJobs,
} from '@cpdevtools/git-flow-deploy';
import type {
  DeployJobsResult,
  DeployManifest,
} from '@cpdevtools/git-flow-deploy';
import { DeployController } from './deploy.controller.js';
import { DeployStore } from './deploy-store.js';
import { DeploymentStateService } from './deployment-state.service.js';
import type { ConfigService } from './config.service.js';
import type { ReposConfigService } from './repos-config.service.js';

const fetchMock = fetchDeployBundle as jest.Mock;
const runMock = runDeploy as jest.Mock;
const jobsMock = runDeployJobs as jest.Mock;

const jobs = [
  {
    name: 'migrate',
    deployCommand: 'start-migrate',
    swarmService: 'org_app_migrate',
  },
];

describe('DeployController jobs', () => {
  let root: string;
  let store: DeployStore;
  let state: DeploymentStateService;
  let controller: DeployController;
  let manifest: DeployManifest;
  let jobsResult: DeployJobsResult;
  let steps: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gfjobs-'));
    steps = [];
    store = new DeployStore();
    state = new DeploymentStateService({
      stateDir: join(root, 'state'),
    } as ConfigService);
    const config = {
      workDir: root,
      githubToken: 'token',
      sharedStorageBaseDir: undefined,
    } as unknown as ConfigService;
    const repos = { isAllowed: () => true } as unknown as ReposConfigService;
    controller = new DeployController(store, config, repos, state);

    fetchMock.mockImplementation(
      (_t: string, _r: string, _id: number, destDir: string) => {
        mkdirSync(destDir, { recursive: true });
        writeFileSync(join(destDir, 'deploy.yml'), 'bundle');
        return Promise.resolve(manifest);
      },
    );
    runMock.mockImplementation((m: { deployCommand: string }) => {
      steps.push(m.deployCommand);
      return Promise.resolve(0);
    });
    jobsMock.mockImplementation((m: DeployManifest) => {
      steps.push(`jobs ${(m.jobs ?? []).map((j) => j.name).join(',')}`);
      return Promise.resolve(jobsResult);
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function swarmManifest(
    releaseId: number,
    extra: Partial<DeployManifest> = {},
  ): DeployManifest {
    return {
      name: '@org/app',
      version: '2.0.0',
      repo: 'owner/repo',
      releaseId,
      method: 'swarm',
      deployCommand: 'stack-deploy',
      teardownCommand: 'stack-rm',
      ...extra,
    };
  }

  async function run(releaseId: number): Promise<void> {
    const record = store.start(releaseId, 'owner/repo');
    await (
      controller as unknown as {
        runDeployAsync: (r: unknown, repo: string, id: number) => Promise<void>;
      }
    ).runDeployAsync(record, 'owner/repo', releaseId);
  }

  /** A prior deployment of the slot in another mode, so a teardown is due. */
  function seedPriorCompose(): void {
    const bundleSrc = mkdtempSync(join(tmpdir(), 'gfjobs-prior-'));
    writeFileSync(join(bundleSrc, 'old-bundle'), 'compose');
    state.save(
      {
        slot: 'org-app',
        name: '@org/app',
        method: 'compose',
        version: '1.0.0',
        releaseId: 900,
        versioning: 'singleton',
        teardownCommand: 'compose-down',
        deployCommand: 'compose-up',
      },
      bundleSrc,
    );
    rmSync(bundleSrc, { recursive: true, force: true });
  }

  it('runs the jobs before deployCommand', async () => {
    manifest = swarmManifest(2001, { jobs });
    jobsResult = { ok: true, completed: ['migrate'] };

    await run(2001);

    expect(steps).toEqual(['jobs migrate', 'stack-deploy']);
    expect((jobsMock.mock.calls[0] as unknown[])[1]).toBe(join(root, '2001'));
    expect(store.get(2001)?.status).toBe('completed');
  });

  it('fails without running deployCommand when a job fails', async () => {
    manifest = swarmManifest(2002, { jobs });
    jobsResult = {
      ok: false,
      completed: [],
      failed: { name: 'migrate', reason: 'command exited 1' },
    };

    await run(2002);

    expect(steps).toEqual(['jobs migrate']);
    expect(store.get(2002)?.status).toBe('failed');
    expect(state.get('org-app')).toBeUndefined();
  });

  it('runs the jobs before a mode-change teardown, and keeps the old mode when one fails', async () => {
    seedPriorCompose();
    manifest = swarmManifest(2003, { jobs });
    jobsResult = {
      ok: false,
      completed: [],
      failed: { name: 'migrate', reason: 'failed (0/1 complete)' },
    };

    await run(2003);

    expect(steps).toEqual(['jobs migrate']); // no compose-down, no stack-deploy
    expect(state.get('org-app')?.method).toBe('compose');
    expect(store.get(2003)?.status).toBe('failed');
  });

  it('deploys as before when the bundle has no jobs', async () => {
    manifest = swarmManifest(2004);

    await run(2004);

    expect(jobsMock).not.toHaveBeenCalled();
    expect(steps).toEqual(['stack-deploy']);
    expect(store.get(2004)?.status).toBe('completed');
  });
});
