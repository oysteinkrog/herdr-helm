#!/usr/bin/env bash
# freeze.sh: Freeze and Thaw for one herdr-app space, on the machine that owns the space.
# The space-freeze mod runs it there (exec with `on`); it also works by hand.
#
#   freeze.sh plan SPACE           JSON: what runs in each terminal of SPACE and how it would resume
#   freeze.sh freeze SPACE [NAME]  stop those programs, save how to resume them, and swap the space's
#                                  idle shells for one "Frozen" tab with a Thaw button
#   freeze.sh thaw SPACE           start them again (in new terminals when their shells were closed),
#                                  close the Frozen tab, then drop the saved state
#   freeze.sh list                 JSON: the frozen spaces on this machine
#   freeze.sh background SPACE     JSON: the background work that would block a freeze (dry run)
#   freeze.sh backup SPACE         copy the Claude transcripts of a frozen space that has no copy yet
#   freeze.sh version              the version of these commands and their output (a number)
#   freeze.sh features             JSON: the optional switches below that this copy knows
#
# SPACE is the space id as this machine's core knows it (no "<machine>/" prefix).
#
# "Freeze" here means the programs EXIT and are resumed later (Claude with --resume). It is not
# the cgroup freeze of freeze-job.sh, where a process stays in memory, stopped.
#
# State: ~/.local/state/space-freeze/<SPACE>.json, one file per frozen space. It survives reboots
# and core restarts; only `thaw` removes it. Freeze also keeps a reflink copy of each Claude
# transcript in transcripts/<session>/, and thaw puts a missing transcript back from it. Nothing here freezes or thaws on its own.
#
# Wakeups: freeze saves when each Claude has something to do on its own (a /loop wakeup or a
# session-only cron job, from claude-persist-resume.py) as wake_at, in epoch seconds, and the
# earliest as the space's wake_at (null for none; `list` shows it). Thaw makes the resume command
# again at thaw time, so its prompt runs a wakeup that is due and re-arms one that is not.
# Oystein's dotfiles wake a space at its wake_at (space-wake --due, every minute); a thaw or kill
# removes the state file, and with it the wakeup.
# freeze refuses while an agent in the space is working or blocked, and while a job started in
# the space still runs outside its terminal (`jobs` in plan: a nohup or & job whose shell ended),
# and while a Claude has background work that is real work (claude-bg, dotfiles bin/). Waiters
# (wait loops, `job wait`, tail -f, read-only searches, finished subagents) do not block; they end
# with their Claude, and freeze stops any that outlive it.
#
# Kinds in plan: claude, codex, opencode, program (anything else) and shell (an idle shell).
# opencode (2026-12-10): the session comes from `-s ID` in its arguments, else from the
# herdr-state plugin's file (~/.local/state/opencode-herdr/<pid>.json), else from opencode's
# database (the newest session in its folder since it started). Its status (working, blocked,
# idle) comes from the plugin and the database, since herdr-core reports none for opencode.
# Resume: `cd <cwd> && opencode [-m MODEL] [--agent A] -s <session>`.
#
# The Frozen tab (version 2): after the programs stop, freeze asks this machine's herdr-app
# window for a new tab in the space that shows helm's "frozen" part, then closes every pane
# whose terminal is an idle shell, so nothing runs in a frozen space. The tabs' names go in the
# state file. Thaw starts each program in a new terminal with the old tab id, which herdr-app
# puts back in that tab, names the tabs again and closes the Frozen tab. When no herdr-app window
# runs on this machine, freeze leaves the shells as version 1 did.
#
# Switches for freeze (environment, all optional; without them freeze works as before):
#   FREEZE_PRECHECK=CMD   right before the first TERM, after the plan, the job and background
#                         checks and any compaction: if `bash -c CMD` fails, freeze stops nothing
#                         and fails with "not frozen: no longer quiet: <its output>"
#   FREEZE_TERM_WAIT=N    seconds to wait after the first TERM before going on (default 15)
#   FREEZE_GRACEFUL=1     never go on to TERM the whole tree or KILL: a program that has not
#                         ended when the wait is over counts as failed
#   FREEZE_AGREED="ADDR SESSION ID"  freeze although the Claude in terminal ADDR is in the middle of
#                         a turn. Only for a session that agreed in writing: SESSION is its full
#                         session id, ID the message (it goes on stderr). For a session with a /goal,
#                         which is never idle. The turn is cut. Refuses when another program runs in
#                         the space, on "blocked" (an open question), a job, real background work
#                         (so a running git, copy or subagent too, looked at again right before the
#                         TERM), and when claude-bg cannot tell. It sets FREEZE_GRACEFUL=1,
#                         FREEZE_COMPACT=0 and a wait of 60 s, and it ignores FREEZE_FORCE.
# Before the first TERM the plan, with each resume command, goes to plans/SPACE.json in the state
# folder, so a program that ended without being saved can still be started by hand. When nothing
# was frozen, freeze ends with exit 1 (its JSON is the same).
# Every {"error": ...} printed before freeze sent any TERM carries "untouched": true; an error
# after a TERM has no such field.
#
# helm (herdr-helm) carries this script as mods/helm/bin/freeze.sh. Other tools call it by path
# too, so its commands, arguments and JSON output change only together with them, and VERSION
# goes up when they do. helm will not freeze or thaw with a script of another version.
set -uo pipefail
VERSION=2

STATE="${XDG_STATE_HOME:-$HOME/.local/state}/space-freeze"
PERSIST_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/claude-persist/sessions"
PERSIST_SH="$HOME/.claude/hooks/claude-persist.sh"
RESUME_PY="$HOME/.claude/hooks/claude-persist-resume.py"
CLAUDE_SESSIONS="$HOME/.claude/sessions"
PROJECTS="$HOME/.claude/projects"
BACKUP="$STATE/transcripts"
# opencode: the herdr-state plugin (oysteinkrog/dotfiles, ~/.config/opencode/plugin/herdr-state.js)
# writes <pid>.json here with the session that process shows and whether it works. opencode's
# own database is the fallback for an opencode started before the plugin was installed.
OC_STATE="${XDG_STATE_HOME:-$HOME/.local/state}/opencode-herdr"
OC_DB="${XDG_DATA_HOME:-$HOME/.local/share}/opencode/opencode.db"
# Processes a terminal may leave behind that are not work: agents and daemons that start on
# demand and outlive the shell by design.
JOBS='{}'
JOB_IGNORE="${FREEZE_JOB_IGNORE:-ssh-agent gpg-agent scdaemon keyboxd dirmngr dbus-daemon dbus-launch at-spi-bus-launcher at-spi2-registryd sccache wl-copy wl-paste xclip xsel}"
# Typed from a terminal, hc tags a send as a message from that terminal; these are typed by the person.
unset HC_TERMINAL_ID HC_TERMINAL_SOCKET
HC=$(command -v hc || echo "$HOME/.local/bin/hc")
APP=$(command -v herdr-app || echo "$HOME/.local/bin/herdr-app")

# TERM_SENT: freeze has sent a TERM to some program. An error before that carries untouched:true.
TERM_SENT=0
die() {
  # The text goes on stdin: a long one (a precheck's output) would not fit in one argument.
  printf '%s' "$*" | jq -Rsc --argjson u "$([ "$TERM_SENT" = 0 ] && echo true || echo false)" \
    'if $u then {error:., untouched:true} else {error:.} end'
  exit 1
}
FEATURES='{"features":["precheck","graceful","term_wait","untouched","agreed"]}'
AGREED=
if [ -n "${FREEZE_AGREED:-}" ]; then
  [[ "$FREEZE_AGREED" =~ ^([A-Za-z0-9/_-]+)\ ([0-9a-f-]{36})\ ([A-Za-z0-9_-]+)$ ]] \
    || die 'FREEZE_AGREED must be "ADDR SESSION ID": the terminal, its full session id and the id of its written yes'
  AGREED=${BASH_REMATCH[1]} AGREED_SID=${BASH_REMATCH[2]} AGREED_ID=${BASH_REMATCH[3]}
  FREEZE_GRACEFUL=1; FREEZE_COMPACT=0; FREEZE_FORCE=0; FREEZE_TERM_WAIT=${FREEZE_TERM_WAIT:-60}
fi
TERM_WAIT=${FREEZE_TERM_WAIT:-15}
# The agents in a plan that are busy, as text. The session that agreed may be working, not blocked.
busy_in() {
  jq -r --arg a "$AGREED" '[.terminals[] | select(.kind != "shell" and (.status == "blocked"
    or (.status == "working" and (.kind == "claude" and $a != "" and .address == $a | not)))) | "\(.name // .address) (\(.status))"] | join(", ")' <<<"$1"
}
SHELLS=" fish bash zsh sh dash nu login "

# Every descendant of a pid, oldest first.
descendants() {
  local p
  for p in $(pgrep -P "$1"); do echo "$p"; descendants "$p"; done
}

# The Claude process under a terminal's foreground program, if any.
claude_pid() {
  local p
  for p in "$1" $(descendants "$1"); do
    [ -f "$CLAUDE_SESSIONS/$p.json" ] && { echo "$p"; return 0; }
    [ "$(cat "/proc/$p/comm" 2>/dev/null)" = claude ] && { echo "$p"; return 0; }
  done
  return 1
}

# The opencode process under a terminal's foreground program, if any.
opencode_pid() {
  local p c
  for p in "$1" $(descendants "$1"); do
    c=$(cat "/proc/$p/comm" 2>/dev/null)
    [ "$c" = opencode ] || [ "$c" = opencode.exe ] && { echo "$p"; return 0; }
  done
  return 1
}

# When a process started, in epoch milliseconds (opencode's database counts in milliseconds).
start_ms() {
  local t btime hz
  t=$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | awk '{print $20}') || return 1
  btime=$(awk '/^btime/{print $2}' /proc/stat); hz=$(getconf CLK_TCK)
  [ -n "$t" ] && echo $(( (btime * 1000) + (t * 1000 / hz) ))
}

# A read of opencode's database; empty when it or sqlite3 is missing.
oc_sql() {
  [ -f "$OC_DB" ] && command -v sqlite3 >/dev/null || return 0
  sqlite3 -readonly -cmd ".timeout 2000" "$OC_DB" "$1" 2>/dev/null
}

# The plugin's file for this opencode process, when it is about this pid.
oc_plugin() {
  local f="$OC_STATE/$1.json"
  [ -f "$f" ] && [ "$(jq -r '.pid // 0' "$f" 2>/dev/null)" = "$1" ] && cat "$f"
}

# The session an opencode process shows: from the plugin (it follows a switch to another
# session), else from its arguments (-s ID), else the newest top-level session in its folder
# that changed since the process started (or any one there with -c). Prints nothing for an
# opencode that has no session yet, and drops anything that is not a session id.
opencode_session() {
  local pid=$1 cwd=$2 argv=$3 sid="" start q
  sid=$(oc_plugin "$pid" | jq -r '.session // empty')
  [ -n "$sid" ] || sid=$(jq -r '. as $a | [range(length)] | map(select($a[.] == "-s" or $a[.] == "--session") | $a[. + 1]) + ($a | map(select(startswith("--session=")) | sub("^--session="; ""))) | map(select(. != null)) | .[0] // empty' <<<"$argv")
  if [ -n "$sid" ]; then
    [[ "$sid" =~ ^ses_[A-Za-z0-9]+$ ]] && echo "$sid"
    return 0
  fi
  q=${cwd//\'/\'\'}
  start=$(start_ms "$pid") || start=0
  sid=$(oc_sql "select id from session where directory = '$q' and parent_id is null and time_updated >= $start order by time_updated desc limit 1")
  if [ -z "$sid" ] && jq -e 'index("-c") or index("--continue")' <<<"$argv" >/dev/null; then
    sid=$(oc_sql "select id from session where directory = '$q' and parent_id is null order by time_updated desc limit 1")
  fi
  [[ "$sid" =~ ^ses_[A-Za-z0-9]+$ ]] && echo "$sid"
  return 0
}

# Other opencode processes with the same folder and no plugin file: then the database cannot
# tell which session belongs to which.
opencode_twins() {
  local pid=$1 cwd=$2 p
  for p in $(pgrep -x opencode; pgrep -x opencode.exe); do
    [ "$p" != "$pid" ] && [ "$(readlink "/proc/$p/cwd" 2>/dev/null)" = "$cwd" ] && [ ! -f "$OC_STATE/$p.json" ] && return 0
  done
  return 1
}

# working, blocked, idle or unknown for one opencode process and its session. The plugin says
# what opencode itself reports (busy, retry, or waiting for a permission answer). The database
# says whether the session's last answer is still being written. When both are there, the newer
# wins: an answer cut off by a crash stays unfinished in the database forever. unknown: no
# plugin file and no way to read the database, or another opencode in the same folder without
# the plugin (the session may be the other one's). session-reaper holds a space on unknown.
opencode_status() {
  local pid=$1 sid=$2 cwd=$3 pl ps="" pat=0 open="" oat=0
  pl=$(oc_plugin "$pid")
  if [ -z "$pl" ]; then
    { [ -f "$OC_DB" ] && command -v sqlite3 >/dev/null; } || { echo unknown; return; }
    opencode_twins "$pid" "$cwd" && { echo unknown; return; }
  fi
  if [ -n "$pl" ]; then
    ps=$(jq -r 'if (.session // "") == "" or .session == $s then .status else "" end' --arg s "$sid" <<<"$pl")
    pat=$(jq -r '.at // 0' <<<"$pl")
  fi
  if [ -n "$sid" ]; then
    read -r open oat < <(oc_sql "select case when json_extract(data, '\$.time.completed') is null then 'open' else 'done' end, time_created from message where session_id = '${sid//\'/\'\'}' and json_extract(data, '\$.role') = 'assistant' order by time_created desc limit 1" | tr '|' ' ')
  fi
  case $ps in blocked) echo blocked; return ;; busy|retry) echo working; return ;; esac
  if [ "$open" = open ] && { [ -z "$ps" ] || [ "${oat:-0}" -gt "$pat" ]; }; then echo working; return; fi
  echo idle
}

# Processes started from a space's terminals that still run outside the terminal's own process
# tree: a job sent to the background with nohup or &, whose shell has ended (a training run, a
# test runner, a server). Freeze and kill would leave them running with nothing to show them.
# A process belongs to a terminal when it carries the terminal's HC_TERMINAL_ID or its tty
# session. One pass over /proc. Input lines "<address> <terminal pid or ->"; prints JSON
# {address: ["comm (pid)", ...]} for the terminals that have such jobs.
space_jobs() {
  local py
  # The script goes in a variable: a heredoc on python3 would take the stdin the input comes on.
  py=$(cat <<'PY'
import os, sys, json, re
jobd = re.compile(r"(?:^|/)builds\.slice/job-[^/\n]*\.service(?:/|$)", re.M)
# comm holds at most 15 bytes of a name.
ignore = {n[:15] for n in sys.argv[1].split()}
terms = [l.split() for l in sys.stdin.read().splitlines() if len(l.split()) == 2]
procs, kids = {}, {}
for d in os.listdir("/proc"):
    if not d.isdigit():
        continue
    try:
        st = open(f"/proc/{d}/stat").read()
        rest = st[st.rindex(")") + 2:].split()
        if rest[0] in ("Z", "X"):
            continue
        ppid, sid = int(rest[1]), int(rest[3])
        comm = open(f"/proc/{d}/comm").read().strip()
        # An ssh ControlMaster names itself "ssh: <path> [mux]": a connection, not work.
        if comm == "ssh" and b"[mux]" in open(f"/proc/{d}/cmdline", "rb").read():
            continue
        # A jobd job inherits HC_TERMINAL_ID but runs in jobd's own unit
        # (.../builds.slice/job-<id>.service) and goes on after a freeze: not the space's job.
        try:
            if jobd.search(open(f"/proc/{d}/cgroup").read()):
                continue
        except OSError:
            pass
        try:
            env = open(f"/proc/{d}/environ", "rb").read().split(b"\0")
            tid = next((e[15:].decode() for e in env if e.startswith(b"HC_TERMINAL_ID=")), None)
        except OSError:
            tid = None
    except (OSError, ValueError, IndexError):
        continue
    procs[int(d)] = (ppid, sid, tid, comm)
    kids.setdefault(ppid, []).append(int(d))
def tree(root):
    out, todo = set(), [root]
    while todo:
        x = todo.pop()
        if x not in out:
            out.add(x); todo += kids.get(x, [])
    return out
res = {}
for addr, tp in terms:
    # A finished terminal ("-") has no tree and no tty session left: only its id matches.
    if tp.isdigit() and int(tp) in procs:
        tp = int(tp); mine = tree(tp); tsid = procs[tp][1]
    else:
        mine, tsid = set(), None
    jobs = [f"{c} ({p})" for p, (pp, s, t, c) in sorted(procs.items())
            if p not in mine and (t == addr or s == tsid) and c not in ignore and p != os.getpid() and p != os.getppid()]
    if jobs:
        res[addr] = jobs
print(json.dumps(res))
PY
)
  python3 -c "$py" "$JOB_IGNORE"
}

# One terminal (hc get JSON on stdin is not used: pass the address) as a plan entry.
# JOBS (from space_jobs) adds the terminal's left-behind jobs as `jobs`.
describe() {
  local addr=$1 g fgpid tpid fgname kind="program" sid="" resume="" entry="" cpid cwd status app argv ocpid ocbg=""
  local persist=null wake=null tr
  g=$("$HC" get "$addr" --json 2>/dev/null) || return 0
  [ "$(jq -r .state <<<"$g")" = live ] || return 0
  fgpid=$(jq -r '.foreground.pid // empty' <<<"$g"); tpid=$(jq -r '.pid // empty' <<<"$g")
  fgname=$(jq -r '.foreground.name // empty' <<<"$g")
  status=$(jq -r '.status.state // empty' <<<"$g"); app=$(jq -r '.status.app // empty' <<<"$g")
  cwd=$(jq -r '.foreground.cwd // .cwd // empty' <<<"$g")
  argv=$(jq -c '.foreground.argv // []' <<<"$g")
  # herdr-app starts programs as `fish -ic 'command X; exec fish -i'`: then the foreground is that
  # shell and the program is its child. A shell with no child runs nothing: it stays as it is.
  # An interactive shell (a shell whose arguments are only options, none of them -c or
  # --command: not `fish -ic '...'`, not `bash script.sh`): its children outside the foreground
  # process group run in the background (`cmd &`, also next to a program in the foreground).
  # They are jobs of the terminal, not a program to stop and start again.
  local bgjobs='[]' interactive=0 fgpg p a tcomm
  tcomm=$(cat "/proc/$tpid/comm" 2>/dev/null)
  if [ -n "$tpid" ] && [[ "$SHELLS" == *" ${tcomm#-} "* ]]; then
    interactive=1
    while IFS= read -r a; do
      [ -n "$a" ] || continue
      if [ "$a" = --command ] || [[ "$a" =~ ^-[a-zA-Z]*c[a-zA-Z]*$ ]] || [[ "$a" != -* ]]; then interactive=0; break; fi
    done < <(tr '\0' '\n' < "/proc/$tpid/cmdline" 2>/dev/null | tail -n +2)
  fi
  if [ $interactive = 1 ] && [ -n "$fgpid" ]; then
    fgpg=$(ps -o pgid= -p "$fgpid" 2>/dev/null | tr -d ' ')
    bgjobs=$(for p in $(pgrep -P "$tpid"); do
      [ "$p" = "$fgpid" ] && continue
      [ "$fgpid" != "$tpid" ] && [ "$(ps -o pgid= -p "$p" 2>/dev/null | tr -d ' ')" = "$fgpg" ] && continue
      echo "$(cat "/proc/$p/comm" 2>/dev/null) ($p)"
    done | jq -R . | jq -sc 'map(select(. != ""))')
  fi
  if [ -n "$fgpid" ] && [ "$fgpid" = "$tpid" ] && [[ "$SHELLS" == *" ${fgname#-} "* ]]; then
    if [ $interactive = 0 ]; then
      fgpid=$(pgrep -P "$tpid" | head -1)
      [ -n "$fgpid" ] && { argv=$(tr '\0' '\n' < "/proc/$fgpid/cmdline" | jq -R . | jq -sc 'map(select(. != ""))'); cwd=$(readlink "/proc/$fgpid/cwd"); }
    else
      fgpid=""
    fi
  fi
  if [ -z "$fgpid" ]; then
    jq -cn --argjson g "$g" --argjson jobs "$(jq -c --arg a "$addr" --argjson b "$bgjobs" '(.[$a] // []) + $b' <<<"$JOBS")" \
      '{address:$g.address, name:$g.name, kind:"shell", status:($g.status.state // null),
      tab:($g.labels["herdr.tab"] // null), cwd:($g.cwd // null), jobs:$jobs}'
    return 0
  fi
  if cpid=$(claude_pid "$fgpid"); then
    kind=claude
    sid=$(jq -r '.sessionId // empty' "$CLAUDE_SESSIONS/$cpid.json" 2>/dev/null)
    cwd=$(jq -r '.cwd // empty' "$CLAUDE_SESSIONS/$cpid.json" 2>/dev/null || true); [ -n "$cwd" ] || cwd=$(readlink "/proc/$cpid/cwd")
    # claude-persist's entry knows the launcher (aiolos-rc and its routing) and the flags to keep.
    for f in "$PERSIST_DIR/$sid"@*.json; do
      [ -e "$f" ] && [ -n "$sid" ] || continue
      entry=$f
      [ "$(jq -r '.pid // 0' "$f")" = "$cpid" ] && break
    done
    if [ -n "$entry" ] && [ -f "$PERSIST_SH" ]; then
      # Without the resume prompt: a frozen session was idle, it waits for the person.
      resume=$(jq '.status = "idle"' "$entry" > "$STATE/.entry.$$" && bash "$PERSIST_SH" resume-cmd "$STATE/.entry.$$" 2>/dev/null)
      rm -f "$STATE/.entry.$$"
      # Kept, so thaw makes the command again then: its prompt says how long a /loop has left.
      persist=$(jq -c '.status = "idle"' "$entry" 2>/dev/null || echo null)
    fi
    # When the session has something to do on its own (a /loop wakeup or a session cron job):
    # a timer wakes the space then (space-wake --due).
    tr=$(transcript_of "$sid" 2>/dev/null)
    # Only with the saved entry: without it, thaw has no prompt to run the wakeup with.
    if [ -n "$tr" ] && [ -f "$RESUME_PY" ] && [ "$persist" != null ]; then
      wake=$(python3 "$RESUME_PY" "$tr" wake 2>/dev/null | jq -c '.wake_at // null' 2>/dev/null)
      [ -n "$wake" ] || wake=null
    fi
    [ -n "$resume" ] || { [ -n "$sid" ] && resume="cd $(printf %q "$cwd") && claude --resume $(printf %q "$sid")"; }
  elif [ "$app" = codex ] || [ "$(basename "$(jq -r '.[0] // ""' <<<"$argv")")" = codex ]; then
    kind=codex
    resume="cd $(printf %q "$cwd") && codex resume --last"
  elif ocpid=$(opencode_pid "$fgpid"); then
    kind=opencode
    # From the opencode element on: run through an interpreter, the interpreter comes first.
    argv=$(tr '\0' '\n' < "/proc/$ocpid/cmdline" | jq -R . | jq -sc 'map(select(. != ""))
      | (map(split("/")[-1] | test("^opencode(\\.exe)?$")) | index(true)) as $i | if $i then .[$i:] else ["opencode"] + .[1:] end')
    cwd=$(readlink "/proc/$ocpid/cwd")
    sid=$(opencode_session "$ocpid" "$cwd" "$argv")
    # herdr-core knows the status when an opencode plugin reports it (OSC 7501, hc-agent-state.js
    # on home): working or blocked from there counts. Else plugin file and database decide.
    case $status in working|blocked) ;; *) status=$(opencode_status "$ocpid" "$sid" "$cwd") ;; esac
    # A shell under opencode while it is idle is a command it left running in the background.
    if [ "$status" = idle ] && ps -o comm= --ppid "$ocpid" 2>/dev/null | grep -qE '^(bash|zsh|sh|fish|dash|timeout|sleep|tail|watch)$'; then
      ocbg="a background shell"
    fi
    # The same program, model and agent, in the same session. The first argument is the program
    # (a full path or `opencode`); a positional project folder becomes the cd.
    resume="cd $(printf %q "$cwd") && $(printf %q "$(jq -r '.[0]' <<<"$argv")")"
    while IFS= read -r a; do resume+=" $(printf %q "$a")"; done < <(jq -r '. as $a | [range(1; length)]
      | map(if ($a[.] == "-m" or $a[.] == "--model" or $a[.] == "--agent") and $a[. + 1] != null then [$a[.], $a[. + 1]]
            elif ($a[.] | test("^--(model|agent)=")) then [$a[.]] else empty end) | flatten | .[]' <<<"$argv")
    [ -n "$sid" ] && resume+=" -s $(printf %q "$sid")"
  fi
  if [ -z "$resume" ]; then
    resume="cd $(printf %q "$cwd") &&"
    while IFS= read -r a; do resume+=" $(printf %q "$a")"; done < <(jq -r '.[]' <<<"$argv")
  fi
  jq -cn --argjson g "$g" --arg kind "$kind" --arg sid "$sid" --arg resume "$resume" --arg cwd "$cwd" \
    --argjson argv "$argv" --arg cpid "${cpid:-}" --arg pid "$fgpid" --argjson persist "$persist" --argjson wake "$wake" \
    --arg status "$status" --arg bg "$ocbg" --argjson jobs "$(jq -c --arg a "$addr" --argjson b "$bgjobs" '(.[$a] // []) + $b' <<<"$JOBS")" \
    '{address:$g.address, name:$g.name, kind:$kind,
      status:(if $status == "" then null else $status end), tab:($g.labels["herdr.tab"] // null), cwd:$cwd, argv:$argv,
      jobs:($jobs + (if $bg == "" then [] else [$bg] end)),
      session:(if $sid == "" then null else $sid end), resume:$resume, pid:($pid|tonumber),
      claude_pid:(if $cpid == "" then null else ($cpid|tonumber) end), persist:$persist, wake_at:$wake}'
}

# Where Claude keeps a session's transcript. Fails when there is none.
transcript_of() {
  local f
  for f in "$PROJECTS"/*/"$1".jsonl; do [ -f "$f" ] && { echo "$f"; return 0; }; done
  return 1
}

# Work a Claude runs in the background that a freeze would lose. With claude-bg on PATH (dotfiles
# bin/, Oystein 2026-12-14) each background shell, Monitor, subagent and workflow is sorted into a
# waiter or real work. A waiter (a wait loop on a jobd job, `job wait`, tail -f, a read-only
# search, a finished subagent) ends with its Claude and loses nothing, so it does not block a
# freeze; "CLAUDE_PID PID:START" goes to the file in $3, so the freeze can stop one that outlives
# its Claude.
# Real work blocks: one line per item, "real KIND PID: COMMAND (why)". Without claude-bg the old
# rule holds: a shell child of the Claude process (MCP servers are not shells), a subagent that
# has not finished, or a workflow that has not ended, each counted only while its files changed in
# the last 10 minutes (older ones were cut off by an earlier restart). Prints why, or nothing.
# FREEZE_FORCE=1 freezes anyway.
# claude-bg: CLAUDE_BG (tests), else the one on PATH, else ~/bin's (helm's exec may lack ~/bin).
CLAUDE_BG=${CLAUDE_BG:-$(command -v claude-bg 2>/dev/null || { [ -x "$HOME/bin/claude-bg" ] && echo "$HOME/bin/claude-bg"; } || true)}
background_work() {
  local cpid=$1 sid=$2 waitfile=${3:-} tr dir f n=0 j
  [ "${FREEZE_FORCE:-0}" = 1 ] && return 0
  if [ -n "$cpid$sid" ] && [ -n "$CLAUDE_BG" ] \
    && j=$("$CLAUDE_BG" ${cpid:+--pid "$cpid"} ${sid:+--session "$sid"} --json 2>/dev/null) \
    && jq -e '(.real | type == "array") and (.waiters | type == "array")' <<<"$j" >/dev/null 2>&1; then
    [ -z "$waitfile" ] || jq -r '.claude_pid as $c | .waiters[] | select($c != null and .pid != null and .start != null) | "\($c) \(.pid):\(.start)"' <<<"$j" >>"$waitfile"
    jq -r '.real[] | "real \(.kind)\(if .pid then " " + (.pid | tostring) else "" end): \((.cmd // "")[0:160] | gsub("\\s+"; " ")) (\(.why // "real work"))"' <<<"$j" || return 1
    return 0
  fi
  [ -z "$AGREED" ] || { echo "claude-bg cannot tell what runs under this session"; return 0; }
  if [ -n "$cpid" ] && ps -o comm= --ppid "$cpid" 2>/dev/null | grep -qE '^(bash|zsh|sh|fish|dash|timeout|sleep|tail|inotifywait|watch)$'; then
    echo "a background shell or Monitor"; return 0
  fi
  tr=$(transcript_of "$sid") || return 0
  dir=${tr%.jsonl}
  for f in "$dir"/subagents/*.meta.json; do
    [ -f "$f" ] || continue
    [ "$(jq -r '.finished // false' "$f" 2>/dev/null)" = true ] && continue
    [ -n "$(find "${f%.meta.json}.jsonl" -mmin -10 2>/dev/null)" ] && n=$((n + 1))
  done
  [ $n -eq 0 ] || { echo "$n background subagent(s) still running"; return 0; }
  for f in "$dir"/workflows/wf_*.json; do
    [ -f "$f" ] || continue
    case $(jq -r '.status // "running"' "$f" 2>/dev/null) in completed|failed|cancelled|canceled|killed|stopped|error) continue ;; esac
    [ -n "$(find "$dir/workflows" -newermt '-10 minutes' 2>/dev/null | head -1)" ] && { echo "a workflow still running"; return 0; }
  done
  return 0
}

# Compact before freeze. Every thaw starts with a cold prompt cache and writes the whole context
# again at 2x the input price, so a big context that will be thawed again (a /loop wakeup, a
# session cron job or an open /goal) is compacted first: about 740k tokens per thaw at 370k
# becomes about 80k at 40k. Only while the cache is still warm (last turn under 50 minutes ago):
# then the compaction reads the context at 0.1x. FREEZE_COMPACT=0 turns it off.
COMPACT_MIN=${FREEZE_COMPACT_MIN:-150000}
COMPACT_WARM=${FREEZE_COMPACT_WARM:-3000}
# All compaction in one freeze ends by then (seconds), so the stop phase always fits in helm's
# 15 minutes.
COMPACT_WAIT=${FREEZE_COMPACT_WAIT:-600}
COMPACT_DEADLINE=0

# The last model turn of a transcript: "<context tokens> <epoch seconds>", or nothing. Taken from
# the newest assistant record with usage, not the file time (other records are appended too), or
# from a newer compact boundary (its size after compacting).
last_turn() {
  local t  # tac ends on SIGPIPE when head stops, so the pipeline's own status means nothing
  t=$(tac "$1" 2>/dev/null | grep -E '"usage"|"subtype":"compact_boundary"' | head -50 | jq -r '
    if .subtype == "compact_boundary" then (.compactMetadata.postTokens // 0)
    elif .type == "assistant" and (.message.usage | type) == "object" then
      .message.usage | (.input_tokens // 0) + (.cache_read_input_tokens // 0) + (.cache_creation_input_tokens // 0)
    else empty end as $tok | "\($tok) \(.timestamp | sub("\\.[0-9]+Z$"; "Z") | fromdate)"' 2>/dev/null | head -1)
  echo "$t"
}

# Why one plan entry should be compacted before it stops, or nothing.
compact_reason() {
  local e=$1 tr tok at goal wake now
  [ "${FREEZE_COMPACT:-1}" != 0 ] || return 0
  [ "$(jq -r .kind <<<"$e")" = claude ] || return 0
  tr=$(transcript_of "$(jq -r '.session // empty' <<<"$e")") || return 0
  read -r tok at <<<"$(last_turn "$tr")"; now=$(date +%s)
  [ -n "$at" ] && [ $((now - at)) -lt "$COMPACT_WARM" ] || return 0
  [ "${tok:-0}" -gt "$COMPACT_MIN" ] || return 0
  wake=$(jq -r '.wake_at // empty | floor' <<<"$e")
  # A wakeup due within 10 minutes could fall inside the compaction and be taken as done.
  [ -z "$wake" ] || [ "$wake" -gt $((now + 600)) ] || return 0
  goal=$([ -f "$RESUME_PY" ] && python3 "$RESUME_PY" "$tr" wake 2>/dev/null | jq -r 'if .goal then "yes" else empty end')
  [ -n "$wake$goal" ] || return 0
  echo "$tok tokens, $([ -n "$wake" ] && echo "a wakeup" || echo "an open /goal")"
}

# Type /compact into the Claude and wait until its transcript has a new compact boundary and it
# no longer works. hc send waits for a draft the person is typing. Checks just before the send
# that the session is still idle (another one may have been compacting meanwhile). Fails at
# COMPACT_DEADLINE, or when the session has not started working a minute after the send; the
# freeze then goes on without it.
compact_one() {
  local e=$1 addr tr n0 st seen=0 t0
  addr=$(jq -r .address <<<"$e")
  tr=$(transcript_of "$(jq -r .session <<<"$e")") || return 1
  case $("$HC" get "$addr" --json 2>/dev/null | jq -r '.status.state // empty') in idle|done) ;; *) return 1 ;; esac
  [ $((COMPACT_DEADLINE - $(date +%s))) -gt 60 ] || return 1
  n0=$(grep -c '"subtype":"compact_boundary"' "$tr")
  timeout $((COMPACT_DEADLINE - $(date +%s))) "$HC" send "$addr" "/compact" >/dev/null 2>&1 || return 1
  t0=$(date +%s)
  while [ "$(date +%s)" -lt "$COMPACT_DEADLINE" ]; do
    sleep 2
    st=$("$HC" get "$addr" --json 2>/dev/null | jq -r '.status.state // empty')
    [ "$st" = working ] && seen=1
    [ "$st" != working ] && [ "$(grep -c '"subtype":"compact_boundary"' "$tr")" -gt "$n0" ] && return 0
    [ $seen = 0 ] && [ $(($(date +%s) - t0)) -ge 60 ] && return 1
  done
  return 1
}

# Freeze keeps a copy of each Claude transcript and its session folder, as a reflink, so it uses
# no disk until the original changes. Why: on 2026-11-20 a frozen session's transcript was
# deleted while it was frozen (not by helm), and its thaw ended in "No conversation found".
backup_transcript() {
  local sid=$1 t d="$BACKUP/$1"
  t=$(transcript_of "$sid") || return 0
  rm -rf "$d.tmp"; mkdir -p "$d.tmp" || return 1
  cp --reflink=auto -p "$t" "$d.tmp/" || return 1
  if [ -d "${t%.jsonl}" ]; then cp -a --reflink=auto "${t%.jsonl}" "$d.tmp/" || return 1; fi
  printf '%s\n' "$t" > "$d.tmp/path"
  rm -rf "$d"; mv "$d.tmp" "$d"
}

# Put a missing transcript back from freeze's copy. Fails when it is missing and there is no copy.
restore_transcript() {
  local sid=$1 d="$BACKUP/$1" t
  transcript_of "$sid" >/dev/null && return 0
  [ -f "$d/$sid.jsonl" ] && [ -f "$d/path" ] || return 1
  t=$(cat "$d/path"); mkdir -p "$(dirname "$t")" || return 1
  cp --reflink=auto -p "$d/$sid.jsonl" "$t" || return 1
  if [ -d "$d/$sid" ] && [ ! -e "${t%.jsonl}" ]; then cp -a --reflink=auto "$d/$sid" "${t%.jsonl}"; fi
  return 0
}

# Copies of thawed sessions stay 7 days, in case the resume failed for another reason.
prune_backups() {
  local d
  for d in "$BACKUP"/*/thawed; do
    [ -e "$d" ] && [ -n "$(find "$d" -mtime +7 2>/dev/null)" ] && rm -rf "${d%/thawed}"
  done
  return 0
}

# Back up the transcripts of a frozen space that has no copy yet (spaces frozen before copies).
backup_space() {
  local f="$STATE/$1.json" sid n=0
  [ -f "$f" ] || die "this space is not frozen"
  for sid in $(jq -r '.terminals[].session // empty' "$f"); do
    [ -f "$BACKUP/$sid/$sid.jsonl" ] && continue
    backup_transcript "$sid" && [ -f "$BACKUP/$sid/$sid.jsonl" ] && n=$((n + 1))
  done
  jq -cn --argjson n "$n" --arg m "$(for sid in $(jq -r '.terminals[].session // empty' "$f"); do
    [ -f "$BACKUP/$sid/$sid.jsonl" ] || transcript_of "$sid" >/dev/null || echo "$sid"; done)" \
    '{copied:$n, missing:($m | split("\n") | map(select(. != "")))}'
}

plan() {
  local space=$1 addrs a
  mkdir -p "$STATE"
  addrs=$("$HC" ls --json --label "herdr.space=$space" 2>/dev/null | jq -r '.terminals[].address') || die "hc ls failed"
  # Finished terminals too: a job keeps running after the shell that started it has exited.
  local all
  all=$("$HC" ls --all --json --label "herdr.space=$space" 2>/dev/null | jq -r '.terminals[].address') || die "hc ls --all failed"
  JOBS=$(for a in $all; do
    printf '%s %s\n' "$a" "$("$HC" get "$a" --json 2>/dev/null </dev/null | jq -r 'if .state == "live" then (.pid // "-") else "-" end')"; done | space_jobs) \
    && jq -e 'type == "object"' <<<"$JOBS" >/dev/null || die "the scan for jobs left running failed"
  # `jobs` (top level): every left-behind job of the space, with those of finished terminals.
  for a in $addrs; do describe "$a"; done | jq -s --arg s "$space" --argjson j "$JOBS" '
    [.[].address] as $live
    | {space:$s, terminals:.,
       jobs:([.[] | (.name // .address) as $n | (.jobs // [])[] | "\($n): \(.)"]
             + [$j | to_entries[] | select(.key as $k | $live | index($k) | not) | .key as $k | .value[] | "\($k) (finished): \(.)"])}'
}

# The foreground is back to the terminal's own shell, and that shell runs nothing.
idle_shell() {
  local g tpid; g=$("$HC" get "$1" --json 2>/dev/null) || return 0
  [ "$(jq -r .state <<<"$g")" = live ] || return 0
  tpid=$(jq -r '.pid // 1' <<<"$g")
  [ "$(jq -r '.foreground.pid // 0' <<<"$g")" = "$tpid" ] && [ -z "$(pgrep -P "$tpid")" ]
}

# Signal a process and everything under it, children first (never its process group: in a
# herdr-app terminal that group holds the terminal's own shell too).
signal_tree() {
  local sig=$1 p; shift
  for p in $(descendants "$1" | tac) "$1"; do kill "-$sig" "$p" 2>/dev/null; done
}

wait_idle() {
  local i
  for ((i = 0; i < $2 * 5; i++)); do idle_shell "$1" && return 0; sleep 0.2; done
  return 1
}

# Stop one program and leave its shell. Claude gets SIGTERM, which it handles like /exit
# (SessionEnd hooks run); typing /exit could land on a draft the person left in its input.
stop_one() {
  local e=$1 addr pid cpid sid
  addr=$(jq -r .address <<<"$e"); pid=$(jq -r '.pid // empty' <<<"$e"); cpid=$(jq -r '.claude_pid // empty' <<<"$e")
  sid=$(jq -r '.session // empty' <<<"$e")
  [ -n "$pid" ] || return 0
  if [ -n "$cpid" ]; then kill -TERM "$cpid" 2>/dev/null && TERM_SENT=1; else kill -TERM "$pid" 2>/dev/null && TERM_SENT=1; fi
  if [ "${FREEZE_GRACEFUL:-0}" = 1 ]; then
    wait_idle "$addr" "$TERM_WAIT" || return 1
  else
    wait_idle "$addr" "$TERM_WAIT" || { TERM_SENT=1; signal_tree TERM "$pid"; wait_idle "$addr" 5; } \
      || { signal_tree KILL "$pid"; wait_idle "$addr" 3; } || return 1
  fi
  # claude-persist must not bring a frozen session back after a reboot.
  if [ -n "$sid" ]; then
    for f in "$PERSIST_DIR/$sid"@*.json; do [ -e "$f" ] && rm -f "$f"; done
    backup_transcript "$sid" || echo "freeze.sh: no copy of the transcript of $sid" >&2
  fi
  return 0
}

# The space as this machine's herdr-app window shows it (tabs, panes), or nothing without a window.
app_space() { "$APP" ls 2>/dev/null | jq -c --arg s "$1" '.spaces[]? | select(.id == $s and .machine == null)'; }
app_do() { "$APP" do "$1" "$2" 2>/dev/null; }

# Swap the space's idle shells for one Frozen tab. Only after that tab exists: closing the last
# pane of a space would close the space.
hide_shells() {
  local space=$1 f="$STATE/$1.json" sp tab addr pane
  sp=$(app_space "$space"); [ -n "$sp" ] || return 0
  tab=$(app_do tab.new "$(jq -cn --arg s "$space" '{space:$s, name:"Frozen", mod:"helm", props:{part:"frozen", space:$s}, focus:false}')" | jq -r '.tab // empty')
  [ -n "$tab" ] || return 0
  jq --argjson sp "$sp" --arg t "$tab" '. + {frozen_tab:$t, tabs:[$sp.tabs[] | {id, name}]}' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
  while read -r addr pane; do
    [ -n "$pane" ] && idle_shell "$addr" && app_do pane.close "$(jq -cn --arg p "$pane" '{pane:$p}')" >/dev/null
  done < <(jq -r '.tabs[].terminals[] | "\(.terminal) \(.pane)"' <<<"$sp")
  return 0
}

# After a full thaw: name the tabs again, put them back in order (a terminal comes back into its old tab id, unnamed)
# and close the Frozen tab.
show_shells() {
  local f=$1 tab ids i x
  tab=$(jq -r '.frozen_tab // empty' "$f"); [ -n "$tab" ] || return 0
  ids=$(jq -r '[.terminals[].tab // empty] | unique | join(" ")' "$f")
  for ((i = 0; i < 25; i++)); do
    "$APP" ls 2>/dev/null | jq -e --arg ids "$ids" '[.spaces[]?.tabs[]?.id] as $have | ($ids | split(" ") | map(select(. != ""))) - $have | length == 0' >/dev/null && break
    sleep 0.2
  done
  while IFS= read -r x; do
    app_do tab.rename "$x" >/dev/null
  done < <(jq -c '.tabs[]? | select((.name // "") != "" and (.name | test("^[0-9]+$") | not)) | {id, name}' "$f")
  # Back in their old order (the terminals come back in whatever order they start). tab.move counts from 1.
  while IFS= read -r x; do
    app_do tab.move "$x" >/dev/null
  done < <(jq -c --argjson have "$("$APP" ls 2>/dev/null | jq -c '[.spaces[]?.tabs[]?.id]' || echo '[]')" \
    '[.tabs[]? | select(.id as $i | $have | index($i))] | to_entries[] | {id:.value.id, index:(.key + 1)}' "$f")
  app_do tab.close "$(jq -cn --arg t "$tab" '{id:$t}')" >/dev/null
  return 0
}

# The jobs a plan shows, as one line ("name: comm (pid), ..."), or nothing.
jobs_of() {
  jq -r '(.jobs // []) | join("; ")' <<<"$1"
}

freeze() {
  local space=$1 name=${2:-} p busy e out=() failed=()
  [ -f "$STATE/$space.json" ] && die "this space is already frozen"
  [[ "$TERM_WAIT" =~ ^[0-9]+$ ]] && [ "$TERM_WAIT" -ge 1 ] || die "FREEZE_TERM_WAIT must be a whole number of seconds, 1 or more"
  p=$(plan "$space") || { echo "$p"; exit 1; }
  busy=$(busy_in "$p")
  [ -z "$busy" ] || die "not frozen: still busy: $busy"
  [ "$(jq '[.terminals[] | select(.kind != "shell")] | length' <<<"$p")" -gt 0 ] || die "nothing runs in this space"
  local jobs
  jobs=$(jobs_of "$p")
  [ -z "$jobs" ] || [ "${FREEZE_FORCE:-0}" = 1 ] || die "not frozen: a job started in this space still runs: $jobs (FREEZE_FORCE=1 freezes anyway)"
  local bg=() why who cpid sid
  # Waiters of the Claudes (PID:START), stopped after the freeze if they outlive their Claude.
  WAITERS=$(mktemp "${TMPDIR:-/var/tmp}/freeze-waiters.XXXXXX")
  trap 'rm -f "$WAITERS"' EXIT
  while IFS=$'\t' read -r who cpid sid; do
    why=$(background_work "$cpid" "$sid" "$WAITERS"); [ -z "$why" ] || bg+=("$who: ${why//$'\n'/; $who: }")
  done < <(jq -r '.terminals[] | select(.kind == "claude") | [(.name // .address), (.claude_pid // ""), (.session // "")] | @tsv' <<<"$p")
  if [ ${#bg[@]} -gt 0 ]; then
    local list=${bg[0]} i
    for i in "${bg[@]:1}"; do list+="; $i"; done
    die "not frozen: a freeze would lose background work: $list (FREEZE_FORCE=1 freezes anyway)"
  fi
  local why who compacted=() nocompact=()
  COMPACT_DEADLINE=$(( $(date +%s) + COMPACT_WAIT ))
  while IFS= read -r e; do
    why=$(compact_reason "$e"); [ -n "$why" ] || continue
    who=$(jq -r '.name // .address' <<<"$e")
    if compact_one "$e"; then compacted+=("$who"); echo "freeze.sh: compacted $who ($why)" >&2
    else nocompact+=("$who"); echo "freeze.sh: could not compact $who ($why); freezing it as it is" >&2; fi
  done < <(jq -c '.terminals[]' <<<"$p")
  # Again after a compaction: the plan is read fresh, and someone may have started a turn meanwhile.
  if [ ${#compacted[@]} -gt 0 ] || [ ${#nocompact[@]} -gt 0 ]; then
    p=$(plan "$space") || { echo "$p"; exit 1; }
    busy=$(busy_in "$p")
    [ -z "$busy" ] || die "not frozen: still busy after compacting: $busy"
    jobs=$(jobs_of "$p")
    [ -z "$jobs" ] || [ "${FREEZE_FORCE:-0}" = 1 ] || die "not frozen: a job started in this space still runs: $jobs"
  fi
  # The caller's last word, right before the first TERM: nothing has been stopped yet.
  if [ -n "${FREEZE_PRECHECK:-}" ]; then
    local pre
    pre=$(bash -c "$FREEZE_PRECHECK" 2>&1) || die "not frozen: no longer quiet: $pre"
  fi
  if [ -n "$AGREED" ]; then
    # Read everything fresh: the precheck may have taken long, and this session is working.
    p=$(plan "$space") || { echo "$p"; exit 1; }
    jq -e --arg a "$AGREED" --arg s "$AGREED_SID" '[.terminals[] | select(.kind != "shell")]
      | length == 1 and .[0].kind == "claude" and .[0].address == $a and .[0].session == $s
        and (.[0].claude_pid | type == "number") and .[0].status != "blocked"' <<<"$p" >/dev/null \
      || die "not frozen: FREEZE_AGREED needs session $AGREED_SID in terminal $AGREED as the only program of this space, with no open question"
    jobs=$(jobs_of "$p"); [ -z "$jobs" ] || die "not frozen: a job started in this space still runs: $jobs"
    echo "freeze.sh: $AGREED agreed to a stop in the middle of a turn ($AGREED_ID)" >&2
  fi
  local lost
  lost=$(jq -r '[.terminals[] | select(.kind != "shell" and (.resume // "") == "") | .name // .address] | join(", ")' <<<"$p")
  [ -z "$lost" ] || [ -z "$AGREED" ] || die "not frozen: no resume command for $lost"
  mkdir -p "$STATE/plans" && printf '%s\n' "$p" > "$STATE/plans/$space.json.tmp" \
    && mv "$STATE/plans/$space.json.tmp" "$STATE/plans/$space.json" || die "not frozen: could not save the resume commands"
  # Its work once more, as the last thing before the TERM.
  if [ -n "$AGREED" ]; then
    cpid=$(jq -er '.terminals[] | select(.kind == "claude") | .claude_pid' <<<"$p") || die "not frozen: no process id for $AGREED"
    why=$(background_work "$cpid" "$AGREED_SID" "$WAITERS") || die "not frozen: could not look at the work of $AGREED"
    [ -z "$why" ] || die "not frozen: $AGREED started work just now: $why"
  fi
  while IFS= read -r e; do
    if stop_one "$e"; then
      "$HC" label "$(jq -r .address <<<"$e")" "herdr.frozen=$(jq -r .kind <<<"$e")" >/dev/null 2>&1
      out+=("$e")
    else
      failed+=("$(jq -r '.name // .address' <<<"$e")")
    fi
  done < <(jq -c '.terminals[] | select(.kind != "shell")' <<<"$p")
  # A waiter that outlived its Claude (a shell Claude did not take down with it) would wait on
  # with nobody to read it: stop it, only while its start time still matches (claude-bg stop).
  # Only the waiters of a Claude that has ended: a Claude that failed to stop keeps its own.
  if [ -s "$WAITERS" ]; then
    local stopped wcp wspec wl=()
    while read -r wcp wspec; do [ -d "/proc/$wcp" ] || wl+=("$wspec"); done < <(sort -u "$WAITERS")
    [ ${#wl[@]} -eq 0 ] || { stopped=$("$CLAUDE_BG" stop "${wl[@]}" 2>&1) && echo "freeze.sh: waiters stopped: $stopped" >&2; }
  fi
  if [ ${#out[@]} -gt 0 ]; then
    printf '%s\n' "${out[@]}" | jq -s --arg s "$space" --arg n "$name" --arg at "$(date -Is)" \
      '{space:$s, name:$n, frozen_at:$at, wake_at:([.[].wake_at // empty] | min),
        terminals:[.[] | del(.pid, .claude_pid, .status)]}' > "$STATE/$space.json.tmp" \
      && mv "$STATE/$space.json.tmp" "$STATE/$space.json"
    hide_shells "$space"
  fi
  jq -cn --argjson n "${#out[@]}" --arg f "${failed[*]:-}" --args '{frozen:$n, failed:($f | split(" ") | map(select(. != ""))),
    compacted:$ARGS.positional}' "${compacted[@]}"
  [ -f "$STATE/$space.json" ] && return 0
  echo "freeze.sh: nothing was saved as frozen; the resume commands are in $STATE/plans/$space.json" >&2
  return 1
}

# A new shell for a thawed program, in its old space and tab, named as before when the name is
# free. Prints its address.
thaw_shell() {
  local space=$1 name=$2 tab=$3 cwd=$4 kind=$5 target=""
  local -a lbl=(--label "herdr.space=$space"); [ -n "$tab" ] && lbl+=(--label "herdr.tab=$tab")
  [ "$name" = null ] && name=""
  [ -n "$name" ] && target=$("$HC" run --json --bg --keep --no-parent --name "$name" --cwd "${cwd:-$HOME}" "${lbl[@]}" 2>/dev/null | jq -r '.address // empty')
  [ -n "$target" ] || target=$("$HC" run --json --bg --keep --no-parent --cwd "${cwd:-$HOME}" "${lbl[@]}" 2>/dev/null | jq -r '.address // empty')
  [ -n "$target" ] || return 1
  # The new shell belongs to the frozen space until the program runs in it.
  "$HC" label "$target" "herdr.frozen=$kind" >/dev/null 2>&1
  sleep 1
  echo "$target"
}

# 0: hc says the terminal is gone (not live, or no such terminal). 1: live. 2: could not tell.
term_gone() {
  local g rc
  g=$("$HC" get "$1" --json 2>&1); rc=$?
  if [ "$rc" = 0 ]; then
    case "$(jq -r '.state // empty' <<<"$g" 2>/dev/null)" in
      live) return 1 ;; "") return 2 ;; *) return 0 ;;
    esac
  fi
  [ "$rc" = 3 ] && [ "$(jq -r '.error.kind // empty' <<<"$g" 2>/dev/null)" = not_found ] && return 0
  return 2
}

# Start one saved program again: in its terminal when that is still an idle shell of this space,
# else in a new shell in the same tab.
# THAW_ADDR is the terminal it used, so a program that stays frozen is saved with its new address.
thaw_one() {
  local space=$1 e=$2 name tab cwd resume g target="" kind sid
  THAW_ADDR=""; THAW_ERR=""
  kind=$(jq -r '.kind // "program"' <<<"$e")
  sid=$(jq -r '.session // empty' <<<"$e")
  # Resuming a session whose transcript is gone only prints "No conversation found": keep it frozen.
  if [ "$kind" = claude ] && [ -n "$sid" ] && ! restore_transcript "$sid"; then
    THAW_ERR="the transcript of Claude session $sid is gone and freeze has no copy"
    return 1
  fi
  name=$(jq -r .name <<<"$e"); tab=$(jq -r '.tab // empty' <<<"$e"); cwd=$(jq -r '.cwd // empty' <<<"$e")
  resume=$(jq -r .resume <<<"$e")
  # Made again now, so a /loop's prompt counts from now.
  if [ "$(jq -r '.persist // empty | type' <<<"$e")" = object ] && [ -f "$PERSIST_SH" ]; then
    local fresh
    jq '.persist' <<<"$e" > "$STATE/.entry.$$"
    fresh=$(bash "$PERSIST_SH" resume-cmd "$STATE/.entry.$$" 2>/dev/null)
    rm -f "$STATE/.entry.$$"
    [ -n "$fresh" ] && resume=$fresh
  fi
  # By name (herdr-app terminals have none), else by address: hc keeps both across a core restart.
  local key=$name; [ "$key" = null ] || [ -z "$key" ] && key=$(jq -r .address <<<"$e")
  if g=$("$HC" get "$key" --json 2>/dev/null) && [ "$(jq -r .state <<<"$g")" = live ] \
    && [ "$(jq -r '.labels["herdr.space"] // empty' <<<"$g")" = "$space" ]; then
    idle_shell "$key" || return 1   # someone runs something there now: leave it
    target=$(jq -r .address <<<"$g")
  else
    target=$(thaw_shell "$space" "$name" "$tab" "$cwd" "$kind") || return 1
    THAW_ADDR=$target
  fi
  # The label goes before this returns, so every window shows the space thawed at once.
  "$HC" label "$target" "herdr.frozen=" >/dev/null 2>&1
  # The pane's shell may be fish, and a resume command is bash syntax (claude-persist quotes a
  # /goal as $'...', which fish rejects). So the command goes in a bash script, and the shell
  # only gets "bash <path>", which reads the same in every shell.
  # Named after the session (or terminal), with only safe characters: never a path from the id.
  local rn; rn=$(jq -r '.session // .address' <<<"$e"); rn=${rn//[^A-Za-z0-9_-]/_}
  local run="$STATE/run/$rn.sh"
  mkdir -p "$STATE/run" && printf '#!/bin/bash\n%s\n' "$resume" > "$run" || { THAW_ERR="cannot write $run"; return 1; }
  local sent=0
  "$HC" send "$target" "bash $(printf %q "$run")" >/dev/null 2>&1 && sent=1
  # A reused terminal can still read as live while its shell is closing (a freeze followed at
  # once by a thaw): then the send fails, or the terminal is gone right after. Start a new shell,
  # but after a send that worked only when hc says the terminal is really gone: a failed hc get
  # alone must not start the program a second time.
  if [ -z "$THAW_ADDR" ] && { [ "$sent" = 0 ] || { sleep 0.5; term_gone "$target"; }; }; then
    "$HC" label "$target" "herdr.frozen=" >/dev/null 2>&1
    target=$(thaw_shell "$space" "$name" "$tab" "$cwd" "$kind") || { THAW_ERR="no new terminal after $target closed"; return 1; }
    THAW_ADDR=$target
    "$HC" label "$target" "herdr.frozen=" >/dev/null 2>&1
    sent=0; "$HC" send "$target" "bash $(printf %q "$run")" >/dev/null 2>&1 && sent=1
  fi
  if [ "$sent" = 0 ]; then
    "$HC" label "$target" "herdr.frozen=$kind" >/dev/null 2>&1
    THAW_ADDR=$target
    THAW_ERR="hc send to $target failed"
    return 1
  fi
  if [ -n "$sid" ] && [ -d "$BACKUP/$sid" ]; then touch "$BACKUP/$sid/thawed"; fi
}

thaw() {
  local space=$1 f="$STATE/$1.json" e left=() errs=() n=0
  [ -f "$f" ] || die "this space is not frozen"
  while IFS= read -r e; do
    if thaw_one "$space" "$e"; then n=$((n + 1))
    else
      if [ -n "$THAW_ADDR" ]; then left+=("$(jq -c --arg a "$THAW_ADDR" '.address = $a' <<<"$e")")
      else left+=("$e"); fi
      [ -n "$THAW_ERR" ] && errs+=("$(jq -r '.name // .address' <<<"$e"): $THAW_ERR")
    fi
  done < <(jq -c '.terminals[]' "$f")
  prune_backups
  if [ ${#left[@]} -eq 0 ]; then
    # Nothing here is frozen now: no terminal of the space may keep the label.
    local t
    for t in $("$HC" ls --json --label "herdr.space=$space" 2>/dev/null | jq -r '.terminals[].address'); do
      [ -n "$("$HC" get "$t" --json 2>/dev/null | jq -r '.labels["herdr.frozen"] // empty')" ] && "$HC" label "$t" "herdr.frozen=" >/dev/null 2>&1
    done
    show_shells "$f"
    mv "$f" "$STATE/.thawed-$1-$(date +%Y%m%d-%H%M%S).json"
  else
    printf '%s\n' "${left[@]}" | jq -s --slurpfile old "$f" '$old[0] + {terminals:., wake_at:([.[].wake_at // empty] | min)}' > "$f.tmp" && mv "$f.tmp" "$f"
  fi
  printf '%s\n' "${errs[@]}" | jq -cR --argjson n "$n" --argjson l "${#left[@]}" -s \
    '{thawed:$n, left:$l, errors:(split("\n") | map(select(. != "")))}'
}

list() {
  mkdir -p "$STATE"
  local f
  for f in "$STATE"/*.json; do
    [ -e "$f" ] || continue
    jq -c '{space, name, frozen_at, wake_at:(.wake_at // null), count:(.terminals | length), addresses:[.terminals[].address]}' "$f"
  done | jq -s .
}

# What background work would block a freeze of SPACE, without freezing (a dry run of that check).
background() {
  local p who cpid sid why items=()
  p=$(plan "$1") || { echo "$p"; exit 1; }
  WAITERS=$(mktemp "${TMPDIR:-/var/tmp}/freeze-waiters.XXXXXX"); trap 'rm -f "$WAITERS"' EXIT
  while IFS=$'\t' read -r who cpid sid; do
    why=$(background_work "$cpid" "$sid" "$WAITERS")
    [ -z "$why" ] || items+=("$(jq -cR --arg t "$who" '{terminal:$t, why:.}' <<<"$why")")
  done < <(jq -r '.terminals[] | select(.kind == "claude") | [(.name // .address), (.claude_pid // ""), (.session // "")] | @tsv' <<<"$p")
  printf '%s\n' "${items[@]}" | jq -sc --arg s "$1" --argjson w "$(wc -l <"$WAITERS")" \
    --argjson bg "$([ -n "$CLAUDE_BG" ] && [ -x "$CLAUDE_BG" ] && echo true || echo false)" \
    '{space:$s, blocking:map(select(. != null)), waiters:$w, claude_bg:$bg}'
}

# One freeze or thaw of a space at a time (helm, space-wake and a person may all try at once).
lock() {
  mkdir -p "$STATE"; exec 9>"$STATE/.lock-$1"
  flock -w 900 9 || die "another freeze or thaw of this space is still running"
}

case "${1:-}" in
  plan) plan "${2:?space id}" ;;
  background) background "${2:?space id}" ;;
  freeze) lock "${2:?space id}"; freeze "$2" "${3:-}" ;;
  thaw) lock "${2:?space id}"; thaw "$2" ;;
  backup) backup_space "${2:?space id}" ;;
  list) list ;;
  version) echo "$VERSION" ;;
  features) echo "$FEATURES" ;;
  *) sed -n '2,35p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
