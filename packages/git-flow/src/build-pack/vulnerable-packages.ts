/**
 * Release security check: NuGet packages with a known vulnerability.
 *
 * Runs in build-pack before anything is built, and only for projects that are
 * a full (non pre-release) release. It asks the .NET SDK which packages of each
 * project file have a published advisory (direct and transitive), using the
 * same NuGet audit data that produces the NU1901-NU1904 build warnings.
 *
 * It restores packages to answer the question, then removes the `obj` folders
 * that restore created, so the build that follows starts from the same tree it
 * would have had without the check.
 */

import fg from 'fast-glob';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { $ } from 'zx';

/** A workspace project as far as the check is concerned. */
export interface SecurityCheckProject {
  name: string;
  directory: string;
}

/** One vulnerable package of one project file. */
export interface VulnerablePackage {
  /** Release project the project file belongs to */
  project: string;
  /** Project file, relative to the workspace root */
  projectFile: string;
  /** Package id */
  id: string;
  /** Version the project resolves to */
  version: string;
  /** Advisory severity as NuGet reports it (Low, Moderate, High, Critical) */
  severity: string;
  /** Advisory page */
  advisoryUrl: string;
  /** True when the package comes in through another package or project */
  transitive: boolean;
}

/** A project file the check could not answer for. */
export interface SecurityCheckProblem {
  /** Release project the project file belongs to */
  project: string;
  /** Project file, relative to the workspace root */
  projectFile: string;
  /** What went wrong */
  message: string;
}

export interface VulnerablePackageScan {
  /** Project files that were checked, relative to the workspace root */
  projectFiles: string[];
  vulnerable: VulnerablePackage[];
  problems: SecurityCheckProblem[];
}

/** Result of one `dotnet` call. */
export interface DotnetResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs `dotnet <args>` in `cwd`. Replaceable so the scan can be tested without the SDK. */
export type DotnetRunner = (args: string[], cwd: string) => Promise<DotnetResult>;

const PROJECT_FILE_IGNORE = ['**/node_modules/**', '**/bin/**', '**/obj/**', '**/dist/**'];

const runDotnet: DotnetRunner = async (args, cwd) => {
  try {
    const result = await $({
      cwd,
      quiet: true,
      nothrow: true,
      env: {
        ...process.env,
        // The first-run banner is printed to stdout, ahead of the JSON.
        DOTNET_NOLOGO: '1',
        DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      },
    })`dotnet ${args}`;
    return { exitCode: result.exitCode ?? 1, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    // `dotnet` itself could not be started (not installed, not on PATH).
    return {
      exitCode: 127,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * The `.csproj` files that belong to each of `targets`.
 *
 * A project file belongs to the closest workspace project above it, so a
 * project nested inside another one is not counted for its parent.
 *
 * @param targets - Projects to look in
 * @param allProjects - Every workspace project (decides ownership of nested folders)
 * @returns Absolute project file paths per target project name; targets without any are left out
 */
export async function findDotnetProjectFiles(
  targets: SecurityCheckProject[],
  allProjects: SecurityCheckProject[],
): Promise<Map<string, string[]>> {
  const byProject = new Map<string, string[]>();

  for (const target of targets) {
    const nested = allProjects
      .map((p) => p.directory)
      .filter((dir) => dir !== target.directory && isInside(dir, target.directory));

    const found = await fg(['**/*.csproj'], {
      cwd: target.directory,
      absolute: true,
      followSymbolicLinks: false,
      ignore: PROJECT_FILE_IGNORE,
    });

    const own = found.filter((file) => !nested.some((dir) => isInside(file, dir))).sort();
    if (own.length > 0) byProject.set(target.name, own);
  }

  return byProject;
}

function isInside(path: string, directory: string): boolean {
  const rel = relative(directory, path);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel);
}

/** One vulnerable package as `dotnet list package --vulnerable` reports it. */
type ListedVulnerablePackage = Pick<VulnerablePackage, 'id' | 'version' | 'severity' | 'advisoryUrl' | 'transitive'>;

/** The vulnerable packages and the errors found in the output of `dotnet list package --vulnerable`. */
interface ParsedVulnerableList {
  packages: ListedVulnerablePackage[];
  errors: string[];
}

/**
 * Read the output of `dotnet list <project> package --vulnerable --format json`.
 *
 * @returns The vulnerable packages and the errors the command reported itself
 * @throws When the output holds no JSON document (an SDK older than 7.0.200
 *   does not know `--format json` and prints its help text instead)
 */
export function parseVulnerableListOutput(stdout: string): ParsedVulnerableList {
  const lines = stdout.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === '{');
  if (start === -1) throw new Error('no JSON in the output');

  const report = JSON.parse(lines.slice(start).join('\n')) as {
    problems?: { level?: string; text?: string }[] | null;
    projects?:
      | {
          frameworks?:
            | {
                topLevelPackages?: ListedPackage[] | null;
                transitivePackages?: ListedPackage[] | null;
              }[]
            | null;
        }[]
      | null;
  };

  const errors = (report.problems ?? [])
    .filter((problem) => (problem.level ?? 'error').toLowerCase() === 'error')
    .map((problem) => problem.text ?? 'unknown error');

  const packages = new Map<string, ListedVulnerablePackage>();
  for (const project of report.projects ?? []) {
    for (const framework of project.frameworks ?? []) {
      const listed: [ListedPackage[], boolean][] = [
        [framework.topLevelPackages ?? [], false],
        [framework.transitivePackages ?? [], true],
      ];
      for (const [group, transitive] of listed) {
        for (const pkg of group) {
          for (const vulnerability of pkg.vulnerabilities ?? []) {
            const entry = {
              id: pkg.id,
              version: pkg.resolvedVersion ?? '',
              severity: vulnerability.severity ?? 'Unknown',
              advisoryUrl: vulnerability.advisoryurl ?? '',
              transitive,
            };
            // The same package shows up once per target framework.
            const key = `${entry.id}@${entry.version}|${entry.advisoryUrl}`;
            if (!packages.has(key)) packages.set(key, entry);
          }
        }
      }
    }
  }

  return { packages: [...packages.values()], errors };
}

interface ListedPackage {
  id: string;
  resolvedVersion?: string;
  vulnerabilities?: { severity?: string; advisoryurl?: string }[] | null;
}

/**
 * Check the project files of `targets` for vulnerable NuGet packages.
 *
 * A project file that cannot be checked (restore fails, no .NET SDK, SDK too
 * old for JSON output) is reported under `problems`, never as clean.
 */
export async function scanVulnerablePackages(
  targets: SecurityCheckProject[],
  allProjects: SecurityCheckProject[],
  workspaceRoot: string,
  dotnet: DotnetRunner = runDotnet,
): Promise<VulnerablePackageScan> {
  const scan: VulnerablePackageScan = { projectFiles: [], vulnerable: [], problems: [] };

  const filesByProject = await findDotnetProjectFiles(targets, allProjects);
  if (filesByProject.size === 0) return scan;

  const objBefore = new Set((await findObjFolders(workspaceRoot)).filter((folder) => existsSync(folder)));

  try {
    // One project file at a time: parallel restores race on NuGet's own locks.
    for (const [project, files] of filesByProject) {
      for (const file of files) {
        const projectFile = relative(workspaceRoot, file);
        scan.projectFiles.push(projectFile);
        const cwd = dirname(file);

        // An SDK before .NET 10 does not restore as part of `list package`, and
        // a failed restore is only explained by `dotnet restore` itself.
        const restore = await dotnet(['restore', file], cwd);
        if (restore.exitCode !== 0) {
          scan.problems.push({
            project,
            projectFile,
            message: `dotnet restore failed:\n${lastLines(restore.stdout + restore.stderr, 15)}`,
          });
          continue;
        }

        const list = await dotnet(
          ['list', file, 'package', '--vulnerable', '--include-transitive', '--format', 'json'],
          cwd,
        );

        let parsed: ParsedVulnerableList;
        try {
          parsed = parseVulnerableListOutput(list.stdout);
        } catch {
          scan.problems.push({
            project,
            projectFile,
            message:
              `dotnet list package gave no readable result (exit code ${list.exitCode}). ` +
              `It needs .NET SDK 7.0.200 or newer.\n${lastLines(list.stdout + list.stderr, 5)}`,
          });
          continue;
        }

        for (const error of parsed.errors) scan.problems.push({ project, projectFile, message: error });
        for (const pkg of parsed.packages) scan.vulnerable.push({ project, projectFile, ...pkg });
      }
    }
  } finally {
    await removeNewObjFolders(workspaceRoot, objBefore);
  }

  return scan;
}

function lastLines(text: string, count: number): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
    .slice(-count)
    .join('\n');
}

/**
 * The `obj` folder restore would write for every project file in the workspace
 * (a restore also covers the projects a project file references).
 */
async function findObjFolders(workspaceRoot: string): Promise<string[]> {
  const projectFiles = await fg(['**/*.csproj'], {
    cwd: workspaceRoot,
    absolute: true,
    followSymbolicLinks: false,
    ignore: [...PROJECT_FILE_IGNORE, '**/.git/**'],
  });
  return [...new Set(projectFiles.map((file) => join(dirname(file), 'obj')))];
}

/** Remove the `obj` folders the check's restores created; folders that were already there stay. */
async function removeNewObjFolders(workspaceRoot: string, existedBefore: Set<string>): Promise<void> {
  try {
    for (const folder of await findObjFolders(workspaceRoot)) {
      if (existedBefore.has(folder)) continue;
      // Only what a restore leaves behind: a folder without this file is not ours.
      if (!existsSync(join(folder, 'project.assets.json'))) continue;
      await rm(folder, { recursive: true, force: true });
    }
  } catch (error) {
    console.log(
      `   ⚠️  Could not remove the restore output of the security check: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * The release was stopped by the security check. Carries the scan so the
 * caller can show it (the build-pack action writes it to the job summary).
 */
export class VulnerablePackagesError extends Error {
  constructor(
    readonly scan: VulnerablePackageScan,
    readonly overrideLabel: string,
    prNumber: number,
  ) {
    super(formatScanFailure(scan, overrideLabel, prNumber));
    this.name = 'VulnerablePackagesError';
  }
}

function formatScanFailure(scan: VulnerablePackageScan, overrideLabel: string, prNumber: number): string {
  const out: string[] = [];
  const count = scan.vulnerable.length;

  if (count > 0) {
    out.push(
      `Security check: ${count} vulnerable NuGet package${count === 1 ? '' : 's'} in a full release.`,
    );
    for (const pkg of scan.vulnerable) {
      out.push(
        `  ${pkg.project}: ${pkg.id} ${pkg.version} (${pkg.severity}${pkg.transitive ? ', transitive' : ''}) ${pkg.advisoryUrl}`,
      );
      out.push(`    in ${pkg.projectFile}`);
    }
  }

  if (scan.problems.length > 0) {
    out.push(
      count > 0
        ? 'Some project files could not be checked:'
        : 'Security check: the NuGet packages of a full release could not be checked.',
    );
    for (const problem of scan.problems) {
      out.push(`  ${problem.project}: ${problem.projectFile}`);
      for (const line of problem.message.split('\n')) out.push(`    ${line}`);
    }
  }

  const where = prNumber > 0 ? `pull request #${prNumber}` : 'the release pull request';
  out.push('Nothing was built or released.');
  out.push(`To release anyway: tick "${overrideLabel}" on ${where}, then re-run this job.`);
  out.push('To fix it instead: update the packages on the source branch and release again.');
  return out.join('\n');
}
