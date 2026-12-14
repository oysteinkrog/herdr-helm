// The Kill dialog (460 wide) and the Killed list (520 wide).
//
// Kill asks once, then runs space-kill on the space's machine, which closes the space; the
// engine there refuses what must not be killed (a protected space, a busy agent, a /loop or
// /goal, a jobd job) and its error is shown here. When background work holds the kill (a Claude's
// background shells, Monitors or subagents, sorted by claude-bg into waiters and real work), the
// dialog lists each item and offers "Stop all and kill", which runs space-kill with
// --stop-background: it stops all of them and kills. The Killed list shows every machine's killed
// spaces, newest first, each with Revive and Forget (off the list, not revived): space-revive makes a new space with the same name in the
// same folder and resumes its Claude sessions. Every step finishes before the overlay closes.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, spaces, closeOverlay, notify, shared } from "herdr";
import { button, dialog } from "../lib/ui.js";
import { KEYS, read } from "../lib/store.js";
import { kill, backgroundOf, revive, forgetRecord, refreshKilled, loadKilled, dropKilled, when } from "../engines/kill.js";
import { refresh as refreshFrozen, mark } from "../engines/freeze.js";
import { folders, key } from "../engines/spaces/folders.js";
import { localId } from "../lib/names.js";

const machineOf = (s) => s?.machine ?? null;

export function killToast(name, r) {
  const kept = r.kept ?? [];
  const wt = r.worktrees_queued === 1 ? "Its worktree is removed tonight." : r.worktrees_queued > 1 ? `Its ${r.worktrees_queued} worktrees are removed tonight.` : "";
  return {
    title: `Killed ${name}`,
    body: [wt, kept.length ? `Kept: ${kept.map((k) => `${k.root} (${k.why})`).join(", ")}.` : "", "Revive it from the Killed list."].filter(Boolean).join(" "),
    level: "success",
  };
}

export const reviveToast = (name) => ({ title: `Revived ${name}`, body: "A new space with the same name is in the same folder, with its Claude sessions resumed.", level: "success" });

// "home · Agents · 3h ago by oystein": where it was and who killed it, when.
export function killedLine(k, now = Date.now()) {
  // The folder's name from helm's folders, or from the space-folders mod's when the krog layout
  // (not helm) draws the sidebar. Both keep the same format.
  const m = k.machine ?? null;
  const list = folders(m).list.length ? folders(m).list : (shared("space-folders") ?? {})[key(m)]?.list ?? [];
  const folder = k.folder ? list.find((f) => f.id === k.folder)?.name : null;
  const ago = when(k.killed_at, now);
  return [k.machine, folder, [ago, k.by ? `by ${k.by}` : ""].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
}

const gone = (t) => div().p(10).bg(t.popover).text_color(t.dim).child("That space is gone.");

export class Kill {
  static sample = { space: "sp-sample" };

  init(p, cx) {
    this.space = spaces().find((s) => s.id === p.space) ?? null;
    this.overlay = p.overlay ?? null;
    this.error = null;
    this.background = null;
    this.working = false;
    this.handle = cx?.focus_handle?.() ?? null;
    this.handle?.focus();
  }

  // stopBackground: the "Stop all and kill" button, after a kill was refused for background work.
  async go(cx, stopBackground = false) {
    this.working = true;
    this.error = null;
    if (!stopBackground) this.background = null;
    cx.notify();
    const s = this.space, m = machineOf(s);
    try {
      const r = await kill(m, localId(s), { stopBackground });
      mark(s.id, null);
      await refreshKilled(m).catch(() => null);
      await refreshFrozen(m).catch(() => null);
      notify(killToast(s.name, r));
      closeOverlay(this.overlay);
      return;
    } catch (e) {
      this.background = stopBackground ? null : backgroundOf(e);
      this.error = this.background ? null : String(e.message ?? e);
      this.working = false;
    }
    cx.notify();
  }

  // One row per background item: its class (waiter or real work) and command line.
  backgroundList(t) {
    const items = this.background ?? [];
    const real = items.filter((b) => b.class === "real").length;
    const head = real
      ? `Background work still runs (${real} real, ${items.length - real} waiting). Stop all and kill stops every item below.`
      : "Background work still runs. Stop all and kill stops every item below.";
    const row = (b, n) => h_flex().id(`kill-bg-${n}`).gap(8).items_start().min_w(0).py(3)
      .child(div().w(52).flex_none().text_size(11.5).font_medium().text_color(b.class === "real" ? t.ansi1 : t.dim)
        .child(b.class === "real" ? "real" : b.class === "waiter" ? "waiting" : b.kind || "work"))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(11.5).text_color(t.foreground).child(b.cmd || "(no command line)"))
        .when(Boolean(b.why || b.kind), (el) => el.child(div().truncate().text_size(11).text_color(t.dim)
          .child([b.kind, b.why].filter(Boolean).join(" · ")))));
    return v_flex().gap(6)
      .child(div().text_color(t.ansi1).child(head))
      .child(v_flex().id("kill-bg-list").max_h(220).overflow_y_scrollbar().px(10).py(6).rounded(8).bg(t.background).children(items.map(row)));
  }

  render() {
    const t = theme();
    if (!this.space) return gone(t);
    const held = Boolean(this.background);
    const body = v_flex().gap(8)
      .child(div().text_color(t.muted).child(`Kill ${this.space.name}? The space closes with its shells; the Claude session and branch stay, the worktree is removed tonight.`))
      .child(div().text_color(t.dim).child("Uncommitted changes are saved first. Revive it later from the Killed list in the sidebar."))
      .when(held, (el) => el.child(this.backgroundList(t)))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.ansi1).child(this.error)));
    return dialog(t, "kill", {
      title: `Kill ${this.space.name}`, iconName: "power", handle: this.handle, body,
      onEscape: () => closeOverlay(this.overlay),
      buttons: [
        button(t, "kill-cancel", this.error || held ? "Close" : "Cancel", () => closeOverlay(this.overlay)),
        held
          ? button(t, "kill-stop-go", this.working ? "Stopping…" : "Stop all and kill", (_e, cx) => this.go(cx, true), { primary: true, enabled: !this.working })
          : button(t, "kill-go", this.working ? "Killing…" : "Kill", (_e, cx) => this.go(cx), { primary: true, enabled: !this.working }),
      ],
    });
  }
}

export class Killed {
  static sample = {};

  init(p, cx) {
    this.overlay = p.overlay ?? null;
    this.error = null;
    this.reviving = null;
    this.handle = cx?.focus_handle?.() ?? null;
    this.handle?.focus();
    if (!cx?.spawn) return;
    cx.spawn(async (cx) => {
      await loadKilled(read(KEYS.machines, []).map((m) => m.name)).catch(() => null);
      cx.notify();
    });
  }

  async revive(k, cx) {
    this.reviving = `${k.machine ?? ""}/${k.space}`;
    this.error = null;
    cx.notify();
    try {
      await revive(k.machine ?? null, k.space);
      dropKilled(k.machine ?? null, k.space);
      notify(reviveToast(k.name));
    } catch (e) {
      this.error = `${k.name}: ${String(e.message ?? e)}`;
    }
    await refreshKilled(k.machine ?? null).catch(() => null);
    this.reviving = null;
    cx.notify();
  }

  // Forget: off the list, not revived. No question: the engine keeps the record under revived/.
  async forget(k, cx) {
    this.reviving = `${k.machine ?? ""}/${k.space}`;
    this.error = null;
    cx.notify();
    try {
      await forgetRecord(k.machine ?? null, k.space);
      dropKilled(k.machine ?? null, k.space);
    } catch (e) {
      this.error = `${k.name}: ${String(e.message ?? e)}`;
    }
    await refreshKilled(k.machine ?? null).catch(() => null);
    this.reviving = null;
    cx.notify();
  }

  render() {
    const t = theme();
    const list = read(KEYS.killed, []);
    const now = Date.now();
    const row = (k, n) => h_flex().id(`killed-${n}`).gap(10).items_center().min_w(0).py(4)
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().font_medium().text_color(t.foreground).child(k.name ?? k.space))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(killedLine(k, now))))
      .child(button(t, `revive-${n}`, this.reviving === `${k.machine ?? ""}/${k.space}` ? "Reviving…" : "Revive",
        (_e, cx) => this.revive(k, cx), { enabled: this.reviving === null }))
      .child(button(t, `forget-${n}`, "Forget", (_e, cx) => this.forget(k, cx), { enabled: this.reviving === null }));
    const body = v_flex().gap(8)
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.ansi1).child(this.error)))
      .child(list.length
        ? v_flex().id("killed-list").max_h(380).overflow_y_scrollbar().px(10).py(6).rounded(8).bg(t.background).children(list.map(row))
        : div().text_color(t.dim).child("No killed spaces. Right-click a space and pick Kill to close it and keep its Claude sessions."));
    return dialog(t, "killed", {
      title: "Killed spaces", iconName: "power", handle: this.handle, body,
      onEscape: () => closeOverlay(this.overlay),
      buttons: [button(t, "killed-close", "Close", () => closeOverlay(this.overlay))],
    });
  }
}
