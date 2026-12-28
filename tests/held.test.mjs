import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "helm", "bin");

// A session under a data hold (~/.config/herdr-helm/held-sessions): the scanners never open its log.
test("held sessions: questions.py and artifacts.py never read a held session's log", () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-held-"));
  try {
    const home = join(dir, "home"), proj = join(home, ".claude", "projects", "p");
    mkdirSync(proj, { recursive: true });
    mkdirSync(join(home, ".config", "herdr-helm"), { recursive: true });
    writeFileSync(join(home, ".config", "herdr-helm", "held-sessions"), "heldab12\n");
    const row = JSON.stringify({ type: "user", origin: { kind: "human" }, message: { content: "how does it work?" }, uuid: "u1", timestamp: "2026-12-28T07:00:00Z" });
    const held = join(proj, "heldab12-0000.jsonl"), free = join(proj, "free0000-1111.jsonl");
    writeFileSync(held, row + "\n");
    writeFileSync(free, row + "\n");
    const env = { ...process.env, HOME: home, XDG_CACHE_HOME: join(dir, "cache") };
    const run = (...args) => spawnSync("python3", ["-I", join(BIN, "questions.py"), ...args], { env });
    const r = run("--transcript", held);
    assert.equal(r.status, 3);
    assert.match(r.stdout.toString(), /held session/);
    assert.equal(run("--detail", held, "u1").status, 3);
    assert.equal(run("--transcript", free).status, 0, "other sessions are read as before");
    const look = (sid) => spawnSync("python3", ["-I", "-c",
      `import importlib.util,sys; s=importlib.util.spec_from_file_location("a", ${JSON.stringify(join(BIN, "artifacts.py"))}); a=importlib.util.module_from_spec(s); s.loader.exec_module(a); print(a.transcript_path(sys.argv[1]))`, sid],
      { env, cwd: home }).stdout.toString().trim();
    assert.equal(look("heldab12-0000"), "", "the lookup gives no path for a held session");
    assert.equal(look("free0000-1111"), free);
    // A list that exists but can't be read stops the run.
    chmodSync(join(home, ".config", "herdr-helm", "held-sessions"), 0o000);
    if (process.getuid?.() !== 0) assert.notEqual(run("--transcript", free).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
