---
name: jupyterlab-advanced-file-browser-extension
description: Copy and move files and folders from a shell, and stop a running copy or move, through the `jupyterlab-advanced-file-browser` CLI of jupyterlab_advanced_file_browser_extension. Use when copying or moving files without the file browser dialog, stopping a long copy, or "copy these files" from an agent.
---

# jupyterlab-advanced-file-browser

Commands, flags, output, exit codes: `jupyterlab-advanced-file-browser --help`, `jupyterlab-advanced-file-browser <command> --help`. Read first.

## How to

- Copy one or more files into a folder: `jupyterlab-advanced-file-browser copy report.pdf notes.txt /home/me/out`
- Copy a whole folder: `jupyterlab-advanced-file-browser copy data/ /home/me/out`
- Move files or folders into a folder: `jupyterlab-advanced-file-browser move a.txt data/ /home/me/out`
- Stop every running copy or move: `jupyterlab-advanced-file-browser stop`
- Read the outcome: exit 0 when every path landed, 1 when a path failed or the command stopped (reason on stderr), 2 for bad usage; the `ok` lines name the targets, `summary` closes the run

## Rules

- A destination name already taken gets the next free `-CopyN` name, never an overwrite
- `move` renames within one volume, or copies then removes the source across volumes
- Several copies and moves can run at once, each registered by pid; `stop` stops every one running for this user on this machine
- Ctrl-C inside a copy or move does the same cleanup as `stop`
- A failed or stopped path leaves no partial file; files finished before it stay
- Progress goes to stdout: `progress` during a file, `done` per finished file
- TO must exist, or the command exits 1. A source can be a file, a folder or a symlink; a FIFO or device is refused
- The tests slow a copy with `JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_CHUNK_BYTES` and `JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_PAUSE_SECONDS`

<!-- improved 2026-12-03 | body 262→295w / 20→29L | benchmark n/a (not-requested) | via improve-skill -->
