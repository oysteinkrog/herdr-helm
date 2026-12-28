#!/usr/bin/env python3
"""Helpers (Claude Code subagents) that wait at a permission prompt.

A helper's prompt runs the chat mod's PermissionRequest hook (mods/chat/ask-hook.sh) like the main
agent's, and the hook leaves the request in data/chat-asks/req/<terminal>.<time>.<hook pid>.json
with agent_id and agent_type in it. The terminal's own status stays "working" while a helper
waits, so nothing else shows it.

Each run (helm's engine, every 30 s on each machine):
- finds the open helper requests: the file is there and its hook still runs;
- after the hook's 30 minutes it is gone, but the prompt still waits in the terminal. Then the
  request counts as open while the helper's log has not changed since (a helper that waits writes
  nothing). Only its size and time are read, never its text;
- once a request has been open for WAIT seconds, leaves one note in the main session's inbox
  (agent-inbox), with the helper's name and the tool's name only, never the command or its output;
- prints the open ones as JSON for the window.

It answers nothing and changes no request. Its own state is ~/.local/state/herdr-helm/helper-asks.json.
Sessions listed in ~/.config/herdr-helm/held-sessions (one session id or prefix per line) are
left out: their requests are dropped as soon as their session id is known, and their logs and
names are never looked at.

  helper-asks.py [--dry]     --dry: say which notes it would send, send none, keep no state
"""
import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
import time

HOME = os.path.expanduser("~")
APP = os.environ.get("HERDR_APP_HOME") or os.path.join(HOME, ".config", "herdr-app")
REQ = os.path.join(APP, "data", "chat-asks", "req")
STATE_DIR = os.environ.get("HELPER_ASKS_STATE") or os.path.join(
    os.environ.get("XDG_STATE_HOME") or os.path.join(HOME, ".local", "state"), "herdr-helm")
STATE = os.path.join(STATE_DIR, "helper-asks.json")
HELD = os.environ.get("HELPER_ASKS_HELD") or os.path.join(HOME, ".config", "herdr-helm", "held-sessions")
SESSIONS = os.path.join(HOME, ".claude", "sessions")
WAIT = int(os.environ.get("HELPER_ASKS_WAIT") or 300)
# The hook gives up after 30 minutes (its timeout in settings.json): one that ran this long ended
# by that, not by an answer.
HOOK_TIMEOUT = 1800 - 30
INBOX = os.environ.get("HELPER_ASKS_INBOX") or "agent-inbox"
WORD = re.compile(r"^[\w.:-]{1,80}$")
ID = re.compile(r"^[\w-]{1,120}$")
TERMINAL = re.compile(r"^t[\w]{1,20}$")


def now():
    return float(os.environ.get("HELPER_ASKS_NOW") or time.time())


def held():
    try:
        with open(HELD) as f:
            return [x.strip() for x in f if x.strip() and not x.startswith("#")]
    except OSError:
        return []


def is_held(session, prefixes):
    return any(session.startswith(p) for p in prefixes)


def hook_alive(pid):
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            return b"ask-hook" in f.read()
    except OSError:
        return False


def word(s, fallback):
    s = str(s or "")
    return s if WORD.match(s) else fallback


def helper_log(req):
    t, a = str(req.get("transcript_path") or ""), str(req.get("agent_id") or "")
    if not t.endswith(".jsonl") or not ID.match(a):
        return ""
    return os.path.join(t[: -len(".jsonl")], "subagents", f"agent-{a}.jsonl")


def stamp(path):
    try:
        st = os.stat(path)
        return [st.st_size, st.st_mtime_ns]
    except OSError:
        return None


def requests(prefixes):
    """The helper requests whose hook still runs: {id: entry}."""
    out = {}
    try:
        names = os.listdir(REQ)
    except OSError:
        return out
    for n in names:
        if not n.endswith(".json"):
            continue
        rid = n[:-5]
        parts = rid.rsplit(".", 2)
        if len(parts) != 3 or not TERMINAL.match(parts[0]) or not parts[1].isdigit() or not parts[2].isdigit():
            continue
        if not hook_alive(parts[2]):
            continue
        try:
            with open(os.path.join(REQ, n)) as f:
                req = json.load(f)
        except (OSError, ValueError):
            continue
        if not isinstance(req, dict) or not req.get("agent_id"):
            continue
        session = str(req.get("session_id") or "")
        if not ID.match(session) or is_held(session, prefixes):
            continue
        out[rid] = {
            "terminal": parts[0],
            "session": session,
            "since": int(parts[1]),
            "helper": word(req.get("agent_type") or req.get("agent_id"), "a helper"),
            "agent_id": str(req.get("agent_id")),
            "tool": word(req.get("tool_name"), "a tool"),
            "log": helper_log(req),
        }
    return out


def session_name(session, terminal):
    """The main session's title, as agent-inbox finds it, and only when it leads to this terminal."""
    names = []
    try:
        for n in os.listdir(SESSIONS):
            if not n.endswith(".json"):
                continue
            try:
                with open(os.path.join(SESSIONS, n)) as f:
                    s = json.load(f)
            except (OSError, ValueError):
                continue
            if s.get("sessionId") == session and s.get("name"):
                names.append(str(s["name"]))
    except OSError:
        pass
    try:
        r = subprocess.run(["hc", "get", terminal, "--json"], capture_output=True, text=True, timeout=10)
        where = json.loads(r.stdout).get("where") or "" if r.returncode == 0 else ""
        if " / " in where:
            names.append(where.split(" / ")[0])
    except (OSError, ValueError, subprocess.SubprocessError, AttributeError):
        pass
    for name in names:
        try:
            r = subprocess.run(["agent-terminal", name], capture_output=True, text=True, timeout=15)
        except (OSError, subprocess.SubprocessError):
            continue
        if r.returncode == 0 and r.stdout.strip() == terminal:
            return name
    return ""


def note(e, waited):
    name = session_name(e["session"], e["terminal"])
    if not name:
        return False, "no session name leads to this terminal"
    text = (f"Your helper {e['helper']} has waited {waited} minutes at a permission prompt for {e['tool']}. "
            f"Answer it in terminal {e['terminal']}, or tell the helper to stop.")
    try:
        r = subprocess.run([INBOX, name, "--text", text, "--from", "herdr-helm"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as x:
        return False, str(x)
    last = (r.stdout or r.stderr).strip().splitlines()
    return r.returncode == 0, last[-1] if last else f"exit {r.returncode}"


def run(dry):
    prefixes = held()
    t = now()
    os.makedirs(STATE_DIR, exist_ok=True)
    lock = open(STATE + ".lock", "a")
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        try:
            with open(STATE) as f:
                state = json.load(f)
        except (OSError, ValueError):
            state = {}
        live = requests(prefixes)
        out, errors, sent = [], [], []
        for rid, e in live.items():
            old = state.get(rid, {})
            e = {**old, **e, "alive_at": t, "stamp": stamp(e["log"])}
            state[rid] = e
        for rid, e in list(state.items()):
            if is_held(str(e.get("session") or ""), prefixes):
                del state[rid]
                continue
            if rid not in live:
                # The hook is gone: answered, or it gave up after its 30 minutes. Only then does the
                # prompt still wait, while the helper's log stays as it was.
                ran = (e.get("alive_at") or 0) - e.get("since", 0)
                if ran < HOOK_TIMEOUT or not e.get("stamp") or stamp(e.get("log") or "") != e.get("stamp"):
                    del state[rid]
                    continue
            waited = int(t - e.get("since", t))
            if waited >= WAIT and not e.get("noted") and e.get("tries", 0) < 3:
                if dry:
                    sent.append({"id": rid, "terminal": e["terminal"], "helper": e["helper"], "tool": e["tool"]})
                else:
                    ok, why = note(e, waited // 60)
                    e["tries"] = e.get("tries", 0) + 1
                    if ok:
                        e["noted"] = t
                    else:
                        errors.append(f"{e['terminal']}: note not sent: {why}")
            out.append({"id": rid, "terminal": e["terminal"], "helper": e["helper"], "tool": e["tool"],
                        "since": e["since"], "waited": waited, "noted": bool(e.get("noted"))})
        if not dry:
            fd, tmp = tempfile.mkstemp(dir=STATE_DIR, prefix=".helper-asks.")
            with os.fdopen(fd, "w") as f:
                json.dump(state, f)
            os.replace(tmp, STATE)
        print(json.dumps({"open": out, "errors": errors, **({"would_send": sent} if dry else {})}))
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


if __name__ == "__main__":
    run("--dry" in sys.argv[1:])
