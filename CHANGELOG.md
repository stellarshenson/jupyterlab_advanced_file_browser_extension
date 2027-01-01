# Changelog

<!-- <START NEW CHANGELOG ENTRY> -->

## [1.0.24] - 2027-01-01

### Changed

- A file browser row with the keyboard focus shows no outline frame; the selection highlight stays (ACC-UNFOLD-221-FOCUS-FRAME)
- The project follows extension template v4.8.0: @jupyterlab/testutils ^4.7.0, typescript-eslint ^8.79.0, hatchling >=1.27.0; JupyterLab 4.6 stays the minimum (ACC-COMPAT-222-TEMPLATE-V480)

### Fixed

- The CI link check ignores YouTube addresses, which answer 429 to the GitHub runner

## [1.0.22] - 2026-12-22

### Changed

- The project follows extension template v4.7.0: typescript ~5.8.0, @jupyter/builder ^1.4.0, @jupyter/eslint-plugin ^1.5.0, @playwright/test ^1.66.0; JupyterLab 4.6 stays the minimum in package.json, pyproject.toml and CI (ACC-COMPAT-220-TEMPLATE-V470)
- The built bundle's shared-module minimum follows the newest JupyterLab release, so a JupyterLab 4.6 lab loads it with console warnings (DEF-BUILD-67-BUNDLE-FLOOR)

### Fixed

- Tree rows touch, so a press between two rows no longer resets the current folder (DEF-FOLDER-16-ROW-GAP-1)
- Open in Terminal at the server root opens one terminal connection (DEF-TERM-56-ROOT-SILENT)
- Focus returns to the right row after an unchanged rename, and a click into the filter box keeps the focus (DEF-NESTED-57, DEF-FOLDER-66)
- A folder is refused on its own breadcrumb, and a folder dragged with its own rows moves once (DEF-COPY-58, DEF-NESTED-63)
- With unfolding off, Paste follows the installed JupyterLab version's destination rule, and rename keeps a selection the user cleared (DEF-FOLDER-59, DEF-FOLDER-65)
- Large-file upload prompts open one at a time (DEF-FOLDER-60)
- A path dropped on a notebook cell without an editor yet lands in that cell (DEF-DRAG-61)
- Guide lines join with file checkboxes on (DEF-UNFOLD-62)
- With unfolding on, an Escape that clears the selection makes the top folder current (DEF-FOLDER-64, ACC-FOLDER-218-ESCAPE)
- The Galata integration tests pass on JupyterLab 4.7.0 in CI (DEF-BUILD-55-GALATA-RED)

## [1.0.20] - 2026-12-17

### Added

- A folder triangle shows a busy ring and the row text carries `aria-busy` while an unfold reads the folder (ACC-UNFOLD-215-TOGGLE-RESPONSE)

### Changed

- Folding and unfolding start promptly: fold flips the triangle before the collapse animation, every row layout is measured in one read pass before the first animation write, and an unfold reads only the opened folder instead of the whole tree (ACC-UNFOLD-215-TOGGLE-RESPONSE)
- A symbolic link row's `Symlink to:` tooltip line shows the end of a long target, `...` plus the last 50 characters ending at the target name, when the target's containing directory is longer than 50 characters; a shorter directory keeps the full target (ACC-TIPS-216-SYMLINK-END)

### Fixed

- A failed or 404 folder read clears the unfold busy state at once, even while a symlink lookup is in flight
- A fold cancelled by a second press measures every row before reversing the collapse
- A render during a running unfold expand keeps the 160 ms animation on the row that owns it across row-node reuse
- A pending or failed unfold shows the closed folder icon, and a revealed folder takes the open icon after the stock render
- The busy ring stays visible on a selected folder row
- Folding a folder and reading it again re-reads its contents instead of reusing stale rows

## [1.0.19] - 2026-12-17

### Added

- A symbolic link row's hover tooltip shows the path the link resolves to on a separate `Symlink to: <path>` line, served by a new authenticated `symlinks` route; other rows show no such line (ACC-TIPS-213-SYMLINK-LOCATION)
- A row tooltip's Path line whose containing directory is longer than 50 characters shows the end of the path, ending at the row name, instead of the beginning (ACC-TIPS-214-PATH-END)

### Changed

- The README lists the row tooltips feature

### Fixed

- A symlink row of an open notebook repeated its `Kernel:` line on every re-render
- A reused file browser row kept the previous row's `Path:` line when its path changed
- The `symlinks` route resolved paths on the server event loop before the executor thread
- The replaced Path line used a translation key stock does not use
- Rows could paint without the `Symlink to:` line while the symlink lookup was pending on navigation, refresh, unfold and user-initiated sorting; the listing now holds those updates until the lookup settles, while a new or renamed row still publishes at the server answer

## [1.0.18] - 2026-12-03

### Changed

- The shipped agent skill documents the common copy, move and stop use cases in a `## How to` section and states its rules more briefly

## [1.0.17] - 2026-12-03

### Added

- A console command `jupyterlab-advanced-file-browser` with `copy PATHS... TO`, `move PATHS... TO` and `stop`: a copy or move from a shell without the file browser dialog, with the dialog's free-name rule, no partial target left on failure or stop, progress output and a summary (ACC-CLI-203 to 209)
- A taken destination name is never overwritten by a parallel move: each move claims its target atomically before the rename (ACC-CLI-204)
- Several copies run at once, each registered by pid; `stop` signals and waits on every running copy and removes stale registrations (ACC-CLI-212)
- An agent skill `.agents/skills/jupyterlab-advanced-file-browser-extension/SKILL.md` documents the three commands and ships in the wheel (ACC-CLI-210)

### Changed

- The README lists the command line and where its agent skill is installed

### Fixed

- The Galata terminal probe resends its command until the shell answers, so the terminal tests no longer fail on the platform's login-shell startup latency

## [1.0.15] - 2026-11-23

### Changed

- No functional change since 1.0.14

## [1.0.14] - 2026-11-23

### Changed

- The copy and move status item sits at the end of the left-hand group of the status bar, after the other left items (ACC-COPY-202-STATUS-PLACE)

### Fixed

- A page reload while a copy or move runs lost the progress dialog and the status item; the running operation now comes back as the status item in the same browser tab, reports how it ended and refreshes the listing (DEF-COPY-50-RELOAD-REATTACH)
- The button labels of the copy progress dialog and the Delete dialog sat low; they are now centred (DEF-COPY-48-BUTTON-LABEL)

## [1.0.13] - 2026-11-23

### Changed

- No functional change since 1.0.12

## [1.0.12] - 2026-11-23

### Fixed

- Elapsed kept growing while a copy or move was paused and dropped back after Retry; it now holds during the pause (DEF-COPY-47-ELAPSED-JUMP)

## [1.0.11] - 2026-11-23

### Added

- A copy or move to another volume writes in 256 MiB chunks and syncs each chunk to disk, so a large file sent to a soft NFS share no longer fails with a read or write error
- A read or write error pauses the copy or move and offers Cancel, Skip file and Retry; Retry goes on from the last synced chunk, and a pause nobody answers for 180 s skips the file
- A partial copy the share does not let the job remove is reported as "partial copy left", with its destination path
- The Move to Trash button of the Delete dialog shows a trash can icon
- The README shows six screenshots of the main features

### Changed

- The Delete dialog offers Cancel, Delete and Move to Trash, left to right; the permanent button is labelled Delete, and with the trash on the question names both outcomes
- The copy and move status item sits in the right-hand group of the status bar
- The progress dialog focuses Hide only after the Tab key is pressed
- The cross-volume note reads "Cross-volume copy, may be slower" or "Cross-volume move, may be slower"
- A failure without a reason of the extension's own shows the operating system's text instead of "reason unknown"
- The copy route makes its file system checks on a worker thread, so a stalled network mount does not hold the server
- A copy or move hidden in the status bar when it pauses goes back to the status bar after Retry or Skip file
- The README is shorter and lists every setting in one table

### Fixed

- A move that failed with a read or write error showed "reason unknown"; it now shows "read or write error" (DEF-COPY-42-MOVE-REASON)
- The Delete dialog showed Delete Permanently, Cancel and Move to Trash in that order (DEF-DELETE-43-BUTTON-ORDER)
- A Retry pressed while the share still failed ended the file instead of pausing again
- Time spent paused counted toward Elapsed, so Speed and Left read wrong after Retry (DEF-COPY-45-PAUSE-ELAPSED)
- A screen reader did not announce the pause reason, and the focused progress dialog had no name (DEF-COPY-46-PAUSE-ALERT)

## [1.0.10] - 2026-11-22

### Added

- A copy or move still running after 1 second, from a Paste after Copy or Cut or from a drag onto a folder, shows a progress dialog with a total bar, a bar for the current file, counters for files, bytes, speed, elapsed time and time left, and a one-line warning when it goes to another volume
- Cancel stops the copy or move, keeps the files already finished and removes the partial file
- Hide or Escape moves the operation to one status bar item; a click on the item opens the dialog again, or a menu of the operations when several run in parallel
- A second copy or move runs in parallel with the first and hides the dialog of the first
- Narrow windows drop parts of the dialog, the status bar item and the menu step by step, down to a 320 px window

### Changed

- Copies and moves to another volume run as server jobs in a worker thread, one per operation, so the interface does not freeze; a move on one volume stays a stock rename, and volumes are judged by device and mount, so bind mounts of one disk count as separate volumes
- Paths on `zip:` and other drives keep the stock copy and rename calls, and their refusals are reported

## [1.0.9] - 2026-11-20

### Added

- A Galata test measures how soon a file written on disk shows in an unfolded folder, on the visible page and on return to the page

### Changed

- Returning to the JupyterLab page refreshes every file browser at once, so a file added while the page was hidden shows on return instead of after the next 10 s poll

### Fixed

- An unfolded folder whose contents read fails with an error other than 404 keeps its rows instead of showing an empty folder (DEF-UNFOLD-41-READ-ERROR)

## [1.0.8] - 2026-11-20

### Added

- Folder unfolding is on by default for a fresh JupyterLab; a saved setting keeps its value
- The folder tree exposes its fold state to assistive technology: the row name node carries `aria-expanded` true on an unfolded folder and false on a folded folder, and no row carries it when unfolding is off
- A Galata test proves the hover tooltip on file and folder rows and inside an unfolded folder

### Changed

- Move to Trash is a red warn button like Delete Permanently, and the Delete dialog orders the confirm buttons Delete Permanently, Cancel and Move to Trash so the destructive action stands away from the default
- The tree's Move to Trash action is identified by the button the dialog returned, not by its translated label
- The Galata suite runs at eight workers outside CI; a worker per spec file pushed page starts past Galata's 15 s app-start wait
- The compat spec sets the unfolding state it tests, and the crumbs spec probes favourites in the running lab

### Fixed

- A Move to Trash click could be routed to permanent deletion if the trash button's label changed; the action now follows the button object
- The shared Playwright browser store held no build every Galata run needed

## [1.0.7] - 2026-11-18

### Added

- A new folder, file or notebook shows in the listing as soon as the server confirms the create, in its sorted place, and its rename editor opens after one read of its own folder
- Delete of a `.ipynb_checkpoints` folder removes it, and no Delete leaves a new empty `.ipynb_checkpoints` folder behind

### Changed

- A Paste, Duplicate or drag-copy answer joins or queues behind the create read of its own folder, kept per folder; a create answered in another folder between Paste answers no longer starts a second read of the unfolded folder

### Fixed

- The extra listing read a create in another folder caused between Paste answers into an unfolded folder (DEF-FOLDER-39-PASTE-READ)
- The held-read Galata case takes its release from the test after the editor appears, so it no longer fails its own premise under load

## [1.0.6] - 2026-11-16

### Added

- With the server's trash on, the Delete dialog offers Cancel, Delete Permanently and Move to Trash, and Move to Trash is the default; with the trash off, it offers Cancel and Delete
- Move to Trash moves only the items whose trash the trash management extension monitors; a selection with unmonitored items asks about those in a second dialog after Move to Trash, and the server option `c.AdvancedFileBrowser.trash_on_all_volumes` offers Move to Trash for every item
- A selection larger than 10 GiB shows a warning that moving large files to the trash is not advised
- A removal still running after 1 second shows a progress dialog with a spinner and a progress bar, and its Hide button keeps the removal running
- The server logs one start line when the `jupyterlab_core_patches_extension` delete fix is not installed or its switch is off

### Fixed

- Move to Trash of many items runs in a worker thread, so the server keeps answering requests and kernel messages while the items move

## [1.0.4] - 2026-11-12

### Added

- Drag a file, folder or breadcrumb from the file browser onto a terminal, Python file, other editor or notebook to insert its path; terminal paths are shell-escaped or single-quoted, Python targets receive a string literal or a `pathlib` expression, and a notebook drop lands in the cell under the pointer
- Six settings under Advanced File Browser: the master switch, relative or absolute paths, the Python style and constructor, the terminal separator and quoting
- The authenticated `terminal-cwd` route reports a terminal's working directory for relative paths

### Changed

- The extension replaces three extensions; `jupyterlab_drag_and_drop_path_extension` joins the two retired earlier, and folder unfolding, Unix Style Sorting and Open in Terminal now share one package with drag-and-drop path insertion

## [1.0.3] - 2026-11-10

### Changed

- The version moves to the 1.x line; no functional change since 0.8.6

## [0.8.6] - 2026-11-10

### Changed

- With unfolding on, the file browser's rows use half the stock left padding, so the tree shows its depth with less empty space at the left edge; unfolding off keeps the stock spacing

## [0.8.5] - 2026-11-09

### Added

- Fold and unfold animate over a short interval; the motion runs regardless of the operating system reduced-motion setting

### Changed

- With unfolding on, a folder's children always render directly below it, so unfolding keeps the folder and every row under the pointer in place, even while the replaced sorting extension is still installed
- Folding a folder clears the expansion state of the folders below it, so unfolding the folder again shows them closed
- Holding ArrowLeft folds the focused folder once instead of alternating fold and cancel
- A fold cancelled mid-animation reverses from its live padding and opacity instead of snapping

### Fixed

- Clicking a folder triangle toggled a different folder than the clicked one (DEF-UNFOLD-26-TOGGLE-WRONG)
- Unfolding a folder moved it out of view (DEF-UNFOLD-27-SCROLL-JUMP)
- Unfolding one folder opened folders that were not clicked (DEF-UNFOLD-28-EXTRA-UNFOLD)
- Unfolding a top folder unfolded the folders below it (DEF-UNFOLD-29-TOP-UNFOLD)

## [0.1.2] - 2026-11-09

### Added

- Folder unfolding: a triangle on each folder row folds or unfolds the folder in place as a tree; a double-click on a folder still enters it
- Unfolding switch in the file browser column-header context menu
- Unix Style Sorting in `LC_COLLATE=C` byte order, folders first, also inside unfolded folders
- Open in Terminal on a file, on the empty area, and on a file inside an unfolded folder
- With unfolding on, Copy, Cut, Delete and drag act on the outermost selected folders only

### Changed

- A change of the current folder by click, arrow key or empty-area press no longer re-sorts the rows

### Fixed

- A folder dropped inside itself sends no copy or move
- Paste never puts a folder into itself, and a folder skipped that way stays on the clipboard for a later Paste
- A Copy or Cut during a pending Paste keeps the newer clipboard, on shipped JupyterLab 4.6.5 as well
- A press on the file browser scrollbar keeps the selection and the current folder

<!-- <END NEW CHANGELOG ENTRY> -->
