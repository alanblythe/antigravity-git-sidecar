import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  commitRepo,
  discardFiles,
  discoverRepos,
  getFileDiff,
  getRepoStatus,
  readRepoFile,
  resolveSafeRepoFile,
  stageFiles,
  unstageFiles,
  writeRepoFile,
} from './git.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(dir, 'README.md'), '# Hello\nline 2\n', 'utf-8');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-m', 'initial commit');
}

describe('git-status sidecar backend', () => {
  let root;
  let repoA;
  let repoB;
  let nestedRepo;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'git-sidecar-test-'));
    repoA = join(root, 'alpha');
    repoB = join(root, 'beta');
    nestedRepo = join(root, 'group', 'gamma');

    initRepo(repoA);
    initRepo(repoB);
    initRepo(nestedRepo);

    // Ignored directory containing a fake .git should not be discovered
    mkdirSync(join(root, 'node_modules', 'ignored-pkg', '.git'), { recursive: true });
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('discovers multiple repos including nested repos and skips ignored directories', () => {
    const repos = discoverRepos([root], { maxDepth: 3 });
    const relPaths = repos.map((r) => r.relPath);
    assert.deepEqual(relPaths, ['alpha', 'beta', 'group/gamma']);
  });

  it('reports clean status and detects staged, unstaged, and untracked changes', async () => {
    const [alphaMeta] = discoverRepos([repoA]);
    let status = await getRepoStatus(alphaMeta);
    assert.equal(status.clean, true);
    assert.equal(status.branch.head, 'main');

    // Modify tracked file, stage one new file, leave another untracked
    writeFileSync(join(repoA, 'README.md'), '# Hello\nline 2 modified\nline 3\n', 'utf-8');
    writeFileSync(join(repoA, 'staged.txt'), 'staged content\n', 'utf-8');
    writeFileSync(join(repoA, 'untracked.txt'), 'hello untracked\n', 'utf-8');
    await stageFiles(repoA, { paths: ['staged.txt'] });

    status = await getRepoStatus(alphaMeta);
    assert.equal(status.clean, false);
    assert.equal(status.staged.length, 1);
    assert.equal(status.staged[0].path, 'staged.txt');
    assert.equal(status.unstaged.length, 1);
    assert.equal(status.unstaged[0].path, 'README.md');
    assert.equal(status.untracked.length, 1);
    assert.equal(status.untracked[0].path, 'untracked.txt');
  });

  it('computes unified diffs for working tree, staged, and untracked files', async () => {
    const unstagedDiff = await getFileDiff(repoA, 'README.md', { staged: false });
    assert.equal(unstagedDiff.additions, 2);
    assert.equal(unstagedDiff.deletions, 1);
    assert.match(unstagedDiff.diff, /\+line 2 modified/);

    const stagedDiff = await getFileDiff(repoA, 'staged.txt', { staged: true });
    assert.equal(stagedDiff.additions, 1);
    assert.match(stagedDiff.diff, /\+staged content/);

    const untrackedDiff = await getFileDiff(repoA, 'untracked.txt', { untracked: true });
    assert.equal(untrackedDiff.additions, 1);
    assert.match(untrackedDiff.diff, /\+hello untracked/);
  });

  it('reads and writes files safely and blocks path traversal or .git access', () => {
    const file = readRepoFile(repoA, 'README.md');
    assert.equal(file.isBinary, false);
    assert.match(file.content, /line 2 modified/);

    writeRepoFile(repoA, 'README.md', '# Hello\nedited inline\n');
    assert.equal(readFileSync(join(repoA, 'README.md'), 'utf-8'), '# Hello\nedited inline\n');

    assert.throws(() => resolveSafeRepoFile(repoA, '../beta/README.md'), /escapes repository root/);
    assert.throws(() => resolveSafeRepoFile(repoA, '.git/config'), /not allowed/);
    assert.throws(() => resolveSafeRepoFile(repoA, '/etc/passwd'), /Invalid relative file path/);
  });

  it('supports unstage, discard, stage-all, and commit workflows', async () => {
    const [alphaMeta] = discoverRepos([repoA]);

    // Unstage staged.txt -> moves back to untracked
    await unstageFiles(repoA, { paths: ['staged.txt'] });
    let status = await getRepoStatus(alphaMeta);
    assert.equal(status.staged.length, 0);
    assert.equal(status.untracked.length, 2);

    // Discard unstaged changes in README.md and delete untracked.txt
    await discardFiles(repoA, { paths: ['README.md'], untracked: false });
    await discardFiles(repoA, { paths: ['untracked.txt'], untracked: true });
    status = await getRepoStatus(alphaMeta);
    assert.equal(status.unstaged.length, 0);
    assert.equal(status.untracked.length, 1);
    assert.equal(status.untracked[0].path, 'staged.txt');

    // Stage all and commit
    await stageFiles(repoA, { all: true });
    const commitRes = await commitRepo(repoA, 'add staged.txt');
    assert.equal(commitRes.ok, true);

    status = await getRepoStatus(alphaMeta);
    assert.equal(status.clean, true);
  });
});
