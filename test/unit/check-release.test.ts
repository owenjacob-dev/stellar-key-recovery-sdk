import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/check-release.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const CHANGELOG = `# Changelog

All notable changes.

## 1.2.0 (2027-01-15)

- A change.

### Fixed

- A fix.

## 1.1.0 (2026-12-01)

- An older change.
`;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

/** Runs the script as the Release workflow does, on a package with these files. */
function checkRelease(
  args: string[],
  files: { version?: string; lockVersion?: string; changelog?: string } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'check-release-'));
  directories.push(directory);
  const version = files.version ?? '1.2.0';
  const lockVersion = files.lockVersion ?? version;
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'example', version }));
  writeFileSync(
    join(directory, 'package-lock.json'),
    JSON.stringify({
      name: 'example',
      version: lockVersion,
      lockfileVersion: 3,
      packages: { '': { name: 'example', version: lockVersion } },
    }),
  );
  writeFileSync(join(directory, 'CHANGELOG.md'), files.changelog ?? CHANGELOG);
  return run(args, directory);
}

function run(args: string[], cwd: string) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('check-release', () => {
  it("prints the notes of the tag's changelog entry, and only those", () => {
    expect(checkRelease(['v1.2.0'])).toEqual({
      status: 0,
      stdout: '- A change.\n\n### Fixed\n\n- A fix.\n',
      stderr: '',
    });
    expect(checkRelease(['v1.1.0'], { version: '1.1.0' }).stdout).toBe('- An older change.\n');
  });

  it('releases a prerelease from its own entry', () => {
    const changelog =
      '## 1.3.0 (2027-03-01)\n\n- Final.\n\n## 1.3.0-beta.1 (2027-02-01)\n\n- Beta.\n';
    expect(checkRelease(['v1.3.0-beta.1'], { version: '1.3.0-beta.1', changelog })).toMatchObject({
      status: 0,
      stdout: '- Beta.\n',
    });
  });

  it.each(['1.2.0', 'v1.2', 'v1.2.0.1', 'v01.2.0', 'v1.2.0+build.1', 'release-1.2.0'])(
    'refuses the tag %s, which is not a version tag',
    (tag) => {
      expect(checkRelease([tag])).toMatchObject({
        status: 1,
        stderr: expect.stringContaining('is not a version tag'),
      });
    },
  );

  it("refuses a tag other than package.json's version, or a package-lock.json behind it", () => {
    expect(checkRelease(['v1.2.1'])).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("v1.2.1 is not package.json's version, 1.2.0"),
    });
    expect(checkRelease(['v1.2.0'], { lockVersion: '1.1.0' })).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('package-lock.json has version 1.1.0, not 1.2.0'),
    });
  });

  it('refuses an undated entry, except in a dry run', () => {
    const changelog = CHANGELOG.replace('## 1.2.0 (2027-01-15)', '## 1.2.0 (unreleased)');
    expect(checkRelease(['v1.2.0'], { changelog })).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('is "(unreleased)": date it'),
    });
    expect(checkRelease(['--dry-run', 'v1.2.0'], { changelog })).toMatchObject({
      status: 0,
      stdout: '- A change.\n\n### Fixed\n\n- A fix.\n',
      stderr: expect.stringContaining('which a release refuses'),
    });
  });

  it.each([
    ['missing', CHANGELOG.replace('## 1.2.0 (2027-01-15)', '## 1.2.1 (2027-01-15)'), 'no headings'],
    ['duplicated', `${CHANGELOG}\n## 1.2.0 (2027-01-16)\n\n- Again.\n`, '2 headings'],
    [
      'not in the format',
      CHANGELOG.replace('## 1.2.0 (2027-01-15)', '## 1.2.0 - 2027-01-15'),
      'is not "## 1.2.0 (YYYY-MM-DD)"',
    ],
    [
      'not a real date',
      CHANGELOG.replace('2027-01-15', '2027-02-30'),
      '2027-02-30, which is not a date',
    ],
    [
      'empty',
      CHANGELOG.replace('- A change.\n\n### Fixed\n\n- A fix.\n', ''),
      'nothing under its heading',
    ],
  ])('refuses a changelog entry that is %s', (_name, changelog, message) => {
    expect(checkRelease(['v1.2.0'], { changelog })).toMatchObject({
      status: 1,
      stderr: expect.stringContaining(message),
    });
  });

  it('explains how to use it', () => {
    expect(checkRelease([])).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('usage:'),
    });
  });

  it("accepts this repository's own package and changelog in a dry run", () => {
    const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(run(['--dry-run', `v${version}`], ROOT)).toMatchObject({ status: 0 });
  });
});
