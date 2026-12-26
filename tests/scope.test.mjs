import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { resetHerdr } from "./herdr-stub.mjs";
import { build, step } from "../helm/engines/spaces/order.js";
import { word, hidesPersonal, loadScope, setScope } from "../helm/engines/scope.js";
import { personalAway, outOfSight } from "../helm/engines/spaces/live.js";
import { setPersonal, folders, saveEdit, toggle } from "../helm/engines/spaces/folders.js";

const H = globalThis.__herdr;
const S = (id, extra = {}) => ({ id, name: id, folder: "/t", machine: null, tabs: [], status: "idle", active: false, ...extra });
const fl = { list: [{ id: "w", name: "Work" }, { id: "p", name: "Mine", personal: true }], of: { a: "w", b: "p", c: "p" } };
const input = (spaces, over = {}) => ({ spaces, panes: [], known: [], layouts: [], foldersOf: () => fl, machinesFolded: new Set(), hideFrozen: false, frozen: new Set(), hidePersonal: true, ...over });
const names = (r) => r.items.map((i) => i.space?.id ?? `${i.type}:${i.folder?.id ?? i.machine ?? ""}`);
beforeEach(() => resetHerdr());

test("work only: a personal folder and its spaces leave the list and are counted", () => {
  const r = build(input([S("a"), S("b"), S("c", { status: "blocked" }), S("d")]));
  assert.deepEqual(names(r), ["folder:w", "a", "d"]);
  assert.deepEqual([...r.hiddenPersonal], ["b", "c"]);
  assert.equal(r.personalWaiting, 1);
  assert.equal(r.seen.length, 4);
  assert.equal(step(r.seen, "a", 1), "d");
});

test("a hidden space with an open question counts as waiting, whatever its status", () => {
  const r = build(input([S("a"), S("b", { status: "done" }), S("c", { status: "blocked" })], { asking: new Set(["a", "b", "c"]) }));
  assert.equal(r.personalWaiting, 2);
});

test("everything shown: nothing is hidden, and the switch still has a reason to show", () => {
  const r = build(input([S("a"), S("b")], { hidePersonal: false }));
  assert.deepEqual(names(r), ["folder:w", "a", "folder:p", "b"]);
  assert.equal(r.hiddenPersonal.size, 0);
  assert.equal(r.hasPersonal, true);
});

test("the personal space in front stays, in its folder", () => {
  const r = build(input([S("a"), S("b", { active: true }), S("c")]));
  assert.deepEqual(names(r), ["folder:w", "a", "folder:p", "b"]);
  assert.deepEqual([...r.hiddenPersonal], ["c"]);
});

test("a folded machine and a child space are hidden and counted once", () => {
  const known = [{ name: "box", state: "connected" }];
  const sp = [S("a"), S("box/b", { machine: "box" }), S("box/c", { machine: "box" })];
  const of = { "": { list: [], of: {} }, box: { list: fl.list, of: { b: "p" } } };
  const r = build(input(sp, { known, foldersOf: (m) => of[m ?? ""], machinesFolded: new Set(["box"]), linksOf: (m) => (m ? { c: "b" } : {}) }));
  assert.deepEqual([...r.hiddenPersonal].sort(), ["box/b", "box/c"]);
  assert.equal(new Set(r.seen.map((s) => s.id)).size, r.seen.length);
});

test("an empty personal folder is hidden, but the switch stays", () => {
  const r = build(input([S("a")]));
  assert.deepEqual(names(r), ["folder:w", "a"]);
  assert.equal(r.hasPersonal, true);
});

test("a folder without the mark is work", () => {
  const r = build(input([S("a")], { foldersOf: () => ({ list: [{ id: "x", personal: "yes" }], of: { a: "x" } }) }));
  assert.deepEqual(names(r), ["folder:x", "a"]);
});

test("the file: no file or another word means work", async () => {
  assert.deepEqual([word(undefined), word("all\n"), word("private")], ["work", "all", "work"]);
  assert.equal(hidesPersonal(), true);
  H.files.set("/sbx/home/.config/view-scope", "all\n");
  await loadScope();
  assert.equal(hidesPersonal(), false);
  H.files.delete("/sbx/home/.config/view-scope");
  await loadScope();
  assert.equal(hidesPersonal(), true);
});

test("a read that began before a click does not undo the click", async () => {
  H.files.set("/sbx/home/.config/view-scope", "all\n");
  H.exec = async () => ({ code: 0 });
  const read = loadScope();
  const click = setScope("work");
  await read; await click;
  assert.equal(hidesPersonal(), true);
});

test("an ask of a hidden or a closed space is out of reach of the keys", () => {
  H.store.set("helm.folders", { "": { list: [{ id: "p", personal: true }], of: { b: "p" }, at: 1 } });
  H.spaces = [S("a"), S("b")];
  const away = outOfSight();
  assert.deepEqual(["a", "b", "gone"].map((id) => away.has(id)), [false, true, true]);
  H.store.set("helm.scope", "all");
  assert.equal(outOfSight().has("gone"), false);
});

test("the switch runs view-scope, and says when it could not save", async () => {
  const calls = [];
  H.exec = async (c, a) => { calls.push(a.at(-1)); return { code: 0 }; };
  await setScope("all");
  assert.deepEqual(calls, ["all"]);
  assert.equal(hidesPersonal(), false);
  assert.equal(H.notices.length, 0);
  H.exec = async () => ({ code: 127 });
  await setScope("work");
  assert.equal(H.notices.length, 1);
});

test("the mark survives folding and editing a folder, and drives what the asks leave out", () => {
  H.store.set("helm.folders", { "": { list: [{ id: "p", name: "Mine" }], of: { b: "p" }, at: 1 } });
  H.spaces = [S("a"), S("b")];
  assert.equal(personalAway().size, 0);
  setPersonal(null, "p", true);
  toggle(null, "p");
  saveEdit(null, "p", false, { name: "Mine too" }, "x");
  assert.equal(folders(null).list[0].personal, true);
  assert.deepEqual([...personalAway()], ["b"]);
});
