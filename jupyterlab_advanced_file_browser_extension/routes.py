"""
API handlers for drag-and-drop path resolution and the permanent delete.

``terminal-cwd/<name>`` returns the current working directory of a terminal,
used to turn an absolute path into a path relative to that terminal.

``delete/size``, ``delete`` and ``delete/<id>`` size a selection against
``LARGE_REMOVAL_BYTES``, start a removal to the trash or a permanent one and
report its progress. ``delete/trash-check`` says for each item of a selection whether
the trash management extension monitors its trash, so Move to Trash may be offered.

``copy`` and ``copy/<id>`` start a copy or a move of a selection into a folder as a job on a
thread of its own, report its progress, retry or skip the file of a pause, and cancel it.

``symlinks`` reports, for the paths of a listing, which are symbolic links and the absolute path
each resolves to.

``AdvancedFileBrowser`` holds the server options of this extension.
"""
import asyncio
import collections
import contextlib
import errno
import inspect
import json
import logging
import os
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
import uuid

from jupyter_core.paths import is_hidden
from jupyter_server.base.handlers import APIHandler
from jupyter_server.services.contents.manager import copy_pat
from jupyter_server.utils import ensure_async, to_api_path, url_path_join
import tornado
from traitlets import Bool
from traitlets.config import Configurable

try:
    from send2trash import plat_other
except (ImportError, AttributeError):  # Windows: the module calls os.getuid on import
    plat_other = None

# A selection above this many bytes gets the warning that the trash is not advised.
# Not a setting; the Galata server config lowers it by assigning this module name.
LARGE_REMOVAL_BYTES = 10 * 1024 ** 3

# A copy job reads and writes this many bytes per step, so Cancel stops it within one step. Not
# settings; the Galata server config and pytest slow a copy down by assigning these module names.
COPY_CHUNK_BYTES = 1024 ** 2
COPY_PAUSE_SECONDS = 0
# A copy job fsyncs the file it writes after this many bytes, so no more than this waits in the page
# cache: a soft NFS mount fails a WRITE request still queued when its timeout passes (EIO).
COPY_FSYNC_BYTES = 256 * 1024 ** 2

# A copy job that ended this long ago leaves the table at the next start, read or not: a reloaded
# page never reads its job. The margin covers a background tab, whose timers Chrome throttles to
# one per minute.
_ENDED_JOB_SECONDS = 600
# A paused copy job that no GET has read for this long takes Skip file: its page closed, reloaded
# or stopped polling after a failed progress request, so no answer comes. The margin covers a
# background tab's one poll per minute.
_UNREAD_PAUSE_SECONDS = 180

# The mount table of this process, read as core patches reads it.
_MOUNTINFO = "/proc/self/mountinfo"

# The copy job's log: it propagates to the root logger, where a deployment's logging_config puts
# its file handler; the ServerApp logger of self.log never propagates (ServerApp.init_logging).
_log = logging.getLogger(__name__)

# The Delete Failed and copy failure reasons in this extension's words, by the errno of the failure.
_REASONS = {
    errno.EACCES: "permission denied",
    errno.EPERM: "permission denied",
    errno.ENOENT: "not found",
    errno.EBUSY: "in use",
    errno.EEXIST: "already exists",
    errno.ENOSPC: "no space left",
    errno.EROFS: "read-only volume",
    # A volume that failed the read or write, as a soft NFS mount does when its server times out.
    errno.EIO: "read or write error",
}

# shortcut: a job leaves memory only through the GET that reports it done, so a job whose
# page closed mid-removal stays; add an expiry if abandoned jobs ever accumulate.
_jobs: dict[str, dict] = {}
_tasks: set[asyncio.Task] = set()

# Copy jobs by id; an ended one leaves through the GET that reports it done, or at a later start.
_copy_jobs: dict[str, dict] = {}
# Held while a copy job picks a free name and makes it, so two jobs into one folder take two names.
_NAMING = threading.Lock()

# The callers waiting for their move to the trash, first come first served (_trash_turn), so the
# items of Move to Trash jobs on their worker threads and a contents API delete on the server loop
# move one at a time: send2trash picks a free name in the trash, then renames onto it, so two moves
# at once can pick one name and the second replaces the first.
_TRASH_QUEUE: collections.deque = collections.deque()


class AdvancedFileBrowser(Configurable):
    """The server options of this extension, set as ``c.AdvancedFileBrowser.<name>``."""

    trash_on_all_volumes = Bool(
        False,
        config=True,
        help=(
            "Offer Move to Trash for every item whatever its mount, and move it through the"
            " contents manager's delete; False offers it only where the trash management"
            " extension monitors the trash (TrashManagement.locations)."
        ),
    )

class HelloRouteHandler(APIHandler):
    # The following decorator should be present on all verb methods (head, get, post,
    # patch, put, delete, options) to ensure only authorized user can request the
    # Jupyter server
    @tornado.web.authenticated
    def get(self):
        self.finish(json.dumps({
            "data": (
                "Hello, world!"
                " This is the '/jupyterlab-advanced-file-browser-extension/hello' endpoint."
                " Try visiting me in your browser!"
            ),
        }))


class TerminalCwdHandler(APIHandler):
    """Handler for getting terminal current working directory."""

    @tornado.web.authenticated
    async def get(self, terminal_name: str):
        """Get the cwd for a terminal by name.

        Args:
            terminal_name: The name of the terminal (e.g., "1", "2")
        """
        try:
            # Get the terminal manager from the server app
            terminal_manager = self.settings.get("terminal_manager")

            if terminal_manager is None:
                self.set_status(503)
                self.finish(json.dumps({
                    "error": "Terminal service not available"
                }))
                return

            # Look the terminal up; never create one. terminado's
            # NamedTermManager.get_terminal is a get-*or-create* API, so
            # calling it here would spawn a live shell for any name a
            # request happens to carry - unbounded, unculled (the culler
            # only starts from create()), and reachable by a plain GET,
            # which tornado does not XSRF-check.
            terminals = getattr(terminal_manager, "terminals", None) or {}
            terminal = terminals.get(terminal_name)

            if terminal is None:
                self.set_status(404)
                self.finish(json.dumps({
                    "error": f"Terminal '{terminal_name}' not found"
                }))
                return

            # Get the pty process
            ptyproc = getattr(terminal, "ptyproc", None)

            if ptyproc is None:
                self.set_status(500)
                self.finish(json.dumps({
                    "error": "Could not access terminal process"
                }))
                return

            pid = ptyproc.pid
            cwd = self._get_process_cwd(pid)

            if cwd is None:
                self.set_status(500)
                self.finish(json.dumps({
                    "error": "Could not determine terminal cwd"
                }))
                return

            self.finish(json.dumps({
                "terminal_name": terminal_name,
                "cwd": cwd
            }))

        except Exception as e:
            # The message goes to the server log, not to the browser: the
            # frontend discards the body on any non-ok response, so echoing
            # the exception text buys nothing and discloses internals.
            self.log.exception("Error getting terminal cwd: %s", e)
            self.set_status(500)
            self.finish(json.dumps({
                "error": "Could not determine the terminal working directory"
            }))

    def _get_process_cwd(self, pid: int) -> str | None:
        """Get the current working directory of a process.

        Traverses the full process tree recursively, tries deepest shells
        first, but validates that every candidate cwd is a real filesystem
        directory (filters out pseudo-paths like /proc/*/fdinfo or /sys/*
        that appear on Chrome and other sandboxed processes).

        Args:
            pid: Process ID

        Returns:
            The cwd path or None if it couldn't be determined
        """
        known_shells = {'bash', 'zsh', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh'}

        # Build complete process tree with depth information
        all_processes = []
        self._collect_process_tree(pid, 0, all_processes, known_shells)

        # Shells first, then deepest first among them. Shell-ness has to be
        # the primary key: with depth first, a non-shell child that changed
        # directory outranks the shell the user is actually typing in, and
        # the drop resolves against that child's directory.
        all_processes.sort(key=lambda x: (not x[2], -x[1]))

        # Try each process, deepest shells first, but validate cwd
        for target_pid, depth, is_shell, comm in all_processes:
            cwd = self._try_get_cwd(target_pid)
            if cwd and self._is_valid_cwd(cwd):
                return cwd

        # Fallback: the original pid, but held to the same validity gate.
        # The loop above already tried this pid, so reaching here means its
        # cwd was missing or rejected; returning it unchecked would hand back
        # exactly the pseudo-filesystem paths _is_valid_cwd exists to filter.
        cwd = self._try_get_cwd(pid)
        return cwd if cwd and self._is_valid_cwd(cwd) else None

    def _is_valid_cwd(self, path: str) -> bool:
        """Check whether a cwd path is a real filesystem directory.

        Filters out pseudo-filesystem paths (e.g. /proc/*/fdinfo,
        /sys/*) that appear on sandboxed processes like Chrome.

        Args:
            path: Absolute path to validate

        Returns:
            True if the path is a usable real directory
        """
        if not path or not path.startswith('/'):
            return False
        # Reject kernel pseudo-filesystems
        if path.startswith(('/proc/', '/sys/', '/dev/')):
            return False
        return os.path.isdir(path)

    def _collect_process_tree(
        self,
        pid: int,
        depth: int,
        results: list,
        known_shells: set
    ) -> None:
        """Recursively collect all processes in the tree with depth info.

        Args:
            pid: Process ID to start from
            depth: Current depth in the tree
            results: List to append (pid, depth, is_shell, comm) tuples
            known_shells: Set of known shell command names
        """
        # Get process command name
        comm = self._get_process_comm(pid)
        is_shell = comm in known_shells if comm else False

        results.append((pid, depth, is_shell, comm))

        # Get direct children and recurse
        children = self._get_direct_children(pid)
        for child_pid in children:
            self._collect_process_tree(child_pid, depth + 1, results, known_shells)

    def _get_process_comm(self, pid: int) -> str | None:
        """Get the command name for a process.

        Args:
            pid: Process ID

        Returns:
            Command name or None
        """
        try:
            if sys.platform == "linux":
                comm_file = f"/proc/{pid}/comm"
                if os.path.exists(comm_file):
                    with open(comm_file, "r") as f:
                        return f.read().strip()
            else:
                # macOS/other: use ps
                result = subprocess.run(
                    ["ps", "-p", str(pid), "-o", "comm="],
                    capture_output=True,
                    text=True,
                    timeout=5
                )
                if result.returncode == 0 and result.stdout.strip():
                    # ps may return full path, extract basename
                    return os.path.basename(result.stdout.strip())
        except Exception:
            pass
        return None

    def _get_direct_children(self, parent_pid: int) -> list[int]:
        """Get direct child PIDs of a process.

        Args:
            parent_pid: Parent process ID

        Returns:
            List of child PIDs
        """
        children = []
        # An empty children file means "leaf", not "unreadable". Without this
        # distinction the pgrep fallback fired for every leaf process, so a
        # terminal running a wide build cost one subprocess spawn per leaf on
        # every drop - each with a 5 second timeout, on the tornado IOLoop.
        listed = False
        try:
            if sys.platform == "linux":
                children_file = f"/proc/{parent_pid}/task/{parent_pid}/children"
                if os.path.exists(children_file):
                    with open(children_file, "r") as f:
                        for child in f.read().strip().split():
                            try:
                                children.append(int(child))
                            except ValueError:
                                pass
                    listed = True

            # Fallback: use pgrep, only when the children file was unavailable
            if not listed and not children:
                result = subprocess.run(
                    ["pgrep", "-P", str(parent_pid)],
                    capture_output=True,
                    text=True,
                    timeout=5
                )
                if result.returncode == 0 and result.stdout.strip():
                    for pid_str in result.stdout.strip().split("\n"):
                        try:
                            children.append(int(pid_str))
                        except ValueError:
                            pass
        except Exception:
            pass
        return children

    def _try_get_cwd(self, pid: int) -> str | None:
        """Try to get cwd for a specific process.

        Args:
            pid: Process ID

        Returns:
            The cwd path or None
        """
        cwd = None

        if sys.platform == "linux":
            # Try /proc/pid/cwd first
            cwd = self._get_cwd_linux(pid)

            # Fallback to PWD from environment
            if cwd is None:
                cwd = self._get_pwd_from_environ(pid)

        elif sys.platform == "darwin":
            cwd = self._get_cwd_macos(pid)
        else:
            # Windows or other - try Linux methods
            cwd = self._get_cwd_linux(pid)
            if cwd is None:
                cwd = self._get_pwd_from_environ(pid)

        return cwd

    def _get_cwd_linux(self, pid: int) -> str | None:
        """Get process cwd on Linux using /proc filesystem.

        Args:
            pid: Process ID

        Returns:
            The cwd path or None
        """
        try:
            cwd_link = f"/proc/{pid}/cwd"
            if os.path.exists(cwd_link):
                return os.readlink(cwd_link)
        except (OSError, PermissionError):
            pass
        return None

    def _get_pwd_from_environ(self, pid: int) -> str | None:
        """Get PWD environment variable from process environment.

        Args:
            pid: Process ID

        Returns:
            The PWD value or None
        """
        try:
            environ_file = f"/proc/{pid}/environ"
            if os.path.exists(environ_file):
                with open(environ_file, "rb") as f:
                    environ_data = f.read()
                    # Environment variables are null-separated
                    for entry in environ_data.split(b"\x00"):
                        if entry.startswith(b"PWD="):
                            return entry[4:].decode("utf-8", errors="replace")
        except (OSError, PermissionError):
            pass
        return None

    def _get_cwd_macos(self, pid: int) -> str | None:
        """Get process cwd on macOS using lsof.

        Args:
            pid: Process ID

        Returns:
            The cwd path or None
        """
        try:
            result = subprocess.run(
                ["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
                capture_output=True,
                text=True,
                timeout=5
            )
            if result.returncode == 0:
                for line in result.stdout.split("\n"):
                    if line.startswith("n"):
                        return line[1:]  # Remove the 'n' prefix
        except Exception:
            pass
        return None


def _request_paths(handler: APIHandler) -> list[str]:
    """The API paths of the request body ``{"paths": [...]}``."""
    body = handler.get_json_body()
    paths = body.get("paths") if isinstance(body, dict) else None
    if not paths or not isinstance(paths, list) or not all(isinstance(p, str) for p in paths):
        raise tornado.web.HTTPError(400, "Expected a non-empty list of paths")
    return [path.strip("/") for path in paths]


def _removal_size(os_paths: list[str]) -> int:
    """Bytes of the files and links at or below `os_paths`, counted until the
    sum passes LARGE_REMOVAL_BYTES; links are counted as themselves, never followed."""
    total = 0
    stack = list(os_paths)
    while stack and total <= LARGE_REMOVAL_BYTES:
        path = stack.pop()
        try:
            info = os.lstat(path)
            if stat.S_ISDIR(info.st_mode):
                with os.scandir(path) as entries:
                    stack.extend(entry.path for entry in entries)
            else:
                total += info.st_size
        except OSError:
            pass
    return total


def _bottom_up(top: str, onerror=None):
    """Yield `(path, is_folder)` for `top` and everything below it, each folder
    after its content; a link is an entry of its own and is never followed."""
    is_folder = os.path.isdir(top) and not os.path.islink(top)
    if is_folder:
        for folder, folders, files in os.walk(top, topdown=False, onerror=onerror):
            for name in files:
                yield os.path.join(folder, name), False
            for name in folders:
                path = os.path.join(folder, name)
                yield path, not os.path.islink(path)
    yield top, is_folder


def _reason(error: BaseException | None) -> str:
    """The Delete Failed or copy failure reason for `error`, never the library's message, which
    can hold an absolute server path: an HTTPError of the contents manager's delete by its
    status, or by the OSError behind it (send2trash failed); an OSError by its errno, in this
    extension's words or else the OS text of the errno, which holds no path."""
    if isinstance(error, tornado.web.HTTPError):
        reason = {403: "permission denied", 404: "not found"}.get(error.status_code)
        return reason or _reason(error.__cause__)
    code = getattr(error, "errno", None)
    if not code:
        return "reason unknown"
    text = _REASONS.get(code) or os.strerror(code)
    return text[:1].lower() + text[1:]


def _remove(job: dict, root: str, os_paths: list[str], log) -> None:
    """Remove `os_paths` and everything below them, counting into `job`."""
    job["total"] = sum(1 for top in os_paths for _ in _bottom_up(top))
    # Failures already reported, and the folders kept only because something below failed.
    explained: set[str] = set()

    def fail(error: OSError) -> None:
        path = error.filename
        if path not in explained:
            # The library's message reaches the server log only, as in _trash.
            log.warning("Delete of %s failed: %s", path, error)
            job["errors"].append({"path": to_api_path(path, root), "message": _reason(error)})
        explained.update((path, os.path.dirname(path)))

    for top in os_paths:
        for path, is_folder in _bottom_up(top, fail):
            try:
                if is_folder:
                    os.rmdir(path)
                else:
                    os.unlink(path)
                job["removed"] += 1
            except OSError as error:
                fail(error)


def _has_checkpoint_folder(contents_manager, os_path: str) -> bool:
    """Whether the checkpoint folder beside `os_path` exists. Listing checkpoints makes that
    folder (FileCheckpoints.checkpoint_path), so a removal lists them only where it already is;
    a checkpoints class without checkpoint_dir is always listed."""
    folder = getattr(contents_manager.checkpoints, "checkpoint_dir", None)
    return folder is None or os.path.isdir(os.path.join(os.path.dirname(os_path), folder))


async def _trash(job: dict, contents_manager, paths: list[str], os_paths: list[str], log) -> None:
    """Move `paths` to the trash through the steps of the contents manager's delete, so the
    server's delete_file runs with its checks and any patch of it, counting one equal share per
    item into `job` when the item ends. It runs on a worker thread's own event loop
    (_run_removal)."""
    job["total"] = len(paths)
    # _lock_trash_moves puts the turn in an async delete_file. A sync delete_file stays as it was,
    # so the job waits for its turn here.
    locked = getattr(contents_manager.delete_file, "trash_locked", False)
    turn = contextlib.nullcontext if locked else _trash_turn
    for index, (path, os_path) in enumerate(zip(paths, os_paths)):
        try:
            async with turn():
                # ContentsManager.delete, with the checkpoint step guarded.
                await ensure_async(contents_manager.delete_file(path))
                if _has_checkpoint_folder(contents_manager, os_path):
                    await ensure_async(contents_manager.checkpoints.delete_all_checkpoints(path))
                contents_manager.emit(data={"action": "delete", "path": path})
        except tornado.web.HTTPError as error:
            # Never a permanent removal in its place: the item stays. The library's message
            # reaches the server log only.
            log.warning("Move to trash of %s failed: %s", os_path, error)
            job["errors"].append({"path": path, "message": _reason(error)})
        except Exception as error:
            # Any other fault is reported for this item too, and the next items are still moved.
            log.exception("Move to trash of %s failed", os_path)
            job["errors"].append({"path": path, "message": _reason(error)})
        job["removed"] = index + 1


def _emit_on_loop(contents_manager, loop: asyncio.AbstractEventLoop) -> None:
    """Make the manager's emit, called from a trash worker thread or a copy job's thread, run on
    the server `loop`: jupyter_events starts each listener as a task of the calling thread's
    loop, and the listener of the events websocket writes to it, which only the server loop may
    do. A call on the server loop's thread runs at once, as before."""
    emit = contents_manager.emit
    if getattr(emit, "loop", None) is loop:
        return
    thread = threading.get_ident()

    def emit_on_loop(data):
        if threading.get_ident() == thread:
            emit(data)
        else:
            loop.call_soon_threadsafe(emit, data)

    emit_on_loop.loop = loop
    contents_manager.emit = emit_on_loop


@contextlib.asynccontextmanager
async def _trash_turn():
    """Wait for the caller's turn in _TRASH_QUEUE, and end it however the move ends. The wait
    polls on the caller's loop: a blocking wait would hold the server loop, and one in a thread
    could take the turn after the waiting request was cancelled, and keep it."""
    turn = object()
    _TRASH_QUEUE.append(turn)
    try:
        while _TRASH_QUEUE[0] is not turn:
            await asyncio.sleep(0.001)
        yield
    finally:
        _TRASH_QUEUE.remove(turn)


def _lock_trash_moves(contents_manager) -> None:
    """Make the manager's delete_file wait for its turn (_trash_turn) while the trash is on, for a
    job's item and a contents API delete alike. Wrapped once per manager at its first trash job,
    after every server extension has loaded, so a patch of the class's delete_file (core patches)
    runs inside the turn. A sync delete_file is left as it is: a wait in it would hold the server
    loop."""
    delete_file = contents_manager.delete_file
    if getattr(delete_file, "trash_locked", False) or not inspect.iscoroutinefunction(delete_file):
        return

    async def locked_delete_file(path):
        if not contents_manager.delete_to_trash:
            return await delete_file(path)
        async with _trash_turn():
            return await delete_file(path)

    locked_delete_file.trash_locked = True
    contents_manager.delete_file = locked_delete_file


async def _run_removal(
    job: dict, contents_manager, paths: list[str], os_paths: list[str], trash: bool, log
) -> None:
    try:
        if trash:
            _emit_on_loop(contents_manager, asyncio.get_running_loop())
            _lock_trash_moves(contents_manager)
            # The stock delete_file calls send2trash without suspending, so the items move on a
            # worker thread's own event loop and the server loop answers meanwhile.
            await asyncio.to_thread(
                asyncio.run, _trash(job, contents_manager, paths, os_paths, log)
            )
        else:
            await asyncio.get_running_loop().run_in_executor(
                None, _remove, job, os.path.abspath(contents_manager.root_dir), os_paths, log
            )
            # As ContentsManager.delete does for the path it removes.
            for path, os_path in zip(paths, os_paths):
                if not os.path.lexists(os_path) and _has_checkpoint_folder(contents_manager, os_path):
                    await ensure_async(contents_manager.checkpoints.delete_all_checkpoints(path))
    except Exception:
        log.exception("Delete of %s failed", paths)
    finally:
        job["done"] = True


def _mounts() -> list[str]:
    """The mount points of `_MOUNTINFO`, in file order, with their octal escapes decoded."""
    with open(_MOUNTINFO, "rb") as f:
        text = os.fsdecode(f.read())
    return [
        re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), line.split()[4])
        for line in text.splitlines()
    ]


def _mount_point(path: str, mounts: list[str]) -> str:
    """The longest mount point that is a path prefix of `path`."""
    return max(
        (m for m in mounts if path == m or path.startswith(m.rstrip("/") + "/")),
        key=len,
        default="/",
    )


def _trash_monitored(os_paths: list[str], root: str, locations: list[str]) -> list[bool]:
    """Whether the trash management extension monitors the trash of each path: the mount of
    the real path of its folder, joined with its name, is the home trash's mount, or is the
    server root or a folder of `locations` (each ~-expanded, a relative one taken from the
    root). A link is judged where it lies; a path below a link, by the link's target. Without
    a mount table to read (another platform) the trash stays offered, as stock."""
    try:
        mounts = _mounts()
    except OSError:
        return [True] * len(os_paths)
    # The home trash folder, or its nearest existing parent.
    home_trash = os.path.realpath(plat_other.HOMETRASH)
    while not os.path.exists(home_trash):
        home_trash = os.path.dirname(home_trash)
    root = os.path.realpath(root)
    monitored = {_mount_point(home_trash, mounts), root}
    monitored.update(
        os.path.realpath(os.path.join(root, os.path.expanduser(location))) for location in locations
    )
    return [
        _mount_point(
            os.path.join(os.path.realpath(os.path.dirname(path)), os.path.basename(path)), mounts
        )
        in monitored
        for path in os_paths
    ]


class DeleteTrashCheckHandler(APIHandler):
    """For each path of a selection, in order, whether the trash management extension monitors
    its trash, by its server option ``TrashManagement.locations``: Move to Trash is offered for
    a selection with a monitored item and moves only those, and with
    ``AdvancedFileBrowser.trash_on_all_volumes`` every item is monitored."""

    def initialize(self, trash_on_all_volumes: bool) -> None:
        self.trash_on_all_volumes = trash_on_all_volumes

    @tornado.web.authenticated
    async def post(self):
        os_paths = [self.contents_manager._get_os_path(path) for path in _request_paths(self)]
        # That extension's option, from the server's own config.
        locations = self.serverapp.config.get("TrashManagement", {}).get("locations", [])
        # With trash_on_all_volumes every path answers monitored; the mount table is not read.
        monitored = (
            [True] * len(os_paths)
            if self.trash_on_all_volumes
            else await asyncio.get_running_loop().run_in_executor(
                None, _trash_monitored, os_paths, self.contents_manager.root_dir, locations
            )
        )
        self.finish(json.dumps({"monitored": monitored}))


class DeleteSizeHandler(APIHandler):
    """Whether a selection is larger than LARGE_REMOVAL_BYTES."""

    @tornado.web.authenticated
    async def post(self):
        os_paths = [self.contents_manager._get_os_path(path) for path in _request_paths(self)]
        size = await asyncio.get_running_loop().run_in_executor(None, _removal_size, os_paths)
        self.finish(json.dumps({"over": size > LARGE_REMOVAL_BYTES}))


class DeleteHandler(APIHandler):
    """Start a removal: to the trash when the body says ``"trash": true``, through the contents
    manager's delete, else permanent, whatever delete_to_trash and always_delete_dir say."""

    @tornado.web.authenticated
    async def post(self):
        contents_manager = self.contents_manager
        paths = _request_paths(self)
        trash = self.get_json_body().get("trash") is True
        # With the trash off the contents manager's delete removes permanently.
        if trash and not contents_manager.delete_to_trash:
            raise tornado.web.HTTPError(400, "The server's trash is off")
        os_paths = []
        root = os.path.abspath(contents_manager.root_dir)
        for path in paths:
            # _get_os_path normalises, so '', '.' and 'a/..' all name the root.
            os_path = contents_manager._get_os_path(path)
            if os_path == root:
                raise tornado.web.HTTPError(400, "Can't delete root")
            if not contents_manager.allow_hidden and is_hidden(os_path, contents_manager.root_dir):
                raise tornado.web.HTTPError(400, "Cannot delete file or directory %r" % path)
            os_paths.append(os_path)
        job_id = uuid.uuid4().hex
        job = _jobs[job_id] = {"total": 0, "removed": 0, "done": False, "errors": []}
        task = asyncio.ensure_future(
            _run_removal(job, contents_manager, paths, os_paths, trash, self.log)
        )
        # The event loop keeps only a weak reference to a task.
        _tasks.add(task)
        task.add_done_callback(_tasks.discard)
        self.set_status(202)
        self.finish(json.dumps({"id": job_id}))


class DeleteJobHandler(APIHandler):
    """Progress of a removal: total, removed and done; the errors once done."""

    @tornado.web.authenticated
    def get(self, job_id: str):
        job = _jobs.get(job_id)
        if job is None:
            raise tornado.web.HTTPError(404, "Unknown delete job")
        if job["done"]:
            del _jobs[job_id]
            self.finish(json.dumps(job))
        else:
            # The errors go once, in the report that says done, not on every poll.
            self.finish(json.dumps({key: value for key, value in job.items() if key != "errors"}))


class _Cancelled(Exception):
    """Cancel was asked for while a copy job ran."""


def _reserve(src: str, info: os.stat_result, target: str) -> None:
    """Make `target` for the copy of `src`: a folder, the link itself, or an empty file to fill.
    An existing `target` raises EEXIST, so a name goes to one copy only."""
    if stat.S_ISDIR(info.st_mode):
        os.mkdir(target)
    elif stat.S_ISLNK(info.st_mode):
        os.symlink(os.readlink(src), target)
    else:
        os.close(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL))


def _pause(job: dict, src: str, error: OSError) -> None:
    """Report `error` of the file `src` as the pause of `job` and wait on the job's thread for an
    action (CopyJobHandler): return on retry, raise `error` on skip and _Cancelled on cancel. A
    pause that no GET reads for _UNREAD_PAUSE_SECONDS takes skip."""
    _log.warning("Copy of %s paused: %s", src, error)
    job["wake"].clear()
    job["paused"] = {"path": job["from"], "reason": _reason(error)}
    since = time.monotonic()
    # The time paused stays out of the elapsed time, so Speed and Left hold during and after the
    # pause; moved on each second, so a report during the pause leaves it out too.
    while not job["cancelled"] and not job["wake"].wait(1):
        now = time.monotonic()
        job["started"] += now - since
        since = now
        if now - job["read"] > _UNREAD_PAUSE_SECONDS:
            job["action"] = "skip"
            break
    job["started"] += time.monotonic() - since
    action, job["action"], job["paused"] = job["action"], None, None
    if job["cancelled"]:
        raise _Cancelled
    if action == "skip":
        raise error


def _copy_file(job: dict, src: str, target: str, size: int, root: str) -> None:
    """Copy the bytes of `src` into `target`, COPY_CHUNK_BYTES per step, counting into `job`, and
    fsync `target` after each COPY_FSYNC_BYTES and at the end. An open, read, write, fsync or close of
    the data that fails pauses the job (_pause); a retry goes on from the last fsynced offset. A
    failed, skipped or cancelled copy removes `target`, so no partial file stays; a `target` that
    cannot be removed is listed in the job's errors as 'partial copy left'."""
    job["from"], job["to"] = to_api_path(src, root), to_api_path(target, root)
    job["file_size"], job["file_bytes"] = size, 0
    try:
        with open(src, "rb") as reader:
            synced = 0
            while True:
                try:
                    with open(target, "r+b") as writer:
                        writer.truncate(synced)
                        writer.seek(synced)
                        reader.seek(synced)
                        while chunk := reader.read(COPY_CHUNK_BYTES):
                            writer.write(chunk)
                            job["bytes"] += len(chunk)
                            job["file_bytes"] += len(chunk)
                            if job["file_bytes"] - synced >= COPY_FSYNC_BYTES:
                                writer.flush()
                                os.fsync(writer.fileno())
                                synced = job["file_bytes"]
                            if job["cancelled"]:
                                raise _Cancelled
                            if COPY_PAUSE_SECONDS:
                                time.sleep(COPY_PAUSE_SECONDS)
                        writer.flush()
                        os.fsync(writer.fileno())
                        synced = job["file_bytes"]
                    return
                except OSError as error:
                    _pause(job, src, error)
                    job["bytes"] -= job["file_bytes"] - synced
                    job["file_bytes"] = synced
    except BaseException:
        try:
            os.unlink(target)
        except FileNotFoundError:
            pass
        except OSError:
            # Left on disk, as when the share does not answer, so the user is told to delete it.
            job["errors"].append({"path": job["to"], "message": "partial copy left"})
        raise


async def _transfer(
    job: dict,
    contents_manager,
    paths: list[str],
    sources: list[str],
    dest: str,
    to: str,
    move: bool,
    log,
) -> None:
    """Copy, or move, the items `sources` (API `paths`) into the folder `dest` (API `to`), counting
    into `job`; links are copied as links, never followed. It runs on its own thread's event loop
    (CopyHandler)."""
    root = os.path.abspath(contents_manager.root_dir)
    verb = "Move" if move else "Copy"

    def fail(src: str, error) -> None:
        # The library's message reaches the server log only, as in _remove.
        log.warning("%s of %s failed: %s", verb, src, error)
        reason = error if isinstance(error, str) else _reason(error)
        job["errors"].append({"path": to_api_path(src, root), "message": reason})

    def stamp(src: str, target: str) -> None:
        try:
            shutil.copystat(src, target, follow_symlinks=False)
        except OSError:
            # As copy2_safe of the contents manager: the copy stands without the times and mode.
            log.debug("copystat on %s failed", target, exc_info=True)

    def put(src: str, info: os.stat_result, target: str) -> None:
        """Fill `target`, made by _reserve, from the file or link `src`; a move then unlinks `src`."""
        # shortcut: the bytes are copied as they are, without the contents manager's save hooks
        # or a notebook check, as its folder copy does; go through save if a deployment's hooks
        # must see single-file copies.
        if stat.S_ISREG(info.st_mode):
            _copy_file(job, src, target, info.st_size, root)
        stamp(src, target)
        job["files"] += 1
        if move:
            os.unlink(src)

    def copy_folder(src: str, target: str) -> bool:
        """Copy what the folder `src` holds into the folder `target`, top-down; whether every entry
        was copied. A move removes each source folder that its entries left empty."""
        complete = True
        made = []

        def walk_error(error: OSError) -> None:
            nonlocal complete
            complete = False
            fail(error.filename, error)

        try:
            for folder, folders, names in os.walk(src, onerror=walk_error):
                out = target if folder == src else os.path.join(target, os.path.relpath(folder, src))
                made.append((folder, out))
                for name in list(folders):
                    if os.path.islink(os.path.join(folder, name)):
                        folders.remove(name)
                        names.append(name)
                        continue
                    try:
                        os.mkdir(os.path.join(out, name))
                    except OSError as error:
                        complete = False
                        fail(os.path.join(folder, name), error)
                        folders.remove(name)
                for name in names:
                    if job["cancelled"]:
                        raise _Cancelled
                    entry = os.path.join(folder, name)
                    try:
                        info = os.lstat(entry)
                        if stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
                            _reserve(entry, info, os.path.join(out, name))
                            put(entry, info, os.path.join(out, name))
                        else:
                            # A FIFO, socket or device: opening a FIFO would block this thread.
                            complete = False
                            fail(entry, "not a regular file")
                    except OSError as error:
                        complete = False
                        fail(entry, error)
        finally:
            # Deepest first and after the writes inside, as copytree does, so each folder keeps the
            # mtime of its source.
            for folder, out in reversed(made):
                stamp(folder, out)
                if move:
                    with contextlib.suppress(OSError):  # kept while it holds an entry not moved
                        os.rmdir(folder)
        return complete

    try:
        # The totals rise while the walk runs; Cancel stops it, and the item loop then reports
        # every path not done.
        for path, _ in (entry for top in sources for entry in _bottom_up(top)):
            if job["cancelled"]:
                break
            try:
                info = os.lstat(path)
            except OSError:
                continue  # the copy reports it
            if stat.S_ISREG(info.st_mode):
                job["bytes_total"] += info.st_size
            if stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
                job["files_total"] += 1
        for index, (path, src) in enumerate(zip(paths, sources)):
            complete = False
            try:
                if job["cancelled"]:
                    raise _Cancelled
                info = os.lstat(src)
                folder = stat.S_ISDIR(info.st_mode)
                if not (folder or stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)):
                    fail(src, "not a regular file")
                else:
                    with _NAMING:
                        name = os.path.basename(src)
                        if not move:
                            # The contents manager's own naming: the name, then -Copy1, -Copy2.
                            name = await ensure_async(
                                contents_manager.increment_filename(
                                    copy_pat.sub(".", name), to, insert="-Copy"
                                )
                            )
                        target = os.path.join(dest, name)
                        _reserve(src, info, target)
                    new_path = to_api_path(target, root)
                    if folder:
                        complete = copy_folder(src, target)
                    else:
                        put(src, info, target)
                        complete = True
                    if complete and move:
                        # As ContentsManager.rename, with the checkpoint step guarded.
                        if _has_checkpoint_folder(contents_manager, src):
                            await ensure_async(
                                contents_manager.checkpoints.rename_all_checkpoints(path, new_path)
                            )
                        contents_manager.emit(
                            data={"action": "rename", "path": new_path, "source_path": path}
                        )
                    elif complete and not folder:
                        # As ContentsManager.copy; a folder copy emits none, as its _copy_dir.
                        contents_manager.emit(
                            data={"action": "copy", "path": new_path, "source_path": path}
                        )
            except _Cancelled:
                job["not_done"].extend(paths[index:])
                break
            except Exception as error:
                fail(src, error)
            if not complete:
                job["not_done"].append(path)
    except Exception:
        log.exception("%s of %s failed", verb, paths)
    finally:
        job["ended"] = time.monotonic()
        job["done"] = True


def _plan_copy(contents_manager, paths: list[str], to: str, move: bool):
    """Check a copy or move of `paths` into the folder `to`, and split it: the destination folder,
    the paths left to the stock rename, the paths and sources of the job, and whether the job
    crosses a volume. It makes every file system call of the copy route, on a worker thread
    (CopyHandler), so a stalled network mount never holds the server loop."""
    dest = contents_manager._get_os_path(to)
    if not os.path.isdir(dest):
        raise tornado.web.HTTPError(404, "No such directory: %s" % to)
    sources = [contents_manager._get_os_path(path) for path in paths]
    if not contents_manager.allow_hidden and any(
        is_hidden(os_path, contents_manager.root_dir) for os_path in [dest, *sources]
    ):
        raise tornado.web.HTTPError(400, "Cannot copy or move a hidden file or directory")
    # The real destination: a folder copied below itself, even through a link, would recurse.
    real = os.path.realpath(dest)
    device = os.stat(dest).st_dev
    try:
        mounts = _mounts()
    except OSError:
        mounts = []
    mount = _mount_point(real, mounts)
    rename, job_paths, job_sources, cross = [], [], [], move
    for path, src in zip(paths, sources):
        # A link is judged where it lies, by device and mount as well.
        located = os.path.join(os.path.realpath(os.path.dirname(src)), os.path.basename(src))
        if real == located or real.startswith(located + os.sep):
            raise tornado.web.HTTPError(400, "Cannot copy %r into itself" % path)
        try:
            other = os.lstat(src).st_dev != device or _mount_point(located, mounts) != mount
        except OSError:
            other = None  # the job reports it
        if move and other is False:
            rename.append(path)
        else:
            job_paths.append(path)
            job_sources.append(src)
            cross = cross or bool(other)
    return dest, rename, job_paths, job_sources, cross


class CopyHandler(APIHandler):
    """Start a copy of ``paths`` into the folder ``to``, or a move when the body says
    ``"move": true``. A move of an item on the destination's volume is left to the stock rename,
    which the answer's ``rename`` lists; the rest runs as a job: 202 with its id, or 200 with id
    null when nothing is left for one."""

    @tornado.web.authenticated
    async def post(self):
        contents_manager = self.contents_manager
        paths = _request_paths(self)
        body = self.get_json_body()
        to, move = body.get("to"), body.get("move") is True
        if not isinstance(to, str):
            raise tornado.web.HTTPError(400, "Expected the destination folder in to")
        to = to.strip("/")
        dest, rename, job_paths, job_sources, cross = await asyncio.to_thread(
            _plan_copy, contents_manager, paths, to, move
        )
        if not job_paths:
            self.finish(json.dumps({"id": None, "rename": rename}))
            return
        now = time.monotonic()
        for job_id, job in list(_copy_jobs.items()):
            if job["done"] and now - job["ended"] > _ENDED_JOB_SECONDS:
                del _copy_jobs[job_id]
        _emit_on_loop(contents_manager, asyncio.get_running_loop())
        job_id = uuid.uuid4().hex
        job = _copy_jobs[job_id] = {
            "files_total": 0,
            "bytes_total": 0,
            "files": 0,
            "bytes": 0,
            "file_size": 0,
            "file_bytes": 0,
            "from": "",
            "to": "",
            "cross": cross,
            "done": False,
            "errors": [],
            "not_done": [],
            "started": now,
            "ended": None,
            "cancelled": False,
            # The file whose read or write failed and the reason, while the job waits (_pause).
            "paused": None,
            "action": None,
            "wake": threading.Event(),
            # When a GET last read the job; a pause nobody reads ends as Skip file (_pause).
            "read": now,
        }
        # A thread of its own with its own event loop, as _transfer awaits the contents manager's
        # naming and checkpoint calls. Not the default executor, whose bounded workers the delete
        # routes share and a long copy would hold; the contents manager's own file calls run on
        # anyio's worker threads (anyio.to_thread.run_sync), not in that executor.
        # shortcut: a server stop ends the daemon thread and leaves the file in progress partial,
        # as an interrupted copytree does; clean up at start if such leftovers are reported.
        threading.Thread(
            target=asyncio.run,
            args=(
                _transfer(job, contents_manager, job_paths, job_sources, dest, to, move, _log),
            ),
            daemon=True,
        ).start()
        self.set_status(202)
        self.finish(json.dumps({"id": job_id, "rename": rename}))


class CopyJobHandler(APIHandler):
    """Progress of a copy job, its errors and the paths not done once done; POST with ``action``
    ``retry`` or ``skip`` goes on from a pause; DELETE cancels it."""

    @tornado.web.authenticated
    def get(self, job_id: str):
        job = _copy_jobs.get(job_id)
        if job is None:
            raise tornado.web.HTTPError(404, "Unknown copy job")
        job["read"] = time.monotonic()
        # Read first: done is set last, so a job read as done holds its final counts.
        done = job["done"]
        report = {
            key: value
            for key, value in job.items()
            if key
            not in ("errors", "not_done", "started", "ended", "cancelled", "action", "wake", "read")
        }
        report["done"] = done
        report["elapsed"] = (job["ended"] or time.monotonic()) - job["started"]
        if done:
            del _copy_jobs[job_id]
            report["errors"], report["not_done"] = job["errors"], job["not_done"]
        self.finish(json.dumps(report))

    @tornado.web.authenticated
    def post(self, job_id: str):
        job = _copy_jobs.get(job_id)
        if job is None:
            raise tornado.web.HTTPError(404, "Unknown copy job")
        action = (self.get_json_body() or {}).get("action")
        if action not in ("retry", "skip"):
            raise tornado.web.HTTPError(400, "Expected retry or skip in action")
        if not job["paused"]:
            raise tornado.web.HTTPError(409, "The copy job is not paused")
        # Cleared here, so a report read after this answer shows the job going on.
        job["action"], job["paused"] = action, None
        job["wake"].set()
        self.set_status(204)
        self.finish()

    @tornado.web.authenticated
    def delete(self, job_id: str):
        job = _copy_jobs.get(job_id)
        if job is None:
            raise tornado.web.HTTPError(404, "Unknown copy job")
        # The job stops at its next step or file; a paused job wakes to stop.
        job["cancelled"] = True
        job["wake"].set()
        self.set_status(204)
        self.finish()


def _symlink_targets(contents_manager, paths: list[str]) -> dict[str, str]:
    """The absolute path each symbolic link resolves to, by its API path; non-symlinks,
    missing paths and unreadable links are left out and never raise."""
    targets = {}
    for path in paths:
        os_path = contents_manager._get_os_path(path)
        if os.path.islink(os_path):
            targets[path] = os.path.realpath(os_path)
    return targets


class SymlinkTargetsHandler(APIHandler):
    """The absolute target of each symbolic link among the requested paths."""

    @tornado.web.authenticated
    async def post(self):
        paths = _request_paths(self)
        contents_manager = self.contents_manager
        targets = await asyncio.get_running_loop().run_in_executor(
            None,
            _symlink_targets,
            contents_manager,
            paths,
        )
        self.finish(json.dumps({"symlinks": targets}))


def setup_route_handlers(web_app, options: AdvancedFileBrowser):
    host_pattern = ".*$"
    base_url = web_app.settings["base_url"]

    hello_route_pattern = url_path_join(base_url, "jupyterlab-advanced-file-browser-extension", "hello")
    terminal_cwd_route = url_path_join(
        base_url,
        "jupyterlab-advanced-file-browser-extension",
        "terminal-cwd",
        "([^/]+)"  # terminal_name parameter
    )
    delete_route = url_path_join(base_url, "jupyterlab-advanced-file-browser-extension", "delete")
    copy_route = url_path_join(base_url, "jupyterlab-advanced-file-browser-extension", "copy")
    symlink_route = url_path_join(base_url, "jupyterlab-advanced-file-browser-extension", "symlinks")
    handlers = [
        (hello_route_pattern, HelloRouteHandler),
        (terminal_cwd_route, TerminalCwdHandler),
        (url_path_join(delete_route, "size"), DeleteSizeHandler),
        (
            url_path_join(delete_route, "trash-check"),
            DeleteTrashCheckHandler,
            {"trash_on_all_volumes": options.trash_on_all_volumes},
        ),
        (delete_route, DeleteHandler),
        (url_path_join(delete_route, "([0-9a-f]{32})"), DeleteJobHandler),
        (copy_route, CopyHandler),
        (url_path_join(copy_route, "([0-9a-f]{32})"), CopyJobHandler),
        (symlink_route, SymlinkTargetsHandler),
    ]

    web_app.add_handlers(host_pattern, handlers)
