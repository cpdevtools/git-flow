/**
 * Copy the wiki pages into the release skill as its references.
 *
 * The wiki (`wiki/` at the repository root) is the one place git-flow is
 * documented. A plugin is installed from this folder alone, so the pages have
 * to be inside it: this writes them to `skills/release/references/`, with the
 * wiki's page links (`[Versioning](Versioning)`) turned into file links.
 *
 *   node tools/sync-wiki.ts           write the references
 *   node tools/sync-wiki.ts --check   fail if they differ from the wiki
 *
 * The output is formatted here, with the repository's prettier settings, so
 * what this writes is what is committed.
 */

import { readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import * as prettier from 'prettier';

const projectDir = join(import.meta.dirname, '..');
const wikiDir = join(projectDir, '..', '..', 'wiki');
const referencesDir = join(projectDir, 'skills', 'release', 'references');

/** Wiki furniture that is not a page of its own. */
const notPages = new Set(['_Sidebar.md', '_Footer.md']);

/** `[text](Page)` and `[text](Page#anchor)` → `[text](Page.md…)`, for pages that exist. */
function linkToFiles(markdown: string, pages: Set<string>): string {
  return markdown.replace(
    /\]\(([A-Za-z0-9-]+)(#[^)\s]*)?\)/g,
    (whole, page: string, anchor: string | undefined) =>
      pages.has(page) ? `](${page}.md${anchor ?? ''})` : whole,
  );
}

async function render(file: string, pages: Set<string>): Promise<string> {
  const source = await readFile(join(wikiDir, file), 'utf-8');
  const header = `<!-- Copied from wiki/${file} by tools/sync-wiki.ts. Edit the wiki page, then run the sync. -->\n\n`;
  const options = await prettier.resolveConfig(join(referencesDir, file));
  return prettier.format(header + linkToFiles(source, pages), { ...options, parser: 'markdown' });
}

async function existing(): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const names = await readdir(referencesDir).catch(() => [] as string[]);
  for (const name of names) {
    found.set(name, await readFile(join(referencesDir, name), 'utf-8'));
  }
  return found;
}

const check = process.argv.includes('--check');
const files = (await readdir(wikiDir)).filter((f) => f.endsWith('.md') && !notPages.has(f)).sort();
const pages = new Set(files.map((f) => f.slice(0, -'.md'.length)));

const wanted = new Map<string, string>();
for (const file of files) {
  wanted.set(file, await render(file, pages));
}

const current = await existing();
const stale = [
  ...[...wanted].filter(([name, text]) => current.get(name) !== text).map(([name]) => name),
  ...[...current.keys()].filter((name) => !wanted.has(name)),
];

if (check) {
  if (stale.length > 0) {
    console.error(
      `The release skill's references differ from the wiki:\n` +
        stale.map((name) => `  ${name}`).join('\n') +
        `\nRun: pnpm sync.skills`,
    );
    process.exit(1);
  }
  console.log(`${wanted.size} reference pages match the wiki.`);
} else {
  await rm(referencesDir, { recursive: true, force: true });
  await mkdir(referencesDir, { recursive: true });
  for (const [name, text] of wanted) {
    await writeFile(join(referencesDir, name), text);
  }
  console.log(`Wrote ${wanted.size} reference pages (${stale.length} changed).`);
}
