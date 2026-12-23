import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import {
  commitRepo,
  discardFiles,
  discoverRepos,
  getFileDiff,
  getRepoStatus,
  normalizeRootPath,
  readRepoFile,
  stageFiles,
  unstageFiles,
  writeRepoFile,
} from './git.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC_FILES = {
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};

const DISCOVERY_TTL_MS = 5000;
const discoveryCache = new Map(); // cacheKey -> { repos, at }

function jsonError(message, status = 400) {
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    contentType: 'application/json',
  });
}

function parseRootsParam(data) {
  const rawList = [];
  if (typeof data?.roots === 'string' && data.roots.trim()) {
    try {
      const parsed = JSON.parse(data.roots);
      if (Array.isArray(parsed)) rawList.push(...parsed);
      else rawList.push(data.roots);
    } catch {
      rawList.push(...data.roots.split(',').map((s) => s.trim()).filter(Boolean));
    }
  } else if (Array.isArray(data?.roots)) {
    rawList.push(...data.roots);
  }
  if (typeof data?.root === 'string' && data.root.trim()) {
    rawList.push(data.root.trim());
  }
  const normalized = [];
  const seen = new Set();
  for (const r of rawList) {
    const p = normalizeRootPath(r);
    if (p && !seen.has(p)) {
      seen.add(p);
      normalized.push(p);
    }
  }
  return normalized;
}

function getDiscoveredRepos(roots, { forceRefresh = false, maxDepth = 3 } = {}) {
  const cacheKey = `${maxDepth}|${roots.join('\0')}`;
  const now = Date.now();
  const cached = discoveryCache.get(cacheKey);
  if (!forceRefresh && cached && now - cached.at < DISCOVERY_TTL_MS) {
    return cached.repos;
  }
  const repos = discoverRepos(roots, { maxDepth });
  discoveryCache.set(cacheKey, { repos, at: now });
  if (discoveryCache.size > 32) {
    discoveryCache.delete(discoveryCache.keys().next().value);
  }
  return repos;
}

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
  app.api(
    route,
    () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType }),
    'GET'
  );
}

app.api('/api/repos', async (data) => {
  try {
    let roots = parseRootsParam(data);
    if (roots.length === 0 && process.env.GIT_SIDECAR_DEFAULT_ROOT) {
      const fallback = normalizeRootPath(process.env.GIT_SIDECAR_DEFAULT_ROOT);
      if (fallback) roots = [fallback];
    }

    if (roots.length === 0) {
      return {
        ok: true,
        roots: [],
        repos: [],
        etag: 'empty',
        needsWorkspace: true,
      };
    }

    const forceRefresh = data?.refresh === '1' || data?.refresh === 'true';
    const maxDepth = Math.min(Math.max(Number(data?.maxDepth) || 3, 0), 5);
    const discovered = getDiscoveredRepos(roots, { forceRefresh, maxDepth });
    const repos = await Promise.all(discovered.map((r) => getRepoStatus(r)));

    const etag = createHash('sha256')
      .update(JSON.stringify({ roots, repos }))
      .digest('hex')
      .slice(0, 24);

    if (!forceRefresh && data?.etag && data.etag === etag) {
      return { ok: true, unchanged: true, etag };
    }

    return {
      ok: true,
      roots,
      repos,
      etag,
      needsWorkspace: false,
    };
  } catch (err) {
    return jsonError(err.message || String(err), 500);
  }
}, 'GET');

app.api('/api/diff', async (data) => {
  try {
    const repo = data?.repo;
    const file = data?.file;
    const staged = data?.staged === '1' || data?.staged === 'true';
    const untracked = data?.untracked === '1' || data?.untracked === 'true';
    const result = await getFileDiff(repo, file, { staged, untracked });
    return { ok: true, ...result };
  } catch (err) {
    return jsonError(err.message || String(err), 400);
  }
}, 'GET');

app.api('/api/file', async (data) => {
  try {
    const result = readRepoFile(data?.repo, data?.file);
    return { ok: true, ...result };
  } catch (err) {
    return jsonError(err.message || String(err), 400);
  }
}, 'GET');

app.api('/api/file', async (data) => {
  try {
    const result = writeRepoFile(data?.repo, data?.file, data?.content);
    return result;
  } catch (err) {
    return jsonError(err.message || String(err), 400);
  }
}, 'POST');

app.api('/api/git/stage', async (data) => {
  try {
    return await stageFiles(data?.repo, { paths: data?.paths, all: Boolean(data?.all) });
  } catch (err) {
    return jsonError(err.message || String(err), 400);
  }
}, 'POST');

app.api('/api/git/unstage', async (data) => {
  try {
    return await unstageFiles(data?.repo, { paths: data?.paths, all: Boolean(data?.all) });
  } catch (err) {
    return jsonError(err.message || String(err), 400);
  }
}, 'POST');

app.api('/api/git/discard', async (data) => {
  try {
    return await discardFiles(data?.repo, {
      paths: data?.paths,
      untracked: Boolean(data?.untracked),
    });
  } catch (err) {
    return jsonError(err.message || String(err), 400);
  }
}, 'POST');

app.api('/api/git/commit', async (data) => {
  try {
    return await commitRepo(data?.repo, data?.message);
  } catch (err) {
    return jsonError(err.message || String(err), 400);
  }
}, 'POST');

app.run();
