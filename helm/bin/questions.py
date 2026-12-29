#!/usr/bin/env python3
"""My questions scanner for helm's "My questions" panel.

For each herdr-core terminal given, find its Claude Code session and transcript (the same
lookup as artifacts.py), and list the messages the person typed there, each with the agent's
answer: the last text of the turn that message started, plus later updates (turns started by a
task notice or another session, before the person's next message).

    python3 questions.py --terminals t1,t2          # the list: short text only
    python3 questions.py --detail <transcript> <id> # one message: full question and answers

Transcripts are read incrementally: the parsed state and the byte offset are cached under
~/.cache/herdr-helm/questions, so a refresh reads only the lines added since. The cache holds
short heads of the text and byte offsets; --detail reads the full text from the transcript.
Nothing is written anywhere else. Standard library only.
"""

from __future__ import annotations

import hashlib
import re
import tempfile
import importlib.util
import json
import os
import sys
from datetime import datetime

PARSER_VERSION = 7
HEAD = 1200          # characters of a question kept in the list
ANSWER_HEAD = 400    # characters of an answer kept in the list
KEEP = 300           # newest messages per session in the list
DETAIL_MAX = 60000   # characters of one text in --detail
CACHE_DIR = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "herdr-helm", "questions")

# Text that reaches the transcript as if typed, but was typed by a program: inbox pings from other
# agents, the session reaper, harness notices.
INJECTED_PREFIXES = (
    "<hc from=\"t", "<hc from=\"home/", "<hc from=\"office/", "<task-notification", "<system-reminder",
    "<cross-session-message", "<command-name>", "<command-message>", "<local-command", "<bash-input>",
    "<bash-stdout>", "session-reaper check", "Caveat: The messages below",
    # agent-inbox's notice, typed into the terminal by hc-type for another agent's message.
    "New inbox item for ", "New urgent inbox item",
    # agent-run's first prompt for a scheduled agent.
    "Scheduled run of ",
    # helm's helper-asks note ("<hc>t1pn is blocked ..."), and a SendMessage from another session.
    "<hc>", "Another Claude session sent a message",
    # claude-persist and space-freeze resume prompts after a restart or a thaw.
    "This session was restarted", "This session was stopped",
)
# Other programs' prompts and agents' messages typed with hc send, which carry no tag:
#   "<hc from="<machine>/t96">"  any sender but the person (the address may name a machine)
#   "Scheduled job-system run due", "Scheduled run of ..."  timers starting a run
#   "manager-home, 18:45: ...", "From pr-fixer, for manager-prs: ..."  one agent to another
AGENT_SENDER = re.compile(r"<hc from=\"(?!person\")")
AGENT_OPENER = re.compile(r"^(?:Scheduled [\w-]+ run\b|From [\w-]+\s*(?:\([^)]{0,40}\)\s*)?[,:]|manager-[\w-]+\s*(?:,|:|\(| \d\d:\d\d))")
# A first prompt an agent wrote for a session it started: it speaks of the person by name
# ("Oystein asked for this lane", "an order from Oystein"). The person names himself only in the
# first person ("I, Øystein, ..."), which this does not match.
_NAME = r"(?:Oystein|Øystein)"
PERSON_NAMED = re.compile(
    rf"\b{_NAME}\s+(?:asked|wants|wanted|said|says|gave|approved|wrote|decided|is|was|has|had)\b"
    rf"|\b(?:from|by|for|of|tell|ask)\s+{_NAME}\b|\b{_NAME}'s\b|^This is an agent message"
)


def agent_written(text: str) -> bool:
    """Text that reached the transcript as typed input but came from an agent or a program."""
    if AGENT_SENDER.search(text):  # also when it landed in the middle of the person's typing
        return True
    s = text.lstrip()
    if AGENT_OPENER.match(s):
        return True
    return bool(PERSON_NAMED.search(own_text(s)[:600]))


def _artifacts():
    """artifacts.py beside this file, for its terminal -> session -> transcript lookup."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "artifacts.py")
    spec = importlib.util.spec_from_file_location("helm_artifacts", path)
    assert spec and spec.loader, path
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def parse_ts(value) -> float:
    if not isinstance(value, str):
        return 0.0
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def content_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
    return ""


def has_tool_result(content) -> bool:
    return isinstance(content, list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content)


def strip_person_tags(text: str) -> str:
    """Herdr chat wraps the person's own lines as <hc from="person" ...>; keep the words."""
    s = text.lstrip()
    if s.startswith("<hc from=\"person\""):
        end = s.find(">")
        if end > 0:
            s = s[end + 1:]
            close = s.rfind("</hc>")
            if close >= 0:
                s = s[:close]
    return s.strip()


def entry_text(d: dict) -> str:
    """The text of a user entry, or of a message the person typed while the agent worked (stored
    as an attachment, `queued_command`)."""
    if d.get("type") == "attachment":
        a = d.get("attachment") or {}
        return content_text(a.get("prompt")) if isinstance(a, dict) else ""
    return content_text((d.get("message") or {}).get("content"))


def user_kind(d: dict) -> str:
    """What a user or queued entry is:
    'skip'      tool results, meta, summaries, side chains
    'human'     the person typed it (also mid-turn)
    'other'     a turn started by the session's own background work finishing (a task notice):
                its text is a later update of the open message
    'stop'      also: a ping or message from another agent, or the session reaper; that work is
                not an answer to the person, so the open message takes no more updates
    'quiet'     the person's reaction or empty input: no new message, and the agent's reply to it
                ("<hc no-reply/>") is not an answer
    'stop'      the person interrupted the turn, or ran a slash command: the open message is done
    """
    if d.get("type") == "attachment":
        a = d.get("attachment") or {}
        # A queued task notice joins the turn that is running; it starts no turn of its own.
        if not isinstance(a, dict) or a.get("type") != "queued_command" or a.get("isMeta") or a.get("commandMode") != "prompt":
            return "skip"
        origin = a.get("origin")
    else:
        msg = d.get("message") or {}
        if has_tool_result(msg.get("content")) or d.get("isMeta") or d.get("isCompactSummary") or d.get("isVisibleInTranscriptOnly"):
            return "skip"
        origin = d.get("origin")
    if d.get("isSidechain"):
        return "skip"
    text = entry_text(d).lstrip()
    kind = origin.get("kind") if isinstance(origin, dict) else None
    if kind == "task-notification" or (kind is None and text.startswith("<task-notification")):
        return "other"
    if kind not in (None, "human"):
        return "stop"
    if text.startswith("[Request interrupted by user"):
        return "stop"
    if text.startswith(("<command-name>", "<command-message>", "<local-command")):
        return "stop"
    if text.startswith(INJECTED_PREFIXES) or agent_written(text):
        return "stop"
    if kind is None and text.startswith("<") and not text.startswith("<hc "):
        return "stop"
    if not own_text(strip_person_tags(text)).strip():
        return "quiet"
    return "human"


# Herdr chat control lines: reactions, reply-to, no-reply. Not words of anyone.
HC_TAG = re.compile(r"<hc\b[^>]*/>|<hc (?:from=\"person\"|reply-to=)[^>]*>|</hc>")
HC_TASK = re.compile(r"<hc task=[^>]*>.*?</hc>", re.S)
PASTED = re.compile(r"<pasted_content[^>]*>.*?(?:</pasted_content>|$)", re.S)
CODE = re.compile(r"```.*?(?:```|$)", re.S)


def own_text(text: str) -> str:
    """The person's own words in a message: without chat control tags, task blocks, pasted
    material or code. Questions are looked for here, so a question after a long paste is found."""
    return CODE.sub(" ", PASTED.sub(" ", HC_TASK.sub(" ", HC_TAG.sub(" ", text)))).strip()


def new_state() -> dict:
    # turn: the indexes of the person's messages in the running turn. A message typed while the
    # agent works joins that turn, and the turn's text answers each of them.
    return {"offset": 0, "prompts": [], "open": None, "segment": None, "ids": [], "turn": []}


def turn_of(state: dict, p: dict | None) -> list[dict]:
    """The open message and the earlier messages of its turn (typed while the agent worked)."""
    prompts = state["prompts"]
    out = [prompts[i] for i in state.get("turn", []) if 0 <= i < len(prompts) and prompts[i] is not p]
    return out + ([p] if p else [])


def feed(state: dict, line: bytes, offset: int) -> None:
    """One transcript line, which starts at byte `offset`."""
    try:
        d = json.loads(line)
    except (ValueError, UnicodeDecodeError):
        return
    if not isinstance(d, dict):
        return
    kind = d.get("type")
    prompts = state["prompts"]
    p = prompts[state["open"]] if state["open"] is not None else None
    if kind in ("user", "attachment"):
        c = user_kind(d)
        if c == "skip":
            return
        if c == "quiet":
            state["segment"] = "ignore"
            return
        if c == "stop":
            for q in turn_of(state, p):
                q["closed"] = True
                q["busy"] = False
            state["open"] = None
            state["turn"] = []
            state["segment"] = None
            return
        if c == "human":
            uid = d.get("uuid") or ""
            if uid and uid in state["ids"]:
                return  # a resumed session repeats old entries
            text = strip_person_tags(entry_text(d))
            joins = d.get("type") == "attachment" and p is not None and p["busy"] and not p["closed"] and state["segment"] == "main"
            if not joins:
                for q in turn_of(state, p):
                    q["closed"] = True
                    q["busy"] = False
            prompts.append({
                "id": uid, "ts": parse_ts(d.get("timestamp")), "text": text[:HEAD], "own": own_text(text)[:HEAD],
                "len": len(text), "off": offset, "answer": None, "updates": [], "busy": True, "closed": False,
            })
            state["ids"].append(uid)
            state["open"] = len(prompts) - 1
            state["turn"] = [i for i in state.get("turn", []) if i < len(prompts) - 1] + [len(prompts) - 1] if joins else [len(prompts) - 1]
            state["segment"] = "main"
        elif p:
            for q in turn_of(state, p):
                if q is not p:
                    q["closed"] = True
                    q["busy"] = False
            state["turn"] = [state["open"]]
            state["segment"] = "update"
            p["updates"].append(None)
            p["busy"] = True
        return
    if kind != "assistant" or p is None or d.get("isSidechain"):
        return
    msg = d.get("message") or {}
    if d.get("isApiErrorMessage") or msg.get("stop_reason") in ("end_turn", "stop_sequence", "max_tokens", "refusal"):
        for q in turn_of(state, p):
            q["busy"] = False
    text = content_text(msg.get("content")).strip()
    if not text or not HC_TAG.sub("", text).strip() or d.get("isApiErrorMessage") or state["segment"] == "ignore":
        return
    piece = {"ts": parse_ts(d.get("timestamp")), "head": text[:ANSWER_HEAD], "len": len(text), "off": offset}
    if state["segment"] == "main":
        for q in turn_of(state, p):
            q["answer"] = piece
    elif state["segment"] == "update" and p["updates"]:
        p["updates"][-1] = piece


def parse_incremental(path: str, state: dict | None) -> dict:
    try:
        size = os.path.getsize(path)
    except OSError:
        return state or new_state()
    if not state or state.get("parser") != PARSER_VERSION or size < state.get("offset", 0):
        state = new_state()
        state["parser"] = PARSER_VERSION
    with open(path, "rb") as fh:
        fh.seek(state["offset"])
        pos = state["offset"]
        for line in fh:
            if not line.endswith(b"\n"):
                break  # still being written
            feed(state, line, pos)
            pos += len(line)
    state["offset"] = pos
    if len(state["prompts"]) > KEEP * 2:
        drop = len(state["prompts"]) - KEEP
        state["prompts"] = state["prompts"][drop:]
        state["ids"] = state["ids"][-KEEP * 4:]
        if state["open"] is not None:
            state["open"] = max(0, state["open"] - drop)
        state["turn"] = [i - drop for i in state.get("turn", []) if i - drop >= 0]
    return state


def cache_file(path: str) -> str:
    return os.path.join(CACHE_DIR, hashlib.sha1(path.encode()).hexdigest()[:20] + ".json")


def cached_state(path: str) -> dict:
    cf = cache_file(path)
    try:
        with open(cf, encoding="utf-8") as fh:
            old = json.load(fh)
    except (OSError, ValueError):
        old = None
    before = (old or {}).get("offset")
    state = parse_incremental(path, old)
    if state.get("offset") != before:
        try:
            os.makedirs(CACHE_DIR, mode=0o700, exist_ok=True)
            # A unique temp file (mode 600): the panel and the host engine may scan at once.
            fd, tmp = tempfile.mkstemp(dir=CACHE_DIR, suffix=".tmp")
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(state, fh)
            os.replace(tmp, cf)
        except OSError:
            pass
    return state


def listing(state: dict) -> list[dict]:
    out = []
    for p in state["prompts"][-KEEP:]:
        ups = [u for u in p["updates"] if u]
        # The preview is the newest text: a later update often holds the real answer ("started it").
        pieces = ([p["answer"]] if p["answer"] else []) + ups
        latest = max(pieces, key=lambda x: x["ts"]) if pieces else None
        st = "working" if p["busy"] and not p["closed"] else "answered" if pieces else "no-answer"
        out.append({
            "id": p["id"], "ts": p["ts"], "text": p["text"], "own": p.get("own", p["text"]), "long": p["len"] > len(p["text"]), "state": st,
            "answer": latest["head"] if latest else "", "answer_ts": latest["ts"] if latest else 0,
            "updates": len(ups),
        })
    return out


def read_text_at(fh, off: int) -> str:
    fh.seek(off)
    try:
        d = json.loads(fh.readline())
    except (ValueError, UnicodeDecodeError):
        return ""
    return entry_text(d).strip() if isinstance(d, dict) else ""


def detail(path: str, pid: str) -> dict:
    state = cached_state(path)
    p = next((x for x in state["prompts"] if x["id"] == pid), None)
    if not p:
        return {"error": "That message is no longer in the scanned part of the transcript"}
    with open(path, "rb") as fh:
        q = strip_person_tags(read_text_at(fh, p["off"]))
        a = read_text_at(fh, p["answer"]["off"]) if p["answer"] else ""
        ups = [{"ts": u["ts"], "text": read_text_at(fh, u["off"])[:DETAIL_MAX]} for u in p["updates"] if u]
    return {"id": pid, "ts": p["ts"], "question": q[:DETAIL_MAX], "answer": a[:DETAIL_MAX],
            "answer_ts": p["answer"]["ts"] if p["answer"] else 0, "updates": ups}


# ---- read marks, shared by every desktop's panel ----------------------------------------------
# Each desktop keeps the person's read marks in one file: {"seen": {"<session>:<id>": answer_ts},
# "floor": ts}. A mark only ever grows (the newest answer time read), and the floor is "every
# answer at or before this time is read", so two desktops merge by taking the larger value of
# each and never turn a read row unread. Ids and times only, no text.
READ_FILE = os.path.join(os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"), "herdr-helm", "questions-read.json")
READ_KEEP = 3000


def merge_read(a: dict, b: dict) -> dict:
    seen = dict(a.get("seen") or {})
    for k, v in (b.get("seen") or {}).items():
        if isinstance(v, (int, float)) and v > seen.get(k, 0):
            seen[k] = v
    floor = max(a.get("floor") or 0, b.get("floor") or 0)
    keys = sorted((k for k in seen if seen[k] > floor), key=lambda k: -seen[k])
    for k in keys[READ_KEEP:]:
        floor = max(floor, seen[k])
    return {"seen": {k: seen[k] for k in keys[:READ_KEEP] if seen[k] > floor}, "floor": floor}


def read_sync(delta_json: str, since: str) -> dict:
    """Merge the panel's new marks into this desktop's file; return the file when it changed
    since `since` (its mtime in ns, as this call last returned), else only the mtime."""
    import fcntl
    delta = json.loads(delta_json or "{}")
    os.makedirs(os.path.dirname(READ_FILE), exist_ok=True)
    with open(READ_FILE + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            with open(READ_FILE) as f:
                cur = json.load(f)
        except (OSError, ValueError):
            cur = {}
        cur = merge_read(cur, {}) if cur else {"seen": {}, "floor": 0}
        merged = merge_read(cur, delta)
        if merged != cur or not os.path.exists(READ_FILE):
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(READ_FILE), prefix=".read-")
            with os.fdopen(fd, "w") as f:
                json.dump(merged, f, separators=(",", ":"))
            os.chmod(tmp, 0o600)
            os.replace(tmp, READ_FILE)
        mtime = str(os.stat(READ_FILE).st_mtime_ns)
    return {"mtime": mtime, "read": merged if mtime != since else None}


def main(argv: list[str]) -> int:
    if len(argv) >= 3 and argv[0] == "--read-sync":
        json.dump(read_sync(argv[1], argv[2]), sys.stdout)
        return 0
    _artifacts().held_sessions()  # no list, no run
    # A log named directly: never one of a session under a data hold (artifacts.py's list).
    if len(argv) >= 2 and argv[0] in ("--detail", "--transcript"):
        if _artifacts().is_held(os.path.basename(argv[1])):
            json.dump({"error": "held session"}, sys.stdout)
            return 3
    if len(argv) >= 3 and argv[0] == "--detail":
        json.dump(detail(argv[1], argv[2]), sys.stdout)
        return 0
    if len(argv) >= 2 and argv[0] == "--transcript":
        json.dump({"prompts": listing(cached_state(argv[1]))}, sys.stdout)
        return 0
    wanted = []
    if len(argv) >= 2 and argv[0] == "--terminals":
        wanted = [t for t in argv[1].split(",") if t]
    art = _artifacts()
    out = {"terminals": [], "errors": []}
    # A first read of many long transcripts (after a parser change) can take minutes, and the
    # panel waits 30 s: past this budget the rest are left for the next refresh, which goes on
    # from the cache that this run saved. They come back without prompts and with `pending`.
    import time

    deadline = time.monotonic() + float(os.environ.get("HELM_QUESTIONS_BUDGET", "18"))
    for address in wanted:
        if time.monotonic() > deadline:
            out["terminals"].append({"address": address, "pending": True})
            continue
        detail_ = art.hc("get", address)
        if not isinstance(detail_, dict):
            out["errors"].append(f"{address}: hc get failed")
            continue
        entry = {"address": address, "session": None, "session_name": "", "transcript": "", "prompts": []}
        try:
            session = art.claude_session_in(detail_)
            if session:
                sid = session["sessionId"]
                entry["session"] = sid
                entry["session_name"] = session.get("name") or ""
                path = art.transcript_path(sid)
                entry["transcript"] = path
                if path:
                    entry["prompts"] = listing(cached_state(path))
        except Exception as e:  # one bad session must not hide the others
            out["errors"].append(f"{address}: {type(e).__name__}")
        out["terminals"].append(entry)
    json.dump(out, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
