// The window takes only theme colors or #rgb / #rrggbb / #rrggbbaa strings: a name such as
// "transparent" stops the whole view from drawing (seen in My questions on 2026-12-28).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("../helm/", import.meta.url).pathname;
const files = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? files(p) : p.endsWith(".js") ? [p] : [];
});

test("no named CSS colors passed to the window", () => {
  const bad = [];
  for (const f of files(root)) {
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (/\b(bg|border_color|text_color|color)\([^)]*["'](transparent|white|black|red|green|blue|none)["']/.test(line)
        || /\?\s*[^:]+:\s*["']transparent["']/.test(line)) bad.push(`${f.slice(root.length)}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, []);
});
