import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.cache',
  '.tox',
  'vendor',
  '.terraform',
  '.direnv',
]);

const MAX_EDIT_BYTES = 1024 * 1024; // 1 MiB
const MAX_DIFF_BYTES = 2 * 1024 * 1024; // 2 MiB
const GIT_TIMEOUT_MS = 10000;

export function normalizeRootPath(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  let p = input.trim();
  if (p.startsWith('file://')) {
    try {
      p = fileURLToPath(p);
    } catch {
      return null;
    }
  }
  if (!isAbsolute(p)) return null;
  try {
    const real = realpathSync(p);
    const st = statSync(real);
    return st.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export function isPathInside(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  if (resolvedTarget === resolvedRoot) return true;
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;
  return resolvedTarget.startsWith(prefix);
}

export function resolveSafeRepoFile(repoPath, relPath) {
  if (typeof repoPath !== 'string' || typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Invalid repository or file path');
  }
  const realRepo = normalizeRootPath(repoPath);
  if (!realRepo) throw new Error('Repository directory does not exist');

  // Disallow absolute paths, NUL bytes, or .git internal mutations.
  if (relPath.includes('\0') || isAbsolute(relPath)) {
    throw new Error('Invalid relative file path');
  }
  const candidate = resolve(realRepo, relPath);
  if (!isPathInside(candidate, realRepo) || candidate === realRepo) {
    throw new Error('Path escapes repository root');
  }
  const normalizedRel = relative(realRepo, candidate).split(sep).join('/');
  if (normalizedRel === '.git' || normalizedRel.startsWith('.git/')) {
    throw new Error('Direct access to .git metadata is not allowed');
  }

  // If the file exists, verify its realpath also stays inside the repo.
  if (existsSync(candidate)) {
    const realCandidate = realpathSync(candidate);
    if (!isPathInside(realCandidate, realRepo)) {
      throw new Error('Symlink target escapes repository root');
    }
  }

  return { realRepo, absPath: candidate, relPath: normalizedRel };
}

function isGitRepoDir(dirPath) {
  return existsSync(join(dirPath, '.git'));
}

export function discoverRepos(roots, { maxDepth = 3 } = {}) {
  const seen = new Set();
  const repos = [];

  function scan(dir, rootDir, depth) {
    let real;
    try {
      real = realpathSync(dir);
    } catch {
      return;
    }

    if (isGitRepoDir(real) && !seen.has(real)) {
      seen.add(real);
      const rel = relative(rootDir, real).split(sep).join('/');
      repos.push({
        id: createHash('sha256').update(real).digest('hex').slice(0, 16),
        path: real,
        uri: pathToFileURL(real).href,
        name: rel ? basename(real) : basename(rootDir),
        relPath: rel || '.',
        root: rootDir,
      });
    }

    if (depth >= maxDepth) return;

    let entries;
    try {
      entries = readdirSync(real, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith('.') && entry.name !== '.config') continue;
      scan(join(real, entry.name), rootDir, depth + 1);
    }
  }

  for (const rawRoot of roots) {
    const rootDir = normalizeRootPath(rawRoot);
    if (!rootDir) continue;
    scan(rootDir, rootDir, 0);
  }

  repos.sort((a, b) => {
    if (a.relPath === '.' && b.relPath !== '.') return -1;
    if (b.relPath === '.' && a.relPath !== '.') return 1;
    return a.relPath.localeCompare(b.relPath);
  });

  return repos;
}

async function runGit(repoPath, args, { maxBuffer = MAX_DIFF_BYTES } = {}) {
  const { stdout, stderr } = await execFileAsync('git', ['-C', repoPath, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  });
  return { stdout, stderr };
}

function statusLabel(code) {
  switch (code) {
    case 'M': return 'modified';
    case 'A': return 'added';
    case 'D': return 'deleted';
    case 'R': return 'renamed';
    case 'C': return 'copied';
    case 'T': return 'typechange';
    case 'U': return 'conflict';
    case '?': return 'untracked';
    default: return 'changed';
  }
}

export function parsePorcelainV2(stdout, repoPath) {
  const branch = {
    head: '(unknown)',
    oid: '',
    upstream: '',
    ahead: 0,
    behind: 0,
    detached: false,
  };
  const conflicts = [];
  const staged = [];
  const unstaged = [];
  const untracked = [];

  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const line = tokens[i++];
    if (!line) continue;

    if (line.startsWith('# ')) {
      if (line.startsWith('# branch.oid ')) {
        branch.oid = line.slice('# branch.oid '.length).trim();
      } else if (line.startsWith('# branch.head ')) {
        const head = line.slice('# branch.head '.length).trim();
        branch.head = head;
        branch.detached = head === '(detached)';
      } else if (line.startsWith('# branch.upstream ')) {
        branch.upstream = line.slice('# branch.upstream '.length).trim();
      } else if (line.startsWith('# branch.ab ')) {
        const match = /\+(\d+)\s+-(\d+)/.exec(line);
        if (match) {
          branch.ahead = Number(match[1]);
          branch.behind = Number(match[2]);
        }
      }
      continue;
    }

    if (line.startsWith('? ')) {
      const filePath = line.slice(2);
      untracked.push({
        path: filePath,
        uri: pathToFileURL(join(repoPath, filePath)).href,
        code: '?',
        status: 'untracked',
      });
      continue;
    }

    if (line.startsWith('1 ')) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = line.split(' ');
      if (parts.length < 9) continue;
      const xy = parts[1];
      const filePath = parts.slice(8).join(' ');
      const x = xy[0] || '.';
      const y = xy[1] || '.';
      const uri = pathToFileURL(join(repoPath, filePath)).href;
      if (x !== '.') {
        staged.push({ path: filePath, uri, code: x, status: statusLabel(x) });
      }
      if (y !== '.') {
        unstaged.push({ path: filePath, uri, code: y, status: statusLabel(y) });
      }
      continue;
    }

    if (line.startsWith('2 ')) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      const parts = line.split(' ');
      if (parts.length < 10) continue;
      const xy = parts[1];
      const filePath = parts.slice(9).join(' ');
      const origPath = tokens[i++] || '';
      const x = xy[0] || '.';
      const y = xy[1] || '.';
      const uri = pathToFileURL(join(repoPath, filePath)).href;
      if (x !== '.') {
        staged.push({ path: filePath, origPath, uri, code: x, status: statusLabel(x) });
      }
      if (y !== '.') {
        unstaged.push({ path: filePath, origPath, uri, code: y, status: statusLabel(y) });
      }
      continue;
    }

    if (line.startsWith('u ')) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = line.split(' ');
      if (parts.length < 11) continue;
      const xy = parts[1];
      const filePath = parts.slice(10).join(' ');
      conflicts.push({
        path: filePath,
        uri: pathToFileURL(join(repoPath, filePath)).href,
        code: 'U',
        xy,
        status: 'conflict',
      });
    }
  }

  const totalChanges = conflicts.length + staged.length + unstaged.length + untracked.length;
  return {
    branch,
    conflicts,
    staged,
    unstaged,
    untracked,
    totalChanges,
    clean: totalChanges === 0,
  };
}

export async function getRepoStatus(repoMeta) {
  try {
    const { stdout } = await runGit(repoMeta.path, ['status', '--porcelain=v2', '--branch', '-z']);
    const parsed = parsePorcelainV2(stdout, repoMeta.path);
    return {
      ...repoMeta,
      ...parsed,
      error: null,
    };
  } catch (err) {
    return {
      ...repoMeta,
      branch: { head: '(error)', oid: '', upstream: '', ahead: 0, behind: 0, detached: false },
      conflicts: [],
      staged: [],
      unstaged: [],
      untracked: [],
      totalChanges: 0,
      clean: true,
      error: err.message || String(err),
    };
  }
}

function isBufferBinary(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function synthesizeUntrackedDiff(relPath, buf) {
  if (isBufferBinary(buf)) {
    return {
      diff: `Binary file ${relPath} (${buf.length} bytes)`,
      additions: 0,
      deletions: 0,
      isBinary: true,
    };
  }
  const text = buf.toString('utf-8');
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
  ];
  const body = lines.map((l) => `+${l}`);
  return {
    diff: [...header, ...body].join('\n'),
    additions: lines.length,
    deletions: 0,
    isBinary: false,
  };
}

function countDiffStats(diffText) {
  let additions = 0;
  let deletions = 0;
  let isBinary = false;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      isBinary = true;
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      additions++;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions++;
    }
  }
  return { additions, deletions, isBinary };
}

export async function getFileDiff(repoPath, relPath, { staged = false, untracked = false } = {}) {
  const { realRepo, absPath, relPath: safeRel } = resolveSafeRepoFile(repoPath, relPath);

  if (untracked) {
    if (!existsSync(absPath)) {
      return { repo: realRepo, path: safeRel, diff: '', additions: 0, deletions: 0, isBinary: false, exists: false };
    }
    const st = statSync(absPath);
    if (st.size > MAX_EDIT_BYTES) {
      return {
        repo: realRepo,
        path: safeRel,
        diff: `File too large to preview (${st.size} bytes)`,
        additions: 0,
        deletions: 0,
        isBinary: true,
        exists: true,
      };
    }
    const buf = readFileSync(absPath);
    const synth = synthesizeUntrackedDiff(safeRel, buf);
    return { repo: realRepo, path: safeRel, ...synth, exists: true };
  }

  const args = ['diff', '--no-color', '--unified=3'];
  if (staged) args.push('--cached');
  args.push('--', safeRel);

  const { stdout } = await runGit(realRepo, args);
  const stats = countDiffStats(stdout);
  return {
    repo: realRepo,
    path: safeRel,
    staged: Boolean(staged),
    diff: stdout,
    ...stats,
    exists: existsSync(absPath),
  };
}

export function readRepoFile(repoPath, relPath) {
  const { realRepo, absPath, relPath: safeRel } = resolveSafeRepoFile(repoPath, relPath);
  if (!existsSync(absPath)) {
    throw new Error('File does not exist on disk');
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    throw new Error('Target is not a regular file');
  }
  if (st.size > MAX_EDIT_BYTES) {
    throw new Error(`File exceeds 1 MiB quick-edit limit (${st.size} bytes)`);
  }
  const buf = readFileSync(absPath);
  if (isBufferBinary(buf)) {
    return {
      repo: realRepo,
      path: safeRel,
      uri: pathToFileURL(absPath).href,
      isBinary: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      content: null,
    };
  }
  return {
    repo: realRepo,
    path: safeRel,
    uri: pathToFileURL(absPath).href,
    isBinary: false,
    size: st.size,
    mtimeMs: st.mtimeMs,
    content: buf.toString('utf-8'),
  };
}

export function writeRepoFile(repoPath, relPath, content) {
  if (typeof content !== 'string') {
    throw new Error('Content must be a string');
  }
  const byteLen = Buffer.byteLength(content, 'utf-8');
  if (byteLen > MAX_EDIT_BYTES) {
    throw new Error('Content exceeds 1 MiB quick-edit limit');
  }
  const { realRepo, absPath, relPath: safeRel } = resolveSafeRepoFile(repoPath, relPath);
  writeFileSync(absPath, content, 'utf-8');
  const st = statSync(absPath);
  return {
    ok: true,
    repo: realRepo,
    path: safeRel,
    size: st.size,
    mtimeMs: st.mtimeMs,
  };
}

function validateFileList(repoPath, paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('At least one file path is required');
  }
  const validated = paths.map((p) => resolveSafeRepoFile(repoPath, p));
  return {
    realRepo: validated[0].realRepo,
    relPaths: validated.map((v) => v.relPath),
    absPaths: validated.map((v) => v.absPath),
  };
}

export async function stageFiles(repoPath, { paths, all = false } = {}) {
  const realRepo = normalizeRootPath(repoPath);
  if (!realRepo || !isGitRepoDir(realRepo)) throw new Error('Invalid Git repository');
  if (all) {
    await runGit(realRepo, ['add', '-A']);
    return { ok: true };
  }
  const { relPaths } = validateFileList(realRepo, paths);
  await runGit(realRepo, ['add', '--', ...relPaths]);
  return { ok: true };
}

export async function unstageFiles(repoPath, { paths, all = false } = {}) {
  const realRepo = normalizeRootPath(repoPath);
  if (!realRepo || !isGitRepoDir(realRepo)) throw new Error('Invalid Git repository');

  const targetArgs = all ? ['.'] : validateFileList(realRepo, paths).relPaths;
  try {
    await runGit(realRepo, ['restore', '--staged', '--', ...targetArgs]);
  } catch {
    // Fallback for unborn HEAD (initial commit not yet created)
    if (all) {
      await runGit(realRepo, ['rm', '--cached', '-r', '--quiet', '--', '.']);
    } else {
      await runGit(realRepo, ['rm', '--cached', '--quiet', '--', ...targetArgs]);
    }
  }
  return { ok: true };
}

export async function discardFiles(repoPath, { paths, untracked = false } = {}) {
  const realRepo = normalizeRootPath(repoPath);
  if (!realRepo || !isGitRepoDir(realRepo)) throw new Error('Invalid Git repository');
  const { relPaths, absPaths } = validateFileList(realRepo, paths);
  if (untracked) {
    for (const absPath of absPaths) {
      if (existsSync(absPath)) {
        rmSync(absPath, { recursive: true, force: true });
      }
    }
    return { ok: true };
  }
  try {
    await runGit(realRepo, ['restore', '--worktree', '--', ...relPaths]);
  } catch {
    await runGit(realRepo, ['checkout', '--', ...relPaths]);
  }
  return { ok: true };
}

export async function commitRepo(repoPath, message) {
  const realRepo = normalizeRootPath(repoPath);
  if (!realRepo || !isGitRepoDir(realRepo)) throw new Error('Invalid Git repository');
  if (typeof message !== 'string' || !message.trim()) {
    throw new Error('Commit message cannot be empty');
  }
  const { stdout } = await runGit(realRepo, ['commit', '-m', message.trim()]);
  return { ok: true, output: stdout.trim() };
}
