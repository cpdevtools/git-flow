/**
 * GitHub Action entry point for Phase 2 Build & Pack workflow
 */

import * as core from '@actions/core';
import * as github from '@actions/github';
import { resolve } from 'node:path';
import {
  runBuildPack,
  cleanupEmptyDraftReleases,
  VulnerablePackagesError,
} from '@cpdevtools/git-flow/build-pack';

async function run(): Promise<void> {
  try {
    // Get inputs - read from environment variables directly since we run tsx from workspace root
    const prNumber = parseInt(
      process.env['INPUT_PR-NUMBER'] || process.env.INPUT_PR_NUMBER || '0',
      10,
    );
    const token = process.env['INPUT_TOKEN'] || process.env.GITHUB_TOKEN || '';
    // Pack handlers authenticate against registries through the env var each
    // registry entry names (`auth: GITHUB_TOKEN` for ghcr / GitHub Packages).
    if (token && !process.env.GITHUB_TOKEN) process.env.GITHUB_TOKEN = token;
    const workspaceRoot =
      process.env['INPUT_WORKSPACE-ROOT'] || process.env.INPUT_WORKSPACE_ROOT || process.cwd();

    // Validate inputs
    if (isNaN(prNumber) || prNumber < 0) {
      throw new Error(`Invalid PR number: ${core.getInput('pr-number')}`);
    }

    const isManualDispatch = prNumber === 0;

    // Get GitHub context
    const sha = process.env.GITHUB_SHA || '';
    const runNumber = parseInt(process.env.GITHUB_RUN_NUMBER || '0', 10);

    if (!sha) {
      throw new Error('GITHUB_SHA environment variable not set');
    }

    if (!runNumber) {
      throw new Error('GITHUB_RUN_NUMBER environment variable not set');
    }

    // Fetch PR body (skip for manual dispatch)
    const octokit = github.getOctokit(token);
    const [owner, repo] = (process.env.GITHUB_REPOSITORY || '/').split('/');

    let prBody = '';
    // Source branch recorded in the release metadata: the release PR's head, or
    // on manual dispatch the ref the workflow runs on (minus any release/ prefix).
    let branch = (process.env.GITHUB_REF_NAME || '').replace(/^release\//, '') || undefined;
    if (!isManualDispatch) {
      const { data: pr } = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: prNumber,
      });

      if (!pr.body) {
        throw new Error(`PR #${prNumber} has no description`);
      }
      prBody = pr.body;
      branch = pr.head.ref;
    } else {
      // For manual dispatch, create a default body with YAML metadata
      prBody = `Manual dispatch from commit ${sha.substring(0, 7)}

\`\`\`yaml
runNumber: ${runNumber}
sha: ${sha}
timestamp: ${new Date().toISOString()}
sourceBranch: main
projects:
  - name: @cpdevtools/git-flow
    version: 0.0.0-DEFAULT
    path: packages/git-flow
    releaseType: dev
\`\`\``;
    }

    // Run build & pack workflow
    core.info(`Starting Build & Pack workflow for PR #${prNumber}`);
    core.info(`Workspace: ${workspaceRoot}`);
    core.info(`SHA: ${sha}`);
    core.info(`Run: ${runNumber}`);

    const result = await runBuildPack(
      {
        workspaceRoot,
        githubToken: token,
        prNumber,
        branch,
        sha,
        runNumber,
      },
      prBody,
    );

    // Set outputs
    core.setOutput('projects-built', result.built.length);
    core.setOutput('projects-packed', result.packed.length);
    core.setOutput('projects-uploaded', result.uploaded.length);
    core.setOutput('projects-skipped', result.skipped.length);

    // Log summary
    const repoUrl = `https://github.com/${owner}/${repo}`;
    const prLink = !isManualDispatch
      ? `<a href="${repoUrl}/pull/${prNumber}">PR #${prNumber}</a>`
      : '<em>manual dispatch</em>';

    core.summary.addHeading('Build & Pack Results');

    if (result.releases.length > 0) {
      core.summary.addHeading('Draft Releases', 3);
      // Two links on purpose. A job summary is read both while the run is live
      // and long afterwards, and it cannot be edited once the job ends: the
      // draft link is the only way to open the release now, and it dies the
      // moment publish-release tags it; the version link is dead until then and
      // correct forever after.
      core.summary.addList(
        result.releases.map((r) => {
          const version = `<a href="${r.url}">${r.version}</a>`;
          const draft = r.draftUrl ? ` · <a href="${r.draftUrl}">draft</a>` : '';
          return `<strong>${r.name}</strong> ${version}${draft}`;
        }),
      );
      core.summary.addRaw(
        '<p><em>Version links go live once <code>publish-release</code> tags the release; ' +
          'the draft links stop working at the same moment.</em></p>\n',
        true,
      );
    }

    core.summary
      .addTable([
        [
          { data: 'Phase', header: true },
          { data: 'Count', header: true },
        ],
        ['Built', result.built.length.toString()],
        ['Packed', result.packed.length.toString()],
        ['Uploaded', result.uploaded.length.toString()],
        ['Skipped', result.skipped.length.toString()],
        ['Failed', result.failed.length.toString()],
        ['Cancelled (fail-fast)', result.cancelled.length.toString()],
      ])
      .addRaw(`<p><strong>Triggered by:</strong> ${prLink}</p>\n`, true);

    if (result.failed.length > 0) {
      core.summary.addHeading('Failed Projects', 3);
      for (const failure of result.failed) {
        const rawError = failure.error || 'Unknown error';
        // Strip ANSI for both headline and code block (summaries don't support ansi lang)
        // eslint-disable-next-line no-control-regex
        const cleanError = rawError.replace(
          /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g,
          '',
        );
        const errorLines = cleanError
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => /error|Error|failed|exit code/i.test(l) && l.length > 0)
          .slice(0, 5)
          .join('\n');
        core.summary.addRaw(
          `<details><summary>❌ <strong>${failure.project}</strong>${errorLines ? ` — ${errorLines.split('\n')[0].slice(0, 120)}` : ''}</summary>\n\n` +
            `\`\`\`\n${cleanError.trim().slice(0, 8000)}\n\`\`\`\n\n</details>\n`,
          true,
        );
      }
    }

    if (result.cancelled.length > 0) {
      core.summary.addHeading('Cancelled Projects', 3);
      core.summary.addRaw(
        `<p>Not started or aborted by fail-fast after another project failed: ${result.cancelled.map((p) => `<code>${p}</code>`).join(', ')}</p>\n`,
        true,
      );
    }

    await core.summary.write();

    // Fail if any projects failed
    if (result.failed.length > 0) {
      await cleanupEmptyDraftReleases(token, owner, repo, runNumber);
      core.setFailed(`${result.failed.length} project(s) failed`);
    } else {
      core.info(`✅ All projects completed successfully`);
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Best-effort cleanup of empty drafts left by this run
    try {
      const token = process.env['INPUT_TOKEN'] || process.env.GITHUB_TOKEN || '';
      const [owner, repo] = (process.env.GITHUB_REPOSITORY || '/').split('/');
      const runNumber = parseInt(process.env.GITHUB_RUN_NUMBER || '0', 10);
      if (token && owner && repo && runNumber) {
        await cleanupEmptyDraftReleases(token, owner, repo, runNumber);
      }
    } catch (cleanupErr) {
      core.warning(
        `Cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
      );
    }

    if (error instanceof VulnerablePackagesError) {
      await writeSecurityCheckSummary(error);
    }

    core.setFailed(`Build & Pack workflow failed: ${errorMessage}`);

    if (error instanceof Error && error.stack) {
      core.debug(error.stack);
    }
  }
}

/** Job summary for a release the security check stopped. */
async function writeSecurityCheckSummary(error: VulnerablePackagesError): Promise<void> {
  const { vulnerable, problems } = error.scan;
  try {
    core.summary.addHeading('Security check stopped the release');

    if (vulnerable.length > 0) {
      core.summary.addTable([
        [
          { data: 'Project', header: true },
          { data: 'Package', header: true },
          { data: 'Version', header: true },
          { data: 'Severity', header: true },
          { data: 'Advisory', header: true },
          { data: 'Project file', header: true },
        ],
        ...vulnerable.map((pkg) => [
          pkg.project,
          `${pkg.id}${pkg.transitive ? ' <em>(transitive)</em>' : ''}`,
          pkg.version,
          pkg.severity,
          pkg.advisoryUrl
            ? `<a href="${pkg.advisoryUrl}">${pkg.advisoryUrl.split('/').pop()}</a>`
            : '',
          `<code>${pkg.projectFile}</code>`,
        ]),
      ]);
    }

    if (problems.length > 0) {
      core.summary.addHeading('Could not be checked', 3);
      for (const problem of problems) {
        core.summary.addRaw(
          `<details><summary><strong>${problem.project}</strong> — <code>${problem.projectFile}</code></summary>\n\n` +
            `\`\`\`\n${problem.message}\n\`\`\`\n\n</details>\n`,
          true,
        );
      }
    }

    core.summary.addRaw(
      `<p>Nothing was built or released. To release anyway, tick <strong>${error.overrideLabel}</strong> ` +
        'on the release pull request and re-run this job. To fix it instead, update the packages on the ' +
        'source branch and release again.</p>\n',
      true,
    );
    await core.summary.write();
  } catch (summaryErr) {
    core.warning(
      `Could not write the job summary: ${summaryErr instanceof Error ? summaryErr.message : String(summaryErr)}`,
    );
  }
}

run();
