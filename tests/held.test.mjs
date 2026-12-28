import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, utimesSync, rmSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "helm", "bin");
const root = process.getuid?.() === 0;

// A made-up session under a data hold (~/.config/herdr-helm/held-sessions), with a log and with
// cache files left from before the hold, and one free session beside it.
function world() {
  const dir = mkdtempSync(join(tmpdir(), "helm-held-"));
  const home = join(dir, "home"), cache = join(dir, "cache"), proj = join(home, ".claude", "projects", "p");
  for (const d of [proj, join(home, ".config", "herdr-helm"), join(cache, "herdr-helm", "questions"), join(cache, "herdr-artifacts")]) mkdirSync(d, { recursive: true });
  const list = join(home, ".config", "herdr-helm", "held-sessions");
  writeFileSync(list, "heldab12\n");
  const row = JSON.stringify({ type: "user", origin: { kind: "human" }, message: { content: "how does it work?" }, uuid: "u1", timestamp: "2026-12-28T07:00:00Z" });
  const held = join(proj, "heldab12-0000.jsonl"), free = join(proj, "free0000-1111.jsonl");
  writeFileSync(held, row + "\n");
  writeFileSync(free, row + "\n");
  // The cache files the scanners made for the held log before the hold, named as they name them.
  const qCache = join(cache, "herdr-helm", "questions", createHash("sha1").update(held).digest("hex").slice(0, 20) + ".json");
  const aCache = join(cache, "herdr-artifacts", held.replace(/[^A-Za-z0-9_.-]/g, "_").slice(-120) + ".json");
  for (const f of [qCache, aCache]) { writeFileSync(f, '{"before":"the hold"}'); utimesSync(f, 1_700_000_000, 1_700_000_000); }
  const env = { ...process.env, HOME: home, XDG_CACHE_HOME: cache, PATH: `${join(dir, "bin")}:${process.env.PATH}` };
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "hc"), '#!/bin/sh\necho \'{"terminals":[]}\'\n');
  chmodSync(join(dir, "bin", "hc"), 0o755);
  const py = (script, ...args) => spawnSync("python3", ["-I", join(BIN, script), ...args], { env, cwd: home });
  const look = (sid) => spawnSync("python3", ["-I", "-c",
    `import importlib.util,sys; s=importlib.util.spec_from_file_location("a", ${JSON.stringify(join(BIN, "artifacts.py"))}); a=importlib.util.module_from_spec(s); s.loader.exec_module(a); print(a.transcript_path(sys.argv[1]))`, sid],
    { env, cwd: home }).stdout.toString().trim();
  const snap = (f) => ({ body: readFileSync(f, "utf8"), mtime: statSync(f).mtimeMs });
  return { dir, home, list, held, free, qCache, aCache, py, look, snap, cache };
}

test("held sessions 1: skipped before the log is opened", () => {
  const w = world();
  try {
    // The held log can't be opened at all: a scanner that tried would fail another way.
    if (!root) chmodSync(w.held, 0o000);
    const r = w.py("questions.py", "--transcript", w.held);
    assert.equal(r.status, 3);
    assert.match(r.stdout.toString(), /held session/);
    assert.equal(w.py("questions.py", "--detail", w.held, "u1").status, 3);
    assert.equal(w.look("heldab12-0000"), "", "the terminal lookup gives no path for it");
    assert.equal(w.look("free0000-1111"), w.free);
    assert.equal(w.py("questions.py", "--transcript", w.free).status, 0, "other sessions are read as before");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("held sessions 2: its cache files from before the hold are not read, rewritten or removed", () => {
  const w = world();
  try {
    const before = [w.snap(w.qCache), w.snap(w.aCache)];
    const qFiles = readdirSync(dirname(w.qCache)).length, aFiles = readdirSync(dirname(w.aCache)).length;
    w.py("questions.py", "--transcript", w.held);
    w.py("questions.py", "--detail", w.held, "u1");
    w.py("questions.py", "--transcript", w.free);
    w.py("artifacts.py", "--terminals", "t1");
    w.look("heldab12-0000");
    assert.deepEqual([w.snap(w.qCache), w.snap(w.aCache)], before, "same bytes, same time");
    assert.equal(readdirSync(dirname(w.qCache)).length, qFiles + 1, "only the free session's cache file is new");
    assert.equal(readdirSync(dirname(w.aCache)).length, aFiles);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("held sessions 3: without a readable list no scanner runs", () => {
  const w = world();
  try {
    rmSync(w.list);
    for (const [script, args] of [["questions.py", ["--transcript", w.free]], ["artifacts.py", ["--terminals", "t1"]], ["helper-asks.py", ["--dry"]]]) {
      const r = w.py(script, ...args);
      assert.notEqual(r.status, 0, `${script} stops without the list`);
      assert.match(r.stderr.toString(), /missing or can't be read/);
    }
    if (!root) {
      writeFileSync(w.list, "heldab12\n");
      chmodSync(w.list, 0o000);
      assert.notEqual(w.py("questions.py", "--transcript", w.free).status, 0, "an unreadable list stops it too");
    }
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});
