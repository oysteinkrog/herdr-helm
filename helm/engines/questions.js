// What the My questions panel shows: the messages the person typed to each Claude Code agent,
// with the agent's answer, scanned from the transcripts by bin/questions.py on each agent's own
// machine. The pure parts (which messages are questions, their titles, read and unread) are here
// so they can be tested; the panel only draws.
//
// Privacy: the text stays in the panel's memory. helm.prefs keeps only ids and times.
import { agents, focused, exec, appHome } from "herdr";
import { machineOf } from "../lib/names.js";
import { local, spaceAgents } from "./artifacts.js";
import { prefs, setPref, write, KEYS } from "../lib/store.js";

export const REFRESH_MS = 4000;      // the agents the panel shows
export const ALL_REFRESH_MS = 20000; // every agent, for the unread count
const SEEN_KEEP = 600;               // read marks kept, newest first
const SINCE_KEEP = 400;              // sessions whose first scan time is kept

// The words the person wrote, without pasted material, code, links or chat wrappers.
export function ownWords(text) {
  return String(text ?? "")
    .replace(/<pasted_content[^>]*>[\s\S]*?(<\/pasted_content>|$)/g, " ")
    .replace(/<hc task=[^>]*>[\s\S]*?<\/hc>/g, " ")
    .replace(/<hc\b[^>]*\/>/g, " ").replace(/<hc\b[^>]*>/g, " ").replace(/<\/hc>/g, " ")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/https?:\/\/\S+/g, " ");
}

const sentences = (text) => ownWords(text).split(/(?<=[.?!])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

// Openers of a question when voice typing drops the question mark (English and Norwegian).
// A helper verb opens a question only with a subject after it ("do you", "can we", "is it"):
// "do it" and "can't wait" are not questions.
const LEADS = /^(so,?\s+|ok(ay)?,?\s+|and\s+|but\s+|hmm,?\s+|also,?\s+)*/i;
// "When ..." usually starts a bug report ("when I click X, it ..."), so it needs its question mark.
const WH = /^(how|why|what|where|which|who|whose|any idea|i wonder|wonder if|hvordan|hvorfor|hva|hvor|hvilken|hvilke|hvem)\b/i;
const AUX = /^(can|could|would|should|shall|is|are|was|were|does|did|will|have|has|kan|kunne|skal|burde|vil|er|har|går)\s+(you|we|i|it|this|that|these|those|there|they|he|she|the|my|our|your|claude|du|vi|jeg|det|dette|den|de|man)\b/i;
// Bare "do" only before a person: "do you know" asks, "do it" and "do this now" are orders.
const DO = /^do\s+(you|we|i|they|he|she)\b/i;
const OPENERS = { test: (s) => { const r = s.replace(LEADS, ""); return WH.test(r) || AUX.test(r) || DO.test(r); } };

export const questionSentence = (text) => sentences(text).find((s) => s.includes("?") || OPENERS.test(s)) ?? null;

export const isQuestion = (text) => questionSentence(text) !== null;

// The row's title: the question sentence of a long message, else its first line.
export function title(text, max = 140) {
  const firstShown = () => shown(text).replace(/<hc [^>]*>/g, "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const s = questionSentence(text) ?? sentences(text)[0] ?? firstShown();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

// The text shown for a message: chat wrappers gone, pasted parts marked.
export const shown = (text) => String(text ?? "")
  .replace(/<hc\b[^>]*\/>/g, "").replace(/<hc\b[^>]*>/g, "").replace(/<\/hc>/g, "")
  .replace(/<pasted_content[^>]*>\s*/g, "[pasted] ").replace(/<\/pasted_content>/g, " [/pasted]").trim();

// ---- read and unread --------------------------------------------------------------------------
// An answer is unread when it came after the panel first saw its session, it is newer than the
// last time the person opened that message, and its agent was not the focused one when it came.

export const seenKey = (session, id) => `${session}:${id}`;

// Question flag and title of a scanned message, worked out once per message. `own` (the person's
// words without pasted text or code, from questions.py) is used when there, so a question after a
// long paste is found.
const facts = new Map();
export function factsOf(p) {
  const key = `${p.id}|${(p.own ?? p.text ?? "").length}`;
  let f = facts.get(key);
  if (!f) {
    const words = p.own ?? p.text;
    f = { question: isQuestion(words), title: title(words) || title(p.text) };
    if (facts.size > 20000) facts.clear();
    facts.set(key, f);
  }
  return f;
}

export function isUnread(p, session, seen, since, floor = 0) {
  if (!p.answer_ts || p.state === "working") return false;
  if (since == null || p.answer_ts <= since || p.answer_ts <= floor) return false;
  return (seen[seenKey(session, p.id)] ?? 0) < p.answer_ts;
}

// The read marks after looking at messages: newest first, capped. The newest mark dropped becomes
// the floor: answers at or before it count as read, so dropped marks don't turn unread again.
export function markSeen(seen, session, list, floor = 0) {
  const next = { ...seen };
  for (const p of list) if (p.answer_ts) next[seenKey(session, p.id)] = p.answer_ts;
  const keys = Object.keys(next).sort((a, b) => next[b] - next[a]);
  const dropped = keys.slice(SEEN_KEEP).map((k) => next[k]);
  return { seen: Object.fromEntries(keys.slice(0, SEEN_KEEP).map((k) => [k, next[k]])), floor: Math.max(floor, 0, ...dropped) };
}

export const readMarks = () => ({ seen: prefs().questionsSeen ?? {}, since: prefs().questionsSince ?? {}, floor: prefs().questionsSeenFloor ?? 0 });

function saveSeen(r) {
  setPref("questionsSeen", r.seen);
  if (r.floor !== (prefs().questionsSeenFloor ?? 0)) setPref("questionsSeenFloor", r.floor);
}

// Remember when each session was first scanned: older answers count as read.
export function noteSessions(entries, nowSec) {
  const since = prefs().questionsSince ?? {};
  let changed = false;
  const next = { ...since };
  for (const e of entries) if (e.session && next[e.session] == null) { next[e.session] = nowSec; changed = true; }
  if (!changed) return;
  const keys = Object.keys(next).sort((a, b) => next[b] - next[a]);
  setPref("questionsSince", Object.fromEntries(keys.slice(0, SINCE_KEEP).map((k) => [k, next[k]])));
}

// Answers that come while their agent is focused are read as they come. Only those: a backlog
// that came while the person was elsewhere stays unread until opened. `focus` is this copy's
// memory of which agent got focus and when (seconds).
const focus = { address: null, at: 0 };
export function markFocused(byAddress, nowSec = Math.floor(Date.now() / 1000)) {
  const f = focused();
  const address = f?.agent ?? f?.terminal ?? null;
  if (address !== focus.address) { focus.address = address; focus.at = nowSec; return; }
  const e = address && byAddress[address];
  if (!e?.session || !e.prompts?.length) return;
  const { seen, since, floor } = readMarks();
  const fresh = e.prompts.filter((p) => p.answer_ts >= focus.at && isUnread(p, e.session, seen, since[e.session], floor));
  if (fresh.length) saveSeen(markSeen(seen, e.session, fresh, floor));
}

export function markRead(session, p) {
  const { seen, floor } = readMarks();
  if ((seen[seenKey(session, p.id)] ?? 0) < (p.answer_ts ?? 0)) saveSeen(markSeen(seen, session, [p], floor));
}

// ---- agents and scans -------------------------------------------------------------------------

const isClaude = (a) => !a.app || a.app === "claude-code" || a.app === "claude";

// The agents a scope shows: "agent" (the selected one), "space", or "all" (every space).
export function scopeAgents(scope) {
  if (scope === "all") return agents().filter(isClaude);
  const { list, selected } = spaceAgents();
  const claude = list.filter(isClaude);
  if (scope === "space") return claude;
  return selected && isClaude(selected) ? [selected] : claude.slice(0, 1);
}

const scriptFor = (machine) => (machine
  ? '"${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/helm/bin/questions.py"'
  : `"${appHome()}/mods/helm/bin/questions.py"`);

// Scan these agents, each machine's on that machine: { byAddress, errors }, keyed by full address.
export async function scan(addresses) {
  const byMachine = new Map();
  for (const a of addresses) {
    const m = machineOf(a);
    if (!byMachine.has(m)) byMachine.set(m, []);
    byMachine.get(m).push(a);
  }
  // Machines in parallel, each on its own: one asleep or slow machine hides nobody else's results.
  const byAddress = {}, errors = [];
  await Promise.all([...byMachine].map(async ([m, list]) => {
    try {
      const r = await exec("sh", ["-c", `exec python3 -I ${scriptFor(m)} --terminals "$1"`, "questions", list.map(local).join(",")], { timeout: 30000, ...(m ? { on: m } : {}) });
      if (r.code !== 0) { errors.push(`${m ?? "here"}: ${(r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.code}`}`); return; }
      const data = JSON.parse(r.stdout);
      for (const t of data.terminals ?? []) byAddress[m ? `${m}/${t.address}` : t.address] = t;
      if (data.errors?.length) errors.push(...data.errors);
    } catch (e) { errors.push(`${m ?? "here"}: ${e}`); }
  }));
  return { byAddress, errors };
}

// One message in full, read on the agent's machine.
export async function detail(address, transcript, id) {
  const m = machineOf(address);
  const r = await exec("sh", ["-c", `exec python3 -I ${scriptFor(m)} --detail "$1" "$2"`, "questions", transcript, id], { timeout: 30000, ...(m ? { on: m } : {}) });
  if (r.code !== 0) return { error: (r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.code}` };
  return JSON.parse(r.stdout);
}

// Rows for the list, newest first: { agent, entry, p, unread, question }.
export function rows(agentList, byAddress, { questionsOnly, query }) {
  const { seen, since, floor } = readMarks();
  const q = (query ?? "").trim().toLowerCase();
  const out = [];
  for (const agent of agentList) {
    const entry = byAddress[agent.address];
    for (const p of entry?.prompts ?? []) {
      const f = factsOf(p);
      if (questionsOnly && !f.question) continue;
      if (q && !(`${p.text}\n${p.answer}`.toLowerCase().includes(q))) continue;
      out.push({ agent, entry, p, question: f.question, title: f.title, unread: isUnread(p, entry.session, seen, since[entry.session], floor) });
    }
  }
  out.sort((a, b) => b.p.ts - a.p.ts);
  return out;
}

// Unread answers to questions across the given scans: { total, byAddress }.
export function unreadCounts(byAddress) {
  const { seen, since, floor } = readMarks();
  const out = { total: 0, byAddress: {} };
  for (const [address, e] of Object.entries(byAddress)) {
    let n = 0;
    for (const p of e?.prompts ?? []) if (isUnread(p, e.session, seen, since[e.session], floor) && factsOf(p).question) n++;
    if (n) { out.byAddress[address] = n; out.total += n; }
  }
  return out;
}

// Runs in helm's host copy: scans every Claude agent now and then, marks the focused agent's
// answers read, and publishes the unread counts for the tab's badge.
export class QuestionsEngine {
  start(cx) {
    this.busy = false;
    const go = (cx) => this.tick(cx);
    cx.timer.after(3000, go);
    cx.timer.every(ALL_REFRESH_MS, go);
  }

  tick(cx) {
    if (this.busy) return;
    const list = scopeAgents("all").map((a) => a.address);
    if (!list.length) { write(KEYS.questions, { total: 0, byAddress: {} }); return; }
    this.busy = true;
    cx.spawn(async () => {
      try {
        const { byAddress } = await scan(list);
        // A machine that failed this time keeps its last results, so the badge doesn't drop.
        const keep = new Set(list);
        this.last = Object.fromEntries(Object.entries({ ...(this.last ?? {}), ...byAddress }).filter(([a]) => keep.has(a)));
        noteSessions(Object.values(byAddress), Math.floor(Date.now() / 1000));
        markFocused(this.last);
        write(KEYS.questions, unreadCounts(this.last));
      } catch { /* the next tick tries again */ } finally { this.busy = false; }
    });
  }
}
