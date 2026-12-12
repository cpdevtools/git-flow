import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkSwarmPlacement,
  describePlacementCheck,
  judgePlacement,
  nodeMeets,
  parseConstraint,
  parseNodeInspect,
  parseStackConfig,
  STACK_CONFIG_COMMAND,
  jobConfigCommand,
  type StackService,
  type SwarmNode,
} from './swarm-placement.js';
import type { DockerRunner } from './swarm-rollout.js';

const node = (
  hostname: string,
  role: 'manager' | 'worker',
  status = 'ready',
  availability = 'active',
  extra: Partial<SwarmNode> = {},
): SwarmNode => ({
  id: `id-${hostname}`,
  hostname,
  role,
  status,
  availability,
  addr: '10.0.130.1',
  os: 'linux',
  arch: 'x86_64',
  labels: {},
  engineLabels: {},
  ...extra,
});

const service = (
  name: string,
  constraints: string[],
  extra: Partial<StackService> = {},
): StackService => ({
  name,
  mode: 'replicated',
  replicas: 1,
  constraints,
  ...extra,
});

// Three managers and three workers, like Ideal DEV.
const managers = [node('dev0', 'manager'), node('dev1', 'manager'), node('dev2', 'manager')];
const workers = (...states: [string, string][]) =>
  states.map(([status, availability], i) => node(`dev${i + 3}`, 'worker', status, availability));

const onWorkers = service('tempo', ['node.role == worker']);
const onManagers = service('deploy-gateway', ['node.role == manager'], { mode: 'global' });

describe('parseConstraint / nodeMeets', () => {
  const dev4 = node('dock-idl-dev4', 'worker', 'ready', 'active', { labels: { zone: 'on' } });

  it('matches roles, hostnames and labels the way swarm does', () => {
    expect(nodeMeets(dev4, parseConstraint('node.role == worker'))).toBe(true);
    expect(nodeMeets(dev4, parseConstraint('node.role==manager'))).toBe(false);
    expect(nodeMeets(dev4, parseConstraint('node.hostname == DOCK-IDL-DEV4'))).toBe(true);
    expect(nodeMeets(dev4, parseConstraint('node.hostname != dock-idl-dev4'))).toBe(false);
    expect(nodeMeets(dev4, parseConstraint('node.labels.zone == on'))).toBe(true);
  });

  it('treats a missing label as empty, so != matches it', () => {
    expect(nodeMeets(dev4, parseConstraint('node.labels.gpu == true'))).toBe(false);
    expect(nodeMeets(dev4, parseConstraint('node.labels.gpu != true'))).toBe(true);
  });

  it('matches node.ip exactly or by IPv4 subnet', () => {
    expect(nodeMeets(dev4, parseConstraint('node.ip == 10.0.130.1'))).toBe(true);
    expect(nodeMeets(dev4, parseConstraint('node.ip == 10.0.128.0/22'))).toBe(true);
    expect(nodeMeets(dev4, parseConstraint('node.ip == 10.0.132.0/24'))).toBe(false);
  });

  it('matches no node on a key swarm does not know', () => {
    expect(nodeMeets(dev4, parseConstraint('node.colour == blue'))).toBe(false);
  });

  it('rejects a constraint it cannot read', () => {
    expect(() => parseConstraint('node.role worker')).toThrow(/not understood/);
  });
});

describe('judgePlacement', () => {
  it('passes when every service has a Ready, active node', () => {
    const check = judgePlacement(
      [onWorkers, onManagers],
      [...managers, ...workers(['ready', 'active'], ['ready', 'active'], ['ready', 'active'])],
    );
    expect(check.ok).toBe(true);
    expect(check.blocked).toEqual([]);
  });

  it('refuses a worker service with every worker drained (Ideal DEV, 2026-12-02 10:18)', () => {
    const check = judgePlacement(
      [onWorkers, onManagers],
      [...managers, ...workers(['ready', 'drain'], ['ready', 'drain'], ['ready', 'drain'])],
    );
    expect(check.ok).toBe(false);
    expect(check.blocked.map((p) => p.service.name)).toEqual(['tempo']);
    expect(check.drained.map((n) => n.hostname)).toEqual(['dev3', 'dev4', 'dev5']);
  });

  it('lets a manager-only stack through with every worker drained', () => {
    const check = judgePlacement(
      [onManagers],
      [...managers, ...workers(['ready', 'drain'], ['ready', 'drain'], ['ready', 'drain'])],
    );
    expect(check.ok).toBe(true);
  });

  it('lets a deploy through while one worker is down and others qualify, noting it (2026-12-02 07:03)', () => {
    const check = judgePlacement(
      [onWorkers],
      [...managers, ...workers(['down', 'active'], ['ready', 'active'], ['ready', 'active'])],
    );
    expect(check.ok).toBe(true);
    expect(check.notReady.map((n) => n.hostname)).toEqual(['dev3']);
  });

  it('refuses a service pinned to a node that is down', () => {
    const pinned = service('otel-loki', ['node.role == worker', 'node.hostname == dev4']);
    const check = judgePlacement(
      [pinned],
      [...managers, ...workers(['ready', 'active'], ['down', 'active'], ['ready', 'active'])],
    );
    expect(check.ok).toBe(false);
    expect(check.blocked[0]!.matching.map((n) => n.hostname)).toEqual(['dev4']);
    expect(check.blocked[0]!.eligible).toEqual([]);
  });

  it('does not count a paused node: swarm places nothing new there', () => {
    const check = judgePlacement([onWorkers], [...managers, ...workers(['ready', 'pause'])]);
    expect(check.ok).toBe(false);
  });

  it('needs enough nodes for max_replicas_per_node', () => {
    const spread = service('api', ['node.role == worker'], { replicas: 3, maxReplicasPerNode: 1 });
    const nodes = [
      ...managers,
      ...workers(['ready', 'active'], ['ready', 'active'], ['ready', 'drain']),
    ];
    expect(judgePlacement([spread], nodes).ok).toBe(false);
    expect(judgePlacement([{ ...spread, replicas: 2 }], nodes).ok).toBe(true);
  });

  it('ignores a service scaled to zero', () => {
    const idle = service('idle', ['node.role == worker'], { replicas: 0 });
    expect(judgePlacement([idle], [...managers, ...workers(['ready', 'drain'])]).ok).toBe(true);
  });

  it('refuses a global service with no node to run on', () => {
    const agent = service('alloy', ['node.labels.logs == true'], { mode: 'global' });
    expect(judgePlacement([agent], managers).ok).toBe(false);
  });

  it('fails closed on a constraint it cannot read, and on no nodes', () => {
    expect(judgePlacement([service('x', ['node.role worker'])], managers).error).toMatch(
      /not understood/,
    );
    expect(judgePlacement([onWorkers], []).error).toMatch(/no swarm nodes/);
  });
});

describe('parseStackConfig', () => {
  it('reads mode, replicas, max_replicas_per_node and constraints, with swarm defaults', () => {
    const services = parseStackConfig(`
services:
  tempo:
    image: grafana/tempo
    deploy:
      placement:
        constraints:
          - node.role == worker
  gateway:
    deploy:
      mode: global
      placement:
        constraints: [node.role == manager]
  api:
    deploy:
      replicas: 3
      placement:
        max_replicas_per_node: 1
  plain:
    image: busybox
`);
    expect(services).toEqual([
      { name: 'tempo', mode: 'replicated', replicas: 1, constraints: ['node.role == worker'] },
      { name: 'gateway', mode: 'global', replicas: 1, constraints: ['node.role == manager'] },
      { name: 'api', mode: 'replicated', replicas: 3, maxReplicasPerNode: 1, constraints: [] },
      { name: 'plain', mode: 'replicated', replicas: 1, constraints: [] },
    ]);
  });

  it('rejects constraints that are not a list of strings', () => {
    expect(() =>
      parseStackConfig(
        'services:\n  x:\n    deploy:\n      placement:\n        constraints: {a: b}\n',
      ),
    ).toThrow(/not a list of strings/);
  });
});

describe('parseNodeInspect', () => {
  it('reads the fields placement depends on', () => {
    const [n] = parseNodeInspect(
      JSON.stringify([
        {
          ID: 'abc',
          Spec: { Role: 'worker', Availability: 'drain', Labels: { zone: 'on' } },
          Description: {
            Hostname: 'dock-idl-dev3',
            Platform: { OS: 'linux', Architecture: 'x86_64' },
            Engine: { Labels: { storage: 'ssd' } },
          },
          Status: { State: 'ready', Addr: '10.0.130.13' },
        },
      ]),
    );
    expect(n).toEqual({
      id: 'abc',
      hostname: 'dock-idl-dev3',
      role: 'worker',
      status: 'ready',
      availability: 'drain',
      addr: '10.0.130.13',
      os: 'linux',
      arch: 'x86_64',
      labels: { zone: 'on' },
      engineLabels: { storage: 'ssd' },
    });
  });
});

describe('checkSwarmPlacement', () => {
  const inspectJson = (ns: SwarmNode[]) =>
    JSON.stringify(
      ns.map((n) => ({
        ID: n.id,
        Spec: { Role: n.role, Availability: n.availability },
        Description: { Hostname: n.hostname },
        Status: { State: n.status },
      })),
    );
  const stack =
    'services:\n  tempo:\n    deploy:\n      placement:\n        constraints: [node.role == worker]\n';

  it('renders the stack in the bundle dir with the deploy env, then inspects every node', () => {
    const shellCalls: [string, string, Record<string, string> | undefined][] = [];
    const dockerCalls: string[][] = [];
    const nodes = [...managers, ...workers(['ready', 'active'])];
    const docker: DockerRunner = (args) => {
      dockerCalls.push(args);
      return args[1] === 'ls'
        ? { status: 0, stdout: nodes.map((n) => n.id).join('\n') + '\n', stderr: '' }
        : { status: 0, stdout: inspectJson(nodes), stderr: '' };
    };
    const check = checkSwarmPlacement({
      workDir: '/tmp/bundle',
      env: { GITHUB_TOKEN: 't' },
      docker,
      shell: (command, cwd, env) => {
        shellCalls.push([command, cwd, env]);
        return { status: 0, stdout: stack, stderr: '' };
      },
    });
    expect(check.ok).toBe(true);
    expect(shellCalls).toEqual([[STACK_CONFIG_COMMAND, '/tmp/bundle', { GITHUB_TOKEN: 't' }]]);
    expect(dockerCalls).toEqual([
      ['node', 'ls', '-q'],
      ['node', 'inspect', ...nodes.map((n) => n.id)],
    ]);
  });

  it('fails closed when the stack cannot be rendered', () => {
    const check = checkSwarmPlacement({
      workDir: '/tmp/bundle',
      docker: () => ({ status: 0, stdout: '', stderr: '' }),
      shell: () => ({ status: 1, stdout: '', stderr: 'stack.dev.yml: no such file' }),
    });
    expect(check.ok).toBe(false);
    expect(check.error).toMatch(/stack config failed: stack.dev.yml/);
  });

  it('fails closed when the nodes cannot be listed (not a manager)', () => {
    const check = checkSwarmPlacement({
      workDir: '/tmp/bundle',
      docker: () => ({ status: 1, stdout: '', stderr: 'This node is not a swarm manager.' }),
      shell: () => ({ status: 0, stdout: stack, stderr: '' }),
    });
    expect(check.ok).toBe(false);
    expect(check.error).toMatch(/not a swarm manager/);
  });
});

describe('checkSwarmPlacement with jobs', () => {
  let bundle: string;
  const inspectJson = (ns: SwarmNode[]) =>
    JSON.stringify(
      ns.map((n) => ({
        ID: n.id,
        Spec: { Role: n.role, Availability: n.availability, Labels: n.labels },
        Description: { Hostname: n.hostname },
        Status: { State: n.status },
      })),
    );
  const nodes = [...managers, ...workers(['ready', 'active'])];
  const docker: DockerRunner = (args) =>
    args[1] === 'ls'
      ? { status: 0, stdout: nodes.map((n) => n.id).join('\n') + '\n', stderr: '' }
      : { status: 0, stdout: inspectJson(nodes), stderr: '' };
  const stack = 'services:\n  svc:\n    deploy:\n      replicas: 1\n';
  const jobOn = (constraint: string) =>
    `services:\n  svc_migrate:\n    deploy:\n      mode: replicated-job\n      placement:\n        constraints: [${constraint}]\n`;

  beforeEach(() => {
    bundle = mkdtempSync(join(tmpdir(), 'placement-jobs-'));
    mkdirSync(join(bundle, 'jobs'));
    writeFileSync(join(bundle, 'jobs', 'migrate.yml'), 'services: {}\n');
  });

  afterEach(() => {
    rmSync(bundle, { recursive: true, force: true });
  });

  it('renders each job file the bundle has and judges its service with the stack', () => {
    const commands: string[] = [];
    const check = checkSwarmPlacement({
      workDir: bundle,
      // 'seed' has no file in the bundle (a hand-written deploy.yml): skipped.
      jobs: [{ name: 'migrate' }, { name: 'seed' }],
      docker,
      shell: (command) => {
        commands.push(command);
        return {
          status: 0,
          stdout: command === STACK_CONFIG_COMMAND ? stack : jobOn('node.role == worker'),
          stderr: '',
        };
      },
    });
    expect(commands).toEqual([STACK_CONFIG_COMMAND, jobConfigCommand('migrate')]);
    expect(check.ok).toBe(true);
    expect(check.services.map((p) => p.service.name)).toEqual(['svc', 'svc_migrate']);
  });

  it('refuses the deploy when no node can run a job', () => {
    const check = checkSwarmPlacement({
      workDir: bundle,
      jobs: [{ name: 'migrate' }],
      docker,
      shell: (command) => ({
        status: 0,
        stdout: command === STACK_CONFIG_COMMAND ? stack : jobOn('node.labels.db == true'),
        stderr: '',
      }),
    });
    expect(check.ok).toBe(false);
    expect(check.blocked.map((p) => p.service.name)).toEqual(['svc_migrate']);
  });

  it('fails closed when a job file cannot be rendered', () => {
    const check = checkSwarmPlacement({
      workDir: bundle,
      jobs: [{ name: 'migrate' }],
      docker,
      shell: (command) =>
        command === STACK_CONFIG_COMMAND
          ? { status: 0, stdout: stack, stderr: '' }
          : { status: 1, stdout: '', stderr: 'undefined network' },
    });
    expect(check.ok).toBe(false);
    expect(check.error).toBe('docker stack config failed for job migrate: undefined network');
  });

  it('merges the job overlay only when it exists', () => {
    const command = jobConfigCommand('migrate');
    expect(command).toContain('STACK_FILES="-c jobs/migrate.yml"');
    expect(command).toContain(
      'if [ -n "$DEPLOY_STACK_ENV" ] && [ -f "jobs/migrate.$DEPLOY_STACK_ENV.yml" ]; then',
    );
    expect(command).not.toContain('exit 1');
  });
});

describe('describePlacementCheck', () => {
  it('names the blocked service, the nodes that would qualify, and how to proceed', () => {
    const text = describePlacementCheck(
      judgePlacement(
        [onWorkers, onManagers],
        [...managers, ...workers(['ready', 'drain'], ['down', 'drain'])],
      ),
    ).join('\n');
    expect(text).toContain('note: drained: dev3 (ready/drain), dev4 (down/drain)');
    expect(text).toContain(
      '✗ tempo: no node can take it. Nodes meeting node.role == worker: dev3 (ready/drain), dev4 (down/drain).',
    );
    expect(text).toContain('docker node update --availability active');
    expect(text).not.toContain('deploy-gateway');
  });

  it('says when no node meets the constraints at all', () => {
    const lines = describePlacementCheck(
      judgePlacement([service('loki', ['node.hostname == dev9'])], managers),
    );
    expect(lines[0]).toBe('✗ loki: no node meets node.hostname == dev9.');
  });

  it('notes a down node and passes when others qualify', () => {
    const lines = describePlacementCheck(
      judgePlacement(
        [onWorkers],
        [...managers, ...workers(['down', 'active'], ['ready', 'active'])],
      ),
    );
    expect(lines).toEqual([
      '  note: not Ready, swarm is moving their tasks to other nodes: dev3 (down/active)',
      '✓ All 1 services have a node to run on (4 of 5 swarm nodes Ready and active).',
    ]);
  });
});
