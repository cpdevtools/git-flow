import { spawnSync } from 'node:child_process';
import type { DockerRunner } from './swarm-rollout.js';

/**
 * Swarm node readiness, checked before a swarm deploy starts.
 *
 * Why: when a node dies, swarm reschedules every task it held onto the nodes
 * that are left, all at once. A service with a memory limit but no reservation
 * counts as 0 bytes to the scheduler, so a survivor never looks full and can be
 * handed the whole swarm. A deploy that starts while a schedulable node is down
 * adds its own tasks to that pile. Refusing to deploy until every schedulable
 * node is Ready keeps a deploy from feeding a node failure.
 *
 * A node drained on purpose is never a reason to refuse: an operator took it out,
 * and swarm schedules nothing on it.
 */
export interface SwarmNode {
  hostname: string;
  /** `docker node ls` Status, lower-cased: ready, down, unknown, disconnected. */
  status: string;
  /** `docker node ls` Availability, lower-cased: active, pause, drain. */
  availability: string;
  /** `docker node ls` ManagerStatus, lower-cased; empty for a worker. */
  managerStatus: string;
}

export interface SwarmNodeCheck {
  /** False when a schedulable node is not Ready, or the nodes could not be listed. */
  ok: boolean;
  nodes: SwarmNode[];
  /** Schedulable (active or paused) nodes that are not Ready. */
  notReady: SwarmNode[];
  /** Nodes held out on purpose (drained); named in the log, never refused. */
  drained: SwarmNode[];
  /** True when the swarm has workers and none of them can take new tasks. */
  noWorkerAvailable: boolean;
  /** Why the nodes could not be listed, when they could not. */
  error?: string;
}

const defaultRunner: DockerRunner = (args) => {
  const res = spawnSync('docker', args, { encoding: 'utf-8' });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
};

// Tab-separated: ManagerStatus is empty for workers, which a space would lose.
const NODE_FORMAT = '{{.Hostname}}\t{{.Status}}\t{{.Availability}}\t{{.ManagerStatus}}';

/** Parse `docker node ls --format NODE_FORMAT` output. Blank lines are skipped. */
export function parseNodeList(stdout: string): SwarmNode[] {
  const nodes: SwarmNode[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const [hostname = '', status = '', availability = '', managerStatus = ''] = line.split('\t');
    nodes.push({
      hostname: hostname.trim(),
      status: status.trim().toLowerCase(),
      availability: availability.trim().toLowerCase(),
      managerStatus: managerStatus.trim().toLowerCase(),
    });
  }
  return nodes;
}

/** Judge a node list. Pure, so the rules are tested without a swarm. */
export function judgeNodes(nodes: SwarmNode[]): SwarmNodeCheck {
  const drained = nodes.filter((n) => n.availability === 'drain');
  const notReady = nodes.filter((n) => n.availability !== 'drain' && n.status !== 'ready');
  const workers = nodes.filter((n) => n.managerStatus === '');
  const noWorkerAvailable =
    workers.length > 0 && !workers.some((n) => n.availability === 'active' && n.status === 'ready');

  if (nodes.length === 0) {
    return { ok: false, nodes, notReady, drained, noWorkerAvailable, error: 'docker node ls listed no nodes' };
  }
  return { ok: notReady.length === 0, nodes, notReady, drained, noWorkerAvailable };
}

/**
 * List the swarm's nodes and judge them. Needs a manager's docker socket, which
 * is where the deploy gateway runs.
 */
export function checkSwarmNodes(run: DockerRunner = defaultRunner): SwarmNodeCheck {
  const res = run(['node', 'ls', '--format', NODE_FORMAT]);
  if (res.status !== 0) {
    return {
      ok: false,
      nodes: [],
      notReady: [],
      drained: [],
      noWorkerAvailable: false,
      error: `docker node ls failed: ${res.stderr.trim() || `exit ${res.status}`}`,
    };
  }
  return judgeNodes(parseNodeList(res.stdout));
}

/** Log lines describing a check, for the deploy log. */
export function describeNodeCheck(check: SwarmNodeCheck): string[] {
  const lines: string[] = [];
  const name = (n: SwarmNode) => `${n.hostname} (${n.status}/${n.availability})`;

  if (check.error) {
    lines.push(`✗ Could not check the swarm's nodes: ${check.error}.`);
    return lines;
  }
  if (check.drained.length > 0) {
    lines.push(`  note: drained on purpose, nothing is placed there: ${check.drained.map(name).join(', ')}`);
  }
  if (check.noWorkerAvailable) {
    lines.push(
      '  note: no worker is taking new tasks; services placed on workers will not start until one is active again',
    );
  }
  if (check.notReady.length > 0) {
    lines.push(
      `✗ ${check.notReady.length} of ${check.nodes.length} swarm nodes can take tasks but are not Ready: ` +
        `${check.notReady.map(name).join(', ')}.`,
    );
    lines.push(
      '  Swarm moves a dead node’s tasks onto the others; deploying now adds to that load. ' +
        'Bring the node back, or drain it on a manager (`docker node update --availability drain <node>`), then deploy again.',
    );
  } else {
    const ready = check.nodes.length - check.drained.length;
    lines.push(`✓ ${ready} of ${check.nodes.length} swarm nodes Ready and schedulable.`);
  }
  return lines;
}
