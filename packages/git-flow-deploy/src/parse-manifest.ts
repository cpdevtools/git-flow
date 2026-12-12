import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import type { DeployJob, DeployManifest } from './types.js';

function validateSharedStorageEntry(entry: unknown, index: number): string {
  if (typeof entry !== 'string') {
    throw new Error(`sharedStorage[${index}] must be a string`);
  }
  if (entry.startsWith('/')) {
    throw new Error(`sharedStorage[${index}] must be a relative path: ${entry}`);
  }
  if (entry.split('/').includes('..')) {
    throw new Error(`sharedStorage[${index}] must not contain '..': ${entry}`);
  }
  return entry;
}

function validateSeedStorageEntry(entry: unknown, index: number): { from: string; to: string } {
  if (typeof entry !== 'object' || entry === null) {
    throw new Error(`seedStorage[${index}] must be an object with 'from' and 'to'`);
  }
  const { from, to } = entry as { from?: unknown; to?: unknown };
  for (const [key, value] of [
    ['from', from],
    ['to', to],
  ] as const) {
    if (typeof value !== 'string' || value === '') {
      throw new Error(`seedStorage[${index}].${key} must be a non-empty string`);
    }
    if (value.startsWith('/')) {
      throw new Error(`seedStorage[${index}].${key} must be a relative path: ${value}`);
    }
    if (value.split('/').includes('..')) {
      throw new Error(`seedStorage[${index}].${key} must not contain '..': ${value}`);
    }
  }
  return { from: from as string, to: to as string };
}

const JOB_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// What a docker service name may hold; it reaches `docker service inspect`.
const SWARM_SERVICE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function validateJob(entry: unknown, index: number): DeployJob {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new Error(
      `deploy.yml jobs[${index}] must be an object with name, deployCommand and swarmService`,
    );
  }
  const { name, deployCommand, swarmService } = entry as Record<string, unknown>;
  for (const [key, value] of [
    ['name', name],
    ['deployCommand', deployCommand],
    ['swarmService', swarmService],
  ] as const) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`deploy.yml jobs[${index}].${key} must be a non-empty string`);
    }
  }
  if (!JOB_NAME.test(name as string)) {
    throw new Error(
      `deploy.yml jobs[${index}].name must be lowercase kebab-case: ${String(name)}`,
    );
  }
  if (!SWARM_SERVICE.test(swarmService as string)) {
    throw new Error(
      `deploy.yml jobs[${index}].swarmService is not a swarm service name: ${String(swarmService)}`,
    );
  }
  return {
    name: name as string,
    deployCommand: deployCommand as string,
    swarmService: swarmService as string,
  };
}

/**
 * Parse and validate a deploy.yml manifest file.
 */
export async function parseDeployYml(path: string): Promise<DeployManifest> {
  const content = await readFile(path, 'utf-8');
  const raw = parse(content) as Record<string, unknown>;

  const requiredFields = ['name', 'version', 'repo', 'releaseId', 'deployCommand'] as const;
  for (const field of requiredFields) {
    if (raw[field] === undefined || raw[field] === null || raw[field] === '') {
      throw new Error(`deploy.yml missing required field: ${field}`);
    }
  }

  const manifest: DeployManifest = {
    name: String(raw['name']),
    version: String(raw['version']),
    repo: String(raw['repo']),
    releaseId: Number(raw['releaseId']),
    deployCommand: String(raw['deployCommand']),
  };

  if (isNaN(manifest.releaseId) || manifest.releaseId <= 0) {
    throw new Error(`deploy.yml releaseId must be a positive integer`);
  }

  if (raw['stack'] !== undefined && raw['stack'] !== null && raw['stack'] !== '') {
    manifest.stack = String(raw['stack']);
  }
  if (raw['service'] !== undefined && raw['service'] !== null && raw['service'] !== '') {
    manifest.service = String(raw['service']);
  }
  if (
    raw['swarmService'] !== undefined &&
    raw['swarmService'] !== null &&
    raw['swarmService'] !== ''
  ) {
    manifest.swarmService = String(raw['swarmService']);
  }
  if (raw['method'] !== undefined && raw['method'] !== null && raw['method'] !== '') {
    manifest.method = String(raw['method']);
  }
  if (raw['slot'] !== undefined && raw['slot'] !== null && raw['slot'] !== '') {
    manifest.slot = String(raw['slot']);
  }
  if (raw['versioning'] === 'singleton' || raw['versioning'] === 'major') {
    manifest.versioning = raw['versioning'];
  }
  if (
    raw['teardownCommand'] !== undefined &&
    raw['teardownCommand'] !== null &&
    raw['teardownCommand'] !== ''
  ) {
    manifest.teardownCommand = String(raw['teardownCommand']);
  }

  if (raw['sharedStorage'] !== undefined) {
    if (raw['sharedStorage'] === true) {
      manifest.sharedStorage = true;
    } else if (Array.isArray(raw['sharedStorage'])) {
      manifest.sharedStorage = (raw['sharedStorage'] as unknown[]).map(validateSharedStorageEntry);
    } else if (typeof raw['sharedStorage'] === 'object' && raw['sharedStorage'] !== null) {
      const obj = raw['sharedStorage'] as { shared?: unknown; versioned?: unknown };
      const spec: { shared?: string[]; versioned?: string[] } = {};
      if (obj.shared !== undefined) {
        if (!Array.isArray(obj.shared)) {
          throw new Error(`deploy.yml sharedStorage.shared must be an array of strings`);
        }
        spec.shared = (obj.shared as unknown[]).map(validateSharedStorageEntry);
      }
      if (obj.versioned !== undefined) {
        if (!Array.isArray(obj.versioned)) {
          throw new Error(`deploy.yml sharedStorage.versioned must be an array of strings`);
        }
        spec.versioned = (obj.versioned as unknown[]).map(validateSharedStorageEntry);
      }
      manifest.sharedStorage = spec;
    } else {
      throw new Error(
        `deploy.yml sharedStorage must be true, an array of strings, or { shared, versioned }`,
      );
    }
  }

  if (raw['seedStorage'] !== undefined) {
    if (!Array.isArray(raw['seedStorage'])) {
      throw new Error(`deploy.yml seedStorage must be an array of { from, to } objects`);
    }
    manifest.seedStorage = (raw['seedStorage'] as unknown[]).map(validateSeedStorageEntry);
  }

  if (raw['jobs'] !== undefined && raw['jobs'] !== null) {
    if (!Array.isArray(raw['jobs'])) {
      throw new Error(
        `deploy.yml jobs must be an array of { name, deployCommand, swarmService } objects`,
      );
    }
    const jobs = (raw['jobs'] as unknown[]).map(validateJob);
    const seen = new Set<string>();
    for (const job of jobs) {
      if (seen.has(job.name)) throw new Error(`deploy.yml jobs lists '${job.name}' twice`);
      seen.add(job.name);
    }
    if (jobs.length > 0) manifest.jobs = jobs;
  }

  return manifest;
}
