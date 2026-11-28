// Scheduled agents (agent-run, in Oystein's dotfiles): agent-run labels the agent's terminal
// herdr.agent=<name>, herdr.agent-state=running|open|waiting and
// herdr.agent-next-run="YYYY-MM-DD HH:MM" (Oslo time). herdr-core syncs labels between machines,
// so a space on another machine shows its tag too.
//
// From the space-folders mod's scheduled-space code (ours). Changed for helm: a module of its own.

// App space id ("box/sp1" for another machine) -> { agent, state, next }.
export function scheduledSpaces(terms) {
  const by = new Map();
  for (const t of terms) {
    if (t.state !== "live") continue;
    const l = t.labels, sp = l?.["herdr.space"];
    if (!sp || !l["herdr.agent"]) continue;
    const slash = t.address.indexOf("/");
    by.set(slash > 0 ? `${t.address.slice(0, slash)}/${sp}` : sp, {
      agent: l["herdr.agent"], state: l["herdr.agent-state"] ?? "waiting", next: l["herdr.agent-next-run"] ?? "",
    });
  }
  return by;
}

// The short tag after the clock: "running", "open" (left open after a run), or the next run
// ("17:00" today, "sun 10:00" later). The weekday comes from a fixed list: toLocaleDateString in
// the window's script engine ignores the weekday option and gives the whole date.
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
export function scheduleTag(s, now = new Date()) {
  if (s.state === "running") return "running";
  if (s.state === "open") return "open";
  if (!s.next) return "scheduled";
  const [d, hm] = s.next.split(" ");
  const iso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  if (d === iso) return hm;
  const [y, m, dd] = d.split("-").map(Number);
  return `${WEEKDAYS[new Date(y, m - 1, dd).getDay()]} ${hm}`;
}
