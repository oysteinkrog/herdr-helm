// A space's right-click menu (popup, 260 x 360, each row with its key): Freeze space… or Thaw space, Kill space…, Rename,
// Put under (the space above) and Move out of (its parent) for the space tree, the worktree
// items when the space is in a git repo, and Close. Up and down move the selection,
// Enter picks, Escape closes; the selection follows the pointer.
//
// From the space-freeze mod (ours; see NOTICE for the Herdr parts it was built on). Changed for
// helm: a part of its own, menu rows from lib/ui.js, the freeze engine.
import { div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { theme, spaces, panes, run, exec, openOverlay, closeOverlay } from "herdr";
import { menuKey, menuRows, keyFor } from "../lib/ui.js";
import { place, drop } from "../engines/spaces/folders.js";
import { refresh } from "../engines/freeze.js";
import { liveList } from "../engines/spaces/live.js";
import { setParent } from "../engines/spaces/tree.js";

// The tree moves for space `id`, from the list as shown (`seen`): "under" is the space above it
// at the same level, which it can go under; "out" is its parent, which it can leave.
export function treeMoves(seen, id) {
  const at = seen.findIndex((e) => e.id === id);
  if (at < 0) return { under: null, out: null };
  const me = seen[at];
  let above = null;
  for (let i = at - 1; i >= 0; i--) {
    const e = seen[i];
    if (e.machine !== me.machine) break;
    if (e.id === me.parent) break;
    if (e.shown !== false && e.parent === me.parent && e.folder === me.folder) { above = e.id; break; }
  }
  return { under: above, out: me.parent ?? null, grand: me.parent ? seen.find((e) => e.id === me.parent)?.parent ?? null : null, folder: me.folder ?? null };
}

// "main" for a repo's own checkout, "linked" for a worktree, null outside git.
export async function checkout(folder, on) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on });
  if (top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

export class SpaceMenu {
  static sample = { space: "sp-sample", frozen: false };

  init(p, cx) {
    this.space = spaces().find((s) => s.id === p.space) ?? null;
    this.frozen = Boolean(p.frozen);
    this.overlay = p.overlay ?? null;
    this.git = null;
    this.state = { at: 0 };
    this.handle = cx?.focus_handle?.() ?? null;
    this.handle?.focus();
    if (!this.space || !cx?.spawn) return;
    const folder = place(this.space, panes());
    const machine = this.space.machine ?? null;
    cx.spawn(async (cx) => {
      if (folder) this.git = await checkout(folder, machine).catch(() => null);
      // Another window or a manager session may have frozen or thawed it.
      await refresh(machine).catch(() => null);
      cx.notify();
    });
  }

  close() { closeOverlay(this.overlay); }

  items() {
    const s = this.space;
    if (!s) return [];
    const worktree = (action) => () => openOverlay({ mod: "worktree", kind: "dialog", ...(action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }), props: { space: s.id, action } });
    return [
      this.frozen
        ? { label: "Thaw space", icon: "snowflake", key: keyFor("helm.freeze-or-thaw-space"), act: () => openOverlay({ mod: "helm", kind: "dialog", width: 420, props: { part: "thaw", space: s.id } }) }
        : { label: "Freeze space…", icon: "snowflake", key: keyFor("helm.freeze-or-thaw-space"), act: () => openOverlay({ mod: "helm", kind: "dialog", width: 480, props: { part: "freeze", space: s.id } }) },
      { label: "Kill space…", icon: "power", key: keyFor("helm.kill-space"), act: () => openOverlay({ mod: "helm", kind: "dialog", width: 460, props: { part: "kill", space: s.id } }) },
      { label: "Rename", sep: true, key: keyFor("space.rename"), act: () => run("space.rename", { id: s.id }) },
      ...this.treeItems(s),
      ...(this.git ? [{ label: "New worktree", act: worktree("new") }, { label: "Open worktree", act: worktree("open") }] : []),
      ...(this.git === "linked" ? [{ label: "Remove worktree", act: worktree("remove") }] : []),
      { label: "Close", sep: true, key: keyFor("space.close"), act: () => run("space.close", { id: s.id }) },
    ];
  }

  // Nest under the space above, or move out one level, as in an outline.
  treeItems(s) {
    const moves = treeMoves(liveList().seen, s.id);
    const name = (id) => spaces().find((w) => w.id === id)?.name ?? "it";
    const out = [];
    if (moves.under) out.push({ label: `Put under ${name(moves.under)}`, act: () => setParent(s, moves.under) });
    if (moves.out) out.push({ label: `Move out of ${name(moves.out)}`, act: () => {
      setParent(s, moves.grand);
      // At the top it keeps the folder it is shown in, not the one its own rules would pick.
      if (!moves.grand) drop(s, moves.folder, panes());
      const sp = spaces(), i = sp.findIndex((w) => w.id === moves.out);
      if (i >= 0) run("space.move", { id: s.id, index: i + 1 });
    } });
    return out;
  }

  pick(i) {
    const it = this.items()[i];
    if (!it) return;
    this.close();
    it.act();
  }

  render() {
    const t = theme();
    if (!this.space) return div().p(10).bg(t.popover).text_color(t.dim).child("That space is gone.");
    const items = this.items().map((it) => (it.icon ? { ...it, iconColor: t.ansi4 ?? t.muted } : it));
    return v_flex().id("space-menu").when(Boolean(this.handle), (el) => el.track_focus(this.handle)).w_full().min_h(0).p(5)
      .bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => { if (menuKey(e.key, this.state, items.length, (i) => this.pick(i), () => this.close())) { cx.stop_propagation(); cx.notify(); } })
      .children(menuRows(t, "space-item", items, this.state, (i) => this.pick(i)));
  }
}
