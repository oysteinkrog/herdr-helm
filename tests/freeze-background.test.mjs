// freeze.sh and a Claude's background work, sorted by claude-bg (dotfiles bin/): real work blocks
// a freeze and is listed with its class and command; waiters do not block. Without claude-bg the
// old rule holds (any shell child of Claude blocks). Runs the real script with a temporary HOME,
// a fake hc, a fake Claude process and a fake claude-bg.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { join } from "node:path";

const SCRIPT = new URL("../helm/bin/freeze.sh", import.meta.url).pathname;
const SID = "aaaaaaaa-1111-2222-3333-444444444444";
const kids = [];
after(() => { for (const k of kids) { try { process.kill(-k.pid, "SIGKILL"); } catch {} } });

// A fake Claude: a process blocked on a fifo, known to freeze.sh through ~/.claude/sessions/<pid>.json.
// withShell gives it a shell child, which the old rule counts as background work.
async function setup(bg, { withShell = false } = {}) {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR || "/var/tmp", "freeze-bg-test-")));
  const bin = join(home, "bin"); mkdirSync(bin);
  const fifo = join(home, "fifo"); execFileSync("mkfifo", [fifo]);
  const body = withShell ? `bash -c 'read -r _ < "${fifo}"' &\nread -r _ < "${fifo}"\n` : `read -r _ < "${fifo}"\n`;
  writeFileSync(join(bin, "fake-claude"), `#!/bin/bash\n${body}`); chmodSync(join(bin, "fake-claude"), 0o755);
  const p = spawn(join(bin, "fake-claude"), [], { cwd: home, stdio: "ignore", detached: true });
  kids.push(p);
  await new Promise((r) => setTimeout(r, 200));
  mkdirSync(join(home, ".claude/sessions"), { recursive: true });
  writeFileSync(join(home, ".claude/sessions", `${p.pid}.json`), JSON.stringify({ sessionId: SID, cwd: home }));
  const term = { address: "t1", name: "moss", state: "live", pid: p.pid, foreground: { pid: p.pid, name: "claude" }, status: { state: "idle" }, labels: { "herdr.space": "sp1" } };
  writeFileSync(join(bin, "hc"), `#!/bin/bash
case "$1" in
  get) echo '${JSON.stringify(term)}' ;;
  ls) if [ "$2" = --all ]; then echo '{"terminals":[${JSON.stringify(term)}]}'; else echo '{"terminals":[${JSON.stringify(term)}]}'; fi ;;
esac
`);
  chmodSync(join(bin, "hc"), 0o755);
  writeFileSync(join(home, "bg.json"), JSON.stringify({ claude_pid: p.pid, session: SID, ...bg }));
  writeFileSync(join(bin, "claude-bg"), `#!/bin/bash\necho "$*" >> "$HOME/claude-bg.calls"\ncat "$HOME/bg.json"\n`);
  chmodSync(join(bin, "claude-bg"), 0o755);
  const run = (env, ...args) => {
    const e = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, ".local/state"), XDG_DATA_HOME: join(home, ".local/share"), PATH: `${bin}:${process.env.PATH}`, CLAUDE_BG: join(bin, "claude-bg"), FREEZE_COMPACT: "0", ...env };
    try { return JSON.parse(execFileSync("bash", [SCRIPT, ...args], { env: e }).toString()); }
    catch (err) { return JSON.parse(err.stdout.toString()); }
  };
  return { home, run, pid: p.pid };
}

const real = { kind: "shell", pid: 4242, start: "99", cmd: "cargo build --release", why: "runs cargo" };
const waiter = { kind: "shell", pid: 4343, start: "98", cmd: "until [ -f x.exit ]; do sleep 5; done", why: "only waits or reads" };

test("real work blocks a freeze; the refusal names its class and command", async () => {
  const { run } = await setup({ waiters: [waiter], real: [real] });
  const r = run({}, "freeze", "sp1");
  assert.match(r.error, /a freeze would lose background work: moss: real shell 4242: cargo build --release \(runs cargo\)/);
  assert.doesNotMatch(r.error, /until/);
  assert.match(r.error, /FREEZE_FORCE=1 freezes anyway/);
});

test("several real items are listed one by one, a subagent without a pid too", async () => {
  const sub = { kind: "subagent", pid: null, cmd: "Fix the parser", why: "last tool call Edit" };
  const { run } = await setup({ waiters: [], real: [real, sub] });
  const r = run({}, "freeze", "sp1");
  assert.match(r.error, /moss: real shell 4242: cargo build --release \(runs cargo\); moss: real subagent: Fix the parser \(last tool call Edit\)/);
});

test("only waiters: nothing blocks, and the waiters are counted", async () => {
  const { run } = await setup({ waiters: [waiter], real: [] });
  assert.deepEqual(run({}, "background", "sp1"), { space: "sp1", blocking: [], waiters: 1, claude_bg: true });
});

test("claude-bg gets the Claude pid and session", async () => {
  const { home, run, pid } = await setup({ waiters: [], real: [] });
  run({}, "background", "sp1");
  const calls = execFileSync("cat", [join(home, "claude-bg.calls")]).toString().trim();
  assert.equal(calls, `--pid ${pid} --session ${SID} --json`);
});

test("without claude-bg the old rule holds: a shell child of Claude blocks", async () => {
  const { run } = await setup({ waiters: [waiter], real: [] }, { withShell: true });
  await new Promise((r) => setTimeout(r, 200));
  const r = run({ CLAUDE_BG: join("/nonexistent", "claude-bg") }, "background", "sp1");
  assert.deepEqual(r.blocking, [{ terminal: "moss", why: "a background shell or Monitor" }]);
  assert.equal(r.claude_bg, false);
});

test("claude-bg output that is not its JSON falls back to the old rule", async () => {
  const { home, run } = await setup({}, { withShell: true });
  writeFileSync(join(home, "bg.json"), "not json");
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(run({}, "background", "sp1").blocking, [{ terminal: "moss", why: "a background shell or Monitor" }]);
});

test("FREEZE_FORCE=1 skips the check", async () => {
  const { run } = await setup({ waiters: [], real: [real] });
  assert.deepEqual(run({ FREEZE_FORCE: "1" }, "background", "sp1").blocking, []);
});
