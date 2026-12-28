#!/usr/bin/env python3
"""Helpers (Claude Code subagents) that wait at a permission prompt.

A helper's prompt runs the chat mod's PermissionRequest hook (mods/chat/ask-hook.sh) like the main
agent's, and the hook leaves the request in data/chat-asks/req/<terminal>.<time>.<hook pid>.json
with agent_id and agent_type in it. The terminal's own status stays "working" while a helper
waits, so nothing else shows it. The hook's file says only that a prompt was asked: the hook may
run on after the prompt was answered in the terminal, and it gives up after 30 minutes while the
prompt still waits. So each run (helm's engine, every 30 s on each machine):

- picks up new helper requests: the file is there, its hook still runs, and the session is not
  held. Each request is tied to one call in the helper's own log, and a call to one request only;
- counts one as open until that call has its result, the helper's turn moved on, or the Claude that
  ran the helper has ended; and shows it (and notes it) only while Claude's permission dialog is
  on the terminal's screen (hc read) and the main agent isn't blocked on its own prompt. Off the
  screen (allowed and running, queued behind another, unreadable) it is kept but not shown;
- once one has been open for WAIT seconds, leaves one note in the main session's inbox
  (agent-inbox), with the helper's name and the tool's name only, never the command or its output;
- prints the open ones as JSON for the window, with the same names only.

A finished request stays in the state, marked done, until its file is gone, so a hook that runs on
never brings it back. It answers nothing and changes no request. Its own state is
~/.local/state/herdr-helm/helper-asks.json (mode 600; ids, names and a hash of the tool's input).
Sessions listed in ~/.config/herdr-helm/held-sessions (one session id or prefix per line) are left
out: their requests are dropped as soon as their session id is known, and their logs are never
opened. When that file is missing or can't be read, the run stops.

Not seen: a prompt whose hook ended before the first run after it (30 s). A result row past the last
4 MB of the log closes the request.

  helper-asks.py [--dry]     --dry: say which notes it would send, send none, keep no state
"""
import fcntl
import hashlib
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
# A dialog on the screen, where an Enter would pick the first choice: Claude's permission prompt
# (also a foreground helper's), its question, or Codex's approval. The same pattern as agent-inbox.
DIALOG = re.compile(r"^\s*(Do you want to |Would you like to )|^\s*(❯|›)\s*1\.\s", re.M)
MISSES = 3


def now():
    return float(os.environ.get("HELPER_ASKS_NOW") or time.time())


def held():
    try:
        with open(HELD) as f:
            return [x.strip() for x in f if x.strip() and not x.startswith("#")]
    except OSError:
        sys.exit(f"helper-asks: {HELD} is missing or can't be read; no session log is read")


def is_held(session, prefixes):
    return any(session.startswith(p) for p in prefixes)


def cmdline(pid):
    try:
        with open(f"/proc/{int(pid)}/cmdline", "rb") as f:
            return f.read()
    except (OSError, ValueError):
        return b""


def hook_alive(pid):
    return b"ask-hook" in cmdline(pid)


def word(s, fallback):
    s = str(s or "")
    return s if WORD.match(s) else fallback


def digest(inp):
    return hashlib.sha256(json.dumps(inp, sort_keys=True, ensure_ascii=True).encode()).hexdigest()


def helper_log(req):
    t, a = str(req.get("transcript_path") or ""), str(req.get("agent_id") or "")
    if not t.endswith(".jsonl") or not ID.match(a):
        return ""
    return os.path.join(t[: -len(".jsonl")], "subagents", f"agent-{a}.jsonl")


def claude_pid(session):
    """The pid of the live Claude process that runs this session, from ~/.claude/sessions; 0 if none."""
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
        if isinstance(s, dict) and s.get("sessionId") == session and isinstance(s.get("pid"), int) and cmdline(s["pid"]):
            return s["pid"]
    return 0


def flat(s):
    """A command with no spaces, quotes or backslashes, and without the "< /dev/null" Claude puts in:
    the same text whether it is the hook's input or the shell's quoted argv."""
    s = s.replace("< /dev/null", "").replace("</dev/null", "")
    return re.sub(r"[\s'\"\\]+", "", s)


def command_of(req):
    if req.get("tool_name") != "Bash" or not isinstance(req.get("tool_input"), dict):
        return ""
    return flat(str(req["tool_input"].get("command") or ""))


def started(p):
    """When process p started, in seconds since the epoch; 0 if unknown."""
    try:
        with open(f"/proc/{p}/stat", "rb") as f:
            ticks = int(f.read().rsplit(b")", 1)[1].split()[19])
        with open("/proc/stat", "rb") as f:
            boot = next(int(x.split()[1]) for x in f if x.startswith(b"btime "))
        return boot + ticks / os.sysconf("SC_CLK_TCK")
    except (OSError, ValueError, IndexError, StopIteration):
        return 0


def runs(pid, cmd, since, used):
    """A shell that the session's Claude started after the prompt runs this very command: it was
    allowed and still runs. One process stands for one request (used)."""
    if not pid or len(cmd) < 3:
        return False
    want = cmd.encode("utf-8", "replace")
    for p in os.listdir("/proc"):
        if not p.isdigit() or p in used:
            continue
        try:
            with open(f"/proc/{p}/stat", "rb") as f:
                ppid = int(f.read().rsplit(b")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            continue
        if ppid != pid:
            continue
        line = cmdline(p).replace(b"\0", b" ").decode("utf-8", "replace")
        if want.decode() in flat(line) and started(p) >= since - 5:
            used.add(p)
            return True
    return False


def screen(terminal, cache):
    """The main terminal now: "blocked" (the main agent's own prompt; the person already sees
    "Needs you"), "dialog" (Claude's permission dialog is on the screen: a foreground helper's),
    "clear", or None when it can't be read. A background helper's prompt is not drawn on the
    main screen. agent-inbox types its notice and presses Enter, which would answer a dialog on
    the screen, so a note goes out only when it is "clear"."""
    if terminal in cache:
        return cache[terminal]
    got = None
    try:
        g = subprocess.run(["hc", "get", terminal, "--json"], capture_output=True, text=True, timeout=10)
        st = json.loads(g.stdout).get("status") if g.returncode == 0 else None
        if (st.get("state") if isinstance(st, dict) else st) == "blocked":
            got = "blocked"
        elif g.returncode == 0:
            r = subprocess.run(["hc", "read", terminal], capture_output=True, text=True, timeout=10)
            if r.returncode == 0:
                got = "dialog" if DIALOG.search(r.stdout) else "clear"
    except (OSError, ValueError, subprocess.SubprocessError, AttributeError):
        got = None
    cache[terminal] = got
    return got


def scan(log):
    """The tool calls in the last TAIL bytes of a helper's log: ({id: (name, input digest, row,
    message id)}, ids with a result, rows with a result, [(row, message id)] of the assistant)."""
    uses, results, result_rows, said = {}, set(), [], []
    try:
        with open(log, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - TAIL))
            rows = f.read().decode("utf-8", "replace").split("\n")
    except OSError:
        return uses, results, result_rows, said
    for i, row in enumerate(rows):
        try:
            d = json.loads(row)
            c = (d.get("message") or {}).get("content")
        except (ValueError, AttributeError):
            continue
        got = False
        mid = str((d.get("message") or {}).get("id") or "")
        for x in c if isinstance(c, list) else []:
            if not isinstance(x, dict):
                continue
            if x.get("type") == "tool_use" and x.get("id"):
                uses[str(x["id"])] = (str(x.get("name") or ""), digest(x.get("input")), i, mid)
            elif x.get("type") == "tool_result":
                results.add(str(x.get("tool_use_id") or ""))
                got = True
        if got:
            result_rows.append(i)
        if d.get("type") == "assistant":
            said.append((i, mid))
    return uses, results, result_rows, said


def pick(found, tool, want, taken):
    """The call a request is about, never one another request has: the earliest of that tool with
    the same input that has no result yet, else the latest with the same input (then it's done),
    else the only call of that tool without a result."""
    uses, results = found[0], found[1]
    free = sorted((uses[u][2], u) for u in uses if uses[u][0] == tool and u not in taken)
    same = [u for _, u in free if uses[u][1] == want]
    open_same = [u for u in same if u not in results]
    if open_same:
        return open_same[0]
    if same:
        return same[-1]
    waiting = [u for _, u in free if u not in results]
    return waiting[0] if len(waiting) == 1 else ""


def finished(found, use):
    """The call has its result, or the helper's turn went on after it (a result after it, then a
    new assistant message), or it is no longer in the tail."""
    uses, results, result_rows, said = found
    if use not in uses:
        return True
    if use in results:
        return True
    row, mid = uses[use][2], uses[use][3]
    first = next((r for r in result_rows if r > row), None)
    return first is not None and any(a > first and (not mid or m != mid) for a, m in said)


def new_requests(state, prefixes, taken):
    """Helper requests not seen before whose hook still runs: {id: entry}."""
    out = {}
    try:
        names = os.listdir(REQ)
    except OSError:
        return out
    for n in names:
        rid = n[:-5]
        if not n.endswith(".json") or rid in state:
            continue
        parts = rid.rsplit(".", 2)
        if len(parts) != 3 or not TERMINAL.match(parts[0]) or not parts[1].isdigit() or not parts[2].isdigit():
            continue
        if not hook_alive(parts[2]):
            continue
        try:
            with open(os.path.join(REQ, n)) as f:
                req = json.load(f)
            if not isinstance(req, dict) or not req.get("agent_id"):
                continue
            session = str(req.get("session_id") or "")
            if not ID.match(session) or is_held(session, prefixes):
                continue
            tool = str(req.get("tool_name") or "")
            want = digest(req.get("tool_input"))
            log = helper_log(req)
            use = pick(scan(log), tool, want, taken) if log else ""
            if use:
                taken.add(use)
            out[rid] = {
                "terminal": parts[0],
                "session": session,
                "since": int(parts[1]),
                "helper": word(req.get("agent_type") or req.get("agent_id"), "a helper"),
                "tool": word(tool, "a tool"),
                "tool_name": tool,
                "want": want,
                "log": log,
                "use": use,
                "pid": claude_pid(session),
                "command": command_of(req),
            }
        except (OSError, ValueError, TypeError, AttributeError, UnicodeError):
            continue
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
            if isinstance(s, dict) and s.get("sessionId") == session and s.get("name"):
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


def note_text(e, waited):
    return (f"Your helper {e['helper']} has waited {waited} minutes at a permission prompt for {e['tool']}. "
            f"A person must answer it in terminal {e['terminal']}: do not answer it yourself. "
            f"If the helper's work is no longer needed, you may stop the helper.")


def send(name, text):
    """(sent, why). A timeout counts as sent: the note may be in the inbox, and one note is the rule."""
    try:
        r = subprocess.run([INBOX, name, "--text", text, "--from", "herdr-helm"], capture_output=True, text=True, timeout=30)
    except subprocess.TimeoutExpired:
        return True, "timed out; counted as sent"
    except (OSError, subprocess.SubprocessError) as x:
        return False, str(x)
    return r.returncode == 0, f"agent-inbox exit {r.returncode}"


def save(state):
    fd, tmp = tempfile.mkstemp(dir=STATE_DIR, prefix=".helper-asks.")
    with os.fdopen(fd, "w") as f:
        json.dump(state, f)
    os.replace(tmp, STATE)


def status(e, t, taken, screens, used):
    """'done'; 'hidden' (its command runs, so it was allowed; or the main agent is blocked on its
    own prompt, which the person already sees; kept, and its note too); or 'open'."""
    if t - e.get("since", t) > KEEP:
        return "done"
    if e.get("pid"):
        if not cmdline(e["pid"]):
            return "done"  # the Claude that ran the helper ended; a resumed one has no such helper
    else:
        e["pid"] = claude_pid(e.get("session") or "")
    found = scan(e.get("log") or "")
    if not e.get("use"):
        e["use"] = pick(found, e.get("tool_name"), e.get("want"), taken)
        if e["use"]:
            taken.add(e["use"])
        else:
            e["misses"] = e.get("misses", 0) + 1
            if e["misses"] >= MISSES:
                return "done"  # no call in the log is this request's
    if e.get("use") and finished(found, e["use"]):
        return "done"
    if runs(e.get("pid") or 0, e.get("command") or "", e.get("since", 0), used):
        return "hidden"
    return "hidden" if screen(e["terminal"], screens) == "blocked" else "open"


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
            if not isinstance(state, dict):
                state = {}
        except (OSError, ValueError):
            state = {}
        taken = {e.get("use") for e in state.values() if isinstance(e, dict) and e.get("use")}
        state.update(new_requests(state, prefixes, taken))
        out, errors, sent, screens, used = [], [], [], {}, set()
        for rid, e in list(state.items()):
            try:
                if not isinstance(e, dict) or is_held(str(e.get("session") or ""), prefixes):
                    del state[rid]
                    continue
                if e.get("done"):
                    # Kept until its request file is gone, so a hook that runs on doesn't bring it back.
                    if not os.path.exists(os.path.join(REQ, rid + ".json")):
                        del state[rid]
                    continue
                st = status(e, t, taken, screens, used)
                if st == "done":
                    e["done"] = True
                    continue
                if st == "hidden":
                    continue
                waited = int(t - e["since"])
                if waited >= WAIT and not e.get("noted") and e.get("tries", 0) < 3 and screen(e["terminal"], screens) == "clear":
                    if dry:
                        sent.append({"id": rid, "terminal": e["terminal"], "helper": e["helper"], "tool": e["tool"]})
                    else:
                        name = session_name(e["session"], e["terminal"])
                        if not name:
                            errors.append(f"{e['terminal']}: note not sent yet: no session name leads to this terminal")
                        else:
                            e["tries"] = e.get("tries", 0) + 1
                            # Saved as sent before sending: a run that is killed mid-send never sends twice.
                            e["noted"] = t
                            save(state)
                            ok, why = send(name, note_text(e, waited // 60))
                            if not ok:
                                e["noted"] = 0
                                errors.append(f"{e['terminal']}: note not sent ({e['tries']} of 3): {why}")
                out.append(public(rid, e, t))
            except (OSError, ValueError, TypeError, KeyError, AttributeError) as x:
                errors.append(f"{rid}: {type(x).__name__}")
        if not dry:
            save(state)
        print(json.dumps({"open": out, "errors": errors, **({"would_send": sent} if dry else {})}))


if __name__ == "__main__":
    run("--dry" in sys.argv[1:])
