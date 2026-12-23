# Antigravity Git Status Sidecar Plugin

> [!IMPORTANT]
> Accurate as of 12/23/2026.
>
> **Disclaimer:** I work for Google, but this is a personal open-source repository licensed under [Apache-2.0](LICENSE). This is not an officially supported Google product, and it is provided as-is without warranty.

A right-hand Auxiliary Pane sidecar plugin for Antigravity that inspects the current workspace directory, discovers one or multiple Git repositories inside it, and lets you browse changes, view diffs, edit files, and stage/commit without leaving your conversation.

## Features

- **Multi-Repo Discovery**: Automatically finds all Git repositories in the active workspace folder (including nested repos up to depth 3).
- **Collapsible Sections**: Expand/collapse repositories, status groups (Merge Conflicts, Staged Changes, Changes, Untracked Files), and directories in Tree or Flat view.
- **Inline Diff & Quick Editor**: Click any file to inspect its unified diff (`+`/`-` stats and line numbers) or switch to **Edit** mode to modify and save (`Ctrl/Cmd+S`) directly.
- **Native Editor Jump**: Click **↗** on any file row (or **Open ↗** in the diff header) to open the file in Antigravity's editor via `window.sidecar.ui.toggleAuxPane`.
- **Git Controls**: Stage/unstage individual files or entire repos, discard unstaged changes, and commit staged changes per repository.

## Development & Testing

```bash
node --test sidecars/git-status/git.test.mjs
```

## Installation

Symlink or copy this directory into `~/.gemini/config/plugins/git-sidecar`:

```bash
ln -s "$(pwd)" ~/.gemini/config/plugins/git-sidecar
```
