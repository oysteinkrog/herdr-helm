import { test } from "node:test";
import assert from "node:assert/strict";
import { resetHerdr } from "./herdr-stub.mjs";
import { frozenSpaces, frozenTerminals, mergeList, freezeSh, checkVersion, loadAll, mark, frozenActions } from "../helm/engines/freeze.js";
import { KEYS, read } from "../helm/lib/store.js";

const H = globalThis.__herdr;
const T = (address, space, frozen, state = "live") => ({ address, state, labels: { "herdr.space": space, ...(frozen ? { "herdr.frozen": "claude" } : {}) } });

test("labels on live terminals freeze their space, with the machine prefix", () => {
  const f = frozenSpaces([T("t1", "sp1", true), T("t2", "sp2", false), T("box/t3", "sp3", true), T("t4", "sp4", true, "finished")], {});
  assert.deepEqual([...f].sort(), ["box/sp3", "sp1"]);
  assert.deepEqual([...frozenTerminals([T("t1", "sp1", true), T("t2", "sp2", false)])], ["t1"]);
});

test("the mirror counts only when a listed terminal is gone", () => {
  const terms = [T("t1", "sp1", false)];
  assert.equal(frozenSpaces(terms, { sp1: { addresses: ["t1"] } }).has("sp1"), false);
  assert.equal(frozenSpaces(terms, { sp1: { addresses: ["t9"] } }).has("sp1"), true);
  assert.equal(frozenSpaces([T("box/t1", "x", false)], { "box/sp2": { addresses: ["t1"] } }).has("box/sp2"), false);
});

test("mergeList replaces one machine's entries", () => {
  const m = mergeList({ sp1: { count: 1 }, "box/sp2": { count: 1 } }, "box", [{ space: "sp5", count: 2, frozen_at: "x", addresses: ["t1"] }]);
  assert.deepEqual(Object.keys(m).sort(), ["box/sp5", "sp1"]);
  assert.deepEqual(mergeList(m, null, []), { "box/sp5": { count: 2, at: "x", addresses: ["t1"] } });
});

test("freezeSh runs helm's script on the space's machine and reports its error", async () => {
  resetHerdr();
  const calls = [];
  H.exec = async (cmd, args, opts) => {
    calls.push([args[1], args.slice(3), opts.on]);
    if (args[3] === "version") return { code: 0, stdout: "1\n", stderr: "" };
    return { code: 1, stdout: '{"error":"this space is not frozen"}', stderr: "" };
  };
  await assert.rejects(freezeSh("box", "thaw", "sp1"), /not frozen/);
  assert.match(calls[0][0], /mods\/helm\/bin\/freeze\.sh/);
  assert.equal(calls[0][2], "box");
  await assert.rejects(checkVersion("box"), /version 1, this helm needs 2/);
});

test("a background read drops its result when a freeze happened meanwhile", async () => {
  resetHerdr();
  H.exec = async () => { mark("sp9", { count: 1 }); return { code: 0, stdout: "[]", stderr: "" }; };
  assert.equal(await loadAll([]), false);
  assert.ok(read(KEYS.freeze).sp9);
  resetHerdr();
  H.exec = async () => ({ code: 0, stdout: '[{"space":"sp1","count":1,"frozen_at":"t","addresses":["t1"]}]', stderr: "" });
  assert.equal(await loadAll([]), true);
  assert.deepEqual(read(KEYS.freeze), { sp1: { count: 1, at: "t", addresses: ["t1"] } });
});

test("each window keeps a Frozen tab in a frozen space and closes its idle shells", () => {
  const sp = { id: "box/sp1", tabs: [{ id: "tb1", name: "1" }] };
  const shell = { pane: "p1", tab: "tb1", terminal: "box/t1", program: { shell: true } };
  const terms = [{ address: "box/t1", state: "live", labels: { "herdr.frozen": "claude" } }];
  const frozen = new Set(["box/sp1"]);
  // No Frozen tab yet: one is made (props name the space on its own machine), no pane closes.
  let r = frozenActions([sp], [shell], terms, frozen, new Set(), 1e12, () => "sp1");
  assert.deepEqual(r.actions, [{ type: "tab.new", args: { space: "box/sp1", name: "Frozen", mod: "helm", props: { part: "frozen", space: "sp1" }, focus: false } }]);
  // Not again within 5 minutes.
  assert.deepEqual(frozenActions([sp], [shell], terms, frozen, new Set(), 1e12 + 1000).actions, []);
  // With the tab: the idle shell is noted, then closed at the next check.
  const withTab = { ...sp, tabs: [...sp.tabs, { id: "tb2", name: "Frozen" }] };
  const modPane = { pane: "p2", tab: "tb2", terminal: null, mod: "helm" };
  r = frozenActions([withTab], [shell, modPane], terms, frozen, new Set());
  assert.deepEqual(r.actions, []);
  r = frozenActions([withTab], [shell, modPane], terms, frozen, r.idle);
  assert.deepEqual(r.actions, [{ type: "pane.close", args: { pane: "p1" } }]);
  // Not: a shell running something, a terminal without the frozen label, a busy agent.
  const busy = { ...shell, program: { shell: false } };
  assert.deepEqual(frozenActions([withTab], [busy, modPane], terms, frozen, new Set(["p1"])).actions, []);
  const unlabelled = [{ address: "box/t1", state: "live", labels: {} }];
  assert.deepEqual(frozenActions([withTab], [shell, modPane], unlabelled, frozen, new Set(["p1"])).actions, []);
  // Thawed (no longer frozen at two checks): the left-over Frozen tab goes.
  r = frozenActions([withTab], [modPane], [], new Set(), new Set());
  assert.deepEqual(r.actions, []);
  r = frozenActions([withTab], [modPane], [], new Set(), r.idle);
  assert.deepEqual(r.actions, [{ type: "tab.close", args: { id: "tb2", confirmed: true } }]);
});

test("right after a freeze the window adds the Frozen tab and closes the idle shell within seconds", async () => {
  const { resetHerdr } = await import("./herdr-stub.mjs");
  const { settleFrozen } = await import("../helm/engines/freeze.js");
  const H = globalThis.__herdr;
  resetHerdr({
    spaces: [{ id: "office/sp1", name: "web", machine: "office", tabs: [{ id: "office/tb1", name: "1" }] }],
    panes: [{ pane: "office/p1", terminal: "office/t1", tab: "office/tb1", program: { shell: true }, status: null }],
    terminals: [{ address: "office/t1", state: "live", labels: { "herdr.space": "sp1", "herdr.frozen": "claude" } }],
  });
  let slept = 0;
  const cx = { sleep: async () => {
    slept++;
    // The window made the tab the first round asked for.
    if (!H.spaces[0].tabs.some((t) => t.name === "Frozen")) {
      H.spaces[0].tabs.push({ id: "office/tbF", name: "Frozen" });
      H.panes.push({ pane: "office/pF", terminal: null, mod: "helm", tab: "office/tbF" });
    }
    // The shell's pane goes once closed.
    if (H.runs.some(([n]) => n === "pane.close")) H.panes = H.panes.filter((p) => p.pane !== "office/p1");
  } };
  await settleFrozen("office/sp1", cx);
  const names = H.runs.map(([n]) => n);
  assert.equal(names[0], "tab.new");
  assert.equal(H.runs[0][1].props.space, "sp1");
  assert.ok(names.includes("pane.close"));
  assert.ok(slept <= 3, `took ${slept} rounds`);
});

test("settleFrozen waits for the frozen label to arrive before it closes the shell", async () => {
  const { resetHerdr } = await import("./herdr-stub.mjs");
  const { settleFrozen } = await import("../helm/engines/freeze.js");
  const H = globalThis.__herdr;
  resetHerdr({
    spaces: [{ id: "sp2", name: "api", machine: null, tabs: [{ id: "tb1", name: "1" }, { id: "tbF", name: "Frozen" }] }],
    panes: [{ pane: "p1", terminal: "t1", tab: "tb1", program: { shell: true }, status: null }, { pane: "pF", terminal: null, mod: "helm", tab: "tbF" }],
    terminals: [{ address: "t1", state: "live", labels: { "herdr.space": "sp2" } }],
  });
  let slept = 0;
  const cx = { sleep: async () => {
    slept++;
    if (slept === 2) H.terminals[0].labels["herdr.frozen"] = "claude";
    if (H.runs.some(([n]) => n === "pane.close")) H.panes = H.panes.filter((p) => p.pane !== "p1");
  } };
  await settleFrozen("sp2", cx);
  assert.ok(H.runs.some(([n, a]) => n === "pane.close" && a.pane === "p1"));
  assert.ok(!H.runs.some(([n]) => n === "tab.new"));
});
