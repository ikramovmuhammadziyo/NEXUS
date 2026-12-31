"""Run the real NEXUS binary in a disposable POSIX PTY. No provider calls by default."""
import argparse
import fcntl
import json
import os
import pathlib
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("--binary", default=str(ROOT / "packages/cli/src/main.ts"))
parser.add_argument("--installed", action="store_true", help="Use real CLI version and account status probes only")
parser.add_argument("--record", type=pathlib.Path, help="Keep synthetic ANSI frames for diagnostics")
parser.add_argument("--swarm", action="store_true", help="Run a four-worker plan, an ACP decision, tests and a real Git merge using isolated fixtures")
parser.add_argument("--size", choices=["80x24", "120x36", "160x48"], help="Run one terminal size")
opts = parser.parse_args()
if (opts.record or opts.swarm) and opts.installed:
    parser.error("recordings and swarm tests are limited to simulated accounts")
binary = os.path.abspath(opts.binary)


def launch(base, cols, rows):
    repo = base / ("saas-app" if opts.swarm else "sample-app")
    repo.mkdir()
    env = dict(os.environ)
    env.update(NEXUS_DATA=str(base / "data"), NEXUS_CONFIG=str(base / "config.json"),
               TERM="xterm-256color", COLORTERM="truecolor")
    env.pop("NO_COLOR", None)
    if opts.installed:
        (base / "config.json").write_text("{}")
    else:
        # No external program gets the developer's authentication or an actual home directory.
        tools = base / "bin"
        tools.mkdir()
        env = {k: env[k] for k in ("NEXUS_DATA", "NEXUS_CONFIG", "TERM", "COLORTERM")}
        env.update(HOME=str(base), USER="example", LANG="en_US.UTF-8", PATH=f"{tools}:/usr/bin:/bin")
        os.symlink(shutil.which("node"), tools / "node")
        os.symlink(binary, tools / "nexus")
        if opts.swarm:
            (base / "isolated-smoke-test").touch()
            shutil.copyfile(ROOT / "test/terminal-agent.mjs", base / "agent.mjs")
            shutil.copyfile(ROOT / "test/claude.models.json", base / "models.json")
            agents = ["claude", "codex", "agy", "opencode"]
            (base / "config.json").write_text(json.dumps({
                "tui": {"fullscreen": False, "mouseClickExpand": True},
                "enabledAgents": agents,
                "planner": {"cli": "claude", "model": "claude-sonnet-5-6", "effort": "high"},
                "roles": {
                    "backend": {"cli": "codex", "model": "gpt-5.3-codex", "effort": "high", "paths": ["src/api/**"]},
                    "frontend": {"cli": "agy", "model": "gemini-3-pro", "paths": ["src/ui/**"]},
                    "database": {"cli": "claude", "model": "claude-sonnet-5-6", "paths": ["src/types/**"]},
                    "tester": {"cli": "opencode", "transport": "acp", "paths": ["tests/**"]},
                    "docs": {"cli": "opencode", "paths": ["docs/**"]},
                    "reviewer": {"cli": "claude", "readOnly": True},
                },
                "cliLimits": {"claude": 2, "codex": 3, "opencode": 2, "agy": 1},
                "budgets": {"codex": {"tokens": 10000}, "agy": {"tokens": 6000}, "opencode": {"tokens": 25000}},
                "testCommand": "node --test tests/auth/routes.test.mjs",
                "taskTimeoutMs": 60000,
            }))
            for name in agents:
                tool = tools / name
                tool.write_text(f'#!/bin/sh\nexec node "$HOME/agent.mjs" {name} "$@"\n')
                tool.chmod(0o755)
        for name in (() if opts.swarm else ("claude", "codex", "opencode", "qwen")):
            tool = tools / name
            tool.write_text("""#!/bin/sh
case "$*" in
--version) echo "2.1.0" ;;
"auth status"|"login status") test -f "$0.session" ;;
"auth login --claudeai") touch "$0.session" ;;
"auth logout") unlink "$0.session" ;;
"auth list") echo "Example  API key    stored" ;;
*) exit 1 ;;
esac
""")
            tool.chmod(0o755)
    git = lambda *args: subprocess.run(["git", *args], cwd=repo, env=env, check=True, capture_output=True)
    git("init", "-qb", "main")
    git("config", "user.email", "smoke@example.org")
    git("config", "user.name", "Test user")
    (repo / "README.md").write_text("# Terminal test\n")
    git("add", "README.md")
    git("commit", "-qm", "Initial commit")
    if opts.swarm:
        git("remote", "add", "origin", "git@github.com:example/saas-app.git")

    master, slave = pty.openpty()
    size = lambda w, h: fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", h, w, 0, 0))
    size(cols, rows)
    before = termios.tcgetattr(slave)
    child = subprocess.Popen([binary, "--local"], env=env, cwd=repo, stdin=slave, stdout=slave, stderr=slave,
                             start_new_session=True)
    stream = bytearray()
    last = 0

    def pump(seconds):
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            if select.select([master], [], [], min(0.04, max(0, until-time.monotonic())))[0]:
                stream.extend(os.read(master, 65536))

    def expect(text, limit=12):
        until = time.monotonic() + limit
        while time.monotonic() < until:
            pump(0.07)
            plain = re.sub(rb"\033\[[0-9;?]*[A-Za-z]", b"", stream[last:]).decode("utf8", "replace")
            if text in plain:
                return
            if child.poll() is not None:
                break
        details = "" if opts.installed else " Output tail " + repr(plain[-400:])
        raise AssertionError(f"{cols}x{rows} missing {text!r} (exit {child.poll()}).{details}")

    def key(value, wait=0.09):
        nonlocal last
        last = len(stream)
        os.write(master, value.encode())
        # readline needs to distinguish a standalone Esc from the prefix of a key sequence.
        pump(max(.2, wait) if value == "\x1b" else wait)

    def record(name):
        if opts.record:
            opts.record.mkdir(exist_ok=True, parents=True)
            (opts.record / f"{name}-{cols}x{rows}.ansi").write_bytes(stream)

    def swarm():
        nonlocal child, last
        expect("Connected Agents")
        expect("Codex CLI")
        pump(.25)
        record("welcome")
        (base / "chat-mode").touch()
        original = (repo / "README.md").read_text()
        (repo / "README.md").write_text("unfinished edit\n")
        key("Hello agent\r")
        expect("First response")
        expect("Ran 3 commands")
        assert b"expanded-only-" not in stream
        key("\t\r")
        expect("preview 0")
        assert b"expanded-only-" not in stream
        key("\t\r")
        expect("expanded-only-0")
        assert b"expanded-only-1" not in stream and b"expanded-only-2" not in stream
        record("expanded")
        key("\x0f")
        expect("ctrl+o to expand")
        key("\x0f")
        expect("expanded-only-2")
        key("\x0f")
        key("\x03\x03")
        child.wait(timeout=8)
        pump(.1)
        last = len(stream)
        child = subprocess.Popen([binary, "--local"], env=env, cwd=repo, stdin=slave, stdout=slave, stderr=slave,
                                 start_new_session=True)
        expect("Connected Agents")
        key("/resume\r")
        expect("Hello agent")
        key("\r")
        expect("First response")
        key("Follow up\r")
        expect("Followup complete")
        key("\x1b[<64;9;8M" * 20)
        expect("Transcript start")
        # The user's previous prompt may be visible in the transcript.
        # At the bottom, Up must still recall it on the first keypress.
        key("\x1b[<65;9;8M" * 20)
        expect("Followup complete")
        key("\x1b[A")
        expect("Follow up")
        key("\x15")
        assert (repo / "new.txt").read_text() == "edited in chat\n"
        assert (repo / "README.md").read_text() == "unfinished edit\n"
        assert b"/goal Hello" not in stream
        record("chat")
        # Shift+Tab works with tool rows on screen; plan mode is read-only until "proceed".
        key("\x1b[Z")
        expect("plan mode (shift+tab)")
        key("Plan the login\r")
        expect("Plan ready")
        record("proceed")
        key("\r")
        expect("Route added")
        assert b"NEXUS_PLAN_READY" not in stream
        key("\x1b[Z")
        expect("plan mode (shift+tab)")
        key("\x1b[Z")
        expect("auto mode (shift+tab)")
        key("\x1b[Z")
        expect("accept edits on (shift+tab)")
        (repo / "new.txt").unlink()
        (repo / "README.md").write_text(original)
        (base / "chat-mode").unlink()
        key("/clear\r")
        key("/")
        expect("Slash Commands")
        record("shell")
        key("\x1b")
        for command, marker, name in [
            ("agents", "WORKER SLOTS", "agents"), ("settings", "Roles & Agents", "settings"),
            ("settings roles", "Add Custom Role", "roles"),
            ("settings limits", "CONCURRENCY LIMITS", "limits"), ("model", "Models your agents offer", "models"),
        ]:
            key("/" + command + "\r")
            expect(marker)
            pump(.4)
            record(name)
            key("\x1b")
        key("\x1b[Z")
        expect("plan mode (shift+tab)")
        key("/goal Build full-stack user auth with API endpoints, login UI, and integration tests\r")
        expect("Yes, run 4")
        assert not (base / "codex.ready").exists(), "workers started during planning"
        key("3")
        key("Include the logout route\r")
        # A spinner update can repaint the old plan while the replacement is still starting.
        deadline = time.monotonic() + 12
        while not (base / "revised").exists() and time.monotonic() < deadline:
            pump(.04)
        expect("Yes, run 4")
        assert (base / "revised").exists(), "feedback was lost"
        assert not (repo / "src").exists()
        record("plan")
        key("\r")
        expect("Active Swarm")
        for _ in range(250):
            if (base / "agy.ready").exists() and (base / "codex.ready").exists():
                break
            pump(.04)
        assert (base / "codex.ready").exists() and (base / "agy.ready").exists(), "parallel workers did not start"
        pump(.45)
        key("\x1b[B")
        record("status")
        key("s")
        expect("Applies to future runs")
        record("routing")
        key("\x1b")
        expect("S Routing")
        key("/logs t2-backend\r")
        expect("STDOUT LOG STREAM")
        pump(.5)
        record("logs")
        key("\x1b")
        expect("S Routing")
        (base / "continue").touch()
        expect("PERMISSION REQUIRED")
        pump(.65)  # Permission and merge prompts ignore type-ahead for the first half second.
        record("permission")
        key("y")
        expect("ALL AGENTS COMPLETE")
        assert not (repo / "src").exists(), "changes reached main before approval"
        pump(.65)
        record("merge")
        key("\r")
        expect("MERGED INTO main")
        assert (repo / "tests/auth/routes.test.mjs").is_file()
        assert git("rev-list", "--parents", "-n", "1", "HEAD").stdout.count(b" ") == 2
        key("/usage\r")
        expect("Last 5 hours")
        record("usage")
        key("/memory\r")
        expect("SHARED MEMORY")
        record("memory")
        key("/export\r")
        expect("Report saved")
        key("\x1b")
        report = next((base / "data/exports").glob("*.md")).read_text()
        for marker in ["claude", "codex", "agy", "opencode", "ALLOW_ONCE", "4/4", "The API accepts email"]:
            assert marker in report, "missing in exported report: " + marker
        if opts.record:
            for path in (base / "data/exports").glob("*"):
                (opts.record / ("report" + path.suffix)).write_text(path.read_text().replace(str(base), "~"))
        print("PASS feedback, parallel worktrees, live memory, permission, 4 tests, merge, report.", flush=True)

    try:
        expect("Do you trust this folder?")
        pump(.35)
        record("trust")
        key("y")
        if opts.swarm:
            swarm()
            key("\x1b")
        elif not opts.installed:
            expect("Scan complete")
            record("onboarding")
            key("/login\r")
            expect("Not signed in:")
            record("login")
            key("\r")
            expect("Claude subscription")
            record("methods")
            key("\r")
            expect("claude: signed in")
            key("\x1b")
            expect("Scan complete")
            key("\r")
            expect("Add Custom Role")
            key("\x13")
            assert "claude" in json.loads((base / "config.json").read_text())["enabledAgents"]
        if not opts.swarm:
            expect("Message your agent")
            key("/login\r")
            expect("Enter sign in or add", 40)
            key("\x1b")
        key("/doctor\r")
        expect("worktrees supported", 30)
        os.write(master, b"\x1b[6~" * 3)
        expect("llama-server")
        key("/permissions\r")
        expect("What each role may do")
        record("permissions")
        key("/resume\r")
        expect("Past runs" if opts.swarm else "No runs here yet")
        key("/memory add parallel handoff\r")
        expect("parallel handoff")
        key("/help\r")
        os.write(master, b"\x1b[6~" * 7)
        expect("Shift+Tab switches")
        size(96, 28)
        os.kill(child.pid, signal.SIGWINCH)
        pump(.2)
        key("\x03")
        key("\x03")
        child.wait(timeout=8)
        pump(.08)
        assert child.returncode == 0
        assert before == termios.tcgetattr(slave), "terminal mode changed"
        # The swarm run is inline with clickable tools; a default run takes the whole screen.
        screens = stream.count(b"\x1b[?1049h")
        assert screens == stream.count(b"\x1b[?1049l") and bool(screens) != opts.swarm
        for mode in [1000, 1002, 1006]:
            opened = stream.count(f"\x1b[?{mode}h".encode())
            assert opened == stream.count(f"\x1b[?{mode}l".encode())
            assert bool(opened) == (mode != 1002 or not opts.swarm)
        assert stream.count(b"\x1b[?2026h") > 0
        assert stream.count(b"\x1b[?2026l") == stream.count(b"\x1b[?2026h") + stream.count(b"\x1b[?2004l")
        assert stream.rstrip(b"\r\n").removesuffix(b"\x1b[?1049l").endswith(b"\x1b[?25h"), "terminal not restored"
        assert not git("status", "--porcelain").stdout, "modified repository"
        print(f"PASS {cols}x{rows} → 96x28. Restored terminal, clean repository.", flush=True)
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=10)
        os.close(master)
        os.close(slave)


for dims in [(80, 24), (120, 36), (160, 48)]:
    if opts.size and opts.size != "%dx%d" % dims:
        continue
    with tempfile.TemporaryDirectory(prefix="nexus-tty-") as directory:
        launch(pathlib.Path(directory).resolve(), *dims)
