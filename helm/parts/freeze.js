// The Freeze dialog (480 wide) and the Thaw dialog (420 wide).
//
// Freeze lists the programs that would exit, and is off while an agent there is working or
// waiting for an answer; the plan is read again every 3 s while one is busy. Pressing Freeze, or
// opening Thaw (picking Thaw in the menu is the go-ahead), queues the job and closes the dialog:
// the host runs it in the background and ends it with a toast (engines/freeze.js, FreezeJobs).
//
// From the space-freeze mod (ours; see NOTICE). Changed for helm: two parts, the dialog frame and
// buttons from lib/ui.js, the freeze engine, and a check of the script's version first.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, spaces, closeOverlay, notify } from "herdr";
import { button, dialog } from "../lib/ui.js";
import { freezeSh, checkVersion, queueJob, pendingJobs, freezeToast, thawToast } from "../engines/freeze.js";
import { localId } from "../lib/names.js";

const machineOf = (s) => s?.machine ?? null;
export const what = (e) => (e.kind === "claude" ? "Claude Code" : e.kind === "codex" ? "Codex" : (e.argv ?? []).join(" ") || "program");
export const programs = (plan) => (plan?.terminals ?? []).filter((e) => e.kind !== "shell");
export const busyOnes = (plan) => programs(plan).filter((e) => e.status === "working" || e.status === "blocked");

export { freezeToast, thawToast };

const gone = (t) => div().p(10).bg(t.popover).text_color(t.dim).child("That space is gone.");

export class Freeze {
  static sample = { space: "sp-sample" };

  init(p, cx) {
    this.space = spaces().find((s) => s.id === p.space) ?? null;
    this.overlay = p.overlay ?? null;
    this.plan = null;
    this.error = null;
    this.handle = cx?.focus_handle?.() ?? null;
    this.handle?.focus();
    if (!this.space || !cx?.spawn) return;
    cx.spawn(async (cx) => {
      try {
        await checkVersion(machineOf(this.space));
        this.plan = await freezeSh(machineOf(this.space), "plan", localId(this.space));
      } catch (e) { this.error = String(e.message ?? e); }
      cx.notify();
    });
    // While an agent is busy, look again every 3 s, so Freeze turns on when it is idle.
    cx.timer.every(3000, (cx) => {
      if (this.polling || !busyOnes(this.plan).length) return;
      this.polling = true;
      cx.spawn(async (cx) => {
        try { this.plan = await freezeSh(machineOf(this.space), "plan", localId(this.space)); } catch { /* keep the last plan */ }
        this.polling = false;
        cx.notify();
      });
    });
  }

  go(cx) {
    const s = this.space;
    if (!queueJob("freeze", s)) { this.error = `${s.name} is already being frozen or thawed.`; cx.notify(); return; }
    notify({ title: `Freezing ${s.name}`, body: "It runs in the background. A note shows when it is done.", timeout: 4000 });
    closeOverlay(this.overlay);
  }

  render() {
    const t = theme();
    if (!this.space) return gone(t);
    const progs = programs(this.plan), busy = busyOnes(this.plan);
    const queued = Boolean(pendingJobs()[this.space.id]);
    const can = Boolean(this.plan) && progs.length > 0 && busy.length === 0 && !queued;
    const row = (e) => h_flex().gap(8).items_center().min_w(0)
      .child(div().flex_none().text_color(t.foreground).child(what(e)))
      .child(div().min_w(0).truncate().text_color(t.dim).child(e.name ?? e.address))
      .when(Boolean(e.status), (el) => el.child(div().flex_none().text_color(busy.includes(e) ? t.ansi1 : t.dim).child(e.status)));
    let body;
    if (this.error) body = div().text_color(t.ansi1).child(this.error);
    else if (!this.plan) body = div().text_color(t.dim).child("Looking at what runs in this space…");
    else if (!progs.length) body = div().text_color(t.dim).child("Nothing runs in this space: there is nothing to freeze.");
    else body = v_flex().gap(6)
      .child(div().text_color(t.muted).child("These programs will exit and their shells close. The space then shows one Frozen tab with a Thaw button, which starts them again in the same tabs (Claude Code with --resume)."))
      .child(v_flex().gap(4).p(10).rounded(8).bg(t.background).children(progs.map(row)))
      .when(busy.length > 0, (el) => el.child(div().text_color(t.ansi1).child("An agent here is working or waiting for an answer. Freeze is off until it is idle.")));
    return dialog(t, "freeze", {
      title: `Freeze ${this.space.name}`, iconName: "snowflake", handle: this.handle, body,
      onEscape: () => closeOverlay(this.overlay),
      buttons: [
        button(t, "freeze-cancel", "Cancel", () => closeOverlay(this.overlay)),
        button(t, "freeze-go", queued ? "Freezing…" : "Freeze", (_e, cx) => this.go(cx), { primary: true, enabled: can }),
      ],
    });
  }
}

export class Thaw {
  static sample = { space: "sp-sample" };

  init(p, cx) {
    this.space = spaces().find((s) => s.id === p.space) ?? null;
    this.overlay = p.overlay ?? null;
    this.error = null;
    this.handle = cx?.focus_handle?.() ?? null;
    this.handle?.focus();
    if (!this.space || !cx?.spawn) return;
    if (!queueJob("thaw", this.space)) { this.error = `${this.space.name} is already being frozen or thawed.`; return; }
    notify({ title: `Thawing ${this.space.name}`, body: "It runs in the background. A note shows when it is done.", timeout: 4000 });
    cx.spawn(async () => closeOverlay(this.overlay));
  }

  render() {
    const t = theme();
    if (!this.space) return gone(t);
    const body = this.error ? div().text_color(t.ansi1).child(this.error) : div().text_color(t.dim).child("Thawing in the background…");
    return dialog(t, "thaw", {
      title: `Thaw ${this.space.name}`, iconName: "snowflake", handle: this.handle, body,
      onEscape: () => closeOverlay(this.overlay),
      buttons: [button(t, "thaw-close", "Close", () => closeOverlay(this.overlay))],
    });
  }
}
