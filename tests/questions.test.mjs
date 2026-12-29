import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { resetHerdr } from "./herdr-stub.mjs";
import { isQuestion, title, ownWords, shown, isUnread, markSeen, seenKey, unreadCounts, scan, markAllRead, unreadDays, unreadCutoff, mergeRead, readDelta } from "../helm/engines/questions.js";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "helm", "bin", "questions.py");

test("questions: a question mark or a question opener, in the person's own words only", () => {
  assert.ok(isQuestion("can we freeze this session now?"));
  assert.ok(isQuestion("What would happen if I moved a parent project into another group"));
  assert.ok(isQuestion("ok so how do we do that"));
  assert.ok(isQuestion("Hvordan virker dette"));
  assert.ok(!isQuestion("I want the state of asks/artifacts open to be global"));
  assert.ok(!isQuestion("review all, use oracles"));
  assert.ok(!isQuestion("do it"));
  assert.ok(!isQuestion("when I thawed it still has the ice icon"), "a bug report, not a question");
  assert.ok(isQuestion("when does it run"  + "?"));
  assert.ok(isQuestion("do you know where it is"));
  assert.equal(title('<pasted_content id="p">\nFrom manager-agentic: a bug\nmore</pasted_content>'), "[pasted] From manager-agentic: a bug");
  // A question mark inside pasted material, code or a link is not the person asking.
  assert.ok(!isQuestion('<pasted_content id="a">Why does it fail?</pasted_content> fix this'));
  assert.ok(!isQuestion("run `ls?` please"));
  assert.ok(!isQuestion("see https://x.test/?q=1 and fix it"));
  assert.equal(ownWords('<hc from="person" at="x">hi</hc>').trim(), "hi");
});

test("titles: the question sentence of a long message, cut to fit", () => {
  const long = "So I had an idea about panels. It should list my prompts. How can we do that well? More words.";
  assert.equal(title(long), "How can we do that well?");
  assert.equal(title("Do it now."), "Do it now.");
  assert.equal(title(`why ${"x".repeat(200)}`, 20).length, 20);
  assert.equal(shown('<pasted_content id="p">log</pasted_content>'), "[pasted] log [/pasted]");
});

test("unread: only answers after the look-back cutoff, newer than the last read mark", () => {
  const p = { id: "u1", answer_ts: 100, state: "answered" };
  assert.equal(isUnread(p, "s", {}, 50), true);
  assert.equal(isUnread(p, "s", {}, 100), false, "at or before the cutoff counts as read");
  assert.equal(isUnread(p, "s", { [seenKey("s", "u1")]: 100 }, 50), false);
  assert.equal(isUnread({ ...p, answer_ts: 120 }, "s", { [seenKey("s", "u1")]: 100 }, 50), true, "a later update makes it unread again");
  assert.equal(isUnread({ ...p, state: "working" }, "s", {}, 50), false);
  assert.deepEqual(markSeen({}, "s", [p, { id: "u2", answer_ts: 0 }]), { seen: { "s:u1": 100 }, floor: 0 });
  // Past the cap, the newest dropped mark becomes the floor, and answers at or before it stay read.
  const many = Array.from({ length: 3001 }, (_, i) => ({ id: `m${i}`, answer_ts: 1000 + i }));
  const r = markSeen({}, "s", many);
  assert.equal(Object.keys(r.seen).length, 3000);
  assert.equal(r.floor, 1000);
  assert.equal(isUnread({ id: "m0", answer_ts: 1000, state: "answered" }, "s", r.seen, 50, r.floor), false);
});

test("unread counts: questions only, by address, from the read marks in helm.prefs", () => {
  resetHerdr({});
  const now = Math.floor(Date.now() / 1000);
  globalThis.__herdr.store.set("helm.prefs", { questionsSeen: { "s1:b": now - 60 } });
  const byAddress = { t1: { session: "s1", prompts: [
    { id: "a", text: "why is it slow?", answer_ts: now - 50, state: "answered" },
    { id: "b", text: "how about now?", answer_ts: now - 60, state: "answered" },
    { id: "c", text: "do it", answer_ts: now - 70, state: "answered" },
    { id: "d", text: "why so old?", answer_ts: now - 4 * 86400, state: "answered" },
  ] } };
  assert.deepEqual(unreadCounts(byAddress), { total: 1, byAddress: { t1: 1 } }, "3 days back by default: d is too old");
  // Retroactive and set by the person: 7 days back makes the 4-day-old answer unread.
  globalThis.__herdr.store.set("helm.prefs", { questionsSeen: { "s1:b": now - 60 }, questionsUnreadDays: 7 });
  assert.equal(unreadDays(), 7);
  assert.deepEqual(unreadCounts(byAddress), { total: 2, byAddress: { t1: 2 } });
  globalThis.__herdr.store.set("helm.prefs", { questionsUnreadDays: 5 });
  assert.equal(unreadDays(), 3, "a value not on the list falls back to 3");
  assert.equal(unreadCutoff(1000, 1), 1000 - 86400);
});

test("mark all read: every given row, across sessions, in one save", () => {
  resetHerdr({});
  const now = Math.floor(Date.now() / 1000);
  globalThis.__herdr.store.set("helm.prefs", {});
  const e1 = { session: "s1", prompts: [{ id: "a", text: "why?", answer_ts: now - 10, state: "answered" }] };
  const e2 = { session: "s2", prompts: [{ id: "b", text: "how?", answer_ts: now - 20, state: "answered" }, { id: "c", text: "who?", answer_ts: now - 30, state: "answered" }] };
  assert.equal(unreadCounts({ t1: e1, t2: e2 }).total, 3);
  markAllRead([{ entry: e1, p: e1.prompts[0] }, { entry: e2, p: e2.prompts[0] }]);
  assert.deepEqual(unreadCounts({ t1: e1, t2: e2 }), { total: 1, byAddress: { t2: 1 } });
  markAllRead([]);
  assert.equal(unreadCounts({ t1: e1, t2: e2 }).total, 1);
});

test("scan: each machine's agents on that machine, through questions.py", async () => {
  const calls = [];
  resetHerdr({ exec: async (cmd, args, opts) => {
    calls.push([opts.on ?? null, args[1].includes("questions.py"), args[3]]);
    return { code: 0, stdout: JSON.stringify({ terminals: args[3].split(",").map((a) => ({ address: a, prompts: [] })), errors: [] }), stderr: "" };
  } });
  const r = await scan(["t1", "box/t7"]);
  assert.deepEqual(calls, [[null, true, "t1"], ["box", true, "t7"]]);
  assert.deepEqual(Object.keys(r.byAddress).sort(), ["box/t7", "t1"]);
});

// ---- questions.py on a made-up transcript --------------------------------------------------------

const human = (uuid, text, ts) => ({ type: "user", uuid, timestamp: ts, origin: { kind: "human" }, message: { role: "user", content: text } });
const said = (uuid, text, ts, end = false) => ({ type: "assistant", uuid, timestamp: ts, message: { role: "assistant", stop_reason: end ? "end_turn" : "tool_use", content: [{ type: "text", text }] } });
const tool = (uuid, ts) => ({ type: "assistant", uuid, timestamp: ts, message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "x", name: "Bash", input: {} }] } });
const result = (uuid, ts) => ({ type: "user", uuid, timestamp: ts, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "out" }] } });
const notice = (uuid, ts) => ({ type: "user", uuid, timestamp: ts, origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>done</task-notification>" } });
const ping = (uuid, ts) => ({ type: "user", uuid, timestamp: ts, origin: { kind: "human" }, message: { role: "user", content: '<hc from="t8f agent">New inbox item</hc>' } });
const meta = (uuid, ts) => ({ type: "user", uuid, timestamp: ts, isMeta: true, message: { role: "user", content: "<system-reminder>x</system-reminder>" } });
const lines = (...entries) => entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
// A home with a held-sessions list that holds nothing: the scanners don't run without one.
const emptyHeld = (dir) => {
  const home = join(dir, "home");
  mkdirSync(join(home, ".config", "herdr-helm"), { recursive: true });
  writeFileSync(join(home, ".config", "herdr-helm", "held-sessions"), "# none\n");
  return home;
};

test("questions.py: the person's messages, each with the turn's last text and later updates", () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-q-"));
  try {
    const t = join(dir, "s.jsonl");
    writeFileSync(t, lines(
      human("q1", "why is the build slow?", "2026-12-28T10:00:00Z"),
      said("a1", "Looking.", "2026-12-28T10:00:01Z"), tool("t1", "2026-12-28T10:00:02Z"), result("r1", "2026-12-28T10:00:03Z"),
      said("a2", "Started the profile run, I'll report back.", "2026-12-28T10:00:04Z", true),
      meta("m1", "2026-12-28T10:00:05Z"),
      notice("n1", "2026-12-28T10:05:00Z"), said("a3", "Linking takes 9 of the 12 minutes.", "2026-12-28T10:05:01Z", true),
      ping("p1", "2026-12-28T10:06:00Z"), said("a4", "Read the inbox.", "2026-12-28T10:06:01Z", true),
      human("q2", "do it", "2026-12-28T10:10:00Z"),
      human("q3", '<hc from="person" at="x">and the tests?</hc>', "2026-12-28T10:11:00Z"),
      said("a5", "Running them", "2026-12-28T10:11:01Z"),
    ));
    const env = { ...process.env, HOME: emptyHeld(dir), XDG_CACHE_HOME: join(dir, "cache") };
    const run = (...args) => JSON.parse(execFileSync("python3", ["-I", SCRIPT, ...args], { env }).toString());
    let ps = run("--transcript", t).prompts;
    assert.deepEqual(ps.map((p) => [p.id, p.text, p.state, p.updates]), [
      ["q1", "why is the build slow?", "answered", 1],
      ["q2", "do it", "no-answer", 0],
      ["q3", "and the tests?", "working", 0],
    ]);
    assert.equal(ps[0].answer, "Linking takes 9 of the 12 minutes.", "the preview is the newest text; the inbox ping's reply is not an update");
    const d = run("--detail", t, "q1");
    assert.equal(d.answer, "Started the profile run, I'll report back.");
    assert.deepEqual(d.updates.map((u) => u.text), ["Linking takes 9 of the 12 minutes."]);

    // More lines later: only the new part is read, and the open turn goes on.
    appendFileSync(t, lines(said("a6", "All 40 pass.", "2026-12-28T10:12:00Z", true)));
    ps = run("--transcript", t).prompts;
    assert.equal(ps[2].state, "answered");
    assert.equal(ps[2].answer, "All 40 pass.");
    // A half-written last line waits for the rest.
    appendFileSync(t, '{"type":"user","uuid":"q4"');
    assert.equal(run("--transcript", t).prompts.length, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const queued = (uuid, text, ts, mode = "prompt", origin = { kind: "human" }) => ({ type: "attachment", uuid, timestamp: ts, attachment: { type: "queued_command", commandMode: mode, origin, prompt: text } });

test("questions.py: mid-turn messages, reactions, interrupts, slash commands, long pastes", () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-q-"));
  try {
    const t = join(dir, "s.jsonl");
    const paste = "x ".repeat(1500);
    writeFileSync(t, lines(
      human("q1", "what is slow?", "2026-12-28T10:00:00Z"),
      said("a1", "Looking.", "2026-12-28T10:00:01Z"),
      queued("q2", "and is the cache on?", "2026-12-28T10:00:02Z"),                     // typed while it worked
      queued("n0", "<task-notification>x</task-notification>", "2026-12-28T10:00:03Z", "task-notification", { kind: "task-notification" }),
      said("a2", "Linking is slow, and the cache is off.", "2026-12-28T10:00:04Z", true),
      human("r1", '<hc from="person" reaction="👍" to="Linking is slow"/>', "2026-12-28T10:01:00Z"), // a reaction
      said("a3", "<hc no-reply/>", "2026-12-28T10:01:01Z", true),
      human("q3", "why did it fail?", "2026-12-28T10:02:00Z"),
      said("a4", "Checking", "2026-12-28T10:02:01Z"),
      human("x1", "[Request interrupted by user]", "2026-12-28T10:02:05Z"),               // Esc
      human("q4", `<pasted_content id="p">${paste}</pasted_content> why does this fail?`, "2026-12-28T10:03:00Z"),
      said("a5", "A missing file.", "2026-12-28T10:03:01Z", true),
      human("c1", "<command-name>/compact</command-name>", "2026-12-28T10:04:00Z"),        // a slash command
      said("a6", "Compacted.", "2026-12-28T10:04:01Z", true),
    ));
    const env = { ...process.env, HOME: emptyHeld(dir), XDG_CACHE_HOME: join(dir, "cache") };
    const ps = JSON.parse(execFileSync("python3", ["-I", SCRIPT, "--transcript", t], { env }).toString()).prompts;
    assert.deepEqual(ps.map((p) => [p.id, p.state]), [["q1", "answered"], ["q2", "answered"], ["q3", "answered"], ["q4", "answered"]]);
    assert.equal(ps[0].answer, "Linking is slow, and the cache is off.", "a message typed mid-turn does not cut off the first one: the turn answers both");
    assert.equal(ps[1].answer, "Linking is slow, and the cache is off.", "the rest of the turn answers the mid-turn question");
    assert.equal(ps[1].updates, 0, "a queued task notice is not the person's");
    assert.equal(ps[1].answer, "Linking is slow, and the cache is off.", "a reaction's no-reply does not replace the answer");
    assert.equal(ps[2].answer, "Checking", "an interrupt ends the turn; nothing spins");
    assert.ok(isQuestion(ps[3].own), "the question after a long paste is found in the person's own words");
    assert.equal(ps[3].answer, "A missing file.", "a slash command's output is not a later update");
    assert.equal(ps[3].updates, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("questions.py: notices typed by programs are not the person's; mid-turn messages before any text", () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-q-"));
  try {
    const t = join(dir, "s.jsonl");
    writeFileSync(t, lines(
      human("i1", "New inbox item for x from manager-security (m@h) : please look", "2026-12-28T10:00:00Z"),
      said("a1", "Looked.", "2026-12-28T10:00:01Z", true),
      human("h1", "<hc>t1pn is blocked (permission). See: hc read t1pn</hc>", "2026-12-28T10:01:00Z"),
      said("a2", "Noted.", "2026-12-28T10:01:01Z", true),
      human("s1", "Another Claude session sent a message:\nhello", "2026-12-28T10:02:00Z"),
      said("a3", "Replied.", "2026-12-28T10:02:01Z", true),
      human("u1", "New urgent inbox item (13:05) for x: read /tmp/inbox.md and handle it.", "2026-12-28T10:03:00Z"),
      said("a5", "Handled.", "2026-12-28T10:03:01Z", true),
      human("r2", "Scheduled run of x (timer, 2026-12-28 10:04). You start fresh.", "2026-12-28T10:04:00Z"),
      said("a6", "Ran.", "2026-12-28T10:04:01Z", true),
      human("m1", "<hc from=\"desk-home/t96\">manager-home: put the backup on the NAS</hc>", "2026-12-28T10:04:10Z"),
      said("b1", "Ok.", "2026-12-28T10:04:11Z", true),
      human("m2", "ok all w<hc from=\"t1pj job-system\">New inbox item for x (11:16)</hc>", "2026-12-28T10:04:20Z"),
      said("b2", "Ok.", "2026-12-28T10:04:21Z", true),
      human("m3", "manager-home, 18:45: found and slowed down the download", "2026-12-28T10:04:30Z"),
      said("b3", "Ok.", "2026-12-28T10:04:31Z", true),
      human("m4", "From manager-agentic (office): both open dcg cases are decided", "2026-12-28T10:04:40Z"),
      said("b4", "Ok.", "2026-12-28T10:04:41Z", true),
      human("m5", "Scheduled job-system run due (timer, 14:00): read the inbox", "2026-12-28T10:04:50Z"),
      said("b5", "Ok.", "2026-12-28T10:04:51Z", true),
      human("m6", "This session was stopped (a freeze) while it was idle, and resumed", "2026-12-28T10:05:00Z"),
      said("b6", "Ok.", "2026-12-28T10:05:01Z", true),
      human("m7", "ultracode. You are the finance-kb session. Oystein asked for you last night.", "2026-12-28T10:05:10Z"),
      said("b7", "Ok.", "2026-12-28T10:05:11Z", true),
      human("q0", "So I, Øystein, the CTO, often act as both", "2026-12-28T10:06:00Z"),
      said("b8", "Understood.", "2026-12-28T10:06:01Z", true),
      human("q1", "add a read button", "2026-12-28T10:10:00Z"),
      tool("t1", "2026-12-28T10:10:01Z"), result("r1", "2026-12-28T10:10:02Z"),
      queued("q2", "also it does not work here", "2026-12-28T10:10:03Z"),
      queued("q3", "and make it configurable", "2026-12-28T10:10:04Z"),
      said("a4", "Done: Read button and a look-back setting.", "2026-12-28T10:12:00Z", true),
      human("q4", "thanks, why was it broken?", "2026-12-28T10:13:00Z"),
    ));
    const env = { ...process.env, HOME: emptyHeld(dir), XDG_CACHE_HOME: join(dir, "cache") };
    const ps = JSON.parse(execFileSync("python3", ["-I", SCRIPT, "--transcript", t], { env }).toString()).prompts;
    assert.deepEqual(ps.map((p) => [p.id, p.state, p.answer]), [
      ["q0", "answered", "Understood."],
      ["q1", "answered", "Done: Read button and a look-back setting."],
      ["q2", "answered", "Done: Read button and a look-back setting."],
      ["q3", "answered", "Done: Read button and a look-back setting."],
      ["q4", "working", ""],
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("read marks merge by the larger value and never turn a read row unread", () => {
  const office = { seen: { "s:1": 10, "s:2": 5 }, floor: 3 };
  const home = { seen: { "s:1": 7, "s:3": 12, "s:4": 2 }, floor: 1 };
  assert.deepEqual(mergeRead(office, home), { seen: { "s:3": 12, "s:1": 10, "s:2": 5 }, floor: 3 });
  assert.deepEqual(mergeRead(home, office), mergeRead(office, home));
  assert.deepEqual(readDelta(office, home), { seen: { "s:1": 10, "s:2": 5 }, floor: 3 });
  assert.equal(readDelta(office, mergeRead(office, home)), null);
  assert.equal(Object.keys(readDelta({ seen: { a: 1, b: 2, c: 3 }, floor: 0 }, { seen: {}, floor: 0 }, 2).seen).length, 2);
});

test("questions.py --read-sync keeps one merged file and says when it changed", () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-r-"));
  try {
    const env = { ...process.env, XDG_STATE_HOME: dir };
    const sync = (delta, since) => JSON.parse(execFileSync("python3", ["-I", SCRIPT, "--read-sync", JSON.stringify(delta), since], { env }).toString());
    const a = sync({ seen: { "s:1": 10, "s:2": 5 }, floor: 3 }, "0");
    assert.deepEqual(a.read, { seen: { "s:1": 10, "s:2": 5 }, floor: 3 });
    assert.equal(sync({}, a.mtime).read, null);
    const b = sync({ seen: { "s:1": 7, "s:3": 2, "s:4": 20 } }, a.mtime);
    assert.deepEqual(b.read, { seen: { "s:4": 20, "s:1": 10, "s:2": 5 }, floor: 3 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
