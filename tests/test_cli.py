"""Tests for the CLI copy, move and stop commands, ACC-CLI-203 to ACC-CLI-212."""
import errno
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import tomllib
from pathlib import Path

import pytest

from jupyterlab_advanced_file_browser_extension import cli

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / ".agents" / "skills" / "jupyterlab-advanced-file-browser-extension" / "SKILL.md"
MIB = 1024 ** 2

# A copy slowed down so the stop and SIGINT tests provably act while it runs.
SLOW = {
    "JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_CHUNK_BYTES": "65536",
    "JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_PAUSE_SECONDS": "0.02",
    "JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_PROGRESS_SECONDS": "10",
}


def _command(*args):
    return [sys.executable, "-m", "jupyterlab_advanced_file_browser_extension.cli", *args]


def _run(*args, env=None):
    full = os.environ.copy()
    full.update(env or {})
    return subprocess.run(
        _command(*map(str, args)),
        cwd=ROOT,
        env=full,
        capture_output=True,
        text=True,
        timeout=60,
    )


def _start(*args, env=None):
    full = os.environ.copy()
    full.update(env or {})
    return subprocess.Popen(
        _command(*map(str, args)),
        cwd=ROOT,
        env=full,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


def _wait_mid_copy(proc, finished: Path, partial: Path) -> None:
    """Wait until the first file landed and the second is being written, so the copy provably
    runs; fail the test if the copy ends first."""
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if (
            finished.exists()
            and partial.exists()
            and 0 < partial.stat().st_size < 16 * MIB
        ):
            return
        if proc.poll() is not None:
            raise AssertionError(f"the copy ended before it could be interrupted: {proc.stderr.read()}")
        time.sleep(0.01)
    proc.kill()
    raise AssertionError("the copy did not reach the big file")


def test_acc_cli_203_copy(tmp_path):
    """ACC-CLI-203: copy a file and a folder into a destination, exit 0."""
    source = tmp_path / "src"
    source.mkdir()
    (source / "a.txt").write_text("one")
    folder = source / "dir"
    folder.mkdir()
    (folder / "b.txt").write_text("two")
    dest = tmp_path / "out"
    dest.mkdir()
    result = _run("copy", source / "a.txt", folder, dest)
    assert result.returncode == 0, result.stderr
    assert (dest / "a.txt").read_text() == "one"
    assert (dest / "dir" / "b.txt").read_text() == "two"


def test_acc_cli_204_move_within_one_volume(tmp_path):
    """ACC-CLI-204: move by rename inside one volume, source gone, target identical."""
    inside = tmp_path / "in"
    inside.mkdir()
    source = inside / "a.txt"
    source.write_text("one")
    dest = tmp_path / "out"
    dest.mkdir()
    result = _run("move", source, dest)
    assert result.returncode == 0, result.stderr
    assert not source.exists()
    assert (dest / "a.txt").read_text() == "one"


def test_acc_cli_204_move_across_volumes(tmp_path):
    """ACC-CLI-204: move across volumes copies then removes the source, exit 0."""
    shm = Path("/dev/shm")
    if not shm.is_dir() or os.stat(shm).st_dev == os.stat(tmp_path).st_dev:
        pytest.skip("no second volume at /dev/shm")
    source = shm / f"afb-cli-{os.getpid()}-{time.monotonic_ns()}.bin"
    source.write_bytes(b"cross-volume")
    dest = tmp_path / "out"
    dest.mkdir()
    try:
        result = _run("move", source, dest)
        assert result.returncode == 0, result.stderr
        assert not source.exists()
        assert (dest / source.name).read_bytes() == b"cross-volume"
    finally:
        source.unlink(missing_ok=True)


def test_acc_cli_204_move_folder_across_volumes(tmp_path):
    """ACC-CLI-204: a folder and the file in it move across volumes, exit 0."""
    shm = Path("/dev/shm")
    if not shm.is_dir() or os.stat(shm).st_dev == os.stat(tmp_path).st_dev:
        pytest.skip("no second volume at /dev/shm")
    source = shm / f"afb-cli-folder-{os.getpid()}-{time.monotonic_ns()}"
    source.mkdir()
    (source / "nested.bin").write_bytes(b"cross-volume folder")
    dest = tmp_path / "out"
    dest.mkdir()
    try:
        result = _run("move", source, dest)
        assert result.returncode == 0, result.stderr
        assert not source.exists()
        assert (dest / source.name / "nested.bin").read_bytes() == b"cross-volume folder"
    finally:
        shutil.rmtree(source, ignore_errors=True)


def test_acc_cli_204_rename_error_after_move_keeps_target(tmp_path, monkeypatch):
    """ACC-CLI-204: a rename that moved the source and then raised EIO keeps the target and
    propagates EIO, instead of removing the moved data."""
    source = tmp_path / "a.txt"
    source.write_text("one")
    dest = tmp_path / "out"
    dest.mkdir()
    real_rename = cli.os.rename

    def rename_then_fail(src, target):
        real_rename(src, target)
        raise OSError(errno.EIO, os.strerror(errno.EIO), src)

    monkeypatch.setattr(cli.os, "rename", rename_then_fail)
    report = cli._Report("moved", str(dest), 1)
    with pytest.raises(OSError) as raised:
        cli._copy_path(report, str(source), str(dest), move=True)
    assert raised.value.errno == errno.EIO
    assert not source.exists()
    assert (dest / "a.txt").read_text() == "one"


def test_acc_cli_205_name_taken(tmp_path):
    """ACC-CLI-205: a taken name gets a free -Copy1 name, never an overwrite."""
    source = tmp_path / "src"
    source.mkdir()
    (source / "file.txt").write_text("new")
    dest = tmp_path / "out"
    dest.mkdir()
    (dest / "file.txt").write_text("old")
    result = _run("copy", source / "file.txt", dest)
    assert result.returncode == 0, result.stderr
    assert (dest / "file.txt").read_text() == "old"
    assert (dest / "file-Copy1.txt").read_text() == "new"


def test_claim_retries_a_taken_name(tmp_path, monkeypatch):
    """A name taken after _free_name picked it is retried, and the claim takes the next free."""
    source = tmp_path / "src.txt"
    source.write_text("new")
    dest = tmp_path / "out"
    dest.mkdir()
    (dest / "src.txt").write_text("old")
    answers = iter(["src.txt"])
    free_name = cli._free_name
    monkeypatch.setattr(
        cli, "_free_name", lambda name, folder: next(answers, None) or free_name(name, folder)
    )
    target = cli._claim(str(source), os.lstat(source), str(dest))
    assert target == str(dest / "src-Copy1.txt")
    assert (dest / "src.txt").read_text() == "old"


def _interruptible_copy(tmp_path):
    """A finished small file and a 16 MiB file being copied, with stop's state under tmp_path."""
    state = tmp_path / "state"
    dest = tmp_path / "out"
    dest.mkdir()
    small = tmp_path / "small.txt"
    small.write_text("small")
    big = tmp_path / "big.bin"
    big.write_bytes(b"x" * (16 * MIB))
    env = dict(SLOW, XDG_STATE_HOME=str(state))
    proc = _start("copy", small, big, dest, env=env)
    _wait_mid_copy(proc, dest / "small.txt", dest / "big.bin")
    return proc, dest, env


def test_acc_cli_206_cli_stop(tmp_path):
    """ACC-CLI-206: stop removes the file in progress, keeps finished files, exits non-zero."""
    proc, dest, env = _interruptible_copy(tmp_path)
    stopped = _run("stop", env=env)
    assert stopped.returncode == 0, stopped.stderr
    _, _ = proc.communicate(timeout=30)
    assert proc.returncode != 0
    assert not (dest / "big.bin").exists()
    assert (dest / "small.txt").read_text() == "small"


def test_acc_cli_212_concurrent(tmp_path):
    """ACC-CLI-212: stop reaches every running copy, removes the partials, keeps the finished
    files and drops a dead copy's stale registration."""
    state = tmp_path / "state"
    env = dict(SLOW, XDG_STATE_HOME=str(state))
    runs = []
    for index in range(2):
        dest = tmp_path / f"out{index}"
        dest.mkdir()
        small = tmp_path / f"small{index}.txt"
        small.write_text("small")
        big = tmp_path / f"big{index}.bin"
        big.write_bytes(b"x" * (16 * MIB))
        proc = _start("copy", small, big, dest, env=env)
        _wait_mid_copy(proc, dest / small.name, dest / big.name)
        runs.append((proc, dest))
    # A copy killed before it could unregister leaves its state file behind.
    dead = subprocess.Popen([sys.executable, "-c", "pass"])
    dead.wait()
    stale = state / "jupyterlab-advanced-file-browser" / f"copy-move-{dead.pid}.json"
    stale.write_text(json.dumps({"pid": dead.pid, "command": "copy", "to": str(tmp_path)}))
    stopped = _run("stop", env=env)
    assert stopped.returncode == 0, stopped.stderr
    lines = [line for line in stopped.stdout.splitlines() if line.startswith("stopped ")]
    assert {line.rsplit(" ", 1)[-1] for line in lines} == {str(proc.pid) for proc, _ in runs}
    assert not stale.exists()
    assert not list((state / "jupyterlab-advanced-file-browser").glob("copy-move-*.json"))
    for index, (proc, dest) in enumerate(runs):
        _, _ = proc.communicate(timeout=30)
        assert proc.returncode != 0
        assert not (dest / f"big{index}.bin").exists()
        assert (dest / f"small{index}.txt").read_text() == "small"


def test_acc_cli_207_fail_partial(tmp_path):
    """ACC-CLI-207: an unwritable destination exits non-zero, reason on stderr, no partial."""
    if os.geteuid() == 0:
        pytest.skip("root writes into a directory without write permission")
    source = tmp_path / "src"
    source.mkdir()
    (source / "file.txt").write_text("data")
    dest = tmp_path / "out"
    dest.mkdir()
    dest.chmod(0o500)
    try:
        result = _run("copy", source / "file.txt", dest)
    finally:
        dest.chmod(0o700)
    assert result.returncode != 0
    assert "permission denied" in result.stderr
    assert list(dest.iterdir()) == []


def test_acc_cli_207_missing_source(tmp_path):
    """ACC-CLI-207: a missing source exits non-zero with the reason on stderr."""
    dest = tmp_path / "out"
    dest.mkdir()
    result = _run("copy", tmp_path / "missing", dest)
    assert result.returncode != 0
    assert "not found" in result.stderr
    assert list(dest.iterdir()) == []


def test_acc_cli_207_missing_destination(tmp_path):
    """ACC-CLI-207: a missing destination exits non-zero with the reason on stderr."""
    source = tmp_path / "a.txt"
    source.write_text("data")
    result = _run("copy", source, tmp_path / "missing")
    assert result.returncode != 0
    assert "no such directory" in result.stderr


def test_acc_cli_208_sigint(tmp_path):
    """ACC-CLI-208: SIGINT removes the file in progress, keeps finished files, exits non-zero."""
    proc, dest, _ = _interruptible_copy(tmp_path)
    proc.send_signal(signal.SIGINT)
    proc.communicate(timeout=30)
    assert proc.returncode != 0
    assert not (dest / "big.bin").exists()
    assert (dest / "small.txt").read_text() == "small"


def test_acc_cli_209_progress(tmp_path):
    """ACC-CLI-209: progress lines during the copy and a final summary on stdout."""
    source = tmp_path / "src"
    source.mkdir()
    for index in range(5):
        (source / f"f{index}.bin").write_bytes(bytes([index]) * (4 * 1024))
    dest = tmp_path / "out"
    dest.mkdir()
    env = {
        "JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_CHUNK_BYTES": "1024",
        "JUPYTERLAB_ADVANCED_FILE_BROWSER_CLI_PROGRESS_SECONDS": "0",
    }
    result = _run("copy", source, dest, env=env)
    assert result.returncode == 0, result.stderr
    lines = result.stdout.splitlines()
    assert sum(line.startswith("progress ") for line in lines) >= 1
    assert sum(line.startswith("done ") for line in lines) >= 5
    assert any(line.startswith("summary:") for line in lines)


def test_acc_cli_210_agent_skill():
    """ACC-CLI-210: the skill names the commands with arguments and exit codes, and the
    pyproject shared-data ships it in the wheel."""
    assert SKILL.is_file()
    text = SKILL.read_text(encoding="utf-8")
    for command in (
        "jupyterlab-advanced-file-browser copy",
        "jupyterlab-advanced-file-browser move",
        "jupyterlab-advanced-file-browser stop",
    ):
        assert command in text
    assert "exit 0" in text.lower()
    assert "1 when a path failed" in text.lower()
    with open(ROOT / "pyproject.toml", "rb") as reader:
        pyproject = tomllib.load(reader)
    assert pyproject["project"]["scripts"] == {
        "jupyterlab-advanced-file-browser": "jupyterlab_advanced_file_browser_extension.cli:main"
    }
    shared = pyproject["tool"]["hatch"]["build"]["targets"]["wheel"]["shared-data"]
    assert shared[".agents/skills/jupyterlab-advanced-file-browser-extension"] == (
        "share/jupyter/agents/skills/jupyterlab-advanced-file-browser-extension"
    )


def test_acc_cli_211_help():
    """ACC-CLI-211: --help lists copy, move and stop with their arguments."""
    top = _run("--help")
    assert top.returncode == 0
    for command in ("copy", "move", "stop"):
        assert command in top.stdout
    for command in ("copy", "move"):
        help_text = _run(command, "--help")
        assert help_text.returncode == 0
        assert "PATH" in help_text.stdout
        assert "TO" in help_text.stdout
    assert _run("stop", "--help").returncode == 0
