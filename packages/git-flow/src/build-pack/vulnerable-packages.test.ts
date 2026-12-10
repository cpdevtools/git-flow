import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findDotnetProjectFiles,
  parseVulnerableListOutput,
  scanVulnerablePackages,
  VulnerablePackagesError,
  type DotnetRunner,
} from './vulnerable-packages.js';

/** `dotnet list package --vulnerable --include-transitive --format json`, as SDK 11 prints it. */
const vulnerableOutput = JSON.stringify(
  {
    version: 1,
    parameters: '--vulnerable --include-transitive',
    sources: ['https://api.nuget.org/v3/index.json'],
    projects: [
      {
        path: '/ws/projects/Api/src/Api.csproj',
        frameworks: [
          {
            framework: 'net11.0',
            topLevelPackages: [
              {
                id: 'Newtonsoft.Json',
                requestedVersion: '12.0.1',
                resolvedVersion: '12.0.1',
                vulnerabilities: [
                  {
                    severity: 'High',
                    advisoryurl: 'https://github.com/advisories/GHSA-5crp-9r3c-p9vr',
                  },
                ],
              },
            ],
            transitivePackages: [
              {
                id: 'Microsoft.Bcl.Cryptography',
                resolvedVersion: '10.0.2',
                vulnerabilities: [
                  {
                    severity: 'High',
                    advisoryurl: 'https://github.com/advisories/GHSA-jhxf-6qff-p2jg',
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  null,
  2,
);

const cleanOutput = JSON.stringify(
  { version: 1, projects: [{ path: '/ws/projects/Api/src/Api.csproj' }] },
  null,
  2,
);

describe('parseVulnerableListOutput', () => {
  it('lists direct and transitive vulnerable packages', () => {
    expect(parseVulnerableListOutput(vulnerableOutput)).toEqual({
      errors: [],
      packages: [
        {
          id: 'Newtonsoft.Json',
          version: '12.0.1',
          severity: 'High',
          advisoryUrl: 'https://github.com/advisories/GHSA-5crp-9r3c-p9vr',
          transitive: false,
        },
        {
          id: 'Microsoft.Bcl.Cryptography',
          version: '10.0.2',
          severity: 'High',
          advisoryUrl: 'https://github.com/advisories/GHSA-jhxf-6qff-p2jg',
          transitive: true,
        },
      ],
    });
  });

  it('reads a clean project (no frameworks listed) as no packages', () => {
    expect(parseVulnerableListOutput(cleanOutput)).toEqual({ errors: [], packages: [] });
  });

  it('skips the first-run banner the SDK prints ahead of the JSON', () => {
    const output = `\nWelcome to .NET 8.0!\n---------------------\nSDK Version: 8.0.428\n\n${vulnerableOutput}\n`;
    expect(parseVulnerableListOutput(output).packages).toHaveLength(2);
  });

  it('reports a package once when several target frameworks resolve the same version', () => {
    const report = JSON.parse(vulnerableOutput);
    report.projects[0].frameworks.push({ ...report.projects[0].frameworks[0], framework: 'net8.0' });
    expect(parseVulnerableListOutput(JSON.stringify(report, null, 2)).packages).toHaveLength(2);
  });

  it('returns the errors the command reports itself', () => {
    const output = JSON.stringify(
      {
        version: 1,
        problems: [
          { level: 'warning', text: 'a warning' },
          { level: 'error', text: 'No assets file was found. Run restore before running this command.' },
        ],
        projects: [{ path: '/ws/a.csproj' }],
      },
      null,
      2,
    );
    expect(parseVulnerableListOutput(output).errors).toEqual([
      'No assets file was found. Run restore before running this command.',
    ]);
  });

  it('throws on the help text an SDK without --format json prints', () => {
    const help = "Unrecognized command or argument '--format'\nDescription:\n  List all package references";
    expect(() => parseVulnerableListOutput(help)).toThrow(/no JSON/);
  });
});

describe('project files and scanning', () => {
  let ws: string;

  async function file(path: string, content = ''): Promise<string> {
    const full = join(ws, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    return full;
  }

  const api = () => ({ name: '@org/api', directory: join(ws, 'projects/Api') });
  const lib = () => ({ name: '@org/lib', directory: join(ws, 'projects/Lib') });

  /** Stand-in for the SDK: `restore` writes the assets file, `list` answers from `answers`. */
  function fakeDotnet(
    answers: Record<string, { restoreExit?: number; stdout?: string }>,
    calls: string[][] = [],
  ): DotnetRunner {
    return async (args) => {
      calls.push(args);
      const projectFile = args[0] === 'restore' ? args[1] : args[1];
      const answer = answers[projectFile] ?? {};
      if (args[0] === 'restore') {
        if (answer.restoreExit) return { exitCode: answer.restoreExit, stdout: 'error NU1301: no feed', stderr: '' };
        await mkdir(join(dirname(projectFile), 'obj'), { recursive: true });
        await writeFile(join(dirname(projectFile), 'obj', 'project.assets.json'), '{}');
        return { exitCode: 0, stdout: 'Restored', stderr: '' };
      }
      return { exitCode: 0, stdout: answer.stdout ?? cleanOutput, stderr: '' };
    };
  }

  beforeEach(async () => {
    ws = await mkdtemp(join(tmpdir(), 'gitflow-vuln-'));
  });

  afterEach(async () => {
    await rm(ws, { recursive: true, force: true });
  });

  it('finds the project files of a project and skips build output and node_modules', async () => {
    const csproj = await file('projects/Api/src/Api.csproj');
    await file('projects/Api/src/obj/Debug/Generated.csproj');
    await file('projects/Api/src/bin/Release/Copy.csproj');
    await file('projects/Api/node_modules/pkg/Some.csproj');

    const found = await findDotnetProjectFiles([api()], [api(), lib()]);

    expect([...found]).toEqual([['@org/api', [csproj]]]);
  });

  it('leaves out projects without project files', async () => {
    await file('projects/Api/package.json', '{}');
    expect((await findDotnetProjectFiles([api()], [api()])).size).toBe(0);
  });

  it('gives a project file to the closest project above it', async () => {
    const outer = { name: '@org/service', directory: join(ws, 'service') };
    const inner = { name: '@org/service-client', directory: join(ws, 'service/client') };
    const outerFile = await file('service/src/Service.csproj');
    const innerFile = await file('service/client/Client.csproj');

    expect([...(await findDotnetProjectFiles([outer], [outer, inner]))]).toEqual([
      ['@org/service', [outerFile]],
    ]);
    expect([...(await findDotnetProjectFiles([inner], [outer, inner]))]).toEqual([
      ['@org/service-client', [innerFile]],
    ]);
  });

  it('reports the vulnerable packages of the given projects only', async () => {
    const apiFile = await file('projects/Api/src/Api.csproj');
    await file('projects/Lib/src/Lib.csproj');
    const calls: string[][] = [];

    const scan = await scanVulnerablePackages(
      [api()],
      [api(), lib()],
      ws,
      fakeDotnet({ [apiFile]: { stdout: vulnerableOutput } }, calls),
    );

    expect(scan.projectFiles).toEqual(['projects/Api/src/Api.csproj']);
    expect(scan.problems).toEqual([]);
    expect(scan.vulnerable.map((p) => `${p.project} ${p.id} ${p.version}`)).toEqual([
      '@org/api Newtonsoft.Json 12.0.1',
      '@org/api Microsoft.Bcl.Cryptography 10.0.2',
    ]);
    expect(calls).toEqual([
      ['restore', apiFile],
      ['list', apiFile, 'package', '--vulnerable', '--include-transitive', '--format', 'json'],
    ]);
  });

  it('runs nothing when the projects have no project files', async () => {
    await file('projects/Api/package.json', '{}');
    const calls: string[][] = [];

    const scan = await scanVulnerablePackages([api()], [api()], ws, fakeDotnet({}, calls));

    expect(scan).toEqual({ projectFiles: [], vulnerable: [], problems: [] });
    expect(calls).toEqual([]);
  });

  it('reports a failed restore as a problem, not as clean', async () => {
    const apiFile = await file('projects/Api/src/Api.csproj');

    const scan = await scanVulnerablePackages(
      [api()],
      [api()],
      ws,
      fakeDotnet({ [apiFile]: { restoreExit: 1 } }),
    );

    expect(scan.vulnerable).toEqual([]);
    expect(scan.problems).toEqual([
      {
        project: '@org/api',
        projectFile: 'projects/Api/src/Api.csproj',
        message: 'dotnet restore failed:\nerror NU1301: no feed',
      },
    ]);
  });

  it('reports unreadable output as a problem', async () => {
    const apiFile = await file('projects/Api/src/Api.csproj');

    const scan = await scanVulnerablePackages(
      [api()],
      [api()],
      ws,
      fakeDotnet({ [apiFile]: { stdout: "Unrecognized command or argument '--format'" } }),
    );

    expect(scan.problems).toHaveLength(1);
    expect(scan.problems[0].message).toMatch(/needs \.NET SDK 7\.0\.200 or newer/);
  });

  it('removes the obj folders its restores created and keeps the ones already there', async () => {
    const apiFile = await file('projects/Api/src/Api.csproj');
    const libFile = await file('projects/Lib/src/Lib.csproj');
    await file('projects/Lib/src/obj/project.assets.json', '{"kept":true}');

    await scanVulnerablePackages([api(), lib()], [api(), lib()], ws, fakeDotnet({}));

    expect(existsSync(join(dirname(apiFile), 'obj'))).toBe(false);
    expect(existsSync(join(dirname(libFile), 'obj', 'project.assets.json'))).toBe(true);
  });
});

describe('VulnerablePackagesError', () => {
  it('says what was found and how to release anyway', () => {
    const error = new VulnerablePackagesError(
      {
        projectFiles: ['projects/Api/src/Api.csproj'],
        vulnerable: [
          {
            project: '@org/api',
            projectFile: 'projects/Api/src/Api.csproj',
            id: 'Newtonsoft.Json',
            version: '12.0.1',
            severity: 'High',
            advisoryUrl: 'https://github.com/advisories/GHSA-5crp-9r3c-p9vr',
            transitive: false,
          },
        ],
        problems: [],
      },
      'Release with vulnerable packages',
      42,
    );

    expect(error.message).toBe(
      [
        'Security check: 1 vulnerable NuGet package in a full release.',
        '  @org/api: Newtonsoft.Json 12.0.1 (High) https://github.com/advisories/GHSA-5crp-9r3c-p9vr',
        '    in projects/Api/src/Api.csproj',
        'Nothing was built or released.',
        'To release anyway: tick "Release with vulnerable packages" on pull request #42, then re-run this job.',
        'To fix it instead: update the packages on the source branch and release again.',
      ].join('\n'),
    );
  });
});
