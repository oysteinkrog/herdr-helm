import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "../helm/engines/spaces/order.js";
import { parents, arrange, rootOf, under, seed, parse } from "../helm/engines/spaces/tree.js";

const S = (id, folder, extra = {}) => ({ id, name: id, folder, machine: null, tabs: [], status: "idle", active: false, ...extra });
const base = (over = {}) => ({
  spaces: [], panes: [], known: [], layouts: [],
  foldersOf: () => ({ list: [], of: {} }), machinesFolded: new Set(), hideFrozen: false, frozen: new Set(), ...over,
});
const rows = (r) => r.items.filter((i) => i.type === "space").map((i) => `${"  ".repeat(i.depth)}${i.space.id}`);

test("children sit under their parent, depth first, siblings in Herdr's order", () => {
  const sp = [S("c1", "/tmp"), S("x", "/tmp"), S("p", "/tmp"), S("g", "/tmp"), S("c2", "/tmp")];
  const links = { c1: "p", c2: "p", g: "c1" };
  const r = build(base({ spaces: sp, linksOf: () => links }));
  assert.deepEqual(rows(r), ["x", "p", "  c1", "    g", "  c2"]);
  assert.deepEqual(r.seen.map((s) => s.id), ["x", "p", "c1", "g", "c2"]);
  const p = r.items.find((i) => i.space?.id === "p");
  assert.equal(p.kids, 3);
});

test("a child goes in its parent's folder, whatever its own folder rules say", () => {
  const fl = { list: [{ id: "w", match: "~/work" }], of: {} };
  const sp = [S("p", "/home/u/work/x"), S("c", "/tmp")];
  const r = build(base({ spaces: sp, foldersOf: () => fl, linksOf: () => ({ c: "p" }) }));
  assert.deepEqual(r.items.map((i) => i.type === "space" ? `${i.space.id}@${i.folder}` : i.type), ["folder", "p@w", "c@w"]);
});

test("a folded parent hides its subtree, keeps it in seen and reports the most urgent status", () => {
  const sp = [S("p", "/tmp"), S("c", "/tmp", { status: "working" }), S("g", "/tmp", { status: "blocked" }), S("z", "/tmp")];
  const r = build(base({ spaces: sp, linksOf: () => ({ c: "p", g: "c" }), spacesFolded: new Set(["p"]) }));
  assert.deepEqual(rows(r), ["p", "z"]);
  const p = r.items.find((i) => i.space?.id === "p");
  assert.equal(p.folded, true);
  assert.equal(p.kids, 2);
  assert.equal(p.kidStatus, "blocked");
  assert.deepEqual(r.seen.map((s) => [s.id, s.shown]), [["p", true], ["c", false], ["g", false], ["z", true]]);
});

test("links to a gone space, to itself, across machines or in a loop are ignored", () => {
  const sp = [S("a", "/tmp"), S("b", "/tmp"), S("c", "/tmp"), S("box/d", "/x", { machine: "box" })];
  const links = { a: "b", b: "a", c: "gone", d: "c" };
  const up = parents(sp.map((w) => ({ w })), (m) => (m ? { d: "c" } : links));
  assert.equal(up.has("c"), false);
  assert.equal(up.get("box/d"), undefined);
  assert.ok(!(up.has("a") && up.has("b")), "a loop keeps at most one of its links");
  const r = build(base({ spaces: sp.slice(0, 3), linksOf: () => links }));
  assert.equal(r.items.filter((i) => i.type === "space").length, 3);
});

test("a hidden frozen parent gives its children its place", () => {
  const sp = [S("p", "/tmp"), S("c", "/tmp")];
  const r = build(base({ spaces: sp, linksOf: () => ({ c: "p" }), hideFrozen: true, frozen: new Set(["p"]) }));
  assert.deepEqual(rows(r), ["c"]);
  assert.equal(r.hiddenFrozen, 1);
});

test("remote spaces nest by their machine's links", () => {
  const sp = [S("box/c", "/x", { machine: "box" }), S("box/p", "/x", { machine: "box" })];
  const known = [{ name: "box", state: "connected" }];
  const r = build(base({ spaces: sp, known, linksOf: (m) => (m === "box" ? { c: "p" } : {}) }));
  assert.deepEqual(rows(r), ["box/p", "  box/c"]);
});

test("arrange, rootOf and under", () => {
  const w = (id) => ({ w: { id } });
  const up = new Map([["c", "p"], ["g", "c"]]);
  assert.deepEqual(arrange([w("g"), w("p"), w("c")], up).map((e) => [e.r.w.id, e.depth]), [["p", 0], ["c", 1], ["g", 2]]);
  assert.equal(rootOf("g", up), "p");
  assert.equal(under("g", "p", up), true);
  assert.equal(under("p", "g", up), false);
});

test("seed stores labelled parents once, only for loaded machines, never over a stored choice", () => {
  const terms = [
    { address: "t1", labels: { "herdr.space": "c", "herdr.space-after": "p" } },
    { address: "t2", labels: { "herdr.space": "c", "herdr.space-after": "p" } },
    { address: "t3", labels: { "herdr.space": "d", "herdr.space-after": "p" } },
    { address: "t4", labels: { "herdr.space": "e", "herdr.space-after": "e" } },
    { address: "home/t5", labels: { "herdr.space": "h", "herdr.space-after": "q" } },
    { address: "t6", labels: { "herdr.space": "p" } },
  ];
  const out = seed(terms, { "": { parent: { d: "" } } });
  assert.deepEqual(out, { "": { d: "", c: "p" } });
  assert.deepEqual(seed(terms, { "": { parent: { c: "p", d: "" } } }), {});
  assert.deepEqual(seed(terms, { "": { parent: { c: "p", d: "" } }, home: { parent: {} } }), { home: { h: "q" } });
});

test("parse reads a tree file and refuses junk", () => {
  assert.deepEqual(parse('{"parent":{"a":"b"},"at":5}'), { parent: { a: "b" }, at: 5 });
  assert.deepEqual(parse("{}"), { parent: {}, at: 0 });
  assert.equal(parse("not json"), null);
});

import { treeMoves } from "../helm/parts/space-menu.js";

test("menu tree moves: under the sibling above, out to the grandparent", () => {
  const seen = [
    { id: "a", machine: null, folder: null, parent: null },
    { id: "a1", machine: null, folder: null, parent: "a" },
    { id: "a2", machine: null, folder: null, parent: "a" },
    { id: "a2x", machine: null, folder: null, parent: "a2" },
    { id: "b", machine: null, folder: null, parent: null },
  ];
  const f = { folder: null };
  assert.deepEqual(treeMoves(seen, "b"), { under: "a", out: null, grand: null, ...f });
  assert.deepEqual(treeMoves(seen, "a2"), { under: "a1", out: "a", grand: null, ...f });
  assert.deepEqual(treeMoves(seen, "a1"), { under: null, out: "a", grand: null, ...f });
  assert.deepEqual(treeMoves(seen, "a2x"), { under: null, out: "a2", grand: "a", ...f });
  assert.deepEqual(treeMoves(seen, "a"), { under: null, out: null, grand: null, ...f });
  const hidden = seen.map((e) => (e.id === "a" ? { ...e, shown: false } : e));
  assert.equal(treeMoves(hidden, "b").under, null);
});

test("a loop drops only the link that closes it", () => {
  const sp = ["c", "a", "b"].map((id) => ({ w: S(id, "/tmp") }));
  const up = parents(sp, () => ({ c: "a", a: "b", b: "a" }));
  assert.equal(up.get("c"), "a");
  assert.equal(up.has("a") && up.has("b"), false);
});

test("a fold on a hidden frozen parent does not hide its children", () => {
  const sp = [S("p", "/tmp"), S("c", "/tmp")];
  const r = build(base({ spaces: sp, linksOf: () => ({ c: "p" }), hideFrozen: true, frozen: new Set(["p"]), spacesFolded: new Set(["p"]) }));
  assert.deepEqual(rows(r), ["c"]);
});
