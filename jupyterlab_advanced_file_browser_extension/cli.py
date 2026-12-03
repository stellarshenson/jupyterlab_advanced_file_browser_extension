"""Copy and move files and folders from a shell, and stop a running command.

The names follow the file browser's copy: a destination name already taken gets the next free
``-CopyN`` name, never an overwrite. A failed or stopped copy removes the file it was writing
and keeps the files already finished. Progress goes to stdout and failures to stderr.
"""
import argparse
import contextlib
import errno
import itertools
import json
import os
import shutil
import signal
import stat
import sys
import time

from jupyter_server.services.contents.manager import copy_pat

# A copy reads and writes this many bytes per step, so a stop lands within one step. The tests
# set these through the environment to slow a copy down.
CHUNK_BYTES = int(os.environ.get("JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_CHUNK_BYTES", 1024 ** 2))
PAUSE_SECONDS = float(os.environ.get("JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_PAUSE_SECONDS", 0))
PROGRESS_SECONDS = float(
    os.environ.get("JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_PROGRESS_SECONDS", 1.0)
)

# stop waits this long for the copy or move to remove its registration and exit.
STOP_WAIT_SECONDS = 10

# The failure reasons in this CLI's words, by the errno of the failure.
_REASONS = {
    errno.EACCES: "permission denied",
    errno.EPERM: "permission denied",
    errno.ENOENT: "not found",
    errno.EBUSY: "in use",
    errno.EEXIST: "already exists",
    errno.ENOSPC: "no space left",
    errno.EROFS: "read-only volume",
    errno.EIO: "read or write error",
    errno.ENOTSUP: "not a regular file",
}


class _Stopped(Exception):
    """A stop command or Ctrl-C asked the copy or move to stop."""


def _reason(error: BaseException) -> str:
    code = getattr(error, "errno", None)
    if not code:
        return str(error) or "reason unknown"
    text = _REASONS.get(code) or os.strerror(code)
    return text[:1].lower() + text[1:]


def _state_dir() -> str:
    """The directory holding one state file per running copy or move of this user."""
    base = os.environ.get("XDG_STATE_HOME") or os.path.join(
        os.path.expanduser("~"), ".local", "state"
    )
    return os.path.join(base, "jupyterlab-advanced-file-browser")


def _state_path(pid: int) -> str:
    """This process's state file: stop reads them all and finds each copy by pid."""
    return os.path.join(_state_dir(), f"copy-move-{pid}.json")


def _register(command: str, to: str) -> str | None:
    """Write this process's state file; failing to write only loses stop."""
    path = _state_path(os.getpid())
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        temporary = f"{path}.{os.getpid()}"
        with open(temporary, "w", encoding="utf-8") as writer:
            json.dump({"pid": os.getpid(), "command": command, "to": to}, writer)
        os.replace(temporary, path)
        return path
    except OSError as error:
        print(f"warning: cannot register for stop: {_reason(error)}", file=sys.stderr)
        return None


def _unregister(path: str | None) -> None:
    """Remove this process's state file."""
    if path is None:
        return
    with contextlib.suppress(OSError):
        os.unlink(path)


def _free_name(name: str, dest: str) -> str:
    """The GUI copy's free name: an existing -CopyN suffix removed from `name`, then the first
    of the name, -Copy1, -Copy2, ... that `dest` does not hold. Never an overwrite."""
    name = copy_pat.sub(".", name)
    # As the contents manager's increment_filename: split at the first dot, or at the last one
    # for a notebook name.
    basename, dot, ext = name.rpartition(".")
    if ext != "ipynb":
        basename, dot, ext = name.partition(".")
    suffix = dot + ext
    for i in itertools.count():
        candidate = f"{basename}{f'-Copy{i}' if i else ''}{suffix}"
        if not os.path.lexists(os.path.join(dest, candidate)):
            return candidate


def _reserve(src: str, info: os.stat_result, target: str) -> None:
    """Make `target` for the copy of `src`: a folder, the link itself, or an empty file to fill.
    An existing `target` raises EEXIST, so a name goes to one copy only."""
    if stat.S_ISDIR(info.st_mode):
        os.mkdir(target)
    elif stat.S_ISLNK(info.st_mode):
        os.symlink(os.readlink(src), target)
    else:
        os.close(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL))


def _claim(src: str, info: os.stat_result, dest: str) -> str:
    """Pick a free name in `dest` and make it for `src` in one step, so two commands into one
    folder take two names; a name taken since the pick retries with the next free name."""
    while True:
        target = os.path.join(dest, _free_name(os.path.basename(src), dest))
        try:
            _reserve(src, info, target)
        except FileExistsError:
            continue
        return target


class _Report:
    """The progress lines on stdout and the counts of the final summary."""

    def __init__(self, verb: str, to: str, total: int):
        self.verb = verb
        self.to = to
        self.total = total
        self.landed = 0
        self.files = 0
        self.bytes = 0
        self._last = time.monotonic()

    def progress(self, src: str, done: int, size: int) -> None:
        now = time.monotonic()
        if now - self._last >= PROGRESS_SECONDS:
            self._last = now
            print(f"progress {done}/{size} {src}", flush=True)

    def file_done(self, target: str, size: int) -> None:
        self.files += 1
        self.bytes += size
        print(f"done {target}", flush=True)

    def path_done(self, src: str, target: str) -> None:
        self.landed += 1
        print(f"ok {src} -> {target}", flush=True)

    def summary(self) -> None:
        print(
            f"summary: {self.landed} of {self.total} paths {self.verb} into {self.to},"
            f" {self.files} files, {self.bytes} bytes",
            flush=True,
        )


def _copy_file(report: _Report, src: str, target: str, size: int) -> None:
    """Copy the bytes of `src` into the reserved empty `target`, CHUNK_BYTES per step, and report
    progress. A failure, a stop or Ctrl-C removes `target`, so no partial file stays."""
    try:
        with open(src, "rb") as reader, open(target, "r+b") as writer:
            done = 0
            while chunk := reader.read(CHUNK_BYTES):
                writer.write(chunk)
                done += len(chunk)
                report.progress(src, done, size)
                if PAUSE_SECONDS:
                    time.sleep(PAUSE_SECONDS)
            writer.flush()
            os.fsync(writer.fileno())
    except BaseException:
        try:
            os.unlink(target)
        except FileNotFoundError:
            pass
        except OSError as error:
            print(f"warning: partial copy left at {target}: {_reason(error)}", file=sys.stderr)
        raise


def _put(report: _Report, src: str, info: os.stat_result, target: str, move: bool) -> None:
    """Fill `target`, made by _reserve, from the file or link `src`; a move then unlinks `src`."""
    if stat.S_ISREG(info.st_mode):
        _copy_file(report, src, target, info.st_size)
    try:
        shutil.copystat(src, target, follow_symlinks=False)
    except OSError:
        pass  # the copy stands without the times and mode, as the contents manager's copy
    report.file_done(target, info.st_size if stat.S_ISREG(info.st_mode) else 0)
    if move:
        os.unlink(src)


def _copy_folder(report: _Report, src: str, target: str, move: bool) -> None:
    """Copy what the folder `src` holds into `target`, top-down; a move removes each file it
    copied and each source folder that its entries left empty."""

    def raise_error(error: OSError) -> None:
        raise error

    made = []
    try:
        for folder, folders, names in os.walk(src, onerror=raise_error):
            out = target if folder == src else os.path.join(target, os.path.relpath(folder, src))
            made.append((folder, out))
            for name in list(folders):
                path = os.path.join(folder, name)
                if os.path.islink(path):
                    folders.remove(name)
                    names.append(name)
                    continue
                os.mkdir(os.path.join(out, name))
            for name in names:
                entry = os.path.join(folder, name)
                info = os.lstat(entry)
                if stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
                    _reserve(entry, info, os.path.join(out, name))
                    _put(report, entry, info, os.path.join(out, name), move)
                else:
                    # A FIFO, socket or device: opening a FIFO would block this process.
                    raise OSError(errno.ENOTSUP, os.strerror(errno.ENOTSUP), entry)
    finally:
        # Deepest first and after the writes inside, so each folder keeps the mtime of its source.
        for folder, out in reversed(made):
            with contextlib.suppress(OSError):
                shutil.copystat(folder, out, follow_symlinks=False)
            if move:
                with contextlib.suppress(OSError):  # kept while it holds an entry not moved
                    os.rmdir(folder)


def _copy_path(report: _Report, src: str, dest: str, move: bool) -> str:
    """Copy, or move, `src` into the folder `dest` under a free name; return the target."""
    src = os.path.abspath(src)
    info = os.lstat(src)
    if not (
        stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)
    ):
        raise OSError(errno.ENOTSUP, os.strerror(errno.ENOTSUP), src)
    # The real destination: a folder copied below itself, even through a link, would recurse.
    real = os.path.realpath(dest)
    located = os.path.join(os.path.realpath(os.path.dirname(src)), os.path.basename(src))
    if real == located or real.startswith(located + os.sep):
        raise ValueError(f"cannot copy {src!r} into itself")
    target = _claim(src, info, dest)
    if move:
        # Within one volume a rename, as the GUI leaves it to the stock rename; across volumes
        # EXDEV falls through to the copy and per-file removal below.
        try:
            os.rename(src, target)
        except OSError as error:
            if error.errno != errno.EXDEV:
                # A source already gone means the rename happened: keep the target it moved.
                if os.path.lexists(src):
                    with contextlib.suppress(OSError):
                        if stat.S_ISDIR(info.st_mode):
                            os.rmdir(target)
                        else:
                            os.unlink(target)
                raise
        else:
            report.file_done(target, info.st_size if stat.S_ISREG(info.st_mode) else 0)
            return target
    if stat.S_ISDIR(info.st_mode):
        _copy_folder(report, src, target, move)
    else:
        _put(report, src, info, target, move)
    return target


def _raise_stopped(signum, frame) -> None:
    raise _Stopped


def _copy_or_move(args) -> int:
    move = args.command == "move"
    to = args.to
    if not os.path.isdir(to):
        print(f"error: no such directory: {to}", file=sys.stderr)
        return 1
    signal.signal(signal.SIGTERM, _raise_stopped)
    state = _register(args.command, os.path.abspath(to))
    report = _Report("moved" if move else "copied", to, len(args.paths))
    failed = 0
    stopped = False
    try:
        for src in args.paths:
            try:
                target = _copy_path(report, src, to, move)
            except (_Stopped, KeyboardInterrupt):
                stopped = True
                print("stopped", file=sys.stderr)
                break
            except (OSError, ValueError) as error:
                failed += 1
                print(f"error: {src}: {_reason(error)}", file=sys.stderr)
            else:
                report.path_done(src, target)
        if failed:
            print(f"error: {failed} of {len(args.paths)} paths failed", file=sys.stderr)
    finally:
        _unregister(state)
        report.summary()
    if stopped:
        return 1
    return 1 if failed else 0


def _stop() -> int:
    directory = _state_dir()
    try:
        names = sorted(os.listdir(directory))
    except FileNotFoundError:
        names = []
    except OSError as error:
        print(
            f"error: cannot read the state directory {directory}: {_reason(error)}",
            file=sys.stderr,
        )
        return 1
    live = []
    for name in names:
        if not (name.startswith("copy-move-") and name.endswith(".json")):
            continue
        path = os.path.join(directory, name)
        try:
            with open(path, encoding="utf-8") as reader:
                state = json.load(reader)
            pid = state.get("pid")
        except (OSError, ValueError):
            continue
        if not isinstance(pid, int):
            continue
        try:
            # shortcut: the recorded pid alone; a pid reused after a crashed copy would signal an
            # unrelated process - add a start-time check if that ever matters.
            os.kill(pid, 0)
        except ProcessLookupError:
            with contextlib.suppress(OSError):
                os.unlink(path)  # the copy ended without removing its registration
            continue
        except OSError as error:
            print(f"error: cannot stop process {pid}: {_reason(error)}", file=sys.stderr)
            continue
        live.append((path, pid, state))
    if not live:
        print("error: no copy or move is running", file=sys.stderr)
        return 1
    failed = False
    stopped = 0
    for path, pid, state in live:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            with contextlib.suppress(OSError):
                os.unlink(path)  # ended between the scan and the signal
            continue
        except OSError as error:
            print(f"error: cannot stop process {pid}: {_reason(error)}", file=sys.stderr)
            failed = True
            continue
        # Wait until the copy removed its registration, so the partial target is gone when stop
        # returns: the copy removes the file in progress before that.
        deadline = time.monotonic() + STOP_WAIT_SECONDS
        while time.monotonic() < deadline and os.path.exists(path):
            time.sleep(0.02)
        if os.path.exists(path):
            print(f"error: process {pid} did not stop", file=sys.stderr)
            failed = True
            continue
        print(f"stopped {state.get('command', 'copy or move')} {pid}", flush=True)
        stopped += 1
    if failed:
        return 1
    if not stopped:
        print("error: no copy or move is running", file=sys.stderr)
        return 1
    return 0


_TIMING = """\
environment:
  JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_CHUNK_BYTES      bytes per copy step, default 1048576
  JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_PAUSE_SECONDS    pause after each step, default 0
  JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_PROGRESS_SECONDS
                                                        seconds between progress lines, default 1
  XDG_STATE_HOME                                        where stop finds the running commands,
                                                        default ~/.local/state
"""

_EXIT_CODES = """\
exit codes:
  0  every path landed
  1  a path failed, or the command was stopped
  2  bad usage
"""


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="jupyterlab-advanced-file-browser",
        description="Copy and move files and folders from a shell, and stop a running command.",
        epilog=_EXIT_CODES + "\n" + _TIMING,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    commands = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")
    copy = commands.add_parser(
        "copy",
        help="copy each PATH into the folder TO",
        description=(
            "Copy each PATH into the folder TO. A name already taken in TO gets the next free"
            " -CopyN name, never an overwrite. Progress goes to stdout; a failure removes the"
            " file in progress, keeps the files already finished and exits 1."
        ),
        epilog="example:\n  jupyterlab-advanced-file-browser copy report.pdf figures/ /home/me/out\n",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    copy.add_argument("paths", nargs="+", metavar="PATH", help="a file or folder to copy")
    copy.add_argument("to", metavar="TO", help="the existing folder to copy into")
    move = commands.add_parser(
        "move",
        help="move each PATH into the folder TO",
        description=(
            "Move each PATH into the folder TO: a rename within one volume, a copy then removal"
            " of each source across volumes. The naming, partial-file and exit rules are those"
            " of copy."
        ),
        epilog="example:\n  jupyterlab-advanced-file-browser move a.txt b.txt /home/me/out\n",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    move.add_argument("paths", nargs="+", metavar="PATH", help="a file or folder to move")
    move.add_argument("to", metavar="TO", help="the existing folder to move into")
    commands.add_parser(
        "stop",
        help="stop every copy or move running on this machine",
        description=(
            "Stop every copy or move this user started on this machine. The file in progress is"
            " removed, the files already finished stay, and the stopped commands exit 1."
        ),
        epilog="example:\n  jupyterlab-advanced-file-browser stop\n",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    return parser


def main(argv=None) -> int:
    args = _parser().parse_args(argv)
    if args.command == "stop":
        return _stop()
    return _copy_or_move(args)


if __name__ == "__main__":
    sys.exit(main())
