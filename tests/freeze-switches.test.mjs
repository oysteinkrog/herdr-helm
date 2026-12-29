// freeze.sh switches for callers such as session-refresh: FREEZE_PRECHECK, FREEZE_TERM_WAIT,
// FREEZE_GRACEFUL, "untouched" on errors before any TERM, and `features`. Runs the real script
// with a temporary HOME, a fake hc and herdr-app on PATH, and a throwaway program in a fake
// terminal (address tfz1, so no real terminal's jobs count).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, realpathSync, existsSync } from "node:fs";
import { join } from "node:path";

const SCRIPT = new URL("../helm/bin/freeze.sh", import.meta.url).pathname;
const kids = [];
after(() => { for (const k of kids) { try { process.kill(k.pid, "SIGKILL"); } catch {} } });

const alive = (pid) => {
  try { return !/Z/.test(execFileSync("ps", ["-o", "stat=", "-p", String(pid)]).toString()); } catch { return false; }
};

// A program that ignores TERM (ignoreTerm) or ends on it, and a "shell" (sleep) as the terminal's
// own process. The fake hc shows the program in the foreground while it lives.
async function setup({ ignoreTerm = false } = {}) {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR || "/var/tmp", "freeze-sw-test-")));
  const bin = join(home, "bin"); mkdirSync(bin);
  const fifo = join(home, "fifo"); execFileSync("mkfifo", [fifo]);
  writeFileSync(join(bin, "fake-prog"), `#!/bin/bash\n${ignoreTerm ? "trap '' TERM\n" : ""}read -r _ < "${fifo}"\n`);
  chmodSync(join(bin, "fake-prog"), 0o755);
  const prog = spawn(join(bin, "fake-prog"), [], { cwd: home, stdio: "ignore", detached: true });
  const shell = spawn("sleep", ["600"], { cwd: home, stdio: "ignore", detached: true });
  kids.push(prog, shell);
  await new Promise((r) => setTimeout(r, 200));
  writeFileSync(join(bin, "hc"), `#!/bin/bash
P=${prog.pid}; S=${shell.pid}
fg=$S; ps -o stat= -p $P 2>/dev/null | grep -qv Z && fg=$P
t='{"address":"tfz1","name":"prog","state":"live","pid":'$S',"foreground":{"pid":'$fg',"name":"fake-prog","argv":["fake-prog"]},"cwd":"${home}","labels":{"herdr.space":"spfz"}}'
case "$1" in
  get) echo "$t" ;;
  ls) echo '{"terminals":['"$t"']}' ;;
  label) echo "$*" >> "$HOME/labels" ;;
esac
`);
  chmodSync(join(bin, "hc"), 0o755);
  writeFileSync(join(bin, "herdr-app"), "#!/bin/bash\nexit 0\n"); chmodSync(join(bin, "herdr-app"), 0o755);
  writeFileSync(join(bin, "claude-bg"), "#!/bin/bash\necho '{}'\n"); chmodSync(join(bin, "claude-bg"), 0o755);
  const run = (env, ...args) => {
    const e = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, ".local/state"), XDG_DATA_HOME: join(home, ".local/share"), PATH: `${bin}:${process.env.PATH}`, CLAUDE_BG: join(bin, "claude-bg"), FREEZE_COMPACT: "0", ...env };
    delete e.FREEZE_PRECHECK; delete e.FREEZE_GRACEFUL; delete e.FREEZE_TERM_WAIT;
    Object.assign(e, env);
    try { return JSON.parse(execFileSync("bash", [SCRIPT, ...args], { env: e }).toString()); }
    catch (err) { return JSON.parse(err.stdout.toString()); }
  };
  const stateFile = join(home, ".local/state/space-freeze/spfz.json");
  return { home, run, prog, stateFile };
}

test("features lists the switches; version stays 2", () => {
  assert.equal(execFileSync("bash", [SCRIPT, "features"]).toString().trim(), '{"features":["precheck","graceful","term_wait","untouched"]}');
  assert.equal(execFileSync("bash", [SCRIPT, "version"]).toString().trim(), "2");
});

test("a failing FREEZE_PRECHECK stops nothing and says untouched", async () => {
  const { run, prog, stateFile } = await setup();
  const r = run({ FREEZE_PRECHECK: "echo typed just now; exit 1" }, "freeze", "spfz");
  assert.equal(r.error, "not frozen: no longer quiet: typed just now");
  assert.equal(r.untouched, true);
  assert.ok(alive(prog.pid), "the program still runs");
  assert.ok(!existsSync(stateFile));
});

test("a long precheck output still comes back as one JSON error", async () => {
  const { run, prog } = await setup();
  const r = run({ FREEZE_PRECHECK: "yes xx 2>/dev/null | head -c 300000 | tr -d '\\n'; exit 1" }, "freeze", "spfz");
  assert.equal(r.error.length, "not frozen: no longer quiet: ".length + 200000);
  assert.equal(r.untouched, true);
  assert.ok(alive(prog.pid));
});

test("a passing FREEZE_PRECHECK freezes as before", async () => {
  const { run, prog, stateFile } = await setup();
  const r = run({ FREEZE_PRECHECK: "true" }, "freeze", "spfz");
  assert.equal(r.frozen, 1);
  assert.deepEqual(r.failed, []);
  await new Promise((res) => setTimeout(res, 100));
  assert.ok(!alive(prog.pid));
  assert.ok(existsSync(stateFile));
});

test("errors before a TERM carry untouched; a bad FREEZE_TERM_WAIT is refused", async () => {
  const { run } = await setup();
  const bad = run({ FREEZE_TERM_WAIT: "soon" }, "freeze", "spfz");
  assert.match(bad.error, /FREEZE_TERM_WAIT must be/);
  assert.equal(bad.untouched, true);
  assert.equal(run({}, "thaw", "spfz").untouched, true);
});

test("FREEZE_GRACEFUL=1 never kills: a program that ignores TERM ends up failed and keeps running", async () => {
  const { run, prog, stateFile } = await setup({ ignoreTerm: true });
  const t0 = Date.now();
  const r = run({ FREEZE_GRACEFUL: "1", FREEZE_TERM_WAIT: "1" }, "freeze", "spfz");
  assert.equal(r.frozen, 0);
  assert.deepEqual(r.failed, ["prog"]);
  assert.ok(Date.now() - t0 < 5000, "waits FREEZE_TERM_WAIT, not 15 s");
  assert.ok(alive(prog.pid), "no KILL was sent");
  assert.ok(!existsSync(stateFile));
});

test("without FREEZE_GRACEFUL the old escalation still kills a program that ignores TERM", async () => {
  const { run, prog } = await setup({ ignoreTerm: true });
  const r = run({ FREEZE_TERM_WAIT: "1" }, "freeze", "spfz");
  assert.equal(r.frozen, 1);
  await new Promise((res) => setTimeout(res, 100));
  assert.ok(!alive(prog.pid));
});

// Thaw after a send that worked: the resume command goes again (in a new shell) only when hc
// says the terminal is gone, never on a failed hc get alone. after: what hc get answers once the
// command was sent ("fail" = a socket error, "gone" = not_found).
function thawSetup(after) {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR || "/var/tmp", "freeze-sw-thaw-")));
  const bin = join(home, "bin"); mkdirSync(bin);
  const shell = spawn("sleep", ["600"], { cwd: home, stdio: "ignore", detached: true });
  kids.push(shell);
  writeFileSync(join(bin, "hc"), `#!/bin/bash
t='{"address":"tfz1","name":"prog","state":"live","pid":${shell.pid},"foreground":{"pid":${shell.pid},"name":"sleep"},"labels":{"herdr.space":"spfz"}}'
case "$1" in
  get)
    if [ -f "$HOME/sent" ] && [ "$2" != tfz2 ]; then
      case "${after}" in
        fail) echo "hc: cannot reach the socket" >&2; exit 1 ;;
        gone) echo '{"error":{"kind":"not_found","message":"no terminal"}}' >&2; exit 3 ;;
      esac
    fi
    if [ "$2" = tfz2 ]; then echo '{"address":"tfz2","state":"live","pid":${shell.pid},"foreground":{"pid":${shell.pid}},"labels":{"herdr.space":"spfz"}}'; else echo "$t"; fi ;;
  send) echo "$2" >> "$HOME/sends"; touch "$HOME/sent" ;;
  run) echo '{"address":"tfz2"}' ;;
  ls) echo '{"terminals":[]}' ;;
esac
`);
  chmodSync(join(bin, "hc"), 0o755);
  writeFileSync(join(bin, "herdr-app"), "#!/bin/bash\nexit 0\n"); chmodSync(join(bin, "herdr-app"), 0o755);
  const st = join(home, ".local/state/space-freeze"); mkdirSync(st, { recursive: true });
  writeFileSync(join(st, "spfz.json"), JSON.stringify({ space: "spfz", name: "x", terminals: [{ address: "tfz1", name: "prog", kind: "program", resume: "true", tab: null, cwd: home }] }));
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, ".local/state"), PATH: `${bin}:${process.env.PATH}` };
  const r = JSON.parse(execFileSync("bash", [SCRIPT, "thaw", "spfz"], { env }).toString());
  const sends = execFileSync("cat", [join(home, "sends")]).toString().trim().split("\n");
  return { r, sends };
}

test("thaw: a failed hc get after a send that worked does not send the resume again", () => {
  const { r, sends } = thawSetup("fail");
  assert.equal(r.thawed, 1);
  assert.deepEqual(sends, ["tfz1"]);
});

test("thaw: a terminal that is really gone gets the resume once more, in a new shell", () => {
  const { r, sends } = thawSetup("gone");
  assert.equal(r.thawed, 1);
  assert.deepEqual(sends, ["tfz1", "tfz2"]);
});
