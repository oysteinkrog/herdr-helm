// Scheduled agents (agent-run, in Oystein's dotfiles). agent-run labels the agent's terminal
// herdr.agent=<name>, herdr.agent-state=running|open|waiting, herdr.agent-next-run="YYYY-MM-DD
// HH:MM" (Oslo time) and herdr.agent-last-result, and keeps the same in a status file that
// `agent-schedule status` reports. herdr-core syncs labels between machines, so a space on
// another machine shows its tag too.
//
// Between runs a scheduled space keeps no shell: it shows a Scheduled tab (parts/scheduled.js)
// instead, the way a frozen space shows the Frozen tab. The window keeps that tab (one per
// space) and closes the agent's idle shell once a run has ended. agent-run starts a new shell in
// the space for the next run, and herdr-app gives it a tab of its own. Without a window nothing
// closes the shell, and agent-run reuses it.
//
// From the space-folders mod's scheduled-space code (ours). Changed for helm: a module of its
// own, the status mirror, and the Scheduled tab. space-folders (the krog layout) keeps a copy of
// this logic; change both.
import { exec } from "herdr";
import { FOREIGN, read, write } from "../lib/store.js";
import { localId } from "../lib/names.js";

export const TAB_NAME = "Scheduled";

// One machine's `agent-schedule status` folded into the mirror, replacing that machine's entries.
// Mirror: app space id ("box/sp1" for another machine) -> { agent, machine, state, next, last }.
export function mergeStatus(mirror, machine, list) {
  const out = Object.fromEntries(Object.entries(mirror ?? {}).filter(([, v]) => (v.machine ?? null) !== machine));
  for (const s of list) {
    if (!s?.space || !s.agent) continue;
    out[(machine ? `${machine}/` : "") + s.space] = {
      agent: s.agent, machine, state: s.state ?? "waiting", next: s.next_run ?? "", last: s.last_result ?? "",
    };
  }
  return out;
}

// Every machine's agent-schedule, read in the background. A machine that does not answer, or
// has no agent-schedule, keeps what it had. Each answer goes into the mirror as it comes, so a
// slower read that started earlier never puts back another machine's older entries.
export async function loadStatus(machineNames) {
  let wrote = false;
  for (const m of [null, ...machineNames]) {
    const r = await exec("bash", ["-c", '"$HOME/bin/agent-schedule" status 2>/dev/null'], { on: m, timeout: 30000 }).catch(() => null);
    let list = null;
    try { list = r?.code === 0 ? JSON.parse(r.stdout) : null; } catch { list = null; }
    if (Array.isArray(list)) wrote = write(FOREIGN.schedule, mergeStatus(read(FOREIGN.schedule, {}), m, list)) || wrote;
  }
  return wrote;
}

// App space id -> { agent, state, next, last, machine, terminal }: the mirror, with the labels of
// a live agent terminal on top (they change first).
export function scheduledSpaces(terms, mirror = {}) {
  const by = new Map(Object.entries(mirror ?? {}).map(([id, v]) => [id, { ...v, terminal: null }]));
  for (const t of terms) {
    if (t.state !== "live") continue;
    const l = t.labels, sp = l?.["herdr.space"];
    if (!sp || !l["herdr.agent"]) continue;
    const slash = t.address.indexOf("/");
    const id = slash > 0 ? `${t.address.slice(0, slash)}/${sp}` : sp;
    by.set(id, {
      ...(by.get(id) ?? {}),
      agent: l["herdr.agent"], state: l["herdr.agent-state"] ?? "waiting", next: l["herdr.agent-next-run"] || by.get(id)?.next || "",
      last: l["herdr.agent-last-result"] || by.get(id)?.last || "", machine: slash > 0 ? t.address.slice(0, slash) : null, terminal: t.address,
    });
  }
  return by;
}

// The Scheduled tabs of a space: tabs named "Scheduled" with no terminal in them, whose listed
// panes are all helm's (whether panes() lists a mod pane of another machine's space is not
// relied on, so a tab with no listed pane counts too).
export function scheduledTabs(space, paneList) {
  return (space.tabs ?? []).filter((tab) => tab.name === TAB_NAME
    && paneList.every((p) => p.tab !== tab.id || (!p.terminal && p.mod === "helm")))
    .map((tab) => tab.id).sort();
}

// When this window last added a Scheduled tab to each space: at most one every 5 minutes, so a
// tab the window cannot see is never added again and again.
const added = new Map();
export const ADD_EVERY_MS = 5 * 60 * 1000;

// What the window does for scheduled spaces, given the spaces, panes and terminals it shows:
//   tab.new    a space with no Scheduled tab gets one (not shown, not focused)
//   tab.close  a second Scheduled tab (two windows added one at once) goes; the first id stays
//   pane.close the agent's shell goes when its state is waiting and agent-run marked it done
//              (herdr.agent-done=1: the run ended and nothing ran in the shell), it still runs
//              nothing (the shell is the foreground program), it is not focused or the tab on
//              show, and all that was so at the last check too. agent-run takes the done mark
//              back and marks the state running before it types into the shell.
// `idle` is the set of panes that were closable at the last check; the result has the new one.
export function scheduleActions(spaceList, paneList, terms, sched, idle = new Set(), now = Date.now()) {
  const actions = [], nextIdle = new Set();
  const byAddr = new Map(terms.map((t) => [t.address, t]));
  for (const s of spaceList) {
    if (!sched.has(s.id)) continue;
    const tabs = scheduledTabs(s, paneList);
    if (!tabs.length) {
      if (now - (added.get(s.id) ?? -Infinity) < ADD_EVERY_MS) continue;
      added.set(s.id, now);
      actions.push({ type: "tab.new", args: { space: s.id, name: TAB_NAME, mod: "helm", props: { part: "scheduled", space: localId(s) }, focus: false } });
      continue;
    }
    for (const id of tabs.slice(1)) actions.push({ type: "tab.close", args: { id, confirmed: true } });
    const tabIds = new Set((s.tabs ?? []).map((t) => t.id));
    const shown = new Set(s.active ? (s.tabs ?? []).filter((t) => t.active).map((t) => t.id) : []);
    for (const p of paneList) {
      if (!p.terminal || !tabIds.has(p.tab) || p.focused || shown.has(p.tab)) continue;
      const t = byAddr.get(p.terminal);
      const l = t?.labels ?? {};
      if (t?.state !== "live" || !l["herdr.agent"] || l["herdr.agent-state"] !== "waiting" || l["herdr.agent-done"] !== "1") continue;
      if (!p.program?.shell || p.status) continue;
      nextIdle.add(p.pane);
      if (idle.has(p.pane)) actions.push({ type: "pane.close", args: { pane: p.pane } });
    }
  }
  return { actions, idle: nextIdle };
}

// The short tag after the clock: "running", "open" (left open after a run), or the next run
// ("17:00" today, "sun 10:00" later). The weekday comes from a fixed list: toLocaleDateString in
// the window's script engine ignores the weekday option and gives the whole date.
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
export function scheduleTag(s, now = new Date()) {
  if (s.state === "running") return "running";
  if (s.state === "open") return "open";
  if (!s.next) return "scheduled";
  return when(s.next, now);
}

// "YYYY-MM-DD HH:MM" as "17:00" today, else "fri 08:00".
export function when(stamp, now = new Date()) {
  const [d, hm] = stamp.split(" ");
  const iso = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  if (d === iso(now)) return hm;
  const [y, m, dd] = d.split("-").map(Number);
  return `${WEEKDAYS[new Date(y, m - 1, dd).getDay()]} ${hm}`;
}

// Start one run now, on the agent's machine; agent-run detaches at once.
export async function runNow(machine, agent, why = "woken early by Oystein") {
  const r = await exec("bash", ["-c", 'exec "$HOME/bin/agent-run" "$0" --why "$1"', agent, why], { on: machine, timeout: 30000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `agent-run ${agent} failed`);
}
