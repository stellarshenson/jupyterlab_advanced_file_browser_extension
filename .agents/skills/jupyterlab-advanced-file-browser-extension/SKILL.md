---
name: jupyterlab-advanced-file-browser-extension
description: Copy and move files and folders from a shell, and stop a running copy or move, through the `jupyterlab-advanced-file-browser` CLI of jupyterlab_advanced_file_browser_extension. Use when copying or moving files without the file browser dialog, stopping a long copy, or "copy these files" from an agent.
---

# jupyterlab-advanced-file-browser

Commands, flags, output, exit codes: `jupyterlab-advanced-file-browser --help`, `jupyterlab-advanced-file-browser <command> --help`. Read first.

## Rules

- `copy PATHS... TO` copies each path into the folder TO. `move PATHS... TO` moves them: a rename within one volume, a copy then source removal across volumes
- A destination name already taken gets the next free `-CopyN` name, never an overwrite. Read the `ok` lines for the target names
- Several copies and moves can run at once; each registers itself by pid. `stop` stops every one running for this user on this machine. The file in progress is removed, the files already finished stay
- Ctrl-C inside a copy or move does the same cleanup as `stop`
- Exit 0 only when every path landed. Exit 1 when a path failed or the command stopped, with the reason on stderr. Exit 2 is bad usage
- A failed or stopped path leaves no partial file. The files finished before it stay
- Progress goes to stdout: `progress` during a file, `done` per finished file, `summary` at the end
- TO must exist, or the command exits 1. A source can be a file, a folder or a symlink; a FIFO or device is refused
- The tests slow a copy with `JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_CHUNK_BYTES` and `JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_PAUSE_SECONDS`
