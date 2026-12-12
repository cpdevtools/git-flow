import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { DockerResult, DockerRunner } from './swarm-rollout.js';

/**
 * Placement check, run before a swarm deploy starts: does every service in the
 * stack have a node it can run on right now?
 *
 * A node can take a service's tasks when it is Ready, its availability is active,
 * and it meets every one of the service's placement constraints. A service with
 * no such node is refused before `docker stack deploy` runs: otherwise swarm
 * accepts the spec, the tasks sit Pending ("no suitable node") and the deploy
 * only fails when the convergence wait times out, with no reason given. With a
 * stop-first update the old task is gone by then too.
 *
 * The rule is the one swarm applies, so it needs no special cases: workers all
 * drained blocks a worker-only service and not a manager-only one; a dead node
 * blocks nothing while another node qualifies.
 *
 * Memory is not part of it. A service without a reservation counts as 0 bytes
 * to swarm, so a full node still "qualifies", here as in the scheduler.
 */

export interface SwarmNode {
  id: string;
  hostname: string;
  /** `worker` or `manager`. */
  role: string;
  /** Lower-cased: ready, down, unknown, disconnected. */
  status: string;
  /** Lower-cased: active, pause, drain. */
  availability: string;
  addr: string;
  os: string;
  arch: string;
  labels: Record<string, string>;
  engineLabels: Record<string, string>;
}

export interface StackService {
  name: string;
  /** replicated, global, replicated-job or global-job. */
  mode: string;
  replicas: number;
  maxReplicasPerNode?: number;
  constraints: string[];
}

export interface ServicePlacement {
  service: StackService;
  /** Nodes it needs at the same time: 0 for zero replicas, more under max_replicas_per_node. */
  needed: number;
  /** Nodes meeting every constraint, whatever their state. */
  matching: SwarmNode[];
  /** Matching nodes that are Ready and active: the ones swarm will place on. */
  eligible: SwarmNode[];
}

export interface PlacementCheck {
  /** False when a service has too few eligible nodes, or the check could not run. */
  ok: boolean;
  nodes: SwarmNode[];
  /** Nodes that are not drained and not Ready: swarm is moving their tasks elsewhere. */
  notReady: SwarmNode[];
  /** Nodes drained on purpose. */
  drained: SwarmNode[];
  services: ServicePlacement[];
  /** Services with fewer eligible nodes than they need. */
  blocked: ServicePlacement[];
  /** Why the check could not run, when it could not. Fails closed. */
  error?: string;
}

// ── Nodes ────────────────────────────────────────────────────────────────────

const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '');
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strMap = (v: unknown): Record<string, string> =>
  v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]))
    : {};

/** Parse `docker node inspect` JSON (an array of nodes). */
export function parseNodeInspect(json: string): SwarmNode[] {
  const raw = JSON.parse(json) as unknown;
  if (!Array.isArray(raw)) throw new Error('docker node inspect did not return a list');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return raw.map((n: any) => ({
    id: str(n?.ID),
    hostname: str(n?.Description?.Hostname),
    role: lower(n?.Spec?.Role),
    status: lower(n?.Status?.State),
    availability: lower(n?.Spec?.Availability),
    addr: str(n?.Status?.Addr),
    os: str(n?.Description?.Platform?.OS),
    arch: str(n?.Description?.Platform?.Architecture),
    labels: strMap(n?.Spec?.Labels),
    engineLabels: strMap(n?.Description?.Engine?.Labels),
  }));
}

// ── Constraints ──────────────────────────────────────────────────────────────

export interface Constraint {
  key: string;
  op: '==' | '!=';
  value: string;
}

/** Parse one placement constraint, `key == value` or `key != value`. */
export function parseConstraint(raw: string): Constraint {
  const m = /^\s*([^=!\s]+)\s*(==|!=)\s*(.+?)\s*$/.exec(raw);
  if (!m) throw new Error(`placement constraint not understood: "${raw}"`);
  return { key: m[1]!, op: m[2] as '==' | '!=', value: m[3]! };
}

function ipv4ToInt(ip: string): number | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return undefined;
    n = n * 256 + Number(p);
  }
  return n;
}

function ipMatches(addr: string, exp: string): boolean {
  if (!exp.includes('/')) return addr.toLowerCase() === exp.toLowerCase();
  const [net, bitsText] = exp.split('/');
  const bits = Number(bitsText);
  const netInt = ipv4ToInt(net ?? '');
  if (netInt === undefined || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    throw new Error(`node.ip subnet not understood (only IPv4 subnets are checked): "${exp}"`);
  }
  const addrInt = ipv4ToInt(addr);
  if (addrInt === undefined) return false;
  const size = 2 ** (32 - bits);
  return Math.floor(addrInt / size) === Math.floor(netInt / size);
}

/**
 * Does a node meet a constraint? Mirrors swarmkit's matching: keys and values
 * compare case-insensitively, label names exactly, a missing label is an empty
 * value (so `!=` matches it), and a key swarm does not know matches no node.
 */
export function nodeMeets(node: SwarmNode, c: Constraint): boolean {
  const key = c.key.toLowerCase();
  let actual: string;

  if (key === 'node.ip') {
    const equal = ipMatches(node.addr, c.value);
    return c.op === '==' ? equal : !equal;
  }
  if (key === 'node.id') actual = node.id;
  else if (key === 'node.hostname') actual = node.hostname || node.id;
  else if (key === 'node.role') actual = node.role;
  else if (key === 'node.platform.os') actual = node.os;
  else if (key === 'node.platform.arch') actual = node.arch;
  else if (key.startsWith('node.labels.')) {
    actual = node.labels[c.key.slice('node.labels.'.length)] ?? '';
  } else if (key.startsWith('engine.labels.')) {
    actual = node.engineLabels[c.key.slice('engine.labels.'.length)] ?? '';
  } else return false;

  const equal = actual.toLowerCase() === c.value.toLowerCase();
  return c.op === '==' ? equal : !equal;
}

// ── Stack ────────────────────────────────────────────────────────────────────

/** Parse `docker stack config` output: the stack's services after merges and interpolation. */
export function parseStackConfig(yamlText: string): StackService[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc = parse(yamlText) as { services?: Record<string, any> } | null;
  const services = doc?.services;
  if (!services || typeof services !== 'object')
    throw new Error('the stack config has no services');

  return Object.entries(services).map(([name, svc]) => {
    const deploy = svc?.deploy ?? {};
    const mode = str(deploy.mode) || 'replicated';
    const replicas =
      deploy.replicas === undefined || deploy.replicas === null ? 1 : Number(deploy.replicas);
    if (!Number.isInteger(replicas) || replicas < 0) {
      throw new Error(`${name}: replicas not understood: ${String(deploy.replicas)}`);
    }
    const rawConstraints: unknown = deploy.placement?.constraints ?? [];
    if (
      !Array.isArray(rawConstraints) ||
      rawConstraints.some((c: unknown) => typeof c !== 'string')
    ) {
      throw new Error(`${name}: placement constraints are not a list of strings`);
    }
    const max = Number(deploy.placement?.max_replicas_per_node ?? 0);
    return {
      name,
      mode,
      replicas,
      ...(max > 0 ? { maxReplicasPerNode: max } : {}),
      constraints: rawConstraints as string[],
    };
  });
}

function nodesNeeded(s: StackService): number {
  if (s.mode === 'global' || s.mode === 'global-job') return 1;
  if (s.replicas === 0) return 0;
  return s.maxReplicasPerNode ? Math.ceil(s.replicas / s.maxReplicasPerNode) : 1;
}

// ── Judging ──────────────────────────────────────────────────────────────────

const failed = (error: string, nodes: SwarmNode[] = []): PlacementCheck => ({
  ok: false,
  nodes,
  notReady: [],
  drained: [],
  services: [],
  blocked: [],
  error,
});

/** Judge a stack against the swarm's nodes. Pure, so the rules are tested without a swarm. */
export function judgePlacement(services: StackService[], nodes: SwarmNode[]): PlacementCheck {
  if (nodes.length === 0) return failed('docker listed no swarm nodes');

  const drained = nodes.filter((n) => n.availability === 'drain');
  const notReady = nodes.filter((n) => n.availability !== 'drain' && n.status !== 'ready');

  let placements: ServicePlacement[];
  try {
    placements = services.map((service) => {
      const constraints = service.constraints.map(parseConstraint);
      const matching = nodes.filter((n) => constraints.every((c) => nodeMeets(n, c)));
      const eligible = matching.filter((n) => n.status === 'ready' && n.availability === 'active');
      return { service, needed: nodesNeeded(service), matching, eligible };
    });
  } catch (e) {
    return failed((e as Error).message, nodes);
  }

  const blocked = placements.filter((p) => p.eligible.length < p.needed);
  return { ok: blocked.length === 0, nodes, notReady, drained, services: placements, blocked };
}

// ── Running it ───────────────────────────────────────────────────────────────

/** Runs a shell command in a directory; used for `docker stack config`, which needs `.env` sourced. */
export type ShellRunner = (
  command: string,
  cwd: string,
  env?: Record<string, string>,
) => DockerResult;

const defaultDocker: DockerRunner = (args) => {
  const res = spawnSync('docker', args, { encoding: 'utf-8' });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
};

const defaultShell: ShellRunner = (command, cwd, env) => {
  const res = spawnSync('sh', ['-c', command], {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, ...env },
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
};

/**
 * Renders the stack files the swarm deploy command hands to `docker stack
 * deploy` (stack.yml plus the DEPLOY_STACK_ENV overlay, with `.env` sourced),
 * merged and interpolated by docker itself.
 */
export const STACK_CONFIG_COMMAND = [
  'set -a; [ -f ./.env ] && . ./.env; set +a;',
  'STACK_FILES="-c stack.yml";',
  'if [ -n "$DEPLOY_STACK_ENV" ]; then STACK_FILES="$STACK_FILES -c stack.$DEPLOY_STACK_ENV.yml"; fi;',
  'docker stack config $STACK_FILES',
].join(' ');

/**
 * Renders one job's stack file the way the job's deploy command hands it to
 * `docker stack deploy`: `jobs/<name>.yml`, plus `jobs/<name>.$DEPLOY_STACK_ENV.yml`
 * when that overlay exists (a missing job overlay is not an error).
 */
export function jobConfigCommand(name: string): string {
  const file = `jobs/${name}`;
  return [
    'set -a; [ -f ./.env ] && . ./.env; set +a;',
    `STACK_FILES="-c ${file}.yml";`,
    `if [ -n "$DEPLOY_STACK_ENV" ] && [ -f "${file}.$DEPLOY_STACK_ENV.yml" ]; then STACK_FILES="$STACK_FILES -c ${file}.$DEPLOY_STACK_ENV.yml"; fi;`,
    'docker stack config $STACK_FILES',
  ].join(' ');
}

const why = (res: DockerResult) => res.stderr.trim() || `exit ${res.status}`;

export interface PlacementCheckOptions {
  /** The extracted bundle (holds stack.yml, the overlays and .env). */
  workDir: string;
  /** Extra environment the deploy command gets. */
  env?: Record<string, string>;
  /**
   * The bundle's jobs (`DeployManifest.jobs`). Those with a `jobs/<name>.yml`
   * in the bundle are checked too, so a job no node can run fails up front
   * instead of timing out after the deploy has started.
   */
  jobs?: { name: string }[];
  docker?: DockerRunner;
  shell?: ShellRunner;
}

/**
 * Read the bundle's stack and the swarm's nodes, and judge them. Needs a
 * manager's docker socket, which is where the deploy gateway runs.
 */
export function checkSwarmPlacement(opts: PlacementCheckOptions): PlacementCheck {
  const docker = opts.docker ?? defaultDocker;
  const shell = opts.shell ?? defaultShell;

  const config = shell(STACK_CONFIG_COMMAND, opts.workDir, opts.env);
  if (config.status !== 0) return failed(`docker stack config failed: ${why(config)}`);
  let services: StackService[];
  try {
    services = parseStackConfig(config.stdout);
  } catch (e) {
    return failed((e as Error).message);
  }

  for (const job of opts.jobs ?? []) {
    if (!/^[a-z0-9-]+$/.test(job.name)) continue;
    if (!existsSync(join(opts.workDir, 'jobs', `${job.name}.yml`))) continue;
    const jobConfig = shell(jobConfigCommand(job.name), opts.workDir, opts.env);
    if (jobConfig.status !== 0) {
      return failed(`docker stack config failed for job ${job.name}: ${why(jobConfig)}`);
    }
    try {
      services = [...services, ...parseStackConfig(jobConfig.stdout)];
    } catch (e) {
      return failed(`job ${job.name}: ${(e as Error).message}`);
    }
  }

  const ids = docker(['node', 'ls', '-q']);
  if (ids.status !== 0) return failed(`docker node ls failed: ${why(ids)}`);
  const idList = ids.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (idList.length === 0) return failed('docker listed no swarm nodes');
  const inspect = docker(['node', 'inspect', ...idList]);
  if (inspect.status !== 0) return failed(`docker node inspect failed: ${why(inspect)}`);
  let nodes: SwarmNode[];
  try {
    nodes = parseNodeInspect(inspect.stdout);
  } catch (e) {
    return failed(`docker node inspect output not understood: ${(e as Error).message}`);
  }

  return judgePlacement(services, nodes);
}

/** Log lines describing a check, for the deploy log. */
export function describePlacementCheck(check: PlacementCheck): string[] {
  const lines: string[] = [];
  const name = (n: SwarmNode) => `${n.hostname || n.id} (${n.status}/${n.availability})`;
  const names = (ns: SwarmNode[]) => ns.map(name).join(', ');

  if (check.error) {
    lines.push(`✗ Could not check where the stack's services can run: ${check.error}.`);
    return lines;
  }
  if (check.drained.length > 0) lines.push(`  note: drained: ${names(check.drained)}`);
  if (check.notReady.length > 0) {
    lines.push(
      `  note: not Ready, swarm is moving their tasks to other nodes: ${names(check.notReady)}`,
    );
  }

  for (const p of check.blocked) {
    const s = p.service;
    const rule = s.constraints.length > 0 ? s.constraints.join(', ') : 'no constraints';
    if (p.matching.length === 0) {
      lines.push(`✗ ${s.name}: no node meets ${rule}.`);
    } else if (p.eligible.length === 0) {
      lines.push(`✗ ${s.name}: no node can take it. Nodes meeting ${rule}: ${names(p.matching)}.`);
    } else {
      lines.push(
        `✗ ${s.name}: needs ${p.needed} nodes (${s.replicas} replicas, at most ` +
          `${s.maxReplicasPerNode} per node), ${p.eligible.length} can take it: ${names(p.eligible)}.`,
      );
    }
  }

  if (check.blocked.length > 0) {
    lines.push(
      '  Swarm would accept the deploy and leave these tasks Pending. Bring a node back or set it ' +
        'active (`docker node update --availability active <node>`), then deploy again.',
    );
  } else {
    const usable = check.nodes.filter(
      (n) => n.status === 'ready' && n.availability === 'active',
    ).length;
    lines.push(
      `✓ All ${check.services.length} services have a node to run on ` +
        `(${usable} of ${check.nodes.length} swarm nodes Ready and active).`,
    );
  }
  return lines;
}
