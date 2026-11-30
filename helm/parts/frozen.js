// The Frozen tab: what a frozen space shows in place of its shells. freeze.sh opens it as a mod
// tab (props { part: "frozen", space: <id on its own machine> }) and closes it after a full thaw.
// One Thaw button in the middle; Enter presses it, so Ctrl+K to the space, then Enter, thaws it.
// It reads the space's freeze state itself, so it works in every layout, not only where helm's
// engines run.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, spaces, notify, shared, setShared } from "herdr";
import { icon, spinner } from "../lib/ui.js";
import { freezeSh, checkVersion, refresh, mark } from "../engines/freeze.js";
import { when } from "../engines/kill.js";
import { thawToast } from "./freeze.js";
import { localId } from "../lib/names.js";

// The space-freeze mod's mirror (the krog layout's sidebar), keyed like helm's.
const KROG_MIRROR = "space-freeze.frozen";

export class Frozen {
  static sample = { space: "sp-sample" };

  init(p, cx) {
    this.id = p.space ?? null;
    this.state = null;      // freeze.sh list entry for this space, or false when it is not frozen
    this.working = false;
    this.error = null;
    this.result = null;
    this.handle = cx?.focus_handle?.() ?? null;
    this.handle?.focus();
    if (cx?.spawn) cx.spawn(async (cx) => { await this.load(); cx.notify(); });
  }

  space() {
    return spaces().find((s) => localId(s) === this.id) ?? null;
  }

  async load() {
    const s = this.space();
    if (!s) return;
    try {
      const list = await freezeSh(s.machine ?? null, "list");
      this.state = list.find((f) => f.space === this.id) ?? false;
    } catch (e) { this.error = String(e.message ?? e); }
  }

  command(c) {
    if (c === "focus") this.handle?.focus();
  }

  async thaw(cx) {
    const s = this.space();
    if (!s || this.working) return;
    this.working = true;
    this.error = null;
    cx.notify();
    const m = s.machine ?? null;
    try {
      await checkVersion(m);
      const r = await freezeSh(m, "thaw", localId(s));
      if (!r.left) {
        mark(s.id, null);
        const krog = { ...(shared(KROG_MIRROR) ?? {}) };
        delete krog[s.id];
        setShared(KROG_MIRROR, krog);
      }
      notify(thawToast(s.name, r));
      this.result = r.left ? r : null;
      if (r.errors?.length) this.error = r.errors.join(". ");
    } catch (e) {
      this.error = String(e.message ?? e);
    }
    await refresh(m).catch(() => null);
    await this.load();
    this.working = false;
    cx.notify();
  }

  render() {
    const t = theme();
    const s = this.space();
    const frozen = this.state !== false;
    const what = this.state ? `${this.state.count} ${this.state.count === 1 ? "program" : "programs"} stopped ${when(this.state.frozen_at)}.` : "";
    const title = !s ? "This space is gone" : frozen ? `${s.name} is frozen` : `${s.name} is not frozen`;
    const sub = !s ? "" : !frozen ? "It was thawed. Close this tab."
      : this.result ? `${this.result.thawed} started again, ${this.result.left} could not start. Thaw again to retry.`
      : [what, "Nothing runs here. Thaw starts the programs again (Claude Code with --resume)."].filter(Boolean).join(" ");
    const enabled = Boolean(s) && frozen && !this.working;
    const thawBtn = h_flex().id("frozen-thaw").h(40).px(22).gap(8).items_center().rounded(10)
      .bg(t.solid).text_color(t.solid_foreground).text_size(14).font_semibold()
      .when(!enabled, (el) => el.opacity(0.45))
      .when(enabled, (el) => el.cursor_pointer().hover((st) => st.opacity(0.88)).on_click((_e, cx) => this.thaw(cx)))
      .child(this.working ? spinner(t, 14) : svg(icon("snowflake")).size(14).text_color(t.solid_foreground))
      .child(this.working ? "Thawing…" : "Thaw")
      .child(div().ml(4).px(6).py(1).rounded(5).bg(t.solid_foreground + "26").text_size(11).child("Enter"));
    return v_flex().id("frozen").size_full().items_center().justify_center().gap(14).p(24)
      .bg(t.background).text_color(t.foreground)
      .when(Boolean(this.handle), (el) => el.track_focus(this.handle))
      .on_key_down((e, cx) => { if (e.key === "enter" && enabled) { this.thaw(cx); cx.stop_propagation(); } })
      .child(svg(icon("snowflake")).size(44).text_color(t.ansi4 ?? t.accent ?? t.foreground))
      .child(div().text_size(20).font_semibold().child(title))
      .when(Boolean(sub), (el) => el.child(div().max_w(460).text_center().text_color(t.muted).child(sub)))
      .when(Boolean(s) && frozen, (el) => el.child(div().pt(6).child(thawBtn)))
      .when(Boolean(this.error), (el) => el.child(div().max_w(460).text_center().text_color(t.ansi1).child(this.error)));
  }
}
