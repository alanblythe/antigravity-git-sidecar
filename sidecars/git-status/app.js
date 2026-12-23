(() => {
  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search;
  const urlParams = new URLSearchParams(rawSearch);

  const state = {
    workspaceRoots: [],
    manualRoot: urlParams.get('root') || '',
    repos: [],
    etag: '',
    filter: '',
    viewMode: 'flat', // 'flat' | 'tree'
    hideClean: false,
    expandedRepos: new Set(),
    collapsedGroups: new Set(),
    collapsedDirs: new Set(),
    commitDrafts: new Map(), // repoPath -> string
    selectedFile: null, // { repoPath, repoName, path, uri, code, section }
    inspectorTab: 'diff', // 'diff' | 'edit'
    editorDirty: false,
    editorOriginal: '',
    pollTimer: null,
  };

  // ---------- DOM refs ----------
  const elRepoList = document.getElementById('repo-list');
  const elRepoCount = document.getElementById('repo-count-pill');
  const elFilter = document.getElementById('filter-input');
  const elBtnViewMode = document.getElementById('btn-view-mode');
  const elBtnHideClean = document.getElementById('btn-hide-clean');
  const elBtnRefresh = document.getElementById('btn-refresh');
  const elBtnRootToggle = document.getElementById('btn-root-toggle');
  const elRootBar = document.getElementById('root-bar');
  const elRootInput = document.getElementById('root-input');
  const elBtnRootApply = document.getElementById('btn-root-apply');
  const elBtnRootReset = document.getElementById('btn-root-reset');

  const elInspector = document.getElementById('inspector');
  const elInspectorBadge = document.getElementById('inspector-badge');
  const elInspectorFilename = document.getElementById('inspector-filename');
  const elInspectorSubpath = document.getElementById('inspector-subpath');
  const elTabDiff = document.getElementById('tab-diff');
  const elTabEdit = document.getElementById('tab-edit');
  const elBtnOpenEditor = document.getElementById('btn-open-editor');
  const elBtnCloseInspector = document.getElementById('btn-close-inspector');
  const elDiffStats = document.getElementById('diff-stats');
  const elBtnInspectorStage = document.getElementById('btn-inspector-stage');
  const elBtnInspectorUnstage = document.getElementById('btn-inspector-unstage');
  const elBtnSaveFile = document.getElementById('btn-save-file');
  const elDiffPane = document.getElementById('diff-pane');
  const elEditPane = document.getElementById('edit-pane');
  const elFileEditor = document.getElementById('file-editor');
  const elToast = document.getElementById('toast');

  // ---------- Theme sync ----------
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #0f1117)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class'],
  });

  // ---------- Helpers ----------
  let toastTimer = null;
  function showToast(msg, isError = false) {
    elToast.textContent = msg;
    elToast.classList.toggle('error', isError);
    elToast.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => elToast.classList.add('hidden'), 3200);
  }

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function badgeClass(code) {
    if (code === '?') return 'badge-Q';
    return `badge-${code || 'M'}`;
  }

  function splitFilePath(relPath) {
    const idx = relPath.lastIndexOf('/');
    if (idx === -1) return { name: relPath, dir: '' };
    return { name: relPath.slice(idx + 1), dir: relPath.slice(0, idx) };
  }

  function sidecarFetch(path, init = {}) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return f(path, init);
  }

  async function apiGet(path, { backgroundPoll = false } = {}) {
    const headers = backgroundPoll ? { 'X-Sidecar-Background-Poll': '1' } : {};
    const res = await sidecarFetch(path, { method: 'GET', headers });
    const json = await res.json();
    if (!res.ok || json.ok === false) {
      throw new Error(json.error || `Request failed (${res.status})`);
    }
    return json;
  }

  async function apiPost(path, payload) {
    const res = await sidecarFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok || json.ok === false) {
      throw new Error(json.error || `Request failed (${res.status})`);
    }
    return json;
  }

  function openInAntigravity(uri) {
    if (!uri) return;
    if (window.sidecar?.ui?.toggleAuxPane) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
    } else {
      showToast('Native editor bridge is only available inside Antigravity.', true);
    }
  }

  // ---------- Workspace detection ----------
  function currentRoots() {
    if (state.manualRoot.trim()) return [state.manualRoot.trim()];
    return state.workspaceRoots;
  }

  async function initWorkspaceDetection() {
    if (typeof window.sidecar?.onWorkspaceChange === 'function') {
      window.sidecar.onWorkspaceChange((uris) => {
        if (Array.isArray(uris)) {
          state.workspaceRoots = uris;
          if (!state.manualRoot) {
            state.etag = '';
            loadRepos({ forceRefresh: true });
          }
        }
      });
    }
    if (typeof window.sidecar?.getWorkspaceUris === 'function') {
      try {
        const uris = await Promise.race([
          window.sidecar.getWorkspaceUris(),
          new Promise((resolve) => setTimeout(() => resolve([]), 1200)),
        ]);
        if (Array.isArray(uris) && uris.length > 0) {
          state.workspaceRoots = uris;
        }
      } catch {
        // Ignore and rely on manual root override
      }
    }
  }

  // ---------- Data loading ----------
  let inFlightRepos = false;
  async function loadRepos({ forceRefresh = false, backgroundPoll = false } = {}) {
    if (inFlightRepos) return;
    inFlightRepos = true;
    try {
      const qs = new URLSearchParams();
      const roots = currentRoots();
      if (roots.length > 0) qs.set('roots', JSON.stringify(roots));
      const convId = window.sidecar?.conversationId || urlParams.get('conversationId') || '';
      if (convId) qs.set('conversationId', convId);
      if (forceRefresh) qs.set('refresh', '1');
      else if (state.etag) qs.set('etag', state.etag);

      const data = await apiGet(`/api/repos?${qs.toString()}`, { backgroundPoll });
      if (data.unchanged) return;

      state.etag = data.etag || '';
      state.repos = Array.isArray(data.repos) ? data.repos : [];
      if (Array.isArray(data.roots) && data.roots.length > 0 && !elRootInput.value) {
        elRootInput.value = data.roots[0];
      }

      // Auto-expand dirty repos on first load (or single repo workspace).
      if (state.expandedRepos.size === 0 && state.repos.length > 0) {
        if (state.repos.length === 1) {
          state.expandedRepos.add(state.repos[0].id);
        } else {
          for (const r of state.repos) {
            if (!r.clean) state.expandedRepos.add(r.id);
          }
        }
      }

      renderRepos();

      // If a file is open in Diff tab, keep its diff fresh on changes.
      if (state.selectedFile && state.inspectorTab === 'diff') {
        loadSelectedDiff();
      }
    } catch (err) {
      if (!backgroundPoll) showToast(err.message, true);
    } finally {
      inFlightRepos = false;
    }
  }

  // ---------- Tree builder ----------
  function buildFileTree(files) {
    const root = { dirs: new Map(), files: [] };
    for (const f of files) {
      const parts = f.path.split('/');
      let node = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        if (!node.dirs.has(seg)) {
          node.dirs.set(seg, { name: seg, dirs: new Map(), files: [] });
        }
        node = node.dirs.get(seg);
      }
      node.files.push(f);
    }
    return root;
  }

  // ---------- Rendering ----------
  function matchesFilter(repo, file) {
    const q = state.filter.trim().toLowerCase();
    if (!q) return true;
    if (file) {
      return (
        file.path.toLowerCase().includes(q) ||
        repo.name.toLowerCase().includes(q) ||
        repo.relPath.toLowerCase().includes(q)
      );
    }
    return (
      repo.name.toLowerCase().includes(q) ||
      repo.relPath.toLowerCase().includes(q) ||
      (repo.branch?.head || '').toLowerCase().includes(q)
    );
  }

  function renderFileRow(repo, file, section, depth = 0) {
    const isSelected =
      state.selectedFile &&
      state.selectedFile.repoPath === repo.path &&
      state.selectedFile.path === file.path &&
      state.selectedFile.section === section;

    const { name, dir } = splitFilePath(file.path);
    const padLeft = 6 + depth * 14;

    const row = document.createElement('div');
    row.className = `file-row${isSelected ? ' selected' : ''}`;
    row.style.paddingLeft = `${padLeft}px`;
    row.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path;

    row.innerHTML = `
      <span class="status-badge ${badgeClass(file.code)}">${escHtml(file.code)}</span>
      <span class="file-label">
        <span class="file-name">${escHtml(name)}</span>
        ${state.viewMode === 'flat' && dir ? `<span class="file-dir">${escHtml(dir)}</span>` : ''}
      </span>
      <span class="file-actions">
        <button class="mini-btn" data-action="open" title="Open in Antigravity editor">↗</button>
        ${
          section === 'staged'
            ? `<button class="mini-btn" data-action="unstage" title="Unstage file">−</button>`
            : `<button class="mini-btn" data-action="stage" title="Stage file">+</button>`
        }
        ${
          section !== 'staged'
            ? `<button class="mini-btn danger" data-action="discard" title="${section === 'untracked' ? 'Delete untracked file' : 'Discard changes'}">↶</button>`
            : ''
        }
      </span>
    `;

    row.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (btn) {
        e.stopPropagation();
        const act = btn.dataset.action;
        if (act === 'open') {
          openInAntigravity(file.uri);
        } else if (act === 'stage') {
          handleStage(repo.path, [file.path]);
        } else if (act === 'unstage') {
          handleUnstage(repo.path, [file.path]);
        } else if (act === 'discard') {
          handleDiscard(repo.path, [file.path], section === 'untracked');
        }
        return;
      }
      selectFile(repo, file, section);
    });

    return row;
  }

  function renderTreeNode(container, repo, node, section, keyPrefix, depth) {
    const dirNames = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b));
    for (const dirName of dirNames) {
      const child = node.dirs.get(dirName);
      const dirKey = `${keyPrefix}/${dirName}`;
      const isCollapsed = state.collapsedDirs.has(dirKey);

      const dirRow = document.createElement('div');
      dirRow.className = 'tree-dir-row';
      dirRow.style.paddingLeft = `${6 + depth * 14}px`;
      dirRow.innerHTML = `
        <span class="chevron ${isCollapsed ? '' : 'open'}">▸</span>
        <span>${escHtml(dirName)}</span>
      `;
      dirRow.addEventListener('click', () => {
        if (state.collapsedDirs.has(dirKey)) state.collapsedDirs.delete(dirKey);
        else state.collapsedDirs.add(dirKey);
        renderRepos();
      });
      container.appendChild(dirRow);

      if (!isCollapsed) {
        renderTreeNode(container, repo, child, section, dirKey, depth + 1);
      }
    }

    const sortedFiles = [...node.files].sort((a, b) => a.path.localeCompare(b.path));
    for (const file of sortedFiles) {
      container.appendChild(renderFileRow(repo, file, section, depth));
    }
  }

  function renderStatusGroup(repo, title, section, files) {
    if (!files || files.length === 0) return null;
    const groupKey = `${repo.id}:${section}`;
    const isCollapsed = state.collapsedGroups.has(groupKey);

    const groupEl = document.createElement('div');
    groupEl.className = 'status-group';

    const header = document.createElement('div');
    header.className = 'group-header';
    header.innerHTML = `
      <span class="group-header-left">
        <span class="chevron ${isCollapsed ? '' : 'open'}">▸</span>
        <span>${escHtml(title)}</span>
      </span>
      <span class="pill pill-muted">${files.length}</span>
    `;
    header.addEventListener('click', () => {
      if (state.collapsedGroups.has(groupKey)) state.collapsedGroups.delete(groupKey);
      else state.collapsedGroups.add(groupKey);
      renderRepos();
    });
    groupEl.appendChild(header);

    if (!isCollapsed) {
      const itemsEl = document.createElement('div');
      itemsEl.className = 'group-items';
      if (state.viewMode === 'tree') {
        const tree = buildFileTree(files);
        renderTreeNode(itemsEl, repo, tree, section, groupKey, 0);
      } else {
        for (const f of files) {
          itemsEl.appendChild(renderFileRow(repo, f, section, 0));
        }
      }
      groupEl.appendChild(itemsEl);
    }

    return groupEl;
  }

  function renderRepos() {
    elBtnViewMode.classList.toggle('active', state.viewMode === 'tree');
    elBtnViewMode.textContent = state.viewMode === 'tree' ? 'Tree' : 'Flat';
    elBtnHideClean.classList.toggle('active', state.hideClean);

    const visibleRepos = [];
    for (const repo of state.repos) {
      if (state.hideClean && repo.clean) continue;
      const conflicts = repo.conflicts.filter((f) => matchesFilter(repo, f));
      const staged = repo.staged.filter((f) => matchesFilter(repo, f));
      const unstaged = repo.unstaged.filter((f) => matchesFilter(repo, f));
      const untracked = repo.untracked.filter((f) => matchesFilter(repo, f));
      const anyFileMatch = conflicts.length + staged.length + unstaged.length + untracked.length > 0;
      if (state.filter.trim() && !matchesFilter(repo, null) && !anyFileMatch) continue;
      visibleRepos.push({ repo, conflicts, staged, unstaged, untracked });
    }

    const dirtyCount = state.repos.filter((r) => !r.clean).length;
    elRepoCount.textContent =
      state.repos.length === 1
        ? '1 repo'
        : `${state.repos.length} repos${dirtyCount > 0 ? ` · ${dirtyCount} dirty` : ''}`;

    elRepoList.innerHTML = '';

    if (state.repos.length === 0) {
      elRepoList.innerHTML = `
        <div class="empty-state">
          No Git repositories found in the current directory.<br/>
          Click <strong>Path</strong> above to inspect a specific folder.
        </div>`;
      return;
    }

    if (visibleRepos.length === 0) {
      elRepoList.innerHTML = `<div class="empty-state">No repositories match the current filter.</div>`;
      return;
    }

    for (const { repo, conflicts, staged, unstaged, untracked } of visibleRepos) {
      const isExpanded = state.expandedRepos.has(repo.id);
      const card = document.createElement('div');
      card.className = 'repo-card';

      const ab = [];
      if (repo.branch?.ahead > 0) ab.push(`↑${repo.branch.ahead}`);
      if (repo.branch?.behind > 0) ab.push(`↓${repo.branch.behind}`);
      const branchText = `${repo.branch?.head || 'HEAD'}${ab.length ? ' ' + ab.join(' ') : ''}`;

      let statusPill = `<span class="pill pill-clean">Clean</span>`;
      if (repo.conflicts.length > 0) {
        statusPill = `<span class="pill pill-conflict">${repo.conflicts.length} conflict${repo.conflicts.length > 1 ? 's' : ''}</span>`;
      } else if (repo.totalChanges > 0) {
        statusPill = `<span class="pill pill-dirty">${repo.totalChanges}</span>`;
      }

      const header = document.createElement('div');
      header.className = 'repo-header';
      header.innerHTML = `
        <span class="chevron ${isExpanded ? 'open' : ''}">▸</span>
        <div class="repo-title-wrap">
          <span class="repo-name">${escHtml(repo.name)}</span>
          ${repo.relPath !== '.' && repo.relPath !== repo.name ? `<span class="repo-relpath">${escHtml(repo.relPath)}</span>` : ''}
        </div>
        <div class="repo-badges">
          <span class="pill pill-branch" title="${escHtml(repo.branch?.upstream || branchText)}">${escHtml(branchText)}</span>
          ${statusPill}
        </div>
      `;
      header.addEventListener('click', () => {
        if (state.expandedRepos.has(repo.id)) state.expandedRepos.delete(repo.id);
        else state.expandedRepos.add(repo.id);
        renderRepos();
      });
      card.appendChild(header);

      if (isExpanded) {
        const body = document.createElement('div');
        body.className = 'repo-body';

        if (repo.error) {
          body.innerHTML = `<div class="empty-state">${escHtml(repo.error)}</div>`;
        } else {
          // Repo toolbar
          const toolbar = document.createElement('div');
          toolbar.className = 'repo-toolbar';
          toolbar.innerHTML = `
            <span class="repo-toolbar-meta" title="${escHtml(repo.path)}">${escHtml(repo.branch?.oid ? repo.branch.oid.slice(0, 7) : '')}</span>
            <div class="repo-toolbar-actions">
              ${repo.unstaged.length + repo.untracked.length > 0 ? `<button class="btn btn-ghost btn-sm" data-act="stage-all">Stage All</button>` : ''}
              ${repo.staged.length > 0 ? `<button class="btn btn-ghost btn-sm" data-act="unstage-all">Unstage All</button>` : ''}
            </div>
          `;
          toolbar.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-act]');
            if (!btn) return;
            if (btn.dataset.act === 'stage-all') handleStage(repo.path, [], true);
            if (btn.dataset.act === 'unstage-all') handleUnstage(repo.path, [], true);
          });
          body.appendChild(toolbar);

          // Quick commit bar when staged changes exist
          if (repo.staged.length > 0) {
            const commitBox = document.createElement('div');
            commitBox.className = 'commit-box';
            const input = document.createElement('input');
            input.className = 'input';
            input.type = 'text';
            input.placeholder = `Commit ${repo.staged.length} staged file${repo.staged.length > 1 ? 's' : ''}…`;
            input.value = state.commitDrafts.get(repo.path) || '';
            input.addEventListener('input', () => state.commitDrafts.set(repo.path, input.value));
            input.addEventListener('keydown', (e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
                e.preventDefault();
                handleCommit(repo.path, input.value);
              }
            });

            const btnCommit = document.createElement('button');
            btnCommit.className = 'btn btn-primary btn-sm';
            btnCommit.textContent = 'Commit';
            btnCommit.addEventListener('click', () => handleCommit(repo.path, input.value));

            commitBox.appendChild(input);
            commitBox.appendChild(btnCommit);
            body.appendChild(commitBox);
          }

          if (repo.clean) {
            const cleanEl = document.createElement('div');
            cleanEl.className = 'empty-state';
            cleanEl.style.padding = '8px';
            cleanEl.textContent = 'Working tree clean';
            body.appendChild(cleanEl);
          } else {
            const groups = [
              renderStatusGroup(repo, 'Merge Conflicts', 'conflicts', conflicts),
              renderStatusGroup(repo, 'Staged Changes', 'staged', staged),
              renderStatusGroup(repo, 'Changes', 'unstaged', unstaged),
              renderStatusGroup(repo, 'Untracked Files', 'untracked', untracked),
            ];
            for (const g of groups) {
              if (g) body.appendChild(g);
            }
          }
        }
        card.appendChild(body);
      }

      elRepoList.appendChild(card);
    }
  }

  // ---------- Inspector (Diff & Quick Edit) ----------
  function selectFile(repo, file, section) {
    if (state.editorDirty) {
      const ok = window.confirm('You have unsaved edits in the current file. Discard them?');
      if (!ok) return;
    }
    state.editorDirty = false;
    state.selectedFile = {
      repoPath: repo.path,
      repoName: repo.name,
      path: file.path,
      uri: file.uri,
      code: file.code,
      section,
    };
    elInspector.classList.remove('hidden');
    updateInspectorHeader();
    renderRepos();
    if (state.inspectorTab === 'diff') {
      loadSelectedDiff();
    } else {
      loadSelectedFileForEdit();
    }
  }

  function updateInspectorHeader() {
    const sel = state.selectedFile;
    if (!sel) return;
    const { name, dir } = splitFilePath(sel.path);
    elInspectorBadge.className = `status-badge ${badgeClass(sel.code)}`;
    elInspectorBadge.textContent = sel.code;
    elInspectorFilename.textContent = name;
    elInspectorSubpath.textContent = dir ? `${sel.repoName} / ${dir}` : sel.repoName;

    elTabDiff.classList.toggle('active', state.inspectorTab === 'diff');
    elTabEdit.classList.toggle('active', state.inspectorTab === 'edit');
    elDiffPane.classList.toggle('hidden', state.inspectorTab !== 'diff');
    elEditPane.classList.toggle('hidden', state.inspectorTab !== 'edit');

    elBtnInspectorStage.classList.toggle('hidden', sel.section === 'staged');
    elBtnInspectorUnstage.classList.toggle('hidden', sel.section !== 'staged');
    elBtnSaveFile.classList.toggle('hidden', state.inspectorTab !== 'edit');
    elBtnSaveFile.textContent = state.editorDirty ? 'Save*' : 'Save';
  }

  function renderUnifiedDiff(diffText) {
    if (!diffText || !diffText.trim()) {
      elDiffPane.innerHTML = `<div class="empty-state">No diff lines to display.</div>`;
      return;
    }
    const lines = diffText.split('\n');
    const table = document.createElement('table');
    table.className = 'diff-table';
    const tbody = document.createElement('tbody');

    let oldLine = 0;
    let newLine = 0;
    const hunkRe = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

    for (const line of lines) {
      const tr = document.createElement('tr');
      let cls = 'diff-line';
      let lnOld = '';
      let lnNew = '';

      if (line.startsWith('@@')) {
        cls += ' diff-line-hunk';
        const m = hunkRe.exec(line);
        if (m) {
          oldLine = Number(m[1]);
          newLine = Number(m[2]);
        }
        lnOld = '…';
        lnNew = '…';
      } else if (
        line.startsWith('diff --git ') ||
        line.startsWith('index ') ||
        line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        line.startsWith('new file mode ') ||
        line.startsWith('deleted file mode ')
      ) {
        cls += ' diff-line-meta';
      } else if (line.startsWith('+')) {
        cls += ' diff-line-add';
        lnNew = String(newLine++);
      } else if (line.startsWith('-')) {
        cls += ' diff-line-del';
        lnOld = String(oldLine++);
      } else {
        if (oldLine > 0 || newLine > 0) {
          lnOld = String(oldLine++);
          lnNew = String(newLine++);
        }
      }

      tr.className = cls;
      tr.innerHTML = `
        <td class="diff-ln">${lnOld}</td>
        <td class="diff-ln">${lnNew}</td>
        <td class="diff-code">${escHtml(line)}</td>
      `;
      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    elDiffPane.innerHTML = '';
    elDiffPane.appendChild(table);
  }

  async function loadSelectedDiff() {
    const sel = state.selectedFile;
    if (!sel) return;
    elDiffStats.innerHTML = `<span class="pill-muted">Loading diff…</span>`;
    try {
      const qs = new URLSearchParams({
        repo: sel.repoPath,
        file: sel.path,
        staged: sel.section === 'staged' ? '1' : '0',
        untracked: sel.section === 'untracked' ? '1' : '0',
      });
      const data = await apiGet(`/api/diff?${qs.toString()}`);
      if (state.selectedFile?.path !== sel.path || state.selectedFile?.repoPath !== sel.repoPath) return;

      const label = sel.section === 'staged' ? 'Staged' : sel.section === 'untracked' ? 'Untracked' : 'Working Tree';
      elDiffStats.innerHTML = `
        <span>${label}</span>
        <span class="stat-add">+${data.additions || 0}</span>
        <span class="stat-del">-${data.deletions || 0}</span>
      `;
      renderUnifiedDiff(data.diff);
    } catch (err) {
      elDiffStats.textContent = '';
      elDiffPane.innerHTML = `<div class="empty-state">${escHtml(err.message)}</div>`;
    }
  }

  async function loadSelectedFileForEdit() {
    const sel = state.selectedFile;
    if (!sel) return;
    elDiffStats.textContent = 'Loading file…';
    elFileEditor.disabled = true;
    try {
      const qs = new URLSearchParams({ repo: sel.repoPath, file: sel.path });
      const data = await apiGet(`/api/file?${qs.toString()}`);
      if (state.selectedFile?.path !== sel.path || state.selectedFile?.repoPath !== sel.repoPath) return;

      if (data.isBinary) {
        elDiffStats.textContent = 'Binary file (cannot edit inline)';
        elFileEditor.value = '';
        elFileEditor.disabled = true;
        return;
      }
      elFileEditor.disabled = false;
      elFileEditor.value = data.content ?? '';
      state.editorOriginal = elFileEditor.value;
      state.editorDirty = false;
      elDiffStats.textContent = `${data.size} bytes · Ctrl/Cmd+S to save`;
      updateInspectorHeader();
    } catch (err) {
      elDiffStats.textContent = err.message;
      elFileEditor.value = '';
      elFileEditor.disabled = true;
    }
  }

  async function saveCurrentFile() {
    const sel = state.selectedFile;
    if (!sel || elFileEditor.disabled) return;
    try {
      await apiPost('/api/file', {
        repo: sel.repoPath,
        file: sel.path,
        content: elFileEditor.value,
      });
      state.editorOriginal = elFileEditor.value;
      state.editorDirty = false;
      updateInspectorHeader();
      showToast(`Saved ${sel.path}`);
      state.etag = '';
      await loadRepos({ forceRefresh: true });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // ---------- Git Actions ----------
  async function handleStage(repoPath, paths, all = false) {
    try {
      await apiPost('/api/git/stage', { repo: repoPath, paths, all });
      state.etag = '';
      await loadRepos({ forceRefresh: true });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function handleUnstage(repoPath, paths, all = false) {
    try {
      await apiPost('/api/git/unstage', { repo: repoPath, paths, all });
      state.etag = '';
      await loadRepos({ forceRefresh: true });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function handleDiscard(repoPath, paths, untracked = false) {
    const msg = untracked
      ? `Permanently delete untracked file ${paths[0]}?`
      : `Discard all unstaged changes in ${paths[0]}?`;
    if (!window.confirm(msg)) return;
    try {
      await apiPost('/api/git/discard', { repo: repoPath, paths, untracked });
      state.etag = '';
      await loadRepos({ forceRefresh: true });
      showToast(untracked ? `Deleted ${paths[0]}` : `Discarded changes in ${paths[0]}`);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function handleCommit(repoPath, message) {
    if (!message || !message.trim()) {
      showToast('Enter a commit message first.', true);
      return;
    }
    try {
      await apiPost('/api/git/commit', { repo: repoPath, message: message.trim() });
      state.commitDrafts.delete(repoPath);
      state.etag = '';
      showToast('Committed staged changes');
      await loadRepos({ forceRefresh: true });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // ---------- Event wiring ----------
  elFilter.addEventListener('input', () => {
    state.filter = elFilter.value;
    renderRepos();
  });

  elBtnViewMode.addEventListener('click', () => {
    state.viewMode = state.viewMode === 'flat' ? 'tree' : 'flat';
    renderRepos();
  });

  elBtnHideClean.addEventListener('click', () => {
    state.hideClean = !state.hideClean;
    renderRepos();
  });

  elBtnRefresh.addEventListener('click', () => {
    state.etag = '';
    loadRepos({ forceRefresh: true });
  });

  elBtnRootToggle.addEventListener('click', () => {
    elRootBar.classList.toggle('hidden');
    if (!elRootBar.classList.contains('hidden')) {
      elRootInput.focus();
    }
  });

  elBtnRootApply.addEventListener('click', () => {
    state.manualRoot = elRootInput.value.trim();
    state.etag = '';
    state.expandedRepos.clear();
    loadRepos({ forceRefresh: true });
  });

  elRootInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      elBtnRootApply.click();
    }
  });

  elBtnRootReset.addEventListener('click', () => {
    state.manualRoot = '';
    elRootInput.value = state.workspaceRoots[0] || '';
    state.etag = '';
    state.expandedRepos.clear();
    loadRepos({ forceRefresh: true });
  });

  elTabDiff.addEventListener('click', () => {
    state.inspectorTab = 'diff';
    updateInspectorHeader();
    loadSelectedDiff();
  });

  elTabEdit.addEventListener('click', () => {
    state.inspectorTab = 'edit';
    updateInspectorHeader();
    loadSelectedFileForEdit();
  });

  elBtnOpenEditor.addEventListener('click', () => {
    if (state.selectedFile?.uri) openInAntigravity(state.selectedFile.uri);
  });

  elBtnCloseInspector.addEventListener('click', () => {
    if (state.editorDirty && !window.confirm('Discard unsaved edits?')) return;
    state.editorDirty = false;
    state.selectedFile = null;
    elInspector.classList.add('hidden');
    renderRepos();
  });

  elBtnInspectorStage.addEventListener('click', async () => {
    if (!state.selectedFile) return;
    await handleStage(state.selectedFile.repoPath, [state.selectedFile.path]);
    state.selectedFile.section = 'staged';
    updateInspectorHeader();
    if (state.inspectorTab === 'diff') loadSelectedDiff();
  });

  elBtnInspectorUnstage.addEventListener('click', async () => {
    if (!state.selectedFile) return;
    await handleUnstage(state.selectedFile.repoPath, [state.selectedFile.path]);
    state.selectedFile.section = 'unstaged';
    updateInspectorHeader();
    if (state.inspectorTab === 'diff') loadSelectedDiff();
  });

  elBtnSaveFile.addEventListener('click', saveCurrentFile);

  elFileEditor.addEventListener('input', () => {
    state.editorDirty = elFileEditor.value !== state.editorOriginal;
    updateInspectorHeader();
  });

  elFileEditor.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveCurrentFile();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const start = elFileEditor.selectionStart;
      const end = elFileEditor.selectionEnd;
      elFileEditor.value =
        elFileEditor.value.slice(0, start) + '  ' + elFileEditor.value.slice(end);
      elFileEditor.selectionStart = elFileEditor.selectionEnd = start + 2;
      state.editorDirty = elFileEditor.value !== state.editorOriginal;
      updateInspectorHeader();
    }
  });

  // ---------- Polling ----------
  function startPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        loadRepos({ backgroundPoll: true });
      }
    }, 3000);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      loadRepos({ backgroundPoll: true });
    }
  });

  // ---------- Boot ----------
  (async () => {
    await initWorkspaceDetection();
    await loadRepos({ forceRefresh: true });
    startPolling();
  })();
})();
