// Helpers (Claude Code subagents) that wait at a permission prompt: bin/helper-asks.py on each
// machine every 30 s. The script leaves one note in the main session's inbox after 5 minutes; this
// puts what it found under KEYS.helperAsks for the Agents list's "Helper waits" mark. Read only:
// it answers nothing.
import { agents, exec, appHome, checking } from "herdr";
import { machineOf } from "../lib/names.js";
import { write, KEYS } from "../lib/store.js";

export const HELPER_ASKS_MS = 30000;
// The window marks a helper after the same wait as the note (the script's WAIT).
export const SHOW_AFTER = 300;

const scriptFor = (machine) => (machine
  ? '"${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/helm/bin/helper-asks.py"'
  : `"${appHome()}/mods/helm/bin/helper-asks.py"`);

// The machines with agents: this one (null) and each other one the window shows.
export function machines(list) {
  const out = new Set([null]);
  for (const a of list) out.add(machineOf(a.address) ?? null);
  return [...out];
}

// { byAddress: { address: [{ helper, tool, since, waited }] } } from each machine's open list,
// only those that waited SHOW_AFTER seconds, the longest wait first.
export function byAddress(results) {
  const out = {};
  for (const [m, open] of results) {
    for (const x of open ?? []) {
      if (!x || (x.waited ?? 0) < SHOW_AFTER) continue;
      const address = m ? `${m}/${x.terminal}` : x.terminal;
      (out[address] ??= []).push({ helper: String(x.helper ?? "a helper"), tool: String(x.tool ?? "a tool"), since: x.since ?? 0, waited: x.waited ?? 0 });
    }
  }
  for (const list of Object.values(out)) list.sort((a, b) => b.waited - a.waited);
  return { byAddress: out };
}

// The mark's tooltip: who waits for what, and how long.
export function tooltip(list) {
  return list.map((x) => `Helper ${x.helper} waits for permission to use ${x.tool} (${Math.floor(x.waited / 60)} min). Answer it in the terminal.`).join("\n");
}

export class HelperAsksEngine {
  start(cx) {
    if (checking()) return;
    this.busy = false;
    this.last = new Map();
    const go = (cx) => this.tick(cx);
    cx.timer.after(5000, go);
    cx.timer.every(HELPER_ASKS_MS, go);
  }

  tick(cx) {
    if (this.busy) return;
    this.busy = true;
    const list = machines(agents());
    cx.spawn(async () => {
      try {
        for (const m of list) {
          const r = await exec("sh", ["-c", `exec python3 -I ${scriptFor(m)}`], m ? { on: m, timeout: 120000 } : { timeout: 120000 }).catch(() => null);
          // A machine that failed this time keeps its last result.
          if (!r || r.code !== 0) continue;
          try { this.last.set(m, JSON.parse(r.stdout).open ?? []); } catch { /* keep the last */ }
        }
        for (const m of [...this.last.keys()]) if (!list.includes(m)) this.last.delete(m);
        write(KEYS.helperAsks, byAddress(this.last));
      } finally { this.busy = false; }
    });
  }
}
