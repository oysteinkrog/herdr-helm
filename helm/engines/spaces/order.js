// The spaces list as data: which rows the sidebar shows, in which order, and where each space
// sits (machine, folder). The sidebar draws build()'s items; the next and previous keys and the
// "space above" rule use its `seen` list, so they follow the list as shown even when the sidebar
// is folded. Also the new-space rules: a space made from a folder goes in it, a space made from
// the front space goes under it, and when the front space closes the one above it is shown.
//
// From herdr-space-folders at 63a78b2 (MIT, see NOTICE). Changed for helm: the list is built as
// plain data by pure functions (the old mod built it while drawing), and worktree nesting is
// dropped (PLAN.md 9).
import { folderOf, machineFolder } from "./folders.js";
import { parents, arrange, rootOf } from "./tree.js";

const URGENT = ["blocked", "done", "working"];

// A machine's spaces are still coming in.
export function machineLoading(m, known, layouts) {
  const layout = layouts.find((k) => k.name === m)?.layout;
  return layout === "loading" || (!layout && known.some((k) => k.name === m && k.state === "connected"));
}

// in: { spaces, panes, known (hc machine ls, no temporary ones), layouts (machines()),
//       foldersOf(machine), machinesFolded (Set), hideFrozen, frozen (Set of space ids),
//       linksOf(machine) (tree.js links, optional), spacesFolded (Set of space ids, optional) }
//       hidePersonal (leave out the spaces of folders marked personal, optional),
//       asking (Set of space ids with an open question, optional)
// out: { items, seen, hiddenFrozen, hiddenPersonal (Set of space ids), personalWaiting (how many
//        of those wait for an answer), hasPersonal (there is a personal folder, also an empty one) }
//   items: { type: "machine" | "folder" | "space" | "loading" | "empty", ... } in drawing order;
//          a space item also has depth (levels under its parent spaces), kids (spaces under it),
//          folded (its children are folded away) and kidStatus (the most urgent status under it)
//   seen:  every space in list order: { id, machine, shown, folder, parent }
// A space with a parent (tree.js) sits under it, in the parent's folder, whatever its own folder.
export function build(input) {
  const { spaces: sp, panes: ps, known, layouts, foldersOf, machinesFolded, hideFrozen, frozen } = input;
  const linksOf = input.linksOf ?? (() => ({}));
  const spacesFolded = input.spacesFolded ?? new Set();
  const seen = [];
  let hiddenFrozen = 0;
  const hidePersonal = Boolean(input.hidePersonal);
  const hiddenPersonal = new Set();
  let personalWaiting = 0, hasPersonal = false;
  // A frozen space the list leaves out now: hiding is on and it is not the one in front.
  const away = (w) => hideFrozen && !w.active && frozen.has(w.id);
  const up = parents(sp.map((w) => ({ w })), linksOf);

  const foldered = (rows, machine, { guests = [], nested = false, hidden = false, personal = false } = {}) => {
    // One folder's spaces (or the ones in none) as a tree: a child of a folded parent is not
    // shown; a hidden frozen parent takes no indent, so its children move up a level.
    const drawTree = (all, gone, personal) => {
      // Personal spaces go before the tree is drawn, all but the one in front.
      const hide = personal && hidePersonal;
      const kept = hide ? all.filter((r) => r.w.active) : all;
      if (hide) for (const r of all) if (!r.w.active) {
        hiddenPersonal.add(r.w.id);
        if (r.w.status === "blocked" || input.asking?.has(r.w.id)) personalWaiting++;
        seen.push({ id: r.w.id, machine: r.w.machine ?? null, shown: false, folder: r.folder, parent: up.get(r.w.id) ?? null });
      }
      const list = arrange(kept, up);
      const at = new Map(list.map((e) => [e.r.w.id, e]));
      const depthOf = new Map(), foldedAway = new Map();
      for (const e of list) {
        const p = e.parent && at.get(e.parent);
        depthOf.set(e.r.w.id, p ? depthOf.get(e.parent) + (away(p.r.w) ? 0 : 1) : 0);
        // A fold on a hidden frozen parent does not count: its arrow is not on screen.
        foldedAway.set(e.r.w.id, Boolean(p) && ((spacesFolded.has(e.parent) && !away(p.r.w)) || foldedAway.get(e.parent)));
      }
      const below = (i) => {
        const d = list[i].depth, out = [];
        for (let j = i + 1; j < list.length && list[j].depth > d; j++) out.push(list[j].r.w);
        return out;
      };
      return list.flatMap((e, i) => {
        const r = e.r, frozenAway = away(r.w);
        if (frozenAway && !hidden) hiddenFrozen++;
        const out = gone || frozenAway || foldedAway.get(r.w.id);
        seen.push({ id: r.w.id, machine: r.w.machine ?? null, shown: !out, folder: r.folder, parent: e.parent });
        if (out) return [];
        const kids = below(i);
        const kidStatus = URGENT.find((st) => kids.some((w) => w.status === st)) ?? null;
        return [{ type: "space", key: `space-${r.w.id}`, space: r.w, index: r.i, folder: r.folder, nested, frozen: frozen.has(r.w.id),
          depth: depthOf.get(r.w.id), kids: kids.length, folded: kids.length > 0 && spacesFolded.has(r.w.id), kidStatus }];
      });
    };
    const f = foldersOf(machine);
    const own = rows.map((r) => ({ ...r, folder: folderOf(r.w, f, ps), nested }));
    // A child goes where the top of its tree goes.
    const folderById = new Map(own.map((r) => [r.w.id, r.folder]));
    const placed = own.map((r) => {
      const root = rootOf(r.w.id, up);
      return root !== r.w.id && folderById.has(root) ? { ...r, folder: folderById.get(root) } : r;
    });
    return [
      ...f.list.flatMap((folder, n) => {
        const inside = placed.filter((r) => r.folder === folder.id);
        const visitors = guests.filter((g) => g.folder === folder.id);
        const counted = [...inside, ...visitors.flatMap((g) => g.rows)];
        const gone = hidden || folder.folded;
        const own = personal || folder.personal === true;
        if (own) hasPersonal = true;
        const noHead = own && hidePersonal && !counted.some((r) => r.w.active);
        // A folder that holds only hidden frozen spaces goes too.
        const allAway = counted.length > 0 && counted.every((r) => away(r.w));
        return [
          ...(hidden || allAway || noHead ? [] : [{ type: "folder", key: `folder-${key(machine)}-${folder.id}`, folder, machine, n, nested, spaces: counted.map((r) => r.w) }]),
          ...drawTree(inside, gone, own),
          ...visitors.flatMap((g) => machineSection(g.m, g.rows, { nested: true, hidden: gone || (own && hidePersonal && !g.rows.some((r) => r.w.active)), personal: own })),
        ];
      }),
      ...drawTree(placed.filter((r) => !r.folder), hidden, personal),
    ];
  };

  const machineSection = (m, mine, { nested = false, guests = [], hidden = false, personal = false } = {}) => {
    const machine = known.find((k) => k.name === m);
    const connected = !m || machine?.state === "connected";
    const folded = machinesFolded.has(m);
    const head = { type: "machine", key: `machine-${m ?? "local"}`, machine: m, nested, connected, state: machine?.state ?? null, folded };
    // Always built, so `seen` has every space even when the machine is folded.
    const body = mine.length || guests.length ? foldered(mine, m, { guests, nested, hidden: hidden || folded, personal })
      : [machineLoading(m, known, layouts) ? { type: "loading", key: `loading-${m ?? "local"}`, machine: m } : { type: "empty", key: `empty-${m ?? "local"}`, machine: m, nested }];
    return hidden ? [] : [head, ...(folded ? [] : body)];
  };

  const rows = sp.map((w, i) => ({ w, i }));
  const remote = [...new Set([...rows.map((r) => r.w.machine).filter(Boolean), ...known.map((m) => m.name)])].sort();
  const local = foldersOf(null);
  const guests = remote.map((m) => {
    const mine = rows.filter((r) => r.w.machine === m);
    return { m, rows: mine, folder: machineFolder(local, m, mine, ps) };
  });
  const housed = guests.filter((g) => g.folder);
  const loose = guests.filter((g) => !g.folder);
  const here = rows.filter((r) => !r.w.machine);
  let items;
  if (!loose.length) {
    items = machineLoading(null, known, layouts) && !here.length && !housed.length
      ? [{ type: "loading", key: "loading-local", machine: null }]
      : foldered(here, null, { guests: housed });
  } else {
    items = [...machineSection(null, here, { guests: housed }), ...loose.flatMap((g) => machineSection(g.m, g.rows))];
  }
  return { items, seen, hiddenFrozen, hiddenPersonal, personalWaiting, hasPersonal };
}

const key = (machine) => machine ?? "local";

// One space down (dir 1) or up (dir -1) from `activeId` in `seen`, past spaces that are not
// shown, round from the end to the top. Returns the id to select, or null.
export function step(seen, activeId, dir) {
  const len = seen.length;
  if (!len) return null;
  const at = seen.findIndex((s) => s.id === activeId);
  const from = at >= 0 ? at : dir > 0 ? -1 : len;
  for (let n = 1; n <= len; n++) {
    const s = seen[(((from + dir * n) % len) + len) % len];
    if (s.shown) return s.id;
  }
  return null;
}

// The space to show when `id` closes: the one above it in the list, else the one below.
export function near(seen, id) {
  const list = seen.filter((e) => e.shown || e.id === id), i = list.findIndex((e) => e.id === id);
  return i < 0 ? null : (list[i - 1] ?? list[i + 1])?.id ?? null;
}

// Tracks new spaces between ticks and decides what to do with them. It returns actions; the
// host carries them out (saving folders, space.move, space.select), so this stays testable.
export class NewSpaces {
  constructor(ids = []) {
    this.known = new Set(ids);
    this.front = null;   // { id, machine, folder, near } of the space in front at the last tick
    this.coming = {};    // new space id -> { at, from: front then }
    this.labelled = {};  // new space id on this computer -> until when its labels are looked for
  }

  // sp: spaces(); seen: build().seen; want: shared helm.folders.new; folderAt(space): its folder now;
  // labelsOf(space id): the labels of a terminal in that space that has herdr.space-folder or
  // herdr.space-after, else null (see byLabels).
  tick(sp, seen, now, want, folderAt, labelsOf = () => null) {
    const actions = [];
    // The front space closed: show the space above it in the list.
    const was = this.front;
    if (was?.id && !sp.some((s) => s.id === was.id)) {
      this.front = null;
      if (was.near && sp.some((s) => s.id === was.near)) actions.push({ type: "select", id: was.near });
    }
    // A space made from a folder (its + or menu): the first new space on that machine.
    let made = null;
    if (want) {
      const on = (s) => !want.id || (s.machine ?? null) === (want.machine ?? null);
      const before = new Set(want.before);
      const fresh = sp.find((s) => !before.has(s.id) && on(s));
      if (fresh || now > want.until) actions.push({ type: "clear-new" });
      if (fresh) {
        made = fresh.id;
        if (want.id) actions.push({ type: "put", machine: want.machine ?? null, space: fresh, folder: want.id });
      }
    }
    // A space made from the front space (keys, palette) goes under it: a single new space that
    // comes to the front within 3 s, on the same machine, not one a + made.
    const fresh = sp.filter((s) => !this.known.has(s.id));
    for (const s of fresh) {
      this.known.add(s.id);
      if (fresh.length === 1 && s.id !== made && this.front) this.coming[s.id] = { at: now, from: this.front };
      if (!s.machine && s.id !== made) this.labelled[s.id] = now + 60000;
    }
    for (const [id, c] of Object.entries(this.coming)) if (now - c.at > 3000) delete this.coming[id];
    this.byLabels(sp, now, labelsOf, actions);
    const front = sp.find((s) => s.active), c = front && this.coming[front.id];
    if (c) {
      delete this.coming[front.id];
      if ((front.machine ?? null) === c.from.machine) {
        if (c.from.folder) actions.push({ type: "put-if-unset", machine: c.from.machine, space: front, folder: c.from.folder });
        const i = sp.findIndex((w) => w.id === c.from.id), j = sp.findIndex((w) => w.id === front.id);
        if (i >= 0 && j >= 0 && j !== i + 1) actions.push({ type: "move", id: front.id, index: j > i ? i + 2 : i + 1 });
      }
    }
    // A space just made is not where the next one comes from until it shows.
    if (front && !fresh.some((s) => s.id === front.id)) {
      const shown = seen.find((e) => e.id === front.id);
      this.front = { id: front.id, machine: front.machine ?? null, folder: shown ? shown.folder : folderAt(front), near: near(seen, front.id) };
    }
    return actions;
  }

  // A space an agent made with herdr-space-new (dotfiles bin/): the helper labels its terminals
  // herdr.space-folder=<folder id, or "none"> and herdr.space-after=<the space it was made from>.
  // Such a space goes in that folder, unless it already has a place in `of`, and right after that
  // space in Herdr's order. Once per space, within 60 s of it appearing, and only for spaces on
  // this computer (each computer files its own), so a later drag always wins and a reload or a
  // machine coming in never pulls a space back.
  byLabels(sp, now, labelsOf, actions) {
    for (const [id, until] of Object.entries(this.labelled)) {
      const s = sp.find((w) => w.id === id);
      if (!s || now > until) { delete this.labelled[id]; continue; }
      const l = labelsOf(id);
      if (!l) continue;
      delete this.labelled[id];
      delete this.coming[id];
      const folder = l["herdr.space-folder"];
      if (folder && folder !== "none") actions.push({ type: "put-if-unset", machine: null, space: s, folder });
      const after = l["herdr.space-after"];
      const i = after && after !== id ? sp.findIndex((w) => w.id === after) : -1, j = sp.findIndex((w) => w.id === id);
      if (i >= 0 && j >= 0 && j !== i + 1) actions.push({ type: "move", id, index: j > i ? i + 2 : i + 1 });
    }
  }
}

// labelsOf for NewSpaces.tick: the labels of a live terminal on this computer in each space that
// carries herdr.space-folder or herdr.space-after. getTerms (terminals) is read only when a new
// space is waiting, at most once a tick.
export function spaceLabels(getTerms) {
  let by = null;
  return (id) => {
    if (!by) {
      by = {};
      for (const t of getTerms()) {
        const l = t.labels, sp = l?.["herdr.space"];
        if (t.state !== "live" || !sp || String(t.address).includes("/")) continue;
        if (l["herdr.space-folder"] || l["herdr.space-after"]) by[sp] ??= l;
      }
    }
    return by[id] ?? null;
  };
}
