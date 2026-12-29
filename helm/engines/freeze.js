// Freeze and Thaw of whole spaces. The work is done by bin/freeze.sh on the machine that owns the
// space; it puts the label herdr.frozen on every terminal it stops and keeps its state in
// ~/.local/state/space-freeze/ there. herdr-core syncs labels between machines and terminals()
// is live, so the labels are the main source. The state files, mirrored in shared "helm.freeze"
// ({ spaceId: { count, at, addresses } }), are the fallback for a frozen terminal that is gone.
//
// From the space-freeze mod and herdr-space-folders' frozen-space code (ours, and MIT, see
// NOTICE). Changed for helm: one module, the script inside helm, and a version check.
import { exec, appHome, shared, notify, spaces, panes, terminals, run } from "herdr";
import { KEYS, read, write, update } from "../lib/store.js";

export const SCRIPT_VERSION = "2";

// Frozen spaces as app space ids ("box/sp1" for another machine). A label on a live terminal
// counts; the mirror counts only when a terminal it lists is no longer live, so an old copy of
// it never shows a space as frozen while its terminals live.
export function frozenSpaces(terms, mirror) {
  const frozen = new Set(), live = new Set();
  for (const t of terms) {
    if (t.state !== "live") continue;
    live.add(t.address);
    const sp = t.labels?.["herdr.space"];
    if (!sp || !t.labels?.["herdr.frozen"]) continue;
    const slash = t.address.indexOf("/");
    frozen.add(slash > 0 ? `${t.address.slice(0, slash)}/${sp}` : sp);
  }
  for (const [id, f] of Object.entries(mirror ?? {})) {
    if (frozen.has(id)) continue;
    const m = id.includes("/") ? id.split("/")[0] : null;
    if ((f?.addresses ?? []).some((a) => !live.has(m ? `${m}/${a}` : a))) frozen.add(id);
  }
  return frozen;
}

// Frozen terminals by address: every live terminal with the herdr.frozen label (later, for the
// agent and tab rows; PLAN.md 2.7).
export function frozenTerminals(terms) {
  return new Set(terms.filter((t) => t.state === "live" && t.labels?.["herdr.frozen"]).map((t) => t.address));
}

const scriptFor = (machine) => (machine
  ? '"${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/helm/bin/freeze.sh"'
  : `"${appHome()}/mods/helm/bin/freeze.sh"`);

// One machine's `freeze.sh list` folded into the mirror, replacing that machine's entries.
export function mergeList(mirror, machine, list) {
  const out = Object.fromEntries(Object.entries(mirror ?? {}).filter(([id]) => (id.includes("/") ? id.split("/")[0] : null) !== machine));
  for (const f of list) out[(machine ? `${machine}/` : "") + f.space] = { count: f.count, at: f.frozen_at, addresses: f.addresses ?? [] };
  return out;
}

// freeze.sh on a machine; resolves with its JSON output or throws with its error. Freeze may
// first compact a big Claude context (a minute or more), so it gets 15 minutes.
export async function freezeSh(machine, ...args) {
  const r = await exec("bash", ["-c", `bash ${scriptFor(machine)} "$@"`, "freeze.sh", ...args], { on: machine, timeout: args[0] === "freeze" ? 900000 : 120000 });
  if (args[0] === "version") {
    if (r.code !== 0) throw new Error(`helm is not installed on ${machine ?? "this computer"}: no freeze.sh there`);
    return r.stdout.trim();
  }
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
  if (r.code !== 0 || out === null) throw new Error(out?.error ?? (r.stderr.trim() || `freeze.sh ${args[0]} failed`));
  return out;
}

// Freeze and Thaw only run when the script on that machine is the version this helm expects:
// the office and the other desktop each run their own copy.
export async function checkVersion(machine) {
  const v = await freezeSh(machine, "version");
  if (v !== SCRIPT_VERSION) throw new Error(`freeze.sh on ${machine ?? "this computer"} is version ${v}, this helm needs ${SCRIPT_VERSION}: install the same helm there`);
}

// Every change made here bumps a revision, so a slower background read that started before it
// can tell its result is older and drop it.
export const bump = () => write(KEYS.freezeRev, (shared(KEYS.freezeRev) ?? 0) + 1);

// Re-read one machine's frozen spaces into the mirror.
export async function refresh(machine) {
  const list = await freezeSh(machine, "list");
  write(KEYS.freeze, mergeList(read(KEYS.freeze, {}), machine, list));
  bump();
}

// Mark one space frozen or thawed in the mirror at once, before freeze.sh is read again.
export function mark(spaceId, frozen) {
  const mirror = { ...read(KEYS.freeze, {}) };
  if (frozen) mirror[spaceId] = frozen; else delete mirror[spaceId];
  write(KEYS.freeze, mirror);
  bump();
}

// The background read of every machine (the host runs it at start, every 60 s, and when this
// machine's state folder changes). A machine that does not answer keeps what it had.
export async function loadAll(machineNames) {
  const rev = shared(KEYS.freezeRev) ?? 0;
  let mirror = read(KEYS.freeze, {});
  for (const m of [null, ...machineNames]) {
    const r = await exec("bash", ["-c", `bash ${scriptFor(m)} list`], { on: m }).catch(() => null);
    let list = null;
    try { list = r?.code === 0 ? JSON.parse(r.stdout) : null; } catch { list = null; }
    if (list) mirror = mergeList(mirror, m, list);
  }
  if ((shared(KEYS.freezeRev) ?? 0) !== rev) return false;
  return write(KEYS.freeze, mirror);
}

// ---- the Frozen tab, kept by every window ----------------------------------------------------
// freeze.sh swaps a space's idle shells for a Frozen tab only through the window on its own
// machine. A space frozen while that window was closed kept its shells, and every window then
// showed an empty shell in place of the Frozen page. So each window also does it, for every
// frozen space it shows (another machine's too):
//   tab.new    a frozen space with no Frozen tab gets one (not focused); at most once per 5 min
//   pane.close a frozen terminal's pane (label herdr.frozen) once a Frozen tab exists and the
//              terminal is an idle shell (the shell is the foreground program, no status), at
//              this check and the last one (15 s apart). freeze.sh closes these too; thaw starts
//              the programs in new terminals when their shells are gone.
//   tab.close  a second Frozen tab, and a Frozen tab of a space no longer frozen at this check
//              and the last one (a thaw from another machine's window leaves it behind)
export const FROZEN_TAB = "Frozen";
const frozenAdded = new Map();
export const FROZEN_ADD_EVERY_MS = 5 * 60 * 1000;

export function frozenTabs(space, paneList) {
  return (space.tabs ?? []).filter((tab) => tab.name === FROZEN_TAB
    && paneList.every((p) => p.tab !== tab.id || (!p.terminal && p.mod === "helm")))
    .map((tab) => tab.id).sort();
}

export function frozenActions(spaceList, paneList, terms, frozen, last = new Set(), now = Date.now(), localId = (s) => s.id) {
  const actions = [], next = new Set();
  const byAddr = new Map(terms.map((t) => [t.address, t]));
  for (const s of spaceList) {
    const tabs = frozenTabs(s, paneList);
    if (!frozen.has(s.id)) {
      for (const id of tabs) { next.add(`tab:${id}`); if (last.has(`tab:${id}`)) actions.push({ type: "tab.close", args: { id, confirmed: true } }); }
      continue;
    }
    if (!tabs.length) {
      if (now - (frozenAdded.get(s.id) ?? -Infinity) < FROZEN_ADD_EVERY_MS) continue;
      frozenAdded.set(s.id, now);
      actions.push({ type: "tab.new", args: { space: s.id, name: FROZEN_TAB, mod: "helm", props: { part: "frozen", space: localId(s) }, focus: false } });
      continue;
    }
    for (const id of tabs.slice(1)) actions.push({ type: "tab.close", args: { id, confirmed: true } });
    const tabIds = new Set((s.tabs ?? []).map((t) => t.id));
    for (const p of paneList) {
      if (!p.terminal || !tabIds.has(p.tab)) continue;
      const t = byAddr.get(p.terminal);
      if (t?.state !== "live" || !t.labels?.["herdr.frozen"]) continue;
      if (!p.program?.shell || p.status) continue;
      next.add(p.pane);
      if (last.has(p.pane)) actions.push({ type: "pane.close", args: { pane: p.pane } });
    }
  }
  return { actions, idle: next };
}

// ---- Freeze and Thaw in the background ---------------------------------------------------------
// A freeze can take minutes (it may compact a big Claude context first), and the dialog used to
// stay open, modal, until it ended. Now the dialog only queues the job in shared "helm.freeze.jobs"
// and closes; the host runs it and ends it with a toast. shared state outlives the dialog, and
// the host copy (the status bar) outlives every overlay. A job the host had started when it was
// reloaded is not run again (its freeze.sh may still be running): it is dropped after
// JOB_STALE_MS with a note to look at the space.
export const JOB_STALE_MS = 20 * 60 * 1000; // longer than version + freeze + list timeouts (19 min)

export function queueJob(op, space) {
  return update(KEYS.freezeJobs, {}, (jobs) => {
    if (jobs[space.id]) return false;
    jobs[space.id] = { token: `${Date.now()}-${Math.random().toString(36).slice(2)}`, op, name: space.name, machine: space.machine ?? null, local: space.machine ? space.id.slice(space.machine.length + 1) : space.id, at: Date.now(), started: null };
    return true;
  });
}

export const pendingJobs = () => read(KEYS.freezeJobs, {});

export class FreezeJobs {
  constructor({ run = freezeSh, toast = notify, now = () => Date.now() } = {}) {
    this.run = run; this.toast = toast; this.now = now;
    this.mine = new Set(); // jobs this build of the host started
  }

  start(cx) {
    cx.timer.every(1000, (cx) => this.tick(cx));
  }

  tick(cx) {
    const jobs = pendingJobs();
    for (const [id, j] of Object.entries(jobs)) {
      if (j.started && !this.mine.has(id)) {
        if (this.now() - j.started > JOB_STALE_MS) {
          update(KEYS.freezeJobs, {}, (all) => { if (all[id]?.token === j.token) delete all[id]; });
          this.toast({ title: `${j.op === "thaw" ? "Thaw" : "Freeze"} of ${j.name}: no result`, body: "Helm was reloaded while it ran. Look at the space to see whether it finished.", level: "warning" });
        }
        continue;
      }
      if (j.started) continue;
      this.mine.add(id);
      update(KEYS.freezeJobs, {}, (all) => { if (all[id]?.token === j.token) all[id].started = this.now(); });
      cx.spawn(async (cx) => { await this.runJob(id, j, cx); cx.notify(); });
    }
  }

  async runJob(id, j, cx = null) {
    const m = j.machine;
    let toast;
    try {
      await checkVersion(m);
      if (j.op === "freeze") {
        const r = await this.run(m, "freeze", j.local, j.name);
        if (r.frozen > 0) mark(id, { count: r.frozen, at: new Date().toISOString() });
        toast = freezeToast(j.name, r);
        if (r.frozen > 0) await settleFrozen(id, cx);
      } else {
        const r = await this.run(m, "thaw", j.local);
        if (!r.left) mark(id, null);
        toast = thawToast(j.name, r);
      }
    } catch (e) {
      toast = { title: `Could not ${j.op} ${j.name}`, body: String(e.message ?? e), level: "error" };
    }
    await refresh(m).catch(() => null);
    // Clear only this job: a newer one for the same space may have been queued meanwhile.
    update(KEYS.freezeJobs, {}, (all) => { if (all[id]?.token === j.token) delete all[id]; });
    this.mine.delete(id);
    this.toast(toast);
  }
}

// Right after a freeze: give the space its Frozen tab and close its idle shells now, instead of
// waiting for the 15 s pass (two passes, so 15 to 45 s of an empty shell). freeze.sh does this
// itself only through a window on the space's own machine; with that window closed, the shell
// was what the person saw. Up to 10 rounds, 1 s apart; a shell closes once it was idle at two
// rounds in a row.
export async function settleFrozen(id, cx, rounds = 10) {
  let idle = new Set();
  frozenAdded.delete(id); // a fresh freeze always gets its tab, even soon after an earlier one
  for (let i = 0; i < rounds; i++) {
    const list = spaces().filter((s) => s.id === id);
    if (!list.length) return;
    const { actions, idle: next } = frozenActions(list, panes(), terminals(), new Set([id]), idle, Date.now(),
      (s) => (s.machine ? s.id.slice(s.machine.length + 1) : s.id));
    for (const a of actions) run(a.type, a.args);
    // Done when the tab is there and no terminal pane is left in the space. Labels may still be on
    // their way (about 1 s), so an idle shell without one yet keeps the loop going.
    const tabIds = new Set((list[0].tabs ?? []).map((t) => t.id));
    if (frozenTabs(list[0], panes()).length && !panes().some((p) => p.terminal && tabIds.has(p.tab))) return;
    idle = next;
    if (!cx?.sleep) return;
    await cx.sleep(1000);
  }
}

export function freezeToast(name, r) {
  return {
    title: `Froze ${name}`,
    body: r.failed.length ? `${r.frozen} stopped. Could not stop: ${r.failed.join(", ")}.` : `${r.frozen} stopped. The space shows a Frozen tab: open it and press Enter to thaw.`,
    level: r.failed.length ? "warning" : "success",
  };
}

export function thawToast(name, r) {
  return {
    title: `Thawed ${name}`,
    body: r.left ? `${r.thawed} started again. ${r.left} could not start because something else runs in their terminal now: pick Thaw again when it is free.` : `${r.thawed} started again.`,
    level: r.left ? "warning" : "success",
  };
}
