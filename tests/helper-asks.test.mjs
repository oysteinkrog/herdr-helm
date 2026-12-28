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

test("helper-asks.py: one note after the wait, names only, and the hook's timeout case", async () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-ha-"));
  const kids = [];
  const hook = () => { const p = spawn("sh", ["-c", "sleep 120; true", "ask-hook"], { stdio: "ignore" }); kids.push(p); return p; };
  try {
    const home = join(dir, "home"), app = join(dir, "app"), bin = join(dir, "bin"), req = join(app, "data", "chat-asks", "req");
    const proj = join(home, ".claude", "projects", "p");
    for (const d of [req, bin, join(home, ".claude", "sessions"), join(proj, "s1", "subagents"), join(home, ".config", "herdr-helm")]) mkdirSync(d, { recursive: true });
    const sent = join(dir, "sent.log");
    writeFileSync(join(bin, "agent-inbox"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${sent}"\necho "agent-inbox: left for $1"\n`);
    writeFileSync(join(bin, "agent-terminal"), '#!/bin/sh\n[ "$1" = my-session ] && echo t7 || exit 1\n');
    writeFileSync(join(bin, "hc"), '#!/bin/sh\necho \'{"where":"other space / tab"}\'\n');
    for (const f of ["agent-inbox", "agent-terminal", "hc"]) chmodSync(join(bin, f), 0o755);
    writeFileSync(join(home, ".claude", "sessions", "1.json"), JSON.stringify({ sessionId: "s1", name: "my-session" }));
    writeFileSync(join(home, ".config", "herdr-helm", "held-sessions"), "s2held\n");
    const log = join(proj, "s1", "subagents", "agent-ahelp-1.jsonl");
    writeFileSync(log, '{"type":"assistant"}\n');
    const since = 1_800_000_000;
    const put = (pid, extra = {}) => writeFileSync(join(req, `t7.${since}.${pid}.json`), JSON.stringify({
      tool_name: "Bash", tool_input: { command: "rm -rf secret-thing" }, session_id: "s1", agent_id: "ahelp-1", agent_type: "worker",
      transcript_path: join(proj, "s1.jsonl"), ...extra }));
    const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, HERDR_APP_HOME: app };
    const run = (at) => JSON.parse(execFileSync("python3", ["-I", SCRIPT], { env: { ...env, HELPER_ASKS_NOW: String(since + at) } }).toString());
    const notes = () => (existsSync(sent) ? readFileSync(sent, "utf8").trim().split("\n").filter(Boolean) : []);

    // Answered in a few minutes: no note before the 5 minutes, one after, none again, gone with the hook.
    const a = hook();
    put(a.pid);
    // The main agent's own ask and a held session's ask are not helper asks to watch.
    const b = hook();
    writeFileSync(join(req, `t8.${since}.${b.pid}.json`), JSON.stringify({ tool_name: "Bash", session_id: "s3" }));
    const c = hook();
    writeFileSync(join(req, `t9.${since}.${c.pid}.json`), JSON.stringify({ tool_name: "Bash", session_id: "s2held-x", agent_id: "ah-2" }));
    await new Promise((r) => setTimeout(r, 100));
    let r = run(100);
    assert.deepEqual(r.open.map((x) => [x.terminal, x.helper, x.tool]), [["t7", "worker", "Bash"]]);
    assert.equal(notes().length, 0);
    r = run(400);
    assert.equal(notes().length, 1);
    assert.match(notes()[0], /^my-session --text Your helper worker has waited 6 minutes at a permission prompt for Bash\. Answer it in terminal t7/);
    assert.doesNotMatch(notes()[0], /secret-thing/);
    assert.ok(r.open[0].noted);
    run(500);
    assert.equal(notes().length, 1, "one note for each open prompt");
    a.kill();
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(run(520).open, [], "the hook ended before its timeout: answered");

    // The hook gave up after its 30 minutes: still open while the helper's log stays the same.
    rmSync(join(req, `t7.${since}.${a.pid}.json`), { force: true });
    const d = hook();
    put(d.pid);
    await new Promise((r) => setTimeout(r, 100));
    run(1790);
    d.kill();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(join(req, `t7.${since}.${d.pid}.json`), { force: true });
    r = run(1900);
    assert.equal(r.open.length, 1, "waits in the terminal after the hook's timeout");
    appendFileSync(log, '{"type":"user"}\n');
    assert.deepEqual(run(1930).open, [], "the helper moved on");
  } finally {
    for (const p of kids) p.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
