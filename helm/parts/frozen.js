// The Frozen tab: what a frozen space shows in place of its shells. freeze.sh opens it as a mod
// tab (props { part: "frozen", space: <id on its own machine> }) and closes it after a full thaw.
// One Thaw button in the middle; Enter presses it, so Ctrl+K to the space, then Enter, thaws it.
// The view is parts/placeholder.js, shared with the Scheduled tab.
// It reads the space's freeze state itself, so it works in every layout, not only where helm's
// engines run.
import { theme, spaces, notify, shared, setShared } from "herdr";
import { placeholder } from "./placeholder.js";
import { freezeSh, checkVersion, refresh, mark } from "../engines/freeze.js";
import { when } from "../engines/kill.js";
import { when as clockWhen } from "../engines/schedule.js";
import { thawToast } from "./freeze.js";
import { localId } from "../lib/names.js";

// The space-freeze mod's mirror (the krog layout's sidebar), keyed like helm's.
const KROG_MIRROR = "space-freeze.frozen";

// The space's own next wakeup (freeze.sh saves wake_at, epoch seconds, from a /loop wakeup or a
// session cron job; a timer in Oystein's dotfiles thaws it then): "17:00" today, else "fri 08:00".
export function wakeLine(wakeAt, now = new Date()) {
  if (typeof wakeAt !== "number" || !Number.isFinite(wakeAt)) return "";
  const d = new Date(wakeAt * 1000);
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `It wakes for its next /loop or cron job at ${clockWhen(stamp, now)}, and freezes again after it if the next one is at least 55 minutes away.`;
}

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
      : [what, wakeLine(this.state?.wake_at), "Nothing runs here. Thaw starts the programs again (Claude Code with --resume)."].filter(Boolean).join(" ");
    return placeholder(t, {
      id: "frozen", handle: this.handle, iconName: "snowflake", iconColor: t.ansi4, title, lines: [sub], error: this.error,
      button: Boolean(s) && frozen ? {
        id: "frozen-thaw", label: "Thaw", iconName: "snowflake", working: this.working, workingLabel: "Thawing…",
        enabled: true, onClick: (cx) => this.thaw(cx),
      } : null,
    });
  }
}
