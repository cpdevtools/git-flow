import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../lib/project';
import type { BuildPackContext } from './types.js';

type MockState = 'passed' | 'no-script' | 'failed' | 'skipped';

/** Per-test scheduler outcome, keyed by project name. Defaults to 'passed'. */
const schedulerStates = new Map<string, MockState>();

vi.mock('@cpdevtools/ts-dev-utilities/runner', () => ({
  // Minimal stand-in for the real scheduler: drives beforeTask/afterTask exactly
  // where the real one does — i.e. only for tasks that actually ran a script.
  runScripts: vi.fn(async (options: any) => {
    const projects = await options._discover({});
    const summary: any = { passed: [], failed: [], skipped: [], cancelled: [], noScript: [] };

    for (const project of projects) {
      const state = schedulerStates.get(project.name) ?? 'passed';
      const result = {
        project: project.name,
        projectDir: project.directory,
        scripts: options.scripts,
        state,
        durationMs: 0,
      };

      if (state === 'passed') {
        await options.beforeTask?.(project);
        try {
          await options.afterTask?.(project, result);
          summary.passed.push(result);
        } catch (err) {
          summary.failed.push({ ...result, state: 'failed', output: (err as Error).message });
        }
      } else if (state === 'no-script') {
        // ts-dev-utilities >= 1.1.8 runs the hooks for these too.
        await options.beforeTask?.(project);
        try {
          await options.afterTask?.(project, result);
          summary.noScript.push(result);
        } catch (err) {
          summary.failed.push({ ...result, state: 'failed', output: (err as Error).message });
        }
      } else if (state === 'failed') {
        summary.failed.push({ ...result, output: 'build blew up' });
      } else {
        summary.skipped.push(result);
      }
    }

    return summary;
  }),
}));

vi.mock('../artifacts/index.js', () => ({ loadPlugins: vi.fn(async () => {}) }));

vi.mock('../lib/project', () => ({ discoverProjects: vi.fn(async () => discovered) }));

vi.mock('./github.js', () => ({
  deleteDraftRelease: vi.fn(async () => {}),
  resolveRelease: vi.fn(async () => null),
  recordReleaseIds: vi.fn(async () => {}),
  getReleaseTag: vi.fn((name: string, version: string) => `${name}/v${version}`),
  isArtifactUploaded: vi.fn(async () => false),
}));

vi.mock('./execute.js', () => ({
  applyVersion: vi.fn(async () => {}),
  executePack: vi.fn(async (project: any) => ({ project: project.name, success: true })),
  executeUpload: vi.fn(async (project: any) => ({
    project: project.name,
    success: true,
    releaseUrl: `https://example.test/releases/tag/${project.name}/v${project.version}`,
    draftUrl: `https://example.test/releases/tag/untagged-abc123`,
    releaseId: 1000 + project.name.length,
  })),
}));

vi.mock('./vulnerable-packages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./vulnerable-packages.js')>()),
  scanVulnerablePackages: vi.fn(async () => ({ projectFiles: [], vulnerable: [], problems: [] })),
}));

const { applyVersion, executePack, executeUpload } = await import('./execute.js');
const { deleteDraftRelease, isArtifactUploaded, recordReleaseIds, resolveRelease } = await import(
  './github.js'
);
const { scanVulnerablePackages, VulnerablePackagesError } = await import(
  './vulnerable-packages.js'
);
const { runBuildPack } = await import('./orchestrate.js');

let discovered: Project[] = [];

function project(name: string, scripts: Record<string, string>): Project {
  return {
    name,
    directory: `/ws/${name.replace(/[@/]/g, '-')}`,
    packageJsonPath: `/ws/${name.replace(/[@/]/g, '-')}/package.json`,
    packageJson: { name, version: '0.0.0-MAIN', scripts },
  } as unknown as Project;
}

function prBody(...projects: { name: string; version: string; prerelease?: boolean }[]): string {
  const entries = projects
    .map(
      (p) =>
        `    - name: ${p.name}\n      version: ${p.version}\n      prerelease: ${p.prerelease ?? false}`,
    )
    .join('\n');
  return ['```yaml', 'MAIN:', '  projects:', entries, '```'].join('\n');
}

const context: BuildPackContext = {
  workspaceRoot: '/ws',
  githubToken: 'token',
  prNumber: 7,
  sha: 'dcade15dcade15dcade15dcade15dcade15dcade1',
  runNumber: 1,
} as BuildPackContext;

describe('runBuildPack', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    schedulerStates.clear();
    delete process.env.GITHUB_REPOSITORY;
  });

  it('packs and uploads a release project that has no github.actions.build', async () => {
    discovered = [project('@idealsupply/swarmpit', { 'github.actions.pack': 'gitflow pack' })];
    schedulerStates.set('@idealsupply/swarmpit', 'no-script');

    const result = await runBuildPack(
      context,
      prBody({
        name: '@idealsupply/swarmpit',
        version: '2.0.1-alpha.0',
      }),
    );

    expect(applyVersion).toHaveBeenCalledWith('/ws/-idealsupply-swarmpit', '2.0.1-alpha.0');
    expect(executePack).toHaveBeenCalledTimes(1);
    expect(executeUpload).toHaveBeenCalledTimes(1);
    expect(result.packed).toEqual(['@idealsupply/swarmpit']);
    expect(result.uploaded).toEqual(['@idealsupply/swarmpit']);
    // Both links are reported: the permanent one is dead until publish-release
    // tags the release, the draft one is dead from that moment on.
    expect(result.releases).toEqual([
      {
        name: '@idealsupply/swarmpit',
        version: '2.0.1-alpha.0',
        url: 'https://example.test/releases/tag/@idealsupply/swarmpit/v2.0.1-alpha.0',
        draftUrl: 'https://example.test/releases/tag/untagged-abc123',
        releaseId: 1000 + '@idealsupply/swarmpit'.length,
      },
    ]);
    expect(result.releaseIds).toEqual({
      '@idealsupply/swarmpit': 1000 + '@idealsupply/swarmpit'.length,
    });
    expect(result.failed).toEqual([]);
  });

  it('records the draft release ids in the release PR after upload', async () => {
    process.env.GITHUB_REPOSITORY = 'acme/app';
    process.env.GITHUB_REPOSITORY_OWNER = 'acme';
    discovered = [project('@idealsupply/swarmpit', { 'github.actions.pack': 'gitflow pack' })];
    schedulerStates.set('@idealsupply/swarmpit', 'no-script');

    await runBuildPack(context, prBody({ name: '@idealsupply/swarmpit', version: '2.0.1' }));

    expect(recordReleaseIds).toHaveBeenCalledWith('token', 'acme', 'app', 7, {
      '@idealsupply/swarmpit': 1000 + '@idealsupply/swarmpit'.length,
    });
  });

  it('records the ids of projects found complete from an earlier run', async () => {
    process.env.GITHUB_REPOSITORY = 'acme/app';
    process.env.GITHUB_REPOSITORY_OWNER = 'acme';
    discovered = [project('@idealsupply/swarmpit', { 'github.actions.pack': 'gitflow pack' })];
    vi.mocked(resolveRelease).mockResolvedValueOnce({ id: 55, draft: true } as any);
    vi.mocked(isArtifactUploaded).mockResolvedValueOnce(true);

    const result = await runBuildPack(
      context,
      prBody({ name: '@idealsupply/swarmpit', version: '2.0.1' }),
    );

    expect(result.skipped).toEqual(['@idealsupply/swarmpit']);
    expect(executeUpload).not.toHaveBeenCalled();
    expect(recordReleaseIds).toHaveBeenCalledWith('token', 'acme', 'app', 7, {
      '@idealsupply/swarmpit': 55,
    });
  });

  it('still packs release projects that do have a build script', async () => {
    discovered = [
      project('@scope/app', {
        'github.actions.build': 'tsc',
        'github.actions.pack': 'gitflow pack',
      }),
    ];

    const result = await runBuildPack(context, prBody({ name: '@scope/app', version: '1.2.3' }));

    expect(executePack).toHaveBeenCalledTimes(1);
    expect(result.packed).toEqual(['@scope/app']);
    expect(result.failed).toEqual([]);
  });

  it('reports a failure when packing a build-less release project fails', async () => {
    discovered = [project('@scope/svc', { 'github.actions.pack': 'gitflow pack' })];
    schedulerStates.set('@scope/svc', 'no-script');
    vi.mocked(executePack).mockResolvedValueOnce({
      project: '@scope/svc',
      success: false,
      error: 'deploy bundle render failed',
    });

    const result = await runBuildPack(context, prBody({ name: '@scope/svc', version: '1.0.0' }));

    expect(executeUpload).not.toHaveBeenCalled();
    expect(result.packed).toEqual([]);
    expect(result.failed).toEqual([
      { project: '@scope/svc', success: false, error: 'deploy bundle render failed' },
    ]);
  });

  it('fails the run when a release project never produced an artifact', async () => {
    discovered = [project('@scope/svc', { 'github.actions.pack': 'gitflow pack' })];
    schedulerStates.set('@scope/svc', 'skipped');

    const result = await runBuildPack(context, prBody({ name: '@scope/svc', version: '1.0.0' }));

    expect(result.packed).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].project).toBe('@scope/svc');
    expect(result.failed[0].error).toMatch(/never packed/);
  });

  it('reports a build-less release project that fail-fast skipped before it ran', async () => {
    discovered = [
      project('@scope/lib', { 'github.actions.build': 'tsc', 'github.actions.pack': 'p' }),
      project('@scope/svc', { 'github.actions.pack': 'gitflow pack' }),
    ];
    schedulerStates.set('@scope/lib', 'failed');
    schedulerStates.set('@scope/svc', 'skipped');

    const result = await runBuildPack(
      context,
      prBody({ name: '@scope/lib', version: '1.0.0' }, { name: '@scope/svc', version: '1.0.0' }),
    );

    expect(executePack).not.toHaveBeenCalled();
    expect(result.failed.map((f) => f.project).sort()).toEqual(['@scope/lib', '@scope/svc']);
  });

  describe('security check', () => {
    const api = '@idealsupply/products-api';
    const csproj = 'projects/Api/src/Api.csproj';
    const finding = {
      project: api,
      projectFile: csproj,
      id: 'Microsoft.Bcl.Cryptography',
      version: '10.0.2',
      severity: 'High',
      advisoryUrl: 'https://github.com/advisories/GHSA-jhxf-6qff-p2jg',
      transitive: true,
    };
    const ticked = '\n\n- [x] Release with vulnerable packages (skip the security check)\n';

    beforeEach(() => {
      discovered = [
        project(api, { 'github.actions.pack': 'gitflow pack' }),
        project('@idealsupply/products', { 'github.actions.pack': 'gitflow pack' }),
      ];
    });

    it('never checks a pre-release', async () => {
      const result = await runBuildPack(
        context,
        prBody({ name: api, version: '1.3.0-rc.1', prerelease: true }),
      );

      expect(scanVulnerablePackages).not.toHaveBeenCalled();
      expect(result.packed).toEqual([api]);
    });

    it('checks only the full-release projects of a mixed release', async () => {
      await runBuildPack(
        context,
        prBody(
          { name: api, version: '1.3.0' },
          { name: '@idealsupply/products', version: '1.3.0-rc.1', prerelease: true },
        ),
      );

      expect(scanVulnerablePackages).toHaveBeenCalledTimes(1);
      expect(vi.mocked(scanVulnerablePackages).mock.calls[0][0].map((p) => p.name)).toEqual([api]);
    });

    it('releases a full release whose packages are clean', async () => {
      vi.mocked(scanVulnerablePackages).mockResolvedValueOnce({
        projectFiles: [csproj],
        vulnerable: [],
        problems: [],
      });

      const result = await runBuildPack(context, prBody({ name: api, version: '1.3.0' }));

      expect(result.packed).toEqual([api]);
      expect(result.failed).toEqual([]);
    });

    it('stops a full release with a vulnerable package before anything is deleted or built', async () => {
      vi.mocked(scanVulnerablePackages).mockResolvedValueOnce({
        projectFiles: [csproj],
        vulnerable: [finding],
        problems: [],
      });

      const run = runBuildPack(
        context,
        `${prBody({ name: api, version: '1.3.0' })}\n\n- [x] Force Rebuild\n`,
      );

      await expect(run).rejects.toBeInstanceOf(VulnerablePackagesError);
      await expect(run).rejects.toThrow(/Microsoft\.Bcl\.Cryptography 10\.0\.2 \(High, transitive\)/);
      await expect(run).rejects.toThrow(/tick "Release with vulnerable packages" on pull request #7/);
      expect(deleteDraftRelease).not.toHaveBeenCalled();
      expect(applyVersion).not.toHaveBeenCalled();
      expect(executePack).not.toHaveBeenCalled();
      expect(executeUpload).not.toHaveBeenCalled();
    });

    it('stops a full release whose packages could not be checked', async () => {
      vi.mocked(scanVulnerablePackages).mockResolvedValueOnce({
        projectFiles: [csproj],
        vulnerable: [],
        problems: [{ project: api, projectFile: csproj, message: 'dotnet restore failed:\nNU1301' }],
      });

      const run = runBuildPack(context, prBody({ name: api, version: '1.3.0' }));

      await expect(run).rejects.toThrow(/could not be checked/);
      await expect(run).rejects.toThrow(/NU1301/);
      expect(executePack).not.toHaveBeenCalled();
    });

    it('skips the check and releases when the override box is ticked', async () => {
      const result = await runBuildPack(
        context,
        prBody({ name: api, version: '1.3.0' }) + ticked,
      );

      expect(scanVulnerablePackages).not.toHaveBeenCalled();
      expect(result.packed).toEqual([api]);
      expect(result.failed).toEqual([]);
    });
  });
});
