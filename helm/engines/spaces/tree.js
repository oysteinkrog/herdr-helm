// Space nesting: a space an agent made from another space sits under it in the sidebar, as a
// tree. Each machine keeps the links in ~/.config/herdr-space-tree.json in its own home:
//   { parent: { spaceId: parentSpaceId | "" }, at }
// with space ids as that machine knows them. "" means "at the top on purpose": a space taken out
// of its parent is not put back by its label. helm mirrors the files in shared "helm.tree", keyed
// by machine ("" is this computer). A file of its own, not a field in the folders file, so the
// old space-folders mod cannot drop the links when it saves that file.
//
// Where a link comes from: herdr-space-new (dotfiles bin/) labels a new space's terminals with
// herdr.space-after=<the space it was made from>. The engine reads those labels and stores the
// link once (seed), so it outlives the terminals. Moving a space in the sidebar or its menu
// changes it (setParent).
import { exec } from "herdr";
import { KEYS, read, write } from "../../lib/store.js";
import { localId, machineOf } from "../../lib/names.js";
import { key } from "./folders.js";

export const FILE = "~/.config/herdr-space-tree.json";
export const all = () => read(KEYS.tree, {});
export const tree = (machine) => all()[key(machine)] ?? null;
export const links = (machine) => tree(machine)?.parent ?? {};

export function parse(text) {
  try {
    const d = JSON.parse(text);
    return { parent: d && typeof d.parent === "object" && d.parent ? d.parent : {}, at: d?.at ?? 0 };
  } catch { return null; }
}

// A missing file reads as an empty tree; a failed read as null (nothing is known yet).
export async function readFile(machine) {
  const r = await exec("sh", ["-c", `if [ -f ${FILE} ]; then cat ${FILE}; else echo '{}'; fi`], { on: machine });
  return r.code === 0 ? parse(r.stdout) : null;
}

export function save(machine, parent) {
  const next = { parent, at: Date.now() };
  write(KEYS.tree, { ...all(), [key(machine)]: next });
  exec("sh", ["-c", `mkdir -p ~/.config && printf '%s\\n' "$1" > ${FILE}.$$ && mv ${FILE}.$$ ${FILE}`, "sh", JSON.stringify(next)], { on: machine })
    .catch(() => null);
}

// The parent of every space in `rows` ({ w } with w a space) that is also in `rows`, by space
// id. A link to a space that is gone, on another machine, to itself, or that would close a loop
// is left out, so a broken link only puts the space back at the top.
export function parents(rows, linksOf) {
  const byLocal = new Map();
  for (const r of rows) byLocal.set(`${r.w.machine ?? ""}\u0000${localId(r.w)}`, r.w.id);
  const up = new Map();
  for (const r of rows) {
    const p = linksOf(r.w.machine ?? null)[localId(r.w)];
    const pid = p ? byLocal.get(`${r.w.machine ?? ""}\u0000${p}`) : null;
    if (pid && pid !== r.w.id) up.set(r.w.id, pid);
  }
  // Break loops: walk up from each space; where the walk comes back to a space it has met, the
  // link that closes the loop goes, so links into the loop from outside stay.
  for (const id of [...up.keys()]) {
    const seen = new Set([id]);
    for (let prev = id, at = up.get(id); at; prev = at, at = up.get(at)) {
      if (seen.has(at)) { up.delete(prev); break; }
      seen.add(at);
    }
  }
  return up;
}

// `rows` in tree order: each space followed by its children, depth first, siblings in their
// order in `rows`. A space whose parent is not in `rows` is a root here. Returns [{ r, depth,
// parent }] where parent is the parent's id or null.
export function arrange(rows, up) {
  const ids = new Set(rows.map((r) => r.w.id));
  const kids = new Map();
  const roots = [];
  for (const r of rows) {
    const p = up.get(r.w.id);
    if (p && ids.has(p)) { if (!kids.has(p)) kids.set(p, []); kids.get(p).push(r); }
    else roots.push(r);
  }
  const out = [];
  const walk = (r, depth, parent) => {
    out.push({ r, depth, parent });
    for (const k of kids.get(r.w.id) ?? []) walk(k, depth + 1, r.w.id);
  };
  for (const r of roots) walk(r, 0, null);
  return out;
}

// The top of a space's chain of parents.
export function rootOf(id, up) {
  let at = id;
  for (let n = 0; up.has(at) && n < 64; n++) at = up.get(at);
  return at;
}

// True when `id` is `anc` or sits anywhere under it.
export function under(id, anc, up) {
  for (let at = id, n = 0; at && n < 64; at = up.get(at), n++) if (at === anc) return true;
  return false;
}

// Links to store from the terminals' labels: for each machine, every space that carries
// herdr.space-after and has no link yet (not even ""). Only machines whose file was just read
// (`loaded`, the caller passes only those), so a save never writes over links not read yet. Returns { machineKey: parent }
// for the machines that changed.
export function seed(terms, loaded) {
  const out = {};
  for (const t of terms) {
    const l = t.labels;
    const sp = l?.["herdr.space"], after = l?.["herdr.space-after"];
    if (!sp || !after || after === sp) continue;
    const k = key(machineOf(String(t.address)));
    const have = loaded[k];
    if (!have) continue;
    const cur = out[k] ?? have.parent;
    if (cur[sp] !== undefined) continue;
    out[k] = { ...cur, [sp]: after };
  }
  return out;
}

// Put space `s` under the space with id `parentId` (same machine), or at the top (null). Stored
// as "" at the top, so its label does not put it back.
export function setParent(s, parentId) {
  const machine = s?.machine ?? null;
  const t = tree(machine);
  if (!s || !t) return;
  const p = parentId ? (machine ? parentId.slice(machine.length + 1) : parentId) : "";
  if (t.parent[localId(s)] === p) return;
  save(machine, { ...t.parent, [localId(s)]: p });
}
