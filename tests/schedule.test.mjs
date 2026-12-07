import { test } from "node:test";
import assert from "node:assert/strict";
import { resetHerdr } from "./herdr-stub.mjs";
import { mergeStatus, loadStatus, scheduledSpaces, scheduledTabs, scheduleActions, scheduleTag, runNow } from "../helm/engines/schedule.js";
import { shortResult } from "../helm/parts/scheduled.js";
import { FOREIGN } from "../helm/lib/store.js";

const H = globalThis.__herdr;
const st = (space, agent, extra = {}) => ({ space, agent, state: "waiting", next_run: "2026-12-01 16:00", last_result: "14:12 done in 3 min, session 3091ea32-1547-4b95-b69f-1a4adbc9767f ended", ...extra });
const term = (address, space, labels = {}, state = "live") => ({ address, state, labels: { "herdr.space": space, ...labels } });
const shellPane = (pane, tab, terminal, extra = {}) => ({ pane, tab, terminal, program: { shell: true }, status: null, focused: false, ...extra });
const modPane = (pane, tab) => ({ pane, tab, terminal: null, mod: "helm" });

test("mergeStatus keys by app space id and replaces only that machine's entries", () => {
  let m = mergeStatus({}, null, [st("sp1", "a")]);
  m = mergeStatus(m, "castor", [st("sp2", "b"), { agent: "no-space" }]);
  assert.deepEqual(Object.keys(m).sort(), ["castor/sp2", "sp1"]);
  assert.equal(m["castor/sp2"].machine, "castor");
  assert.equal(m.sp1.next, "2026-12-01 16:00");
  m = mergeStatus(m, "castor", []);
  assert.deepEqual(Object.keys(m), ["sp1"]);
});

test("loadStatus reads every machine and keeps a machine that does not answer", async () => {
  resetHerdr();
  H.store.set(FOREIGN.schedule, { "home/sp7": { agent: "old", machine: "home" } });
  H.exec = async (_cmd, _args, opts) => {
    if (opts.on === "castor") return { code: 0, stdout: JSON.stringify([st("sp2", "b")]), stderr: "" };
    if (opts.on === "home") throw new Error("offline");
    return { code: 0, stdout: "[]", stderr: "" };
  };
  await loadStatus(["castor", "home"]);
  assert.deepEqual(Object.keys(H.store.get(FOREIGN.schedule)).sort(), ["castor/sp2", "home/sp7"]);
});

test("scheduledSpaces: the mirror, with a live agent terminal's labels on top", () => {
  const mirror = mergeStatus({}, "castor", [st("sp2", "b")]);
  const by = scheduledSpaces([
    term("castor/t7", "sp2", { "herdr.agent": "b", "herdr.agent-state": "running" }),
    term("t1", "sp1", {}),
    term("t2", "sp3", { "herdr.agent": "c" }, "finished"),
  ], mirror);
  assert.deepEqual([...by.keys()], ["castor/sp2"]);
  const s = by.get("castor/sp2");
  assert.equal(s.state, "running");
  assert.equal(s.next, "2026-12-01 16:00");
  assert.equal(s.terminal, "castor/t7");
  assert.equal(scheduleTag(s), "running");
});

test("scheduledTabs: tabs named Scheduled holding only helm mod panes", () => {
  const space = { id: "sp1", tabs: [{ id: "tb2", name: "Scheduled" }, { id: "tb1", name: "Scheduled" }, { id: "tb3", name: "2" }] };
  const ps = [modPane("p1", "tb1"), modPane("p2", "tb2"), shellPane("p3", "tb3", "t1")];
  assert.deepEqual(scheduledTabs(space, ps), ["tb1", "tb2"]);
  assert.deepEqual(scheduledTabs({ id: "x", tabs: [{ id: "tb9", name: "Scheduled" }] }, [shellPane("p9", "tb9", "t9")]), []);
  // Another mod's tab that someone named Scheduled is not one; a tab with no listed pane is.
  assert.deepEqual(scheduledTabs({ id: "y", tabs: [{ id: "tb8", name: "Scheduled" }] }, [{ pane: "p8", tab: "tb8", terminal: null, mod: "files" }]), []);
  assert.deepEqual(scheduledTabs({ id: "z", tabs: [{ id: "tb7", name: "Scheduled" }] }, []), ["tb7"]);
});

test("scheduleActions adds the tab, drops a second one, and keeps other spaces alone", () => {
  const sched = new Map([["sp1", {}], ["castor/sp2", {}]]);
  const spaces = [
    { id: "sp1", machine: null, tabs: [{ id: "tb1", name: "1" }] },
    { id: "castor/sp2", machine: "castor", tabs: [{ id: "castor/tb1", name: "Scheduled" }, { id: "castor/tb2", name: "Scheduled" }] },
    { id: "sp5", machine: null, tabs: [{ id: "tb5", name: "1" }] },
  ];
  const ps = [shellPane("p1", "tb1", "t1"), modPane("cp1", "castor/tb1"), modPane("cp2", "castor/tb2"), shellPane("p5", "tb5", "t5")];
  const { actions } = scheduleActions(spaces, ps, [], sched);
  assert.deepEqual(actions, [
    { type: "tab.new", args: { space: "sp1", name: "Scheduled", mod: "helm", props: { part: "scheduled", space: "sp1" }, focus: false } },
    { type: "tab.close", args: { id: "castor/tb2", confirmed: true } },
  ]);
  const remote = scheduleActions([{ id: "castor/sp9", machine: "castor", tabs: [] }], [], [], new Map([["castor/sp9", {}]]));
  assert.equal(remote.actions[0].args.props.space, "sp9");
});

test("scheduleActions closes the agent's idle shell only when it was idle at the last check too", () => {
  const sched = new Map([["sp1", {}]]);
  const spaces = [{ id: "sp1", machine: null, tabs: [{ id: "tbS", name: "Scheduled" }, { id: "tb2", name: "2" }, { id: "tb3", name: "3" }] }];
  const waiting = { "herdr.agent": "a", "herdr.agent-state": "waiting", "herdr.agent-done": "1" };
  const terms = [term("t1", "sp1", waiting), term("t2", "sp1", {})];
  const ps = [modPane("pS", "tbS"), shellPane("p1", "tb2", "t1"), shellPane("p2", "tb3", "t2")];
  const first = scheduleActions(spaces, ps, terms, sched);
  assert.deepEqual(first.actions, []);
  assert.deepEqual([...first.idle], ["p1"]);
  const second = scheduleActions(spaces, ps, terms, sched, first.idle);
  assert.deepEqual(second.actions, [{ type: "pane.close", args: { pane: "p1" } }]);

  // Not while it runs something, while the run goes, or while someone looks at it.
  const busy = [modPane("pS", "tbS"), shellPane("p1", "tb2", "t1", { program: { shell: false } })];
  assert.deepEqual(scheduleActions(spaces, busy, terms, sched, first.idle).actions, []);
  const running = [term("t1", "sp1", { ...waiting, "herdr.agent-state": "running" })];
  assert.deepEqual(scheduleActions(spaces, ps, running, sched, first.idle).actions, []);
  const focused = [modPane("pS", "tbS"), shellPane("p1", "tb2", "t1", { focused: true })];
  assert.deepEqual(scheduleActions(spaces, focused, terms, sched, first.idle).actions, []);
  // Not without agent-run's done mark, and not while its tab is on show.
  const notDone = [term("t1", "sp1", { ...waiting, "herdr.agent-done": "" })];
  assert.deepEqual(scheduleActions(spaces, ps, notDone, sched, first.idle).actions, []);
  const onShow = [{ ...spaces[0], active: true, tabs: [{ id: "tbS", name: "Scheduled" }, { id: "tb2", name: "2", active: true }] }];
  assert.deepEqual(scheduleActions(onShow, ps, terms, sched, first.idle).actions, []);
  // Never before the Scheduled tab is there: the space would close with its last terminal.
  const noTab = [{ id: "sp1", machine: null, tabs: [{ id: "tb2", name: "2" }] }];
  const r = scheduleActions(noTab, ps.slice(1), terms, sched, first.idle, Date.now() + 10 * 60 * 1000);
  assert.deepEqual(r.actions.map((a) => a.type), ["tab.new"]);
});

test("runNow starts agent-run on the agent's machine and reports its error", async () => {
  resetHerdr();
  const calls = [];
  H.exec = async (cmd, args, opts) => { calls.push([cmd, args, opts.on]); return { code: 1, stdout: "", stderr: "agent-run: no definition" }; };
  await assert.rejects(runNow("castor", "manager-ci"), /no definition/);
  assert.deepEqual(calls[0][1].slice(2), ["manager-ci", "woken early by Oystein"]);
  assert.equal(calls[0][2], "castor");
});

test("shortResult drops the session id", () => {
  assert.equal(shortResult("14:12 done in 3 min, session 3091ea32-1547-4b95-b69f-1a4adbc9767f ended"), "14:12 done in 3 min");
  assert.equal(shortResult("09:00 left open: state file not updated (session 3091ea32-1547-4b95-b69f-1a4adbc9767f)"), "09:00 left open: state file not updated");
  assert.equal(shortResult(""), "");
});

test("scheduleActions adds a space's tab at most once every 5 minutes", () => {
  const sched = new Map([["sp-rate", {}]]);
  const sp = [{ id: "sp-rate", machine: null, tabs: [] }];
  const t0 = 1_000_000_000_000;
  assert.equal(scheduleActions(sp, [], [], sched, new Set(), t0).actions.length, 1);
  assert.equal(scheduleActions(sp, [], [], sched, new Set(), t0 + 60_000).actions.length, 0);
  assert.equal(scheduleActions(sp, [], [], sched, new Set(), t0 + 6 * 60_000).actions.length, 1);
});

test("wakeLine shows a frozen space's next wakeup", async () => {
  const { wakeLine } = await import("../helm/parts/frozen.js");
  const now = new Date(2026, 11, 7, 9, 0);
  assert.equal(wakeLine(null, now), "");
  assert.match(wakeLine(new Date(2026, 11, 7, 10, 5).getTime() / 1000, now), / at 10:05,/);
  assert.match(wakeLine(new Date(2026, 11, 11, 8, 0).getTime() / 1000, now), / at fri 08:00,/);
});
