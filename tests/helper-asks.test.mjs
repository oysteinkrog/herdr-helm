import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { resetHerdr } from "./herdr-stub.mjs";
import { byAddress, tooltip, machines, SHOW_AFTER } from "../helm/engines/helper-asks.js";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "helm", "bin", "helper-asks.py");
// Claude's permission dialog on the main terminal's screen, and a screen without one.
const DIALOG = "● Task(build)\n Bash command\n   make all\n Do you want to proceed?\n ❯ 1. Yes\n   2. No, and tell Claude what to do differently (esc)\n";
const WORKING = "● Task(build)\n  ⎿  Running…\n────\n❯ \n────\n";

test("helper asks: the window marks only those that waited, per full address, longest first", () => {
  resetHerdr();
  const r = byAddress(new Map([
    [null, [
      { terminal: "t7", helper: "worker", tool: "Bash", since: 1, waited: SHOW_AFTER + 10 },
      { terminal: "t7", helper: "reader", tool: "Read", since: 2, waited: SHOW_AFTER + 90 },
      { terminal: "t8", helper: "new", tool: "Bash", since: 3, waited: 20 },
    ]],
    ["box", [{ terminal: "t9", helper: "far", tool: "Edit", since: 4, waited: 900 }]],
  ]));
  assert.deepEqual(Object.keys(r.byAddress).sort(), ["box/t9", "t7"]);
  assert.deepEqual(r.byAddress.t7.map((x) => x.helper), ["reader", "worker"]);
  assert.match(tooltip(r.byAddress["box/t9"]), /Helper far waits for permission to use Edit \(15 min\)/);
  assert.deepEqual(machines([{ address: "t1" }, { address: "box/t2" }, { address: "box/t3" }]), [null, "box"]);
});

// A throwaway home with one session (s1, pid of this test), fake agent-inbox, agent-terminal and hc,
// and helpers' logs. hook() starts a stand-in for ask-hook.sh; ask() leaves its request.
function world() {
  const dir = mkdtempSync(join(tmpdir(), "helm-ha-"));
  const kids = [];
  const home = join(dir, "home"), app = join(dir, "app"), bin = join(dir, "bin"), req = join(app, "data", "chat-asks", "req");
  const proj = join(home, ".claude", "projects", "p");
  for (const d of [req, bin, join(home, ".claude", "sessions"), join(proj, "s1", "subagents"), join(home, ".config", "herdr-helm")]) mkdirSync(d, { recursive: true });
  const sent = join(dir, "sent.log");
  writeFileSync(join(bin, "agent-inbox"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${sent}"\necho "agent-inbox: left for $1"\n`);
  writeFileSync(join(bin, "agent-terminal"), '#!/bin/sh\n[ "$1" = my-session ] && echo t7 || exit 1\n');
  // hc get: the terminal's status (file "status"); hc read: its screen (file "screen").
  const screenFile = join(dir, "screen"), statusFile = join(dir, "status");
  writeFileSync(statusFile, "working");
  writeFileSync(screenFile, WORKING);
  writeFileSync(join(bin, "hc"), `#!/bin/sh\ncase "$1" in\n get) printf '{"where":"other space / tab","status":{"state":"%s"}}\\n' "$(cat "${statusFile}")";;\n read) cat "${screenFile}";;\n *) exit 1;;\nesac\n`);
  for (const f of ["agent-inbox", "agent-terminal", "hc"]) chmodSync(join(bin, f), 0o755);
  writeFileSync(join(home, ".claude", "sessions", "1.json"), JSON.stringify({ sessionId: "s1", name: "my-session", pid: process.pid }));
  writeFileSync(join(home, ".config", "herdr-helm", "held-sessions"), "s2held\n");
  const T0 = Math.floor(Date.now() / 1000) - 3000;
  const log = (helper) => join(proj, "s1", "subagents", `agent-${helper}.jsonl`);
  const row = (helper, o) => appendFileSync(log(helper), JSON.stringify(o) + "\n");
  const w = {
    dir, kids, req, T0,
    screen: (text) => writeFileSync(screenFile, text),
    status: (s) => writeFileSync(statusFile, s),
    use: (helper, id, cmd) => row(helper, { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: cmd } }] } }),
    result: (helper, id) => row(helper, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } }),
    hook: () => { const p = spawn("sh", ["-c", "sleep 120; true", "ask-hook"], { stdio: "ignore" }); kids.push(p); return p; },
    ask: (p, at, helper, cmd, extra = {}) => {
      const id = `t7.${T0 + at}.${p.pid}`;
      writeFileSync(join(req, `${id}.json`), JSON.stringify({
        tool_name: "Bash", tool_input: { command: cmd }, session_id: "s1", agent_id: helper, agent_type: `type-${helper}`,
        transcript_path: join(proj, "s1.jsonl"), ...extra }));
      return id;
    },
    drop: (id) => rmSync(join(req, `${id}.json`), { force: true }),
    run: (at) => JSON.parse(execFileSync("python3", ["-I", SCRIPT], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, HERDR_APP_HOME: app, HELPER_ASKS_NOW: String(T0 + at) } }).toString()),
    notes: () => (existsSync(sent) ? readFileSync(sent, "utf8").trim().split("\n").filter(Boolean) : []),
    tick: () => new Promise((r) => setTimeout(r, 150)),
    end: () => { for (const p of kids) p.kill(); rmSync(dir, { recursive: true, force: true }); },
  };
  return w;
}

test("helper-asks.py: one note after the wait, names only; answered stays answered while its hook runs on", async () => {
  const w = world();
  try {
    const CMD = "make all # secret-thing-here";
    w.use("ah-1", "u1", CMD);
    const a = w.hook();
    const ra = w.ask(a, 0, "ah-1", CMD);
    // The main agent's own ask and a held session's ask are not helper asks to watch.
    const b = w.hook();
    writeFileSync(join(w.req, `t8.${w.T0}.${b.pid}.json`), JSON.stringify({ tool_name: "Bash", session_id: "s3" }));
    const c = w.hook();
    writeFileSync(join(w.req, `t9.${w.T0}.${c.pid}.json`), JSON.stringify({ tool_name: "Bash", session_id: "s2held-x", agent_id: "ah-9" }));
    await w.tick();
    let r = w.run(100);
    assert.deepEqual(r.open.map((x) => [x.terminal, x.helper, x.tool]), [["t7", "type-ah-1", "Bash"]]);
    assert.equal(w.notes().length, 0);
    r = w.run(400);
    assert.equal(w.notes().length, 1);
    assert.match(w.notes()[0], /^my-session --text Your helper type-ah-1 has waited 6 minutes at a permission prompt for Bash\. A person must answer it in terminal t7/);
    assert.doesNotMatch(w.notes()[0], /secret-thing/);
    assert.ok(r.open[0].noted);
    assert.doesNotMatch(JSON.stringify(r), /secret-thing/, "the window gets names only");
    w.run(500);
    assert.equal(w.notes().length, 1, "one note for each open prompt");
    w.result("ah-1", "u1");
    assert.deepEqual(w.run(520).open, [], "answered: its result is in the helper's log");

    // The same command asked again while the first hook still runs: the new call is the new
    // request's, and the old request doesn't come back with its old time.
    w.use("ah-1", "u3", CMD);
    const f = w.hook();
    w.ask(f, 540, "ah-1", CMD);
    await w.tick();
    r = w.run(560);
    assert.deepEqual(r.open.map((x) => x.waited), [20]);
    assert.equal(w.notes().length, 1);
    a.kill();
    w.drop(ra);
    w.run(600);
    assert.equal(w.run(900).open.length, 1);
    assert.equal(w.notes().length, 2, "the new prompt's own note, once");
  } finally { w.end(); }
});

test("helper-asks.py: a running command hides one request, no note over a dialog or a block, and past the hook's 30 minutes", async () => {
  const w = world();
  try {
    const CMD = "sleep 120; true # build-step-x";
    w.use("ah-1", "u1", CMD);
    w.use("ah-2", "v1", CMD);
    const a = w.hook(), b = w.hook();
    const ra = w.ask(a, 0, "ah-1", CMD), rb = w.ask(b, 0, "ah-2", CMD);
    await w.tick();
    // One was allowed: its shell, a child of the session's Claude (here, this test), runs the
    // command. That process stands for one request only.
    const job = spawn("sh", ["-c", CMD], { stdio: "ignore" });
    w.kids.push(job);
    await w.tick();
    assert.equal(w.run(100).open.length, 1, "one hidden by its running command, one still waits");
    // A dialog on the screen, or the main agent blocked: agent-inbox's Enter could answer it, so no note.
    w.screen(DIALOG);
    assert.equal(w.run(400).open.length, 1);
    assert.equal(w.notes().length, 0, "no note while a dialog is on the screen");
    w.screen(WORKING);
    w.status("blocked");
    assert.deepEqual(w.run(420).open, [], "the main agent's own prompt: the person sees Needs you");
    assert.equal(w.notes().length, 0);
    w.status("working");
    job.kill();
    await w.tick();
    assert.equal(w.run(440).open.length, 2);
    assert.equal(w.notes().length, 2);
    w.result("ah-1", "u1");
    const r = w.run(500);
    assert.deepEqual(r.open.map((x) => x.helper), ["type-ah-2"], "the other one still waits");
    assert.ok(r.open[0].noted, "and keeps its note");
    assert.equal(w.notes().length, 2);
    // Its hook gives up after 30 minutes: the prompt still waits in the terminal.
    a.kill(); b.kill();
    w.drop(ra); w.drop(rb);
    await w.tick();
    assert.equal(w.run(1900).open.length, 1, "still waits after the hook is gone");
    w.result("ah-2", "v1");
    assert.deepEqual(w.run(1930).open, []);
    assert.equal(w.notes().length, 2);
  } finally { w.end(); }
});
