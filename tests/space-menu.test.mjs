import { test } from "node:test";
import assert from "node:assert/strict";
import { resetHerdr } from "./herdr-stub.mjs";
import { SpaceMenu } from "../helm/parts/space-menu.js";
import { Freeze, Thaw, what, programs, busyOnes, freezeToast, thawToast } from "../helm/parts/freeze.js";
import { KEYS } from "../helm/lib/store.js";
import { FreezeJobs, JOB_STALE_MS } from "../helm/engines/freeze.js";

const H = globalThis.__herdr;
const space = { id: "sp1", name: "web", machine: null, tabs: [] };

test("the space menu offers Freeze or Thaw first, then Kill, Rename, worktree items in git, and Close", () => {
  resetHerdr({ spaces: [space] });
  const m = new SpaceMenu();
  m.init({ space: "sp1", frozen: false }, null);
  assert.deepEqual(m.items().map((i) => i.label), ["Freeze space…", "Kill space…", "Rename", "Close"]);
  m.git = "linked";
  assert.deepEqual(m.items().map((i) => i.label), ["Freeze space…", "Kill space…", "Rename", "New worktree", "Open worktree", "Remove worktree", "Close"]);
  m.frozen = true;
  m.git = "main";
  assert.deepEqual(m.items().map((i) => i.label), ["Thaw space", "Kill space…", "Rename", "New worktree", "Open worktree", "Close"]);
  m.pick(0);
  assert.equal(H.overlays.at(-1).props.part, "thaw");
  m.pick(1);
  assert.equal(H.overlays.at(-1).props.part, "kill");
  m.pick(5);
  assert.deepEqual(H.runs.at(-1), ["space.close", { id: "sp1" }]);
});

test("the freeze plan helpers name programs and find busy agents", () => {
  const plan = { terminals: [
    { kind: "shell" }, { kind: "claude", status: "idle" }, { kind: "codex", status: "working" }, { kind: "program", argv: ["sleep", "9"] },
  ] };
  assert.deepEqual(programs(plan).map(what), ["Claude Code", "Codex", "sleep 9"]);
  assert.equal(busyOnes(plan).length, 1);
  assert.equal(freezeToast("web", { frozen: 2, failed: [] }).level, "success");
  assert.match(freezeToast("web", { frozen: 1, failed: ["t3"] }).body, /Could not stop: t3/);
  assert.equal(thawToast("web", { thawed: 2, left: 0 }).body, "2 started again.");
  assert.equal(thawToast("web", { thawed: 1, left: 1 }).level, "warning");
});

// exec stand-in for freeze.sh: answers by subcommand.
const fakeScript = (answers) => async (_cmd, args) => {
  const sub = args[3];
  if (sub === "version") return { code: 0, stdout: "2\n", stderr: "" };
  return { code: 0, stdout: JSON.stringify(answers[sub] ?? []), stderr: "" };
};

test("Freeze queues the job and closes at once; the host runs it and ends with a toast", async () => {
  resetHerdr({ spaces: [space], exec: fakeScript({ freeze: { frozen: 2, failed: [] }, list: [{ space: "sp1", count: 2, frozen_at: "x", addresses: ["t1"] }] }) });
  const f = new Freeze();
  f.init({ space: "sp1" }, null);
  f.go({ notify() {} });
  assert.equal(H.notices.at(-1).title, "Freezing web");
  assert.equal(H.store.get(KEYS.freezeJobs).sp1.op, "freeze");
  f.go({ notify() {} });
  assert.match(f.error, /already being frozen/);
  const jobs = new FreezeJobs();
  const spawned = [];
  jobs.tick({ spawn: (fn) => spawned.push(fn({ notify() {} })) });
  assert.ok(H.store.get(KEYS.freezeJobs).sp1.started);
  jobs.tick({ spawn: (fn) => spawned.push(fn({ notify() {} })) });
  assert.equal(spawned.length, 1);
  await Promise.all(spawned);
  assert.equal(H.notices.at(-1).title, "Froze web");
  assert.deepEqual(Object.keys(H.store.get(KEYS.freeze)), ["sp1"]);
  assert.deepEqual(H.store.get(KEYS.freezeJobs), {});
});

test("a background thaw refuses when the script on that machine is another version", async () => {
  resetHerdr({ spaces: [space], exec: async (_c, args) => (args[3] === "version" ? { code: 0, stdout: "1\n", stderr: "" } : { code: 0, stdout: "[]", stderr: "" }) });
  const t = new Thaw();
  t.init({ space: "sp1" }, { spawn() {} });
  assert.equal(H.notices.at(-1).title, "Thawing web");
  const spawned = [];
  new FreezeJobs().tick({ spawn: (fn) => spawned.push(fn({ notify() {} })) });
  await Promise.all(spawned);
  assert.match(H.notices.at(-1).body, /version 1, this helm needs 2/);
  assert.deepEqual(H.store.get(KEYS.freezeJobs), {});
});

test("a job started by an older host is not run again, and is dropped with a note once stale", () => {
  resetHerdr({ spaces: [space] });
  H.store.set(KEYS.freezeJobs, { sp1: { op: "freeze", name: "web", machine: null, local: "sp1", at: 1, started: 1000 } });
  assert.ok(JOB_STALE_MS > (120 + 900 + 120) * 1000, "a freeze may still run until its three timeouts pass");
  let now = 2000;
  const jobs = new FreezeJobs({ now: () => now });
  const spawned = [];
  jobs.tick({ spawn: (fn) => spawned.push(fn) });
  assert.equal(spawned.length, 0);
  now = 1000 + JOB_STALE_MS + 1;
  jobs.tick({ spawn: (fn) => spawned.push(fn) });
  assert.equal(spawned.length, 0);
  assert.deepEqual(H.store.get(KEYS.freezeJobs), {});
  assert.match(H.notices.at(-1).title, /no result/);
});

test("the Frozen tab shows its space as frozen and Enter thaws it, clearing both mirrors", async () => {
  const home = { id: "home/sp9", name: "api", machine: "home", tabs: [] };
  const calls = [];
  resetHerdr({ spaces: [home], exec: async (_c, args, opts) => {
    const sub = args[3];
    calls.push([sub, args[4], opts.on]);
    if (sub === "version") return { code: 0, stdout: "2\n", stderr: "" };
    if (sub === "list") return { code: 0, stdout: calls.some((c) => c[0] === "thaw") ? "[]" : '[{"space":"sp9","count":2,"frozen_at":"2026-11-30T08:00:00Z","addresses":["t1"]}]', stderr: "" };
    if (sub === "thaw") return { code: 0, stdout: '{"thawed":2,"left":0,"errors":[]}', stderr: "" };
    return { code: 1, stdout: "", stderr: "?" };
  } });
  H.store.set("space-freeze.frozen", { "home/sp9": { count: 2 } });
  const { Frozen } = await import("../helm/parts/frozen.js");
  const f = new Frozen();
  f.init({ space: "sp9" }, null);
  await f.load();
  assert.equal(f.state.count, 2);
  await f.thaw({ notify() {} });
  assert.deepEqual(calls.find((c) => c[0] === "thaw"), ["thaw", "sp9", "home"]);
  assert.equal(f.state, false);
  assert.deepEqual(H.store.get("space-freeze.frozen"), {});
  assert.equal(f.error, null);
  assert.match(H.notices.at(-1).title, /Thawed api/);
});

test("the space menu shows each action's key from the shown layout, and the keys open Freeze, Thaw and Kill", async () => {
  resetHerdr({ spaces: [{ ...space, active: true }] });
  H.store.set("layout", "krog-next");
  H.keys = [
    { section: "global", keys: "shift-f2", action: "space.rename" },
    { section: "layout:krog-next", keys: "ctrl-alt-z", action: "helm.freeze-or-thaw-space" },
    { section: "layout:krog-next", keys: "ctrl-alt-k", action: "helm.kill-space" },
    { section: "layout:krog", keys: "ctrl-alt-q", action: "helm.kill-space" },
  ];
  const m = new SpaceMenu();
  m.init({ space: "sp1", frozen: false }, null);
  assert.deepEqual(m.items().map((i) => i.key ?? null), ["Ctrl+Alt+Z", "Ctrl+Alt+K", "Shift+F2", null]);
  const { Commands } = await import("../helm/engines/commands.js");
  const c = new Commands();
  c.run("freeze-or-thaw-space", null);
  assert.equal(H.overlays.at(-1).props.part, "freeze");
  c.run("kill-space", null);
  assert.equal(H.overlays.at(-1).props.part, "kill");
});
