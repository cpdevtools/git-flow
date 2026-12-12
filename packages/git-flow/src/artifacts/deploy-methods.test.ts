import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'yaml';
// Via index.js on purpose: deploy-methods.js only *defines* the built-in
// handlers now — registering them is index.js applying the built-in plugin
// manifest, the same path an installed plugin takes.
import './index.js';
import {
  getDeployMethod,
  pagesSlotPath,
  SWARM_DEPLOY_COMMAND,
  SWARM_JOB_DEPLOY_COMMAND,
  swarmJobDeployCommand,
  type DeployMethodContext,
} from './deploy-methods.js';
import { deployContext, renderDeployTemplates } from '../build-pack/execute.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'deploy-methods-test-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function ctx(
  method: string,
  versioning?: 'singleton' | 'major',
  stack?: string,
): DeployMethodContext {
  return {
    projectCwd: dir,
    workspaceRoot: dir,
    deployOutputDir: dir,
    projectName: '@org/svc',
    version: '2.3.5',
    method,
    versioning,
    stack,
  };
}

async function readDeployYml(): Promise<Record<string, unknown>> {
  return parse(await readFile(join(dir, 'deploy.yml'), 'utf-8')) as Record<string, unknown>;
}

async function readEnv(): Promise<string> {
  return readFile(join(dir, '.env'), 'utf-8');
}

describe('docker.compose generateDeployYml', () => {
  it('singleton: slot = safeName and pins a stable -p project on up + down', async () => {
    await getDeployMethod('docker-image', 'compose')!.generateDeployYml(ctx('compose'));
    const m = await readDeployYml();
    expect(m.method).toBe('compose');
    expect(m.slot).toBe('org-svc');
    expect(m.versioning).toBe('singleton');
    expect(m.deployCommand).toBe(
      'echo "$GITHUB_TOKEN" | docker login ghcr.io -u token --password-stdin 2>/dev/null; docker compose -p org-svc pull && docker compose -p org-svc up -d --force-recreate --remove-orphans',
    );
    expect(m.teardownCommand).toBe('docker compose -p org-svc down');
  });

  it('major: slot includes -v<major> in both commands', async () => {
    await getDeployMethod('docker-image', 'compose')!.generateDeployYml(ctx('compose', 'major'));
    const m = await readDeployYml();
    expect(m.slot).toBe('org-svc-v2');
    expect(m.versioning).toBe('major');
    expect(m.deployCommand).toContain('-p org-svc-v2');
    expect(m.teardownCommand).toBe('docker compose -p org-svc-v2 down');
  });

  it('pins the image to the release version via .env', async () => {
    await getDeployMethod('docker-image', 'compose')!.generateDeployYml(ctx('compose'));
    expect(await readEnv()).toBe('DEPLOY_IMAGE_TAG=2.3.5\n');
  });

  it('preserves unrelated .env lines and replaces a stale tag', async () => {
    await writeFile(join(dir, '.env'), 'FOO=bar\nDEPLOY_IMAGE_TAG=0.0.1\n');
    await getDeployMethod('docker-image', 'compose')!.generateDeployYml(ctx('compose'));
    expect(await readEnv()).toBe('FOO=bar\nDEPLOY_IMAGE_TAG=2.3.5\n');
  });
});

describe('docker.swarm generateDeployYml', () => {
  it('singleton: deployCommand and teardownCommand use the @{ STACK } placeholder', async () => {
    await getDeployMethod('docker-image', 'swarm')!.generateDeployYml(ctx('swarm'));
    const m = await readDeployYml();
    expect(m.method).toBe('swarm');
    expect(m.slot).toBe('org-svc');
    expect(m.deployCommand).toBe(SWARM_DEPLOY_COMMAND);
    expect(m.teardownCommand).toBe('docker stack rm @{ STACK }');
  });

  it('major: slot is versioned, @{ STACK } placeholder is present for rendering', async () => {
    await getDeployMethod('docker-image', 'swarm')!.generateDeployYml(ctx('swarm', 'major'));
    const m = await readDeployYml();
    expect(m.slot).toBe('org-svc-v2');
    // @{ STACK } is resolved to slotStack(slot) by renderDeployTemplates at pack time
    expect(m.deployCommand).toBe(SWARM_DEPLOY_COMMAND);
    expect(m.teardownCommand).toBe('docker stack rm @{ STACK }');
  });

  it('shared stack: tears down only this service, leaving its siblings up', async () => {
    await getDeployMethod('docker-image', 'swarm')!.generateDeployYml(
      ctx('swarm', 'major', 'webservice'),
    );
    const m = await readDeployYml();
    expect(m.teardownCommand).toBe('docker service rm @{ STACK_SERVICE_ID }');
  });

  it('bakes the swarm service name so the deploy side can wait for convergence', async () => {
    await getDeployMethod('docker-image', 'swarm')!.generateDeployYml(ctx('swarm', 'major'));
    const m = await readDeployYml();
    // @{ STACK_SERVICE_ID } is resolved to the docker service name at pack time.
    expect(m.swarmService).toBe('@{ STACK_SERVICE_ID }');
  });

  it('deployCommand merges stack.$DEPLOY_STACK_ENV.yml and fails when it is missing', () => {
    expect(SWARM_DEPLOY_COMMAND).toContain('STACK_FILES="-c stack.yml"');
    expect(SWARM_DEPLOY_COMMAND).toContain('if [ -n "$DEPLOY_STACK_ENV" ]');
    expect(SWARM_DEPLOY_COMMAND).toContain('[ -f "stack.$DEPLOY_STACK_ENV.yml" ]');
    expect(SWARM_DEPLOY_COMMAND).toContain('exit 1');
    expect(SWARM_DEPLOY_COMMAND).toContain(
      'docker stack deploy --with-registry-auth $STACK_FILES @{ STACK }',
    );
  });

  it('pins the image to the release version via .env', async () => {
    await getDeployMethod('docker-image', 'swarm')!.generateDeployYml(ctx('swarm'));
    expect(await readEnv()).toBe('DEPLOY_IMAGE_TAG=2.3.5\n');
  });
});

describe('docker.swarm jobs', () => {
  const jobYml = (key: string, mode = 'replicated-job') =>
    `services:\n  ${key}:\n    image: ghcr.io/org/svc-migrations:\${DEPLOY_IMAGE_TAG}\n` +
    `    deploy:\n      mode: ${mode}\n      restart_policy:\n        condition: none\n`;

  async function writeJob(file: string, content: string): Promise<void> {
    await mkdir(join(dir, 'jobs'), { recursive: true });
    await writeFile(join(dir, 'jobs', file), content);
  }

  const generate = (stack?: string) =>
    getDeployMethod('docker-image', 'swarm')!.generateDeployYml(ctx('swarm', 'major', stack));

  it('lists no jobs when the bundle has no jobs/ folder', async () => {
    await generate();
    expect(await readDeployYml()).not.toHaveProperty('jobs');
  });

  it('lists each jobs/<name>.yml in name order, leaving out the env overlays', async () => {
    await writeJob('seed.yml', jobYml("'@{ SERVICE_ID }_seed'"));
    await writeJob('migrate.yml', jobYml("'@{ SERVICE_ID }_migrate'"));
    await writeJob('migrate.production.yml', "services:\n  '@{ SERVICE_ID }_migrate':\n    environment: {}\n");
    await writeJob('README.md', 'not a job');
    await generate();
    const m = await readDeployYml();
    expect(m.jobs).toEqual([
      {
        name: 'migrate',
        deployCommand: swarmJobDeployCommand('migrate'),
        swarmService: '@{ STACK_SERVICE_ID }_migrate',
      },
      {
        name: 'seed',
        deployCommand: swarmJobDeployCommand('seed'),
        swarmService: '@{ STACK_SERVICE_ID }_seed',
      },
    ]);
    // The service's own deploy is unchanged.
    expect(m.deployCommand).toBe(SWARM_DEPLOY_COMMAND);
    expect(m.swarmService).toBe('@{ STACK_SERVICE_ID }');
  });

  it('shared stack: teardown also removes the job services, tolerating ones never created', async () => {
    await writeJob('migrate.yml', jobYml("'@{ SERVICE_ID }_migrate'"));
    await writeJob('seed.yml', jobYml("'@{ SERVICE_ID }_seed'"));
    await generate('webservice');
    expect((await readDeployYml()).teardownCommand).toBe(
      'docker service rm @{ STACK_SERVICE_ID } && ' +
        '(docker service rm @{ STACK_SERVICE_ID }_migrate @{ STACK_SERVICE_ID }_seed >/dev/null 2>&1 || true)',
    );
  });

  it('own stack: removing the stack removes the jobs with it', async () => {
    await writeJob('migrate.yml', jobYml("'@{ SERVICE_ID }_migrate'"));
    await generate();
    expect((await readDeployYml()).teardownCommand).toBe('docker stack rm @{ STACK }');
  });

  it('job deployCommand: deploys jobs/<name>.yml into the stack and re-runs an existing job once', () => {
    const command = swarmJobDeployCommand('migrate');
    expect(command).toContain('set -a && . ./.env && set +a');
    expect(command).toContain('docker login ghcr.io -u token --password-stdin');
    expect(command).toContain('STACK_FILES="-c jobs/migrate.yml"');
    expect(command).toContain(
      'if docker service inspect @{ STACK_SERVICE_ID }_migrate >/dev/null 2>&1; then PRE=1; else PRE=0; fi;',
    );
    expect(command).toContain(
      'docker stack deploy --with-registry-auth $STACK_FILES @{ STACK } || exit 1;',
    );
    expect(command).toContain(
      'if [ "$PRE" = 1 ]; then docker service update --force --detach @{ STACK_SERVICE_ID }_migrate || exit 1; fi',
    );
  });

  it('job deployCommand: merges the env overlay only when the bundle has it', () => {
    const command = swarmJobDeployCommand('migrate');
    expect(command).toContain(
      'if [ -n "$DEPLOY_STACK_ENV" ] && [ -f "jobs/migrate.$DEPLOY_STACK_ENV.yml" ]; then ' +
        'STACK_FILES="$STACK_FILES -c jobs/migrate.$DEPLOY_STACK_ENV.yml"; fi;',
    );
    expect(command).not.toContain('not found in bundle');
  });

  it('renders the job names at pack time: service key, swarm service and commands agree', async () => {
    await writeJob('migrate.yml', jobYml("'@{ SERVICE_ID }_migrate'"));
    await generate('webservice');
    await renderDeployTemplates(dir, deployContext('@org/svc', '2.3.5', 'major', 'webservice'));
    const m = await readDeployYml();
    const [entry] = m.jobs as { deployCommand: string; swarmService: string }[];
    expect(entry!.swarmService).toBe('webservice_svc_v2_migrate');
    expect(entry!.deployCommand).toContain('docker service inspect webservice_svc_v2_migrate ');
    expect(entry!.deployCommand).toContain('$STACK_FILES webservice || exit 1');
    const job = parse(await readFile(join(dir, 'jobs', 'migrate.yml'), 'utf-8')) as {
      services: Record<string, unknown>;
    };
    // docker stack deploy names it <stack>_<key>: the swarmService above.
    expect(Object.keys(job.services)).toEqual(['svc_v2_migrate']);
  });

  it.each([
    ['Migrate.yml', "'@{ SERVICE_ID }_Migrate'", /lowercase kebab-case/],
    ['db_migrate.yml', "'@{ SERVICE_ID }_db_migrate'", /lowercase kebab-case/],
  ])('refuses a job named %s', async (file, key, error) => {
    await writeJob(file, jobYml(key));
    await expect(generate()).rejects.toThrow(error);
  });

  it('refuses a job file without exactly one service', async () => {
    await writeJob(
      'migrate.yml',
      jobYml("'@{ SERVICE_ID }_migrate'") + "  '@{ SERVICE_ID }_other':\n    image: x\n",
    );
    await expect(generate()).rejects.toThrow(
      /jobs\/migrate.yml must hold exactly one service, keyed '@\{ SERVICE_ID \}_migrate'; it has 2/,
    );
    await writeJob('migrate.yml', 'services: {}\n');
    await expect(generate()).rejects.toThrow(/it has 0/);
  });

  it('refuses a service keyed other than @{ SERVICE_ID }_<name>', async () => {
    await writeJob('migrate.yml', jobYml('migrations'));
    await expect(generate()).rejects.toThrow(
      /jobs\/migrate.yml: the service must be keyed '@\{ SERVICE_ID \}_migrate', not 'migrations'/,
    );
  });

  it('refuses a job service that is not deploy.mode: replicated-job', async () => {
    await writeJob('migrate.yml', jobYml("'@{ SERVICE_ID }_migrate'", 'global-job'));
    await expect(generate()).rejects.toThrow(
      /jobs\/migrate.yml: the service needs deploy.mode: replicated-job, not global-job/,
    );
  });

  it('explains an unquoted @{ } key', async () => {
    await writeJob('migrate.yml', jobYml('@{ SERVICE_ID }_migrate'));
    await expect(generate()).rejects.toThrow(/jobs\/migrate.yml is not valid YAML.*must be quoted/s);
  });

  it('refuses an overlay with no job of its name', async () => {
    await writeJob('migrate.yml', jobYml("'@{ SERVICE_ID }_migrate'"));
    await writeJob('migrat.production.yml', 'services: {}\n');
    await expect(generate()).rejects.toThrow(
      /jobs\/migrat.production.yml is an overlay of a job 'migrat', but there is no jobs\/migrat.yml/,
    );
  });

  it('refuses an overlay that adds another service', async () => {
    await writeJob('migrate.yml', jobYml("'@{ SERVICE_ID }_migrate'"));
    await writeJob('migrate.production.yml', 'services:\n  other:\n    image: x\n');
    await expect(generate()).rejects.toThrow(/may only change the job's own service.*other/);
  });
});

describe('docker.swarm copyFiles', () => {
  let src: string;

  beforeEach(async () => {
    src = await mkdtemp(join(tmpdir(), 'deploy-methods-src-'));
    await writeFile(join(src, 'stack.yml'), 'services: {}\n');
    await mkdir(join(src, 'jobs'));
    await writeFile(join(src, 'jobs', 'migrate.yml'), 'services: {}\n');
    await writeFile(join(src, 'jobs', 'migrate.production.yml'), 'services: {}\n');
  });

  afterEach(async () => {
    await rm(src, { recursive: true, force: true });
  });

  it('copies the jobs/ folder with its overlays into the bundle', async () => {
    await getDeployMethod('docker-image', 'swarm')!.copyFiles({ ...ctx('swarm'), projectCwd: src });
    expect(existsSync(join(dir, 'stack.yml'))).toBe(true);
    expect(existsSync(join(dir, 'jobs', 'migrate.yml'))).toBe(true);
    expect(existsSync(join(dir, 'jobs', 'migrate.production.yml'))).toBe(true);
  });

  it('swarm-job bundles leave jobs/ out: jobs belong to a swarm service', async () => {
    await getDeployMethod('docker-image', 'swarm-job')!.copyFiles({
      ...ctx('swarm-job'),
      projectCwd: src,
    });
    expect(existsSync(join(dir, 'stack.yml'))).toBe(true);
    expect(existsSync(join(dir, 'jobs'))).toBe(false);
  });
});

describe('docker.swarm-job generateDeployYml', () => {
  it('emits method: swarm-job and the one-shot job deployCommand', async () => {
    await getDeployMethod('docker-image', 'swarm-job')!.generateDeployYml(ctx('swarm-job'));
    const m = await readDeployYml();
    expect(m.method).toBe('swarm-job');
    expect(m.deployCommand).toBe(SWARM_JOB_DEPLOY_COMMAND);
  });

  it('bakes the job service name so the deploy side can poll .ServiceStatus', async () => {
    await getDeployMethod('docker-image', 'swarm-job')!.generateDeployYml(
      ctx('swarm-job', 'major'),
    );
    const m = await readDeployYml();
    expect(m.swarmService).toBe('@{ STACK_SERVICE_ID }');
  });

  it('re-runs exactly one fresh iteration on an existing service, none on first create', () => {
    // First create: stack deploy runs the job once; no forced update.
    expect(SWARM_JOB_DEPLOY_COMMAND).toContain(
      'if docker service inspect @{ STACK_SERVICE_ID } >/dev/null 2>&1; then PRE=1; else PRE=0; fi',
    );
    // Existing service: force exactly one new iteration after reconciling the spec.
    expect(SWARM_JOB_DEPLOY_COMMAND).toContain(
      '[ "$PRE" = 1 ] && docker service update --force --detach @{ STACK_SERVICE_ID } || true',
    );
    expect(SWARM_JOB_DEPLOY_COMMAND).toContain(
      'docker stack deploy --with-registry-auth $STACK_FILES @{ STACK }',
    );
  });

  it('shared stack: tears down only this job service', async () => {
    await getDeployMethod('docker-image', 'swarm-job')!.generateDeployYml(
      ctx('swarm-job', 'major', 'webservice'),
    );
    const m = await readDeployYml();
    expect(m.teardownCommand).toBe('docker service rm @{ STACK_SERVICE_ID }');
  });

  it('is registered as a docker-image deploy method', () => {
    expect(getDeployMethod('docker-image', 'swarm-job')).toBeTruthy();
  });
});

describe('npm.node generateDeployYml', () => {
  it('singleton with file-based pm2 teardown', async () => {
    await getDeployMethod('npm', 'node')!.generateDeployYml(ctx('node'));
    const m = await readDeployYml();
    expect(m.method).toBe('node');
    expect(m.slot).toBe('org-svc');
    expect(m.versioning).toBe('singleton');
    expect(m.teardownCommand).toBe('pm2 stop ecosystem.config.js');
    expect(String(m.deployCommand)).toContain('restart.sh');
  });
});

describe('static-site.gh-pages', () => {
  async function buildSite(sub: string): Promise<void> {
    await mkdir(join(dir, sub, 'chunks'), { recursive: true });
    await writeFile(join(dir, sub, 'index.html'), '<html><head><base href="/"></head></html>');
    await writeFile(join(dir, sub, 'chunks', 'a.js'), 'x="@{ raw }"');
  }

  function siteCtx(
    versioning?: 'singleton' | 'major',
    artifact: Record<string, unknown> = {},
  ): DeployMethodContext {
    return {
      ...ctx('gh-pages', versioning),
      deployOutputDir: join(dir, 'out'),
      artifact: { type: 'static-site', name: '@org/svc', ...artifact } as never,
    };
  }

  it('copies the built site into site/ and writes the deploy script', async () => {
    await buildSite('dist');
    const handler = getDeployMethod('static-site', 'gh-pages')!;
    const c = siteCtx();

    await handler.copyFiles(c);
    await handler.generateDeployYml(c);

    expect(existsSync(join(dir, 'out', 'site', 'index.html'))).toBe(true);
    expect(existsSync(join(dir, 'out', 'site', 'chunks', 'a.js'))).toBe(true);
    const script = await readFile(join(dir, 'out', 'gh-pages-deploy.sh'), 'utf-8');
    expect(script).toContain('GH_PAGES_DEST');
    expect(script).toContain('root.files');
  });

  it('singleton: lands in the slot folder', async () => {
    await buildSite('dist');
    const handler = getDeployMethod('static-site', 'gh-pages')!;
    const c = siteCtx('singleton');
    await handler.copyFiles(c);
    await handler.generateDeployYml(c);

    const yml = parse(await readFile(join(dir, 'out', 'deploy.yml'), 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(yml.method).toBe('gh-pages');
    expect(yml.slot).toBe('org-svc');
    expect(yml.pagesPath).toBe('org-svc');
    expect(yml.pagesRoot).toBe(false);
    expect(yml.deployCommand).toBe("sh ./gh-pages-deploy.sh 'org-svc' '@org/svc' '2.3.5'");
  });

  it('major: each major gets its own folder', async () => {
    await buildSite('dist');
    const handler = getDeployMethod('static-site', 'gh-pages')!;
    const c = siteCtx('major');
    await handler.copyFiles(c);
    await handler.generateDeployYml(c);

    const yml = parse(await readFile(join(dir, 'out', 'deploy.yml'), 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(yml.slot).toBe('org-svc-v2');
    expect(yml.pagesPath).toBe('org-svc/v2');
  });

  it('pagesRoot: empty path, singleton only', async () => {
    await buildSite('dist');
    const handler = getDeployMethod('static-site', 'gh-pages')!;
    const c = siteCtx('singleton', { pagesRoot: true });
    await handler.copyFiles(c);
    await handler.generateDeployYml(c);

    const yml = parse(await readFile(join(dir, 'out', 'deploy.yml'), 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(yml.pagesPath).toBe('');
    expect(yml.pagesRoot).toBe(true);
    expect(yml.deployCommand).toBe("sh ./gh-pages-deploy.sh '' '@org/svc' '2.3.5'");

    await expect(handler.generateDeployYml(siteCtx('major', { pagesRoot: true }))).rejects.toThrow(
      /only a singleton can own the Pages root/,
    );
  });

  it('reads directory and packDir from the artifact', async () => {
    await buildSite('app/dist/browser');
    const handler = getDeployMethod('static-site', 'gh-pages')!;
    const c = siteCtx('singleton', { directory: 'app', packDir: 'dist/browser' });
    await handler.copyFiles(c);
    expect(existsSync(join(dir, 'out', 'site', 'index.html'))).toBe(true);
  });

  it('fails with a hint when the site was never built', async () => {
    const handler = getDeployMethod('static-site', 'gh-pages')!;
    await expect(handler.copyFiles(siteCtx())).rejects.toThrow(/built site not found/);
  });

  it('supplies the site when an override folder only brought its own files', async () => {
    await buildSite('dist');
    const handler = getDeployMethod('static-site', 'gh-pages')!;
    const c = siteCtx();
    await mkdir(c.deployOutputDir, { recursive: true });
    await writeFile(join(c.deployOutputDir, 'CNAME'), 'example.com');
    await handler.generateDeployYml(c);
    expect(existsSync(join(dir, 'out', 'site', 'index.html'))).toBe(true);
  });
});

describe('pagesSlotPath', () => {
  it('is the deployment slot as a path', () => {
    expect(pagesSlotPath('@org/site', '2.3.5', 'singleton', false)).toBe('org-site');
    expect(pagesSlotPath('@org/site', '2.3.5', 'major', false)).toBe('org-site/v2');
    expect(pagesSlotPath('plain', '1.0.0', undefined, false)).toBe('plain');
    expect(pagesSlotPath('@org/site', '2.3.5', 'singleton', true)).toBe('');
  });
});
