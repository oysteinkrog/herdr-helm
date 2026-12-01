// The Scheduled tab: what a scheduled agent's space shows between runs, in place of an idle shell.
// The window keeps one in each scheduled space (engines/schedule.js: helm's spaces engine, or
// space-folders in the krog layout). props { part: "scheduled", space: <id on its own machine> }.
// It shows the agent, its last run and its next run, and one button: Run now starts a run at once
// (agent-run NAME --why "woken early by Oystein"); while a run goes, Show the run opens its tab.
// Enter presses the button. The view is parts/placeholder.js, shared with the Frozen tab.
import { theme, spaces, panes, terminals, run } from "herdr";
import { placeholder } from "./placeholder.js";
import { scheduledSpaces, loadStatus, runNow, when } from "../engines/schedule.js";
import { FOREIGN, read } from "../lib/store.js";
import { localId } from "../lib/names.js";

// "14:12 done in 3 min, session 3091ea32-... ended" -> "14:12 done in 3 min".
export function shortResult(last) {
  return (last ?? "").replace(/,? ?\(?session [0-9a-f-]{8,}( ended)?\)?/, "").trim();
}

export class Scheduled {
  static sample = { space: "sp-sample" };

  init(p, cx) {
    this.id = p.space ?? null;
    this.starting = false;  // Run now pressed, the run's terminal is not there yet
    this.error = null;
    this.handle = cx?.focus_handle?.() ?? null;
    this.handle?.focus();
    if (!cx?.spawn) return;
    cx.spawn(async (cx) => { await this.load(); cx.notify(); });
    cx.timer.every(15000, (cx) => cx.spawn(async (cx) => { await this.load(); cx.notify(); }));
  }

  space() {
    return spaces().find((s) => localId(s) === this.id) ?? null;
  }

  async load() {
    const s = this.space();
    if (s) await loadStatus(s.machine ? [s.machine] : []).catch(() => null);
  }

  command(c) {
    if (c === "focus") this.handle?.focus();
  }

  sched() {
    const s = this.space();
    return s ? scheduledSpaces(terminals(), read(FOREIGN.schedule, {})).get(s.id) ?? null : null;
  }

  // The tab of the run's terminal, when it has one in this window.
  runTab(sc) {
    return sc?.terminal ? panes().find((p) => p.terminal === sc.terminal)?.tab ?? null : null;
  }

  start(cx) {
    const s = this.space(), sc = this.sched();
    if (!s || !sc || this.starting) return;
    this.starting = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await runNow(s.machine ?? null, sc.agent);
        // agent-run labels the run's terminal "running" within seconds (after its brief); until then, the spinner.
        for (let i = 0; i < 120 && this.sched()?.state !== "running"; i++) await cx.sleep(500);
      } catch (e) {
        this.error = String(e.message ?? e);
      }
      this.starting = false;
      await this.load();
      cx.notify();
    });
  }

  render() {
    const t = theme();
    const s = this.space(), sc = this.sched();
    if (!s || !sc) {
      return placeholder(t, {
        id: "scheduled", handle: this.handle, iconName: "clock", title: !s ? "This space is gone" : "No scheduled agent here",
        lines: [s ? "Its agent is not scheduled on its machine any more. Close this tab." : ""], button: null, error: this.error,
      });
    }
    const running = sc.state === "running", open = sc.state === "open";
    const tab = this.runTab(sc);
    const last = shortResult(sc.last);
    const lines = [
      running ? "A run is going now, in a tab of its own." : open ? "The last run was left open: it needs you. Its tab is next to this one." : "",
      last ? `Last run: ${last}` : "No run yet.",
      sc.next ? `Next run: ${when(sc.next)}` : "",
      !running && !open ? "Nothing runs here between runs. Each run starts a fresh Claude Code in a tab of its own." : "",
    ];
    const button = (running || open)
      ? { id: "scheduled-show", label: "Show the run", iconName: "terminal", enabled: Boolean(tab), onClick: () => run("tab.select", { id: tab }) }
      : { id: "scheduled-run", label: "Run now", iconName: "clock", working: this.starting, workingLabel: "Starting…", enabled: true, onClick: (cx) => this.start(cx) };
    return placeholder(t, {
      id: "scheduled", handle: this.handle, iconName: "clock", iconColor: running ? t.working : t.ansi3,
      title: `${sc.agent} ${running ? "is running" : open ? "is waiting for you" : "is scheduled"}`,
      lines, button, error: this.error,
    });
  }
}
