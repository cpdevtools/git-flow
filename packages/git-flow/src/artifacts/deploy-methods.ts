/**
 * Deploy method handler registry
 *
 * Mirrors the artifact-type registry but maps (artifactType × method) pairs to
 * a two-phase handler:
 *
 *   copyFiles        — copies source files (docker-compose.yml, stack.yml, …)
 *                      into deployOutputDir
 *   generateDeployYml — writes deploy.yml with at least a deployCommand field
 *
 * The two-method split is required for the folder fall-through path:
 * when a project places custom source files in .deploy/{method}/ but omits
 * deploy.yml, the orchestrator copies the folder then calls generateDeployYml
 * to supplement the missing manifest.
 *
 * Supplied from a plugin manifest:
 *   export default {
 *     name: '@org/git-flow-plugin-k8s',
 *     deployMethods: [{ artifactType: 'docker-image', method: 'k8s', handler }],
 *   } satisfies GitFlowPlugin;
 */

import type { Artifact } from '@cpdevtools/ts-dev-utilities/artifacts';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { ProviderRegistry, type PluginAnchor } from './provider-registry.js';
import { deploymentSlot, majorVersion, safeName, type VersioningStrategy } from './slot.js';

/**
 * Upsert variables into the bundle's `.env`.
 *
 * `docker compose` auto-loads `.env` from the project directory — which is the
 * bundle extraction dir, since runDeploy spawns deployCommand with cwd set there.
 * `docker stack deploy` does NOT auto-load `.env`, so the swarm deployCommand
 * explicitly sources it with `. ./.env` first.
 *
 * Existing keys are replaced and unrelated lines preserved, so a project shipping
 * its own `.env` in a .deploy/{method}/ override folder isn't clobbered.
 */
async function upsertDeployEnv(
  deployOutputDir: string,
  vars: Record<string, string>,
): Promise<void> {
  const envPath = join(deployOutputDir, '.env');
  const existing = existsSync(envPath) ? await readFile(envPath, 'utf8') : '';
  const kept = existing
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .filter((line) => !Object.keys(vars).some((k) => line.startsWith(`${k}=`)));
  const added = Object.entries(vars).map(([k, v]) => `${k}=${v}`);
  await writeFile(envPath, [...kept, ...added].join('\n') + '\n');
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface DeployMethodContext {
  /** Absolute path to the project root */
  projectCwd: string;
  /**
   * Absolute path to the workspace root, so a handler can reach files outside
   * its own project without guessing at `..` depth.
   */
  workspaceRoot: string;
  /** Absolute path to the deploy output directory for this method */
  deployOutputDir: string;
  /** Package name (e.g. '@org/my-app') */
  projectName: string;
  /** Package version (e.g. '1.2.3') */
  version: string;
  /** Deploy method name (e.g. 'compose', 'swarm', 'node') */
  method: string;
  /**
   * Versioning strategy for this artifact ('singleton' | 'major'). Drives the
   * deployment slot baked into resource names. Defaults to 'singleton'.
   */
  versioning?: VersioningStrategy;
  /**
   * Shared stack this artifact deploys into, when it does not get one of its
   * own. Set means other services live alongside it and must survive teardown.
   */
  stack?: string;
  /**
   * The artifact entry being deployed, as declared in release-artifacts.yml.
   * A handler reads its type-specific keys from here (where the built site
   * lives, whether it owns the Pages root, …).
   */
  artifact?: Artifact;
}

export interface DeployMethodHandler {
  /**
   * Copy source files from projectCwd into deployOutputDir.
   *
   * Skipped when the .deploy/{method}/ folder override is in use (the
   * orchestrator copies the folder's files instead). Only generateDeployYml
   * is called in that fall-through scenario.
   */
  copyFiles(ctx: DeployMethodContext): Promise<void>;

  /**
   * Write deploy.yml (with at minimum deployCommand) into deployOutputDir.
   *
   * Called after copyFiles on the full path, or alone when the folder
   * override provided source files but no deploy.yml.
   */
  generateDeployYml(ctx: DeployMethodContext): Promise<void>;

  /**
   * Whether this method can run two majors of the same service side by side
   * (`versioning: major`).
   *
   * A capability rather than a hardcoded method-name check in the orchestrator,
   * so a plugin can support it without being added to a list inside git-flow.
   * Defaults to false: parallel majors require the handler to derive every
   * shared identity — service name, published ports, volume names — from the
   * deployment slot, and one that has not done that work would silently collide
   * with the major already deployed.
   */
  supportsParallelMajors?: boolean;

  /**
   * Bundle-relative globs the pack-time template pass must not render.
   *
   * For a method that ships payload files alongside its manifest — a built
   * site, vendored assets — where a stray `@{` in minified code would otherwise
   * be parsed as a template. Merged with the artifact's own `templateIgnore`.
   */
  templateIgnore?: readonly string[];
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * Keyed `artifactType.method`, because a deploy method is never global — 'swarm'
 * means something different for a docker artifact than it would for any other.
 * The provider dimension is handled by ProviderRegistry.
 */
const deployMethodRegistry = new ProviderRegistry<DeployMethodHandler>('deploy method');

const methodKey = (artifactType: string, method: string) => `${artifactType}.${method}`;

/**
 * Register a deploy method handler for a given artifact type.
 *
 * The low-level primitive applyPlugin calls; built-ins and installed plugins
 * both arrive through a manifest. `provider` and `anchor` are required — an
 * anonymous registration would impersonate git-flow and dodge conflict
 * detection.
 */
export function registerDeployMethod(
  artifactType: string,
  method: string,
  handler: DeployMethodHandler,
  provider: string,
  anchor: PluginAnchor,
): void {
  deployMethodRegistry.register(methodKey(artifactType, method), handler, provider, anchor);
}

/**
 * Look up a deploy method handler.  Returns undefined if none is registered.
 *
 * Throws when two plugins at the same level supply the method and `provider`
 * does not say which to use.
 */
export function getDeployMethod(
  artifactType: string,
  method: string,
  provider?: string,
): DeployMethodHandler | undefined {
  return deployMethodRegistry.resolve(methodKey(artifactType, method), provider);
}

/**
 * List all registered method names for an artifact type.
 * Useful for error messages when a requested method is not registered.
 */
export function listDeployMethods(artifactType: string): string[] {
  const prefix = `${artifactType}.`;
  return deployMethodRegistry
    .keys()
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length));
}

/** Packages supplying a given method — for disambiguation error messages. */
export function listDeployMethodProviders(artifactType: string, method: string): string[] {
  return deployMethodRegistry.providersOf(methodKey(artifactType, method));
}

// ---------------------------------------------------------------------------
// Built-in handlers
//
// Exported as manifest entries rather than self-registering, so they reach the
// registry through applyPlugin exactly like an installed plugin's do.
// ---------------------------------------------------------------------------

// ── docker.compose ─────────────────────────────────────────────────────────
export const dockerCompose: DeployMethodHandler = {
  supportsParallelMajors: true,
  async copyFiles({ projectCwd, deployOutputDir }) {
    const composeFile = join(projectCwd, 'docker-compose.yml');
    if (!existsSync(composeFile)) {
      throw new Error(`docker.compose: docker-compose.yml not found in ${projectCwd}`);
    }
    await mkdir(deployOutputDir, { recursive: true });
    await copyFile(composeFile, join(deployOutputDir, 'docker-compose.yml'));
    // Copy docker-compose.*.yml override files
    const all = await readdir(projectCwd);
    for (const file of all) {
      if (
        file.startsWith('docker-compose.') &&
        file.endsWith('.yml') &&
        file !== 'docker-compose.yml'
      ) {
        await copyFile(join(projectCwd, file), join(deployOutputDir, file));
      }
    }
  },
  async generateDeployYml({ deployOutputDir, projectName, version, versioning }) {
    // Pin a stable compose project name to the deployment slot so `up` (run from
    // the /tmp/<releaseId> extraction dir) and `down` (run later from the saved
    // bundle dir on a mode change) refer to the SAME project. Without this the
    // project name defaults to the extraction dir basename and orphans containers.
    const slot = deploymentSlot(projectName, version, versioning);
    // Pin the image to THIS release. Compose files reference
    // ${DEPLOY_IMAGE_TAG} with no default, so a missing tag fails loudly rather
    // than silently deploying whatever `latest` happens to point at.
    await upsertDeployEnv(deployOutputDir, { DEPLOY_IMAGE_TAG: version });
    await writeFile(
      join(deployOutputDir, 'deploy.yml'),
      stringify({
        method: 'compose',
        slot,
        versioning: versioning ?? 'singleton',
        // --force-recreate: a previous failed `up` (e.g. the port was still held
        // during a mode change) leaves a container stuck in `Created` state.
        // A later `up` REUSES that stale container and starts it without its
        // host port mapping ever being established — the service then runs but
        // is unreachable, so the deploy "succeeds" while health checks fail.
        // Recreating unconditionally keeps each deploy deterministic.
        deployCommand: `echo "$GITHUB_TOKEN" | docker login ghcr.io -u token --password-stdin 2>/dev/null; docker compose -p ${slot} pull && docker compose -p ${slot} up -d --force-recreate --remove-orphans`,
        teardownCommand: `docker compose -p ${slot} down`,
      }),
    );
  },
};

// ── docker.swarm ───────────────────────────────────────────────────────────

/**
 * Environment variable naming the `stack.<env>.yml` overlay to merge, if any.
 */
export const SWARM_STACK_ENV_VAR = 'DEPLOY_STACK_ENV';

/**
 * Swarm deploy command baked into every generated deploy.yml.
 *
 * `@{ STACK }` is resolved at pack time; `$DEPLOY_STACK_ENV` is resolved by the
 * shell at deploy time, so one bundle can target several environments.
 */
export const SWARM_DEPLOY_COMMAND = [
  'set -a && . ./.env && set +a',
  '&& echo "$GITHUB_TOKEN" | docker login ghcr.io -u token --password-stdin 2>/dev/null;',
  'STACK_FILES="-c stack.yml";',
  `if [ -n "$${SWARM_STACK_ENV_VAR}" ]; then`,
  `[ -f "stack.$${SWARM_STACK_ENV_VAR}.yml" ] ||`,
  `{ echo "deploy: stack.$${SWARM_STACK_ENV_VAR}.yml not found in bundle" >&2; exit 1; };`,
  `STACK_FILES="$STACK_FILES -c stack.$${SWARM_STACK_ENV_VAR}.yml";`,
  'fi;',
  'docker stack deploy --with-registry-auth $STACK_FILES @{ STACK }',
].join(' ');

// ── docker.swarm jobs ──────────────────────────────────────────────────────

/**
 * Folder (in the project and in the bundle) holding a swarm service's jobs:
 * one-shot `replicated-job` services the deploy side runs, in name order, before
 * the service itself is deployed. A failed job stops the deploy, so the running
 * version is left as it was.
 */
export const SWARM_JOBS_DIR = 'jobs';

/** A job's name: lowercase kebab, so `<name>.<env>.yml` overlays stay unambiguous. */
const JOB_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** One entry of the manifest's `jobs` list. */
export interface SwarmDeployJob {
  name: string;
  deployCommand: string;
  swarmService: string;
}

/**
 * Deploy command for one job of a swarm service. The same steps as
 * SWARM_JOB_DEPLOY_COMMAND, on `jobs/<name>.yml` and the service
 * `@{ STACK_SERVICE_ID }_<name>`, with two differences:
 *   - the `jobs/<name>.$DEPLOY_STACK_ENV.yml` overlay is merged when it exists
 *     and skipped when it does not (a job often needs no per-env settings);
 *   - a failed `docker stack deploy` or forced update fails the command, since
 *     the wait that follows would otherwise read the previous run's result.
 */
export function swarmJobDeployCommand(name: string): string {
  const file = `${SWARM_JOBS_DIR}/${name}`;
  const service = `@{ STACK_SERVICE_ID }_${name}`;
  return [
    'set -a && . ./.env && set +a',
    '&& echo "$GITHUB_TOKEN" | docker login ghcr.io -u token --password-stdin 2>/dev/null;',
    `STACK_FILES="-c ${file}.yml";`,
    `if [ -n "$${SWARM_STACK_ENV_VAR}" ] && [ -f "${file}.$${SWARM_STACK_ENV_VAR}.yml" ]; then`,
    `STACK_FILES="$STACK_FILES -c ${file}.$${SWARM_STACK_ENV_VAR}.yml";`,
    'fi;',
    `if docker service inspect ${service} >/dev/null 2>&1; then PRE=1; else PRE=0; fi;`,
    'docker stack deploy --with-registry-auth $STACK_FILES @{ STACK } || exit 1;',
    `if [ "$PRE" = 1 ]; then docker service update --force --detach ${service} || exit 1; fi`,
  ].join(' ');
}

/** The service key a job file must use, before rendering. */
const jobServiceKey = (name: string) => new RegExp(`^@\\{\\s*SERVICE_ID\\s*\\}_${name}$`);

function readJobServices(dir: string, file: string): Record<string, unknown> | undefined {
  const path = `${SWARM_JOBS_DIR}/${file}`;
  let doc: unknown;
  try {
    doc = parse(readFileSync(join(dir, file), 'utf-8'));
  } catch (e) {
    throw new Error(
      `docker.swarm: ${path} is not valid YAML: ${(e as Error).message}\n` +
        `A key starting with '@' must be quoted, e.g. '@{ SERVICE_ID }_<name>'.`,
    );
  }
  const services = (doc as { services?: unknown } | null)?.services;
  if (services === undefined || services === null) return undefined;
  if (typeof services !== 'object' || Array.isArray(services)) {
    throw new Error(`docker.swarm: ${path}: services must be a map of service names`);
  }
  return services as Record<string, unknown>;
}

/**
 * Find and check the jobs in a bundle's `jobs/` folder: `<name>.yml` is a job,
 * `<name>.<env>.yml` an overlay of it. Each job holds exactly one service, keyed
 * `'@{ SERVICE_ID }_<name>'`, with `deploy.mode: replicated-job`. Returns the
 * manifest entries in name order; throws, naming the file, on anything else.
 */
export async function collectSwarmJobs(deployOutputDir: string): Promise<SwarmDeployJob[]> {
  const dir = join(deployOutputDir, SWARM_JOBS_DIR);
  if (!existsSync(dir)) return [];

  const files = (await readdir(dir)).filter((f) => f.endsWith('.yml')).sort();
  const names = files.filter((f) => !f.slice(0, -'.yml'.length).includes('.'));
  const overlays = files.filter((f) => f.slice(0, -'.yml'.length).includes('.'));

  const jobs: SwarmDeployJob[] = [];
  for (const file of names) {
    const name = file.slice(0, -'.yml'.length);
    const path = `${SWARM_JOBS_DIR}/${file}`;
    if (!JOB_NAME.test(name)) {
      throw new Error(
        `docker.swarm: ${path}: a job's name must be lowercase kebab-case (a-z, 0-9 and '-').`,
      );
    }
    const services = readJobServices(dir, file) ?? {};
    const keys = Object.keys(services);
    const expected = `'@{ SERVICE_ID }_${name}'`;
    if (keys.length !== 1) {
      throw new Error(
        `docker.swarm: ${path} must hold exactly one service, keyed ${expected}; ` +
          `it has ${keys.length}${keys.length > 0 ? ` (${keys.join(', ')})` : ''}.`,
      );
    }
    const key = keys[0]!;
    if (!jobServiceKey(name).test(key)) {
      throw new Error(
        `docker.swarm: ${path}: the service must be keyed ${expected}, not '${key}'. ` +
          `The deploy waits on the swarm service @{ STACK_SERVICE_ID }_${name}.`,
      );
    }
    const mode = (services[key] as { deploy?: { mode?: unknown } } | null)?.deploy?.mode;
    if (mode !== 'replicated-job') {
      throw new Error(
        `docker.swarm: ${path}: the service needs deploy.mode: replicated-job` +
          `${mode === undefined ? '' : `, not ${String(mode)}`}.`,
      );
    }
    jobs.push({
      name,
      deployCommand: swarmJobDeployCommand(name),
      swarmService: `@{ STACK_SERVICE_ID }_${name}`,
    });
  }

  for (const file of overlays) {
    const name = file.slice(0, file.indexOf('.'));
    const path = `${SWARM_JOBS_DIR}/${file}`;
    if (!jobs.some((j) => j.name === name)) {
      throw new Error(
        `docker.swarm: ${path} is an overlay of a job '${name}', but there is no ${SWARM_JOBS_DIR}/${name}.yml.`,
      );
    }
    const stray = Object.keys(readJobServices(dir, file) ?? {}).filter(
      (k) => !jobServiceKey(name).test(k),
    );
    if (stray.length > 0) {
      throw new Error(
        `docker.swarm: ${path} may only change the job's own service '@{ SERVICE_ID }_${name}'; ` +
          `it also has ${stray.join(', ')}.`,
      );
    }
  }

  return jobs.sort((a, b) => a.name.localeCompare(b.name));
}

export const dockerSwarm: DeployMethodHandler = {
  supportsParallelMajors: true,
  async copyFiles({ projectCwd, deployOutputDir }) {
    await copySwarmStackFiles(projectCwd, deployOutputDir);
    // jobs/ — the service's jobs and their overlays, run before each deploy.
    const jobsDir = join(projectCwd, SWARM_JOBS_DIR);
    if (existsSync(jobsDir)) {
      await cp(jobsDir, join(deployOutputDir, SWARM_JOBS_DIR), { recursive: true });
    }
  },
  async generateDeployYml({ deployOutputDir, projectName, version, versioning, stack }) {
    await upsertDeployEnv(deployOutputDir, { DEPLOY_IMAGE_TAG: version });
    const jobs = await collectSwarmJobs(deployOutputDir);
    const jobServices = jobs.map((j) => j.swarmService).join(' ');
    await writeFile(
      join(deployOutputDir, 'deploy.yml'),
      stringify({
        method: 'swarm',
        slot: deploymentSlot(projectName, version, versioning),
        versioning: versioning ?? 'singleton',
        // @{ SERVICE_ID } and @{ STACK } are rendered at pack time by
        // renderDeployTemplates — they resolve correctly in YAML map keys
        // (where runtime ${VAR} interpolation does not work) and let
        // projects use them in stack.yml service names too.
        //
        // DEPLOY_STACK_ENV merges stack.<env>.yml over stack.yml. Docker only
        // creates the config/secret objects declared in the files it is given, so
        // per-env objects belong in an overlay: declaring every env in stack.yml
        // would create all of them on every deploy regardless of which is mounted.
        // A named-but-missing overlay is fatal — silently deploying without an
        // env's configs is worse than failing.
        //
        // --with-registry-auth ships the manager's registry credentials to the
        // nodes along with the service spec. Deploys land on a manager but the
        // tasks run on workers, which have no login of their own — without it a
        // private/internal image pull fails on every worker while the deploy
        // itself reports success.
        deployCommand: SWARM_DEPLOY_COMMAND,
        // The docker service name (`docker service ls`), rendered at pack time.
        // The deploy side waits on this for the rolling update to converge.
        swarmService: `@{ STACK_SERVICE_ID }`,
        // A shared stack holds other services, so removing it would take them
        // down too; drop just this service instead, and its jobs. A job that
        // never ran has no service to remove, which is not a failure.
        teardownCommand: stack
          ? `docker service rm @{ STACK_SERVICE_ID }` +
            (jobs.length > 0 ? ` && (docker service rm ${jobServices} >/dev/null 2>&1 || true)` : '')
          : `docker stack rm @{ STACK }`,
        // Run in name order, each to completion, before deployCommand.
        ...(jobs.length > 0 ? { jobs } : {}),
      }),
    );
  },
};

/** stack.yml and its stack.<env>.yml overlays, from the project into the bundle. */
async function copySwarmStackFiles(projectCwd: string, deployOutputDir: string): Promise<void> {
  const stackFile = join(projectCwd, 'stack.yml');
  if (!existsSync(stackFile)) {
    throw new Error(`docker.swarm: stack.yml not found in ${projectCwd}`);
  }
  await mkdir(deployOutputDir, { recursive: true });
  await copyFile(stackFile, join(deployOutputDir, 'stack.yml'));
  // stack.<env>.yml overlays — the deployCommand merges one of these on top of
  // stack.yml when DEPLOY_STACK_ENV names it.
  const all = await readdir(projectCwd);
  for (const file of all) {
    if (file.startsWith('stack.') && file.endsWith('.yml') && file !== 'stack.yml') {
      await copyFile(join(projectCwd, file), join(deployOutputDir, file));
    }
  }
}

/**
 * Deploy command for a one-shot swarm job (`deploy.mode: global-job` /
 * `replicated-job`). Same as SWARM_DEPLOY_COMMAND, but re-runs the job on every
 * deploy with no double-run on first create:
 *   - a brand-new service: `docker stack deploy` starts the job once;
 *   - an existing service: `docker stack deploy` reconciles the spec (which
 *     alone does NOT re-run a completed job), then `docker service update
 *     --force` starts exactly one fresh iteration.
 * `--detach` returns immediately; the deploy side waits for the run to complete
 * (waitForSwarmJobCompletion), so a failed job fails the deploy.
 */
export const SWARM_JOB_DEPLOY_COMMAND = [
  'set -a && . ./.env && set +a',
  '&& echo "$GITHUB_TOKEN" | docker login ghcr.io -u token --password-stdin 2>/dev/null;',
  'STACK_FILES="-c stack.yml";',
  `if [ -n "$${SWARM_STACK_ENV_VAR}" ]; then`,
  `[ -f "stack.$${SWARM_STACK_ENV_VAR}.yml" ] ||`,
  `{ echo "deploy: stack.$${SWARM_STACK_ENV_VAR}.yml not found in bundle" >&2; exit 1; };`,
  `STACK_FILES="$STACK_FILES -c stack.$${SWARM_STACK_ENV_VAR}.yml";`,
  'fi;',
  'if docker service inspect @{ STACK_SERVICE_ID } >/dev/null 2>&1; then PRE=1; else PRE=0; fi;',
  'docker stack deploy --with-registry-auth $STACK_FILES @{ STACK };',
  '[ "$PRE" = 1 ] && docker service update --force --detach @{ STACK_SERVICE_ID } || true',
].join(' ');

/**
 * docker.swarm-job — a dedicated one-shot job bundle. Identical packing to
 * dockerSwarm (stack.yml + overlays), but the deploy waits for the job's tasks
 * to run to completion (exit 0 = success, any task fails = failure) instead of
 * for a long-running rolling update to converge.
 */
export const dockerSwarmJob: DeployMethodHandler = {
  supportsParallelMajors: true,
  // stack.yml and its overlays only: jobs/ belongs to a swarm service.
  async copyFiles({ projectCwd, deployOutputDir }) {
    await copySwarmStackFiles(projectCwd, deployOutputDir);
  },
  async generateDeployYml({ deployOutputDir, projectName, version, versioning, stack }) {
    await upsertDeployEnv(deployOutputDir, { DEPLOY_IMAGE_TAG: version });
    await writeFile(
      join(deployOutputDir, 'deploy.yml'),
      stringify({
        method: 'swarm-job',
        slot: deploymentSlot(projectName, version, versioning),
        versioning: versioning ?? 'singleton',
        deployCommand: SWARM_JOB_DEPLOY_COMMAND,
        // The docker service name (`docker service ls`), rendered at pack time.
        // The deploy side polls this service's .ServiceStatus for job completion.
        swarmService: `@{ STACK_SERVICE_ID }`,
        teardownCommand: stack
          ? `docker service rm @{ STACK_SERVICE_ID }`
          : `docker stack rm @{ STACK }`,
      }),
    );
  },
};

// ── npm.node ───────────────────────────────────────────────────────────────

/**
 * Restart supervisor bundled into every npm.node deploy (written as restart.sh).
 *
 * The pm2 restart swaps the service onto the freshly-installed version, which
 * KILLS this very process (the service is what's running the deploy). To
 * survive, the supervisor re-execs itself in a new session (setsid) and appends
 * ALL output — plus the terminal EXIT line — to the release's deploy.log, the
 * same file the deploy service streams/tails, so the restart + health
 * verification stay visible in the workflow via the reconnect mechanism.
 *
 * The script lives as a real shell file (src/artifacts/restart.sh) so it gets
 * shellcheck + syntax highlighting and avoids template-literal escaping bugs.
 * It's read verbatim at runtime and written into each deploy bundle. tsup copies
 * it next to dist/artifacts/index.js (see tsup.config.ts) so __dirname resolves
 * it in both source (tsx, loaded as cjs) and built (dist cjs) execution.
 */
let cachedRestartScript: string | undefined;
function loadRestartScript(): string {
  if (cachedRestartScript === undefined) {
    cachedRestartScript = readFileSync(join(__dirname, 'restart.sh'), 'utf8');
  }
  return cachedRestartScript;
}

const npmNode: DeployMethodHandler = {
  async copyFiles({ projectCwd, deployOutputDir }) {
    const ecoFile = join(projectCwd, 'ecosystem.config.js');
    if (!existsSync(ecoFile)) {
      throw new Error(`npm.node: ecosystem.config.js not found in ${projectCwd}`);
    }
    await mkdir(deployOutputDir, { recursive: true });
    await copyFile(ecoFile, join(deployOutputDir, 'ecosystem.config.js'));
  },
  async generateDeployYml({ deployOutputDir, projectName, version }) {
    const configAuth = [
      `npm config set "//npm.pkg.github.com/:_authToken" "$GITHUB_TOKEN"`,
      `npm config set @cpdevtools:registry https://npm.pkg.github.com`,
    ].join(' && ');
    // Install into a user-writable prefix (defaults to ~/.npm-global, matching
    // the self-installer) so the unprivileged service user can update itself
    // without EACCES on the root-owned global node_modules. GITFLOW_NPM_PREFIX
    // (exported by the service) overrides the default.
    const prefixExpr = `NPM_PREFIX="\${GITFLOW_NPM_PREFIX:-$HOME/.npm-global}"`;
    const installCmd = `npm install -g --prefix "$NPM_PREFIX" ${projectName}@${version}`;
    // restart.sh supervises the pm2 restart: it survives the restart that kills
    // this process, appends ALL output plus the terminal EXIT line to the
    // release's deploy.log (never /dev/null), and verifies /status reports the
    // new version. The service tails that same deploy.log to finalize the deploy.
    // The script is a real shell asset (src/artifacts/restart.sh), read verbatim.
    await writeFile(join(deployOutputDir, 'restart.sh'), loadRestartScript());
    await writeFile(
      join(deployOutputDir, 'deploy.yml'),
      stringify({
        method: 'node',
        // node is singleton-only for now (parallel-major deferred): the pm2 app
        // identity lives in the author's ecosystem.config.js. Teardown stops
        // exactly the apps that file defined, run from the saved bundle dir.
        slot: deploymentSlot(projectName, version, 'singleton'),
        versioning: 'singleton',
        deployCommand: `${prefixExpr} && ${configAuth} && ${installCmd} && echo "▸ Service updated; restarting (supervised)..." && sh ./restart.sh "${version}"`,
        // Stop (not delete) so the app stays REGISTERED with pm2: rollback and
        // the restart supervisor revive it by name, reusing the absolute script
        // path pm2 recorded at first start (the bundle's ecosystem.config.js only
        // has a relative path). `pm2 delete` breaks that with "Process not found".
        teardownCommand: `pm2 stop ecosystem.config.js`,
      }),
    );
  },
};

// ── static-site.gh-pages ───────────────────────────────────────────────────

/**
 * Where a static-site artifact lands on the `gh-pages` branch, relative to the
 * environment prefix: the deployment slot expressed as a path.
 *
 *   singleton → `org-site/`
 *   major     → `org-site/v2/`
 *   pagesRoot → `` (the site's files sit directly in the prefix directory)
 *
 * Two majors never share a folder, which is what lets the method declare
 * supportsParallelMajors.
 */
export function pagesSlotPath(
  projectName: string,
  version: string,
  versioning: VersioningStrategy | undefined,
  pagesRoot: boolean,
): string {
  if (pagesRoot) return '';
  const base = safeName(projectName);
  return versioning === 'major' ? `${base}/v${majorVersion(version)}` : base;
}

/** Subdirectory of the bundle holding the built site. */
export const GH_PAGES_SITE_DIR = 'site';

let cachedGhPagesScript: string | undefined;
function loadGhPagesScript(): string {
  if (cachedGhPagesScript === undefined) {
    cachedGhPagesScript = readFileSync(join(__dirname, 'gh-pages-deploy.sh'), 'utf8');
  }
  return cachedGhPagesScript;
}

function staticSiteSourceDir(ctx: DeployMethodContext): string {
  const artifact = (ctx.artifact ?? {}) as { directory?: unknown; packDir?: unknown };
  const directory = typeof artifact.directory === 'string' ? artifact.directory : '.';
  const packDir = typeof artifact.packDir === 'string' ? artifact.packDir : 'dist';
  return join(ctx.projectCwd, directory, packDir);
}

async function copySiteIntoBundle(ctx: DeployMethodContext): Promise<void> {
  const source = staticSiteSourceDir(ctx);
  if (!existsSync(source)) {
    throw new Error(
      `static-site.gh-pages: built site not found at ${source}.\n` +
        `The project's github.actions.build must produce it before pack runs; ` +
        `point 'directory' / 'packDir' at where the build emits.`,
    );
  }
  await mkdir(ctx.deployOutputDir, { recursive: true });
  await cp(source, join(ctx.deployOutputDir, GH_PAGES_SITE_DIR), { recursive: true });
}

/**
 * Publishes a static-site artifact to the repo's `gh-pages` branch.
 *
 * Unlike the docker/node methods there is no persistent host: the bundle is
 * meant to be fetched and run inside the dispatched deploy workflow, whose
 * GITHUB_TOKEN carries the push rights. The environment contributes only a
 * prefix through the usual KEY=VAL deploy env:
 *
 *   GH_PAGES_DEST  — subdirectory for non-production targets (`env/dev`);
 *                    production sets nothing and lands at the branch root
 *   PAGES_ROOT     — URL path Pages serves the branch at; defaults to
 *                    `/<repo>`, set empty for a custom domain or user site
 *
 * The site's `<base href>` is rewritten at deploy time from those two plus the
 * slot path, so the project builds with its default base and never has to know
 * where it will be served from.
 */
export const ghPages: DeployMethodHandler = {
  supportsParallelMajors: true,
  // The site is payload, not templates: minified chunks are never rendered.
  templateIgnore: [`${GH_PAGES_SITE_DIR}/**`],
  async copyFiles(ctx) {
    await copySiteIntoBundle(ctx);
  },
  async generateDeployYml(ctx) {
    const { deployOutputDir, projectName, version, versioning } = ctx;
    const pagesRoot = (ctx.artifact as { pagesRoot?: unknown } | undefined)?.pagesRoot === true;
    if (pagesRoot && versioning === 'major') {
      throw new Error(
        `static-site.gh-pages: '${projectName}' sets pagesRoot with versioning: major.\n` +
          `A root site has no version folder to live in — only a singleton can own the Pages root.`,
      );
    }
    // An override folder that supplied its own files but no deploy.yml still
    // needs the site in the bundle.
    if (!existsSync(join(deployOutputDir, GH_PAGES_SITE_DIR))) {
      await copySiteIntoBundle(ctx);
    }
    const pagesPath = pagesSlotPath(projectName, version, versioning, pagesRoot);
    await writeFile(join(deployOutputDir, 'gh-pages-deploy.sh'), loadGhPagesScript());
    await writeFile(
      join(deployOutputDir, 'deploy.yml'),
      stringify({
        method: 'gh-pages',
        slot: deploymentSlot(projectName, version, versioning),
        versioning: versioning ?? 'singleton',
        // Where the site lands under the environment prefix ('' = the prefix
        // itself, i.e. the branch root in production).
        pagesPath,
        pagesRoot,
        deployCommand: `sh ./gh-pages-deploy.sh '${pagesPath}' '${projectName}' '${version}'`,
      }),
    );
  },
};

/**
 * The deploy methods git-flow ships with, as a manifest fragment.
 *
 * compose and swarm derive every shared identity — service name, volumes,
 * config objects — from the deployment slot, so two majors can run side by side.
 * node does not: pm2 process identity and port binding are author-controlled, so
 * a second major would collide with the first.
 */
export const builtinDeployMethods: Array<{
  artifactType: string;
  method: string;
  handler: DeployMethodHandler;
}> = [
  { artifactType: 'docker-image', method: 'compose', handler: dockerCompose },
  { artifactType: 'docker-image', method: 'swarm', handler: dockerSwarm },
  { artifactType: 'docker-image', method: 'swarm-job', handler: dockerSwarmJob },
  { artifactType: 'npm', method: 'node', handler: npmNode },
];
