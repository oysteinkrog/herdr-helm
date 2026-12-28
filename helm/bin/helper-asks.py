#!/usr/bin/env python3
"""Helpers (Claude Code subagents) that wait at a permission prompt.

A helper's prompt runs the chat mod's PermissionRequest hook (mods/chat/ask-hook.sh) like the main
agent's, and the hook leaves the request in data/chat-asks/req/<terminal>.<time>.<hook pid>.json
with agent_id and agent_type in it. The terminal's own status stays "working" while a helper
waits, so nothing else shows it. The hook's file says only that a prompt was asked: the hook may
run on after the prompt was answered in the terminal, and it gives up after 30 minutes while the
prompt still waits. So each run (helm's engine, every 30 s on each machine):

- picks up new helper requests: the file is there, its hook still runs, and the session is not held;
- counts one as open until the helper's own log has a result for that call, or a process of the
  session runs the command (allowed, and still running), or the session's Claude has ended;
- once one has been open for WAIT seconds, leaves one note in the main session's inbox
  (agent-inbox), with the helper's name and the tool's name only, never the command or its output;
- prints the open ones as JSON for the window, with the same names only.

It answers nothing and changes no request. Its own state is ~/.local/state/herdr-helm/helper-asks.json
(mode 600; it keeps a piece of the command to find its process). Sessions listed in
~/.config/herdr-helm/held-sessions (one session id or prefix per line) are left out: their requests
are dropped as soon as their session id is known, and their logs are never opened. When that file
exists but can't be read, the run stops.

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
KEEP = 86400
TAIL = 4 << 20
INBOX = os.environ.get("HELPER_ASKS_INBOX") or "agent-inbox"
WORD = re.compile(r"^[\w.:-]{1,80}$")
ID = re.compile(r"^[\w-]{1,120}$")
TERMINAL = re.compile(r"^t\w{1,20}$")
PLAIN = re.compile(r"[^'\"\\$`\n]{8,}")


def now():
    return float(os.environ.get("HELPER_ASKS_NOW") or time.time())


def held():
    try:
        with open(HELD) as f:
            return [x.strip() for x in f if x.strip() and not x.startswith("#")]
    except FileNotFoundError:
        return []


def is_held(session, prefixes):
    return any(session.startswith(p) for p in prefixes)


def cmdline(pid):
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            return f.read()
    except OSError:
        return b""


def hook_alive(pid):
    return b"ask-hook" in cmdline(pid)


def word(s, fallback):
    s = str(s or "")
    return s if WORD.match(s) else fallback


def helper_log(req):
    t, a = str(req.get("transcript_path") or ""), str(req.get("agent_id") or "")
    if not t.endswith(".jsonl") or not ID.match(a):
        return ""
    return os.path.join(t[: -len(".jsonl")], "subagents", f"agent-{a}.jsonl")


def claude_pid(session):
    """The pid of the Claude process that runs this session, from ~/.claude/sessions."""
    try:
        names = os.listdir(SESSIONS)
    except OSError:
        return 0
    for n in names:
        if not n.endswith(".json"):
            continue
        try:
            with open(os.path.join(SESSIONS, n)) as f:
                s = json.load(f)
        except (OSError, ValueError):
            continue
        if s.get("sessionId") == session and isinstance(s.get("pid"), int):
            return s["pid"]
    return 0


def chunk(req):
    """A piece of a Bash command without quotes, to find it among the session's processes."""
    if req.get("tool_name") != "Bash":
        return ""
    cmd = str((req.get("tool_input") or {}).get("command") or "")
    parts = sorted(PLAIN.findall(cmd), key=len, reverse=True)
    return parts[0].strip()[:200] if parts else ""


def runs(pid, piece):
    """A child of the session's Claude runs a command with this piece in it: allowed and running."""
    if not pid or not piece:
        return False
    want = piece.encode()
    for p in os.listdir("/proc"):
        if not p.isdigit():
            continue
        try:
            with open(f"/proc/{p}/stat", "rb") as f:
                ppid = int(f.read().rsplit(b")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            continue
        if ppid == pid and want in cmdline(p):
            return True
    return False


def find_use(log, tool, inp):
    """The helper's call this request is about (the latest of that tool, with the same input when
    there is one) and whether its result is there yet: (use id, has result)."""
    try:
        with open(log, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - TAIL))
            rows = f.read().decode("utf-8", "replace").split("\n")
    except OSError:
        return "", False
    use, last, results = "", "", set()
    for row in rows:
        try:
            c = (json.loads(row).get("message") or {}).get("content")
        except (ValueError, AttributeError):
            continue
        for x in c if isinstance(c, list) else []:
            if not isinstance(x, dict):
                continue
            if x.get("type") == "tool_use" and x.get("name") == tool:
                last = str(x.get("id") or "")
                if x.get("input") == inp:
                    use = last
            elif x.get("type") == "tool_result":
                results.add(str(x.get("tool_use_id") or ""))
    use = use or last
    return use, bool(use) and use in results


def has_result(log, use):
    if not use:
        return False
    try:
        with open(log, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - TAIL))
            return f'"tool_use_id":"{use}"'.encode() in f.read().replace(b'": "', b'":"')
    except OSError:
        return False


def new_requests(state, prefixes):
    """Helper requests not seen before whose hook still runs: {id: entry}."""
    out = {}
    try:
        names = os.listdir(REQ)
    except OSError:
        return out
    for n in names:
        if not n.endswith(".json") or n[:-5] in state:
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
        log = helper_log(req)
        use, done = find_use(log, req.get("tool_name"), req.get("tool_input"))
        if done:
            continue
        out[rid] = {
            "terminal": parts[0],
            "session": session,
            "since": int(parts[1]),
            "helper": word(req.get("agent_type") or req.get("agent_id"), "a helper"),
            "tool": word(req.get("tool_name"), "a tool"),
            "log": log,
            "use": use,
            "pid": claude_pid(session),
            "chunk": chunk(req),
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
        where = (json.loads(r.stdout).get("where") or "") if r.returncode == 0 else ""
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
    """(sent, why). A timeout counts as sent: the note may be in the inbox, and one note is the rule."""
    name = session_name(e["session"], e["terminal"])
    if not name:
        return False, "no session name leads to this terminal"
    text = (f"Your helper {e['helper']} has waited {waited} minutes at a permission prompt for {e['tool']}. "
            f"A person must answer it in terminal {e['terminal']}: do not answer it yourself. "
            f"If the helper's work is no longer needed, you may stop the helper.")
    try:
        r = subprocess.run([INBOX, name, "--text", text, "--from", "herdr-helm"], capture_output=True, text=True, timeout=30)
    except subprocess.TimeoutExpired:
        return True, "timed out; counted as sent"
    except (OSError, subprocess.SubprocessError) as x:
        return False, str(x)
    last = (r.stdout or r.stderr).strip().splitlines()
    return r.returncode == 0, last[-1] if last else f"exit {r.returncode}"


def save(state):
    fd, tmp = tempfile.mkstemp(dir=STATE_DIR, prefix=".helper-asks.")
    with os.fdopen(fd, "w") as f:
        json.dump(state, f)
    os.replace(tmp, STATE)


def still_open(e, t):
    if t - e.get("since", t) > KEEP:
        return False
    if e.get("pid") and not cmdline(e["pid"]):
        return False  # the session's Claude ended
    if has_result(e.get("log") or "", e.get("use") or ""):
        return False
    if not e.get("use"):
        # The call wasn't in the log when first seen; look again.
        use, done = find_use(e.get("log") or "", e.get("tool"), None)
        if done:
            return False
    return not runs(e.get("pid") or 0, e.get("chunk") or "")


def public(rid, e, t):
    return {"id": rid, "terminal": e["terminal"], "helper": e["helper"], "tool": e["tool"],
            "since": e["since"], "waited": int(t - e["since"]), "noted": bool(e.get("noted"))}


def run(dry):
    if not os.path.isdir("/proc"):
        sys.exit("helper-asks: needs /proc (Linux)")
    prefixes = held()
    t = now()
    os.makedirs(STATE_DIR, mode=0o700, exist_ok=True)
    with open(STATE + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            with open(STATE) as f:
                state = json.load(f)
        except (OSError, ValueError):
            state = {}
        state.update(new_requests(state, prefixes))
        out, errors, sent = [], [], []
        for rid, e in list(state.items()):
            if is_held(str(e.get("session") or ""), prefixes) or not still_open(e, t):
                del state[rid]
                continue
            waited = int(t - e["since"])
            if waited >= WAIT and not e.get("noted") and e.get("tries", 0) < 3:
                if dry:
                    sent.append({"id": rid, "terminal": e["terminal"], "helper": e["helper"], "tool": e["tool"]})
                else:
                    # Saved as sent before sending: a run that is killed mid-send never sends twice.
                    e["tries"] = e.get("tries", 0) + 1
                    e["noted"] = t
                    save(state)
                    ok, why = note(e, waited // 60)
                    if not ok:
                        e["noted"] = 0
                        errors.append(f"{e['terminal']}: note not sent ({e['tries']} of 3): {why}")
            out.append(public(rid, e, t))
        if not dry:
            save(state)
        print(json.dumps({"open": out, "errors": errors, **({"would_send": sent} if dry else {})}))


if __name__ == "__main__":
    run("--dry" in sys.argv[1:])
