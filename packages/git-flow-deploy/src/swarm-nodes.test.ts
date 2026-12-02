import { describe, expect, it } from 'vitest';
import { checkSwarmNodes, describeNodeCheck, judgeNodes, parseNodeList } from './swarm-nodes.js';
import type { DockerRunner } from './swarm-rollout.js';

const row = (hostname: string, status: string, availability: string, manager = '') =>
  `${hostname}\t${status}\t${availability}\t${manager}`;

const docker =
  (stdout: string, status = 0, stderr = ''): DockerRunner =>
  () => ({ status, stdout, stderr });

// The managers and workers of a three-plus-three swarm like Ideal DEV.
const managers = [
  row('dev0', 'Ready', 'Active', 'Leader'),
  row('dev1', 'Ready', 'Active', 'Reachable'),
  row('dev2', 'Ready', 'Active', 'Reachable'),
];

describe('parseNodeList', () => {
  it('reads tab-separated rows, keeping an empty ManagerStatus for workers', () => {
    const nodes = parseNodeList([managers[0], row('dev3', 'Ready', 'Active'), ''].join('\n'));
    expect(nodes).toEqual([
      { hostname: 'dev0', status: 'ready', availability: 'active', managerStatus: 'leader' },
      { hostname: 'dev3', status: 'ready', availability: 'active', managerStatus: '' },
    ]);
  });
});

describe('judgeNodes', () => {
  it('passes when every node is Ready and active', () => {
    const check = judgeNodes(
      parseNodeList([...managers, row('dev3', 'Ready', 'Active'), row('dev4', 'Ready', 'Active')].join('\n')),
    );
    expect(check.ok).toBe(true);
    expect(check.notReady).toEqual([]);
    expect(check.noWorkerAvailable).toBe(false);
  });

  it('refuses when an active worker is Down (Ideal DEV, 2026-12-02 07:03)', () => {
    const check = judgeNodes(
      parseNodeList(
        [...managers, row('dev3', 'Down', 'Active'), row('dev4', 'Ready', 'Active'), row('dev5', 'Ready', 'Active')].join(
          '\n',
        ),
      ),
    );
    expect(check.ok).toBe(false);
    expect(check.notReady.map((n) => n.hostname)).toEqual(['dev3']);
  });

  it('refuses a paused node that is not Ready: pause still keeps its running tasks there', () => {
    const check = judgeNodes(parseNodeList([...managers, row('dev3', 'Unknown', 'Pause')].join('\n')));
    expect(check.ok).toBe(false);
  });

  it('allows a Down node that was drained on purpose, and names it', () => {
    const check = judgeNodes(
      parseNodeList([...managers, row('dev3', 'Down', 'Drain'), row('dev4', 'Ready', 'Active')].join('\n')),
    );
    expect(check.ok).toBe(true);
    expect(check.drained.map((n) => n.hostname)).toEqual(['dev3']);
    expect(check.noWorkerAvailable).toBe(false);
  });

  it('allows every worker drained, but flags that no worker takes tasks (Ideal DEV, 2026-12-02 10:18)', () => {
    const check = judgeNodes(
      parseNodeList(
        [...managers, row('dev3', 'Ready', 'Drain'), row('dev4', 'Ready', 'Drain'), row('dev5', 'Ready', 'Drain')].join(
          '\n',
        ),
      ),
    );
    expect(check.ok).toBe(true);
    expect(check.noWorkerAvailable).toBe(true);
  });

  it('does not flag a managers-only swarm as having no worker', () => {
    expect(judgeNodes(parseNodeList(managers.join('\n'))).noWorkerAvailable).toBe(false);
  });

  it('refuses an empty listing', () => {
    const check = judgeNodes([]);
    expect(check.ok).toBe(false);
    expect(check.error).toMatch(/no nodes/);
  });
});

describe('checkSwarmNodes', () => {
  it('asks docker for the nodes in the parseable format', () => {
    const calls: string[][] = [];
    checkSwarmNodes((args) => {
      calls.push(args);
      return { status: 0, stdout: managers.join('\n'), stderr: '' };
    });
    expect(calls).toEqual([
      ['node', 'ls', '--format', '{{.Hostname}}\t{{.Status}}\t{{.Availability}}\t{{.ManagerStatus}}'],
    ]);
  });

  it('refuses when docker node ls fails (not a manager, no socket)', () => {
    const check = checkSwarmNodes(docker('', 1, 'This node is not a swarm manager.'));
    expect(check.ok).toBe(false);
    expect(check.error).toMatch(/not a swarm manager/);
  });
});

describe('describeNodeCheck', () => {
  it('names the nodes that block the deploy and how to proceed', () => {
    const lines = describeNodeCheck(
      checkSwarmNodes(docker([...managers, row('dev3', 'Down', 'Active'), row('dev4', 'Ready', 'Drain')].join('\n'))),
    );
    expect(lines.join('\n')).toContain('dev3 (down/active)');
    expect(lines.join('\n')).toContain('drained on purpose, nothing is placed there: dev4 (ready/drain)');
    expect(lines.join('\n')).toContain('docker node update --availability drain');
  });

  it('reports a healthy swarm in one line', () => {
    expect(describeNodeCheck(checkSwarmNodes(docker(managers.join('\n'))))).toEqual([
      '✓ 3 of 3 swarm nodes Ready and schedulable.',
    ]);
  });
});
