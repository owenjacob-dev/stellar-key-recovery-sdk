// Checks that a tag can be released, and prints its release notes. The
// Release workflow runs it before publishing; run it yourself before tagging.
//
//   node scripts/check-release.mjs v1.2.3
//
// The tag must be "v" and package.json's version, which package-lock.json
// must share, and CHANGELOG.md must have a dated heading for that version,
// such as "## 1.2.3 (2027-01-15)". The notes are the text under it. With
// --dry-run, as in a dry run of the workflow, an "(unreleased)" heading
// passes with a warning.

import { readFileSync } from 'node:fs';

const USAGE = 'usage: node scripts/check-release.mjs [--dry-run] v<version>';
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

try {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const rest = args.filter((arg) => arg !== '--dry-run');
  if (rest.length !== 1) throw new Error(USAGE);
  process.stdout.write(`${checkRelease(rest[0], dryRun)}\n`);
} catch (error) {
  console.error(`check-release: ${error.message}`);
  process.exit(1);
}

/** Checks the release of a tag, and returns its notes. */
function checkRelease(tag, dryRun) {
  if (!TAG.test(tag)) {
    throw new Error(`${tag} is not a version tag, such as v1.2.3 or v1.2.3-beta.1`);
  }
  const version = tag.slice(1);

  const pkg = readJson('package.json');
  if (pkg.version !== version) {
    throw new Error(`${tag} is not package.json's version, ${pkg.version}`);
  }
  const lock = readJson('package-lock.json');
  for (const lockVersion of [lock.version, lock.packages?.['']?.version]) {
    if (lockVersion !== version) {
      throw new Error(
        `package-lock.json has version ${lockVersion}, not ${version}: run npm install to update it`,
      );
    }
  }

  const lines = readFileSync('CHANGELOG.md', 'utf8').split('\n');
  const headings = lines.flatMap((line, index) =>
    line.startsWith('## ') ? [{ index, text: line.slice(3).trim() }] : [],
  );
  const matching = headings.filter(
    (heading) => heading.text === version || heading.text.startsWith(`${version} `),
  );
  if (matching.length !== 1) {
    throw new Error(
      `CHANGELOG.md has ${matching.length === 0 ? 'no' : matching.length} headings for ${version}`,
    );
  }
  const [heading] = matching;
  const date = /^\S+ \((\d{4}-\d{2}-\d{2}|unreleased)\)$/.exec(heading.text)?.[1];
  if (date === undefined) {
    throw new Error(
      `CHANGELOG.md's heading "## ${heading.text}" is not "## ${version} (YYYY-MM-DD)"`,
    );
  }
  if (date === 'unreleased') {
    if (!dryRun) {
      throw new Error(`CHANGELOG.md's heading for ${version} is "(unreleased)": date it`);
    }
    console.error(
      `check-release: CHANGELOG.md's heading for ${version} is "(unreleased)", which a release refuses`,
    );
  } else if (!isDate(date)) {
    throw new Error(`CHANGELOG.md's heading for ${version} has ${date}, which is not a date`);
  }

  const next = headings.find((other) => other.index > heading.index);
  const notes = lines
    .slice(heading.index + 1, next?.index)
    .join('\n')
    .trim();
  if (notes === '') throw new Error(`CHANGELOG.md has nothing under its heading for ${version}`);
  return notes;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Whether a YYYY-MM-DD string is a real date. */
function isDate(date) {
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date);
}
