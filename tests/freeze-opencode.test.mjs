// freeze.sh plan: opencode terminals (kind, session, status, resume) and jobs left running by a
// space's terminals. Runs the real script with a temporary HOME, a fake hc on PATH, a fake
// opencode process and a small opencode database.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { join } from "node:path";

const SCRIPT = new URL("../helm/bin/freeze.sh", import.meta.url).pathname;
const kids = [];
after(() => { for (const k of kids) { try { process.kill(-k.pid, "SIGKILL"); } catch {} try { k.kill("SIGKILL"); } catch {} } });

const hasSqlite = (() => { try { execFileSync("sqlite3", ["-version"]); return true; } catch { return false; } })();

// A process whose comm is "opencode" and that has no children: it blocks opening a fifo.
function fakeOpencode(home, args, env = {}) {
  const bin = join(home, "oc"); mkdirSync(bin, { recursive: true });
  const fifo = join(home, `fifo-${kids.length}`);
  execFileSync("mkfifo", [fifo]);
  writeFileSync(join(bin, "opencode"), `#!/bin/bash\nread -r _ < "${fifo}"\n`);
  chmodSync(join(bin, "opencode"), 0o755);
  const p = spawn(join(bin, "opencode"), args, { cwd: home, env: { ...process.env, ...env }, stdio: "ignore", detached: true });
  kids.push(p);
  return p;
}

// hc: `ls` lists the given terminals, `get` returns them; t9 is a finished terminal of sp1.
function setup(terms) {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR || "/var/tmp", "freeze-oc-test-")));
  const bin = join(home, "bin"); mkdirSync(bin);
  const all = { ...terms, t9: { address: "t9", name: "old", state: "finished", labels: { "herdr.space": "sp1" } } };
  writeFileSync(join(home, "terms.json"), JSON.stringify(all));
  writeFileSync(join(bin, "hc"), `#!/bin/bash
T="$HOME/terms.json"
case "$1" in
  get) jq -c --arg a "$2" '.[$a] // error("no")' "$T" ;;
  ls) if [ "$2" = --all ]; then jq -c '{terminals:[.[]]}' "$T"; else jq -c '{terminals:[.[] | select(.state == "live")]}' "$T"; fi ;;
esac
`);
  chmodSync(join(bin, "hc"), 0o755);
  const run = (...args) => {
    const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, ".local/state"), XDG_DATA_HOME: join(home, ".local/share"), PATH: `${bin}:${process.env.PATH}` };
    try { return JSON.parse(execFileSync("bash", [SCRIPT, ...args], { env }).toString()); }
    catch (e) { return JSON.parse(e.stdout.toString()); }
  };
  return { home, run };
}

const live = (address, pid, name = "opencode") => ({ address, name: address, state: "live", pid, foreground: { pid, name }, labels: { "herdr.space": "sp1" } });

test("an opencode terminal: session and status from the herdr-state plugin, exact resume", async () => {
  const { home, run } = setup({});
  const oc = fakeOpencode(home, ["-m", "opencode/big-pickle"]);
  await new Promise((r) => setTimeout(r, 200));
  writeFileSync(join(home, "terms.json"), JSON.stringify({ t1: live("t1", oc.pid) }));
  const st = join(home, ".local/state/opencode-herdr"); mkdirSync(st, { recursive: true });
  writeFileSync(join(st, `${oc.pid}.json`), JSON.stringify({ pid: oc.pid, session: "ses_abc", status: "busy", cwd: home, at: Date.now() }));
  let t = run("plan", "sp1").terminals[0];
  assert.equal(t.kind, "opencode");
  assert.equal(t.session, "ses_abc");
  assert.equal(t.status, "working");
  assert.match(t.resume, /opencode -m opencode\/big-pickle -s ses_abc$/);
  assert.match(t.resume, new RegExp(`^cd ${home} && `));
  assert.match(run("freeze", "sp1").error, /still busy: t1 \(working\)/);

  writeFileSync(join(st, `${oc.pid}.json`), JSON.stringify({ pid: oc.pid, session: "ses_abc", status: "blocked", cwd: home, at: Date.now() }));
  assert.equal(run("plan", "sp1").terminals[0].status, "blocked");
  writeFileSync(join(st, `${oc.pid}.json`), JSON.stringify({ pid: oc.pid, session: "ses_abc", status: "idle", cwd: home, at: Date.now() }));
  assert.equal(run("plan", "sp1").terminals[0].status, "idle");
});

test("-s in its arguments names the session", async () => {
  const { home, run } = setup({});
  const oc = fakeOpencode(home, ["--session", "ses_given"]);
  await new Promise((r) => setTimeout(r, 200));
  writeFileSync(join(home, "terms.json"), JSON.stringify({ t1: live("t1", oc.pid) }));
  const t = run("plan", "sp1").terminals[0];
  assert.equal(t.session, "ses_given");
  assert.match(t.resume, /opencode -s ses_given$/);
});

test("without the plugin: session and status from opencode's database", { skip: !hasSqlite }, async () => {
  const { home, run } = setup({});
  const oc = fakeOpencode(home, []);
  await new Promise((r) => setTimeout(r, 200));
  writeFileSync(join(home, "terms.json"), JSON.stringify({ t1: live("t1", oc.pid) }));
  const db = join(home, ".local/share/opencode"); mkdirSync(db, { recursive: true });
  const now = Date.now() + 5000;
  const sql = `create table session (id text primary key, parent_id text, directory text, time_updated integer);
create table message (id text primary key, session_id text, time_created integer, data text);
insert into session values ('ses_old', null, '${home}', 1000);
insert into session values ('ses_new', null, '${home}', ${now});
insert into session values ('ses_sub', 'ses_new', '${home}', ${now + 10});
insert into session values ('ses_other', null, '/elsewhere', ${now + 20});
insert into message values ('m1', 'ses_new', ${now}, '{"role":"assistant","time":{"created":${now}}}');`;
  execFileSync("sqlite3", [join(db, "opencode.db"), sql]);
  let t = run("plan", "sp1").terminals[0];
  assert.equal(t.session, "ses_new");
  assert.equal(t.status, "working");
  execFileSync("sqlite3", [join(db, "opencode.db"), `update message set data = '{"role":"assistant","time":{"created":${now},"completed":${now + 1}}}'`]);
  t = run("plan", "sp1").terminals[0];
  assert.equal(t.status, "idle");
  assert.match(t.resume, /opencode -s ses_new$/);
});

test("a job left running by a finished terminal of the space blocks freeze", async () => {
  const { home, run } = setup({});
  const oc = fakeOpencode(home, []);
  // Started from t9, which has finished: only its HC_TERMINAL_ID ties it to the space.
  const job = fakeOpencode(home, [], { HC_TERMINAL_ID: "t9" });
  await new Promise((r) => setTimeout(r, 200));
  writeFileSync(join(home, "terms.json"), JSON.stringify({ t1: live("t1", oc.pid), t9: { address: "t9", name: "old", state: "finished", labels: { "herdr.space": "sp1" } } }));
  const p = run("plan", "sp1");
  assert.deepEqual(p.jobs, [`t9 (finished): opencode (${job.pid})`]);
  assert.match(run("freeze", "sp1").error, /a job started in this space still runs: t9 \(finished\): opencode/);
});

test("the plugin's session wins over -s (the person switched sessions), and a bad id is dropped", async () => {
  const { home, run } = setup({});
  const oc = fakeOpencode(home, ["-s", "ses_first"]);
  await new Promise((r) => setTimeout(r, 200));
  writeFileSync(join(home, "terms.json"), JSON.stringify({ t1: live("t1", oc.pid) }));
  const st = join(home, ".local/state/opencode-herdr"); mkdirSync(st, { recursive: true });
  writeFileSync(join(st, `${oc.pid}.json`), JSON.stringify({ pid: oc.pid, session: "ses_second", status: "busy", cwd: home, at: Date.now() }));
  let t = run("plan", "sp1").terminals[0];
  assert.equal(t.session, "ses_second");
  assert.equal(t.status, "working");
  writeFileSync(join(st, `${oc.pid}.json`), JSON.stringify({ pid: oc.pid, session: "../../etc/x", status: "idle", cwd: home, at: Date.now() }));
  t = run("plan", "sp1").terminals[0];
  assert.equal(t.session, null);
  assert.doesNotMatch(t.resume, /etc/);
});

test("no plugin file and no database: status unknown", async () => {
  const { home, run } = setup({});
  const oc = fakeOpencode(home, []);
  await new Promise((r) => setTimeout(r, 200));
  writeFileSync(join(home, "terms.json"), JSON.stringify({ t1: live("t1", oc.pid) }));
  assert.equal(run("plan", "sp1").terminals[0].status, "unknown");
});

test("--model=X and --agent=X are kept in the resume command", async () => {
  const { home, run } = setup({});
  const oc = fakeOpencode(home, ["--model=opencode/big-pickle", "--agent", "plan", "-s", "ses_k"]);
  await new Promise((r) => setTimeout(r, 200));
  writeFileSync(join(home, "terms.json"), JSON.stringify({ t1: live("t1", oc.pid) }));
  assert.match(run("plan", "sp1").terminals[0].resume, /opencode --model=opencode\/big-pickle --agent plan -s ses_k$/);
});

test("a bash that runs a script is not an interactive shell: its child is the program, not a job", async () => {
  const { home, run } = setup({});
  writeFileSync(join(home, "wrap.sh"), `#!/bin/bash\n"${join(home, "oc", "opencode")}" -s ses_wrapped\n`);
  fakeOpencode(home, []).kill("SIGKILL"); // makes the fake opencode program
  const w = spawn("bash", [join(home, "wrap.sh")], { cwd: home, stdio: "ignore", detached: true });
  kids.push(w);
  await new Promise((r) => setTimeout(r, 300));
  writeFileSync(join(home, "terms.json"), JSON.stringify({ t1: live("t1", w.pid, "bash") }));
  const p = run("plan", "sp1");
  assert.deepEqual(p.jobs, []);
  assert.equal(p.terminals[0].kind, "opencode");
  assert.equal(p.terminals[0].session, "ses_wrapped");
});

// A jobd job inherits HC_TERMINAL_ID but runs in jobd's own unit and goes on after a freeze.
const canUnit = (() => { try { execFileSync("systemctl", ["--user", "is-system-running"], { stdio: "ignore" }); return true; } catch (e) { return e.status === 1; } })();
test("a job in jobd's own unit (builds.slice/job-*.service) does not block freeze; a plain one does", { skip: !canUnit }, async () => {
  const { home, run } = setup({});
  const oc = fakeOpencode(home, []);
  const unit = `job-helmtest-${process.pid}.service`;
  execFileSync("systemd-run", ["--user", "--quiet", "--collect", "--slice=builds.slice", `--unit=${unit}`, "-E", "HC_TERMINAL_ID=t8", "sleep", "60"]);
  try {
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(join(home, "terms.json"), JSON.stringify({ t1: live("t1", oc.pid), t8: { address: "t8", name: "old", state: "finished", labels: { "herdr.space": "sp1" } } }));
    assert.deepEqual(run("plan", "sp1").jobs ?? [], []);
    const plain = fakeOpencode(home, [], { HC_TERMINAL_ID: "t8" });
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(run("plan", "sp1").jobs, [`t8 (finished): opencode (${plain.pid})`]);
  } finally {
    execFileSync("systemctl", ["--user", "stop", unit]);
  }
});
