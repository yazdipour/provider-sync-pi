import assert from "node:assert/strict";
import { test } from "node:test";
import { diffLines, unifiedDiff } from "../diff.ts";

test("no change yields empty diff and only-equal ops", () => {
  const text = "a\nb\nc\n";
  assert.equal(unifiedDiff(text, text), "");
  assert.deepEqual(diffLines(text, text), [
    { kind: "eq", text: "a" },
    { kind: "eq", text: "b" },
    { kind: "eq", text: "c" },
  ]);
});

test("single-line replacement produces one hunk with context", () => {
  const diff = unifiedDiff("a\nb\nc\n", "a\nB\nc\n");
  assert.deepEqual(diff.split("\n"), [
    "--- before",
    "+++ after",
    "@@ -1,3 +1,3 @@",
    " a",
    "-b",
    "+B",
    " c",
  ]);
});

test("model added at the end of a provider block", () => {
  const before = '{\n  "providers": {\n    "p": {\n      "models": [\n        { "id": "a" }\n      ]\n    }\n  }\n}\n';
  const after = '{\n  "providers": {\n    "p": {\n      "models": [\n        { "id": "a" },\n        { "id": "b" }\n      ]\n    }\n  }\n}\n';
  const diff = unifiedDiff(before, after, 3);
  const lines = diff.split("\n");
  assert.equal(lines[0], "--- before");
  assert.equal(lines[1], "+++ after");
  // Verified against `git diff --unified=3 --no-index`.
  assert.equal(lines[2], "@@ -2,7 +2,8 @@");
  assert.ok(lines.includes('-        { "id": "a" }'));
  assert.ok(lines.includes('+        { "id": "a" },'));
  assert.ok(lines.includes('+        { "id": "b" }'));
});

test("empty before file reports -0,0 header", () => {
  const diff = unifiedDiff("", "x\ny\n");
  assert.deepEqual(diff.split("\n"), [
    "--- before",
    "+++ after",
    "@@ -0,0 +1,2 @@",
    "+x",
    "+y",
  ]);
});

test("empty after file reports +0,0 header", () => {
  const diff = unifiedDiff("x\ny\n", "");
  assert.deepEqual(diff.split("\n"), [
    "--- before",
    "+++ after",
    "@@ -1,2 +0,0 @@",
    "-x",
    "-y",
  ]);
});

test("distant changes become separate hunks", () => {
  const before = Array.from({ length: 40 }, (_, i) => `line${i}`).join("\n") + "\n";
  const after = before.replace("line5", "LINE5").replace("line35", "LINE35");
  const diff = unifiedDiff(before, after, 3);
  const hunkHeaders = diff.split("\n").filter(line => line.startsWith("@@"));
  assert.equal(hunkHeaders.length, 2);
  // Verified against `git diff --unified=3 --no-index`.
  assert.equal(hunkHeaders[0], "@@ -3,7 +3,7 @@");
  assert.equal(hunkHeaders[1], "@@ -33,7 +33,7 @@");
});

test("single-line hunks omit the count, like git", () => {
  const diff = unifiedDiff("a\n", "b\n", 3);
  const header = diff.split("\n").find(line => line.startsWith("@@"));
  assert.equal(header, "@@ -1 +1 @@");
});

test("diffLines keeps common prefix and suffix outside the DP", () => {
  const before = "keep\nold\nkeep2\n";
  const after = "keep\nnew\nkeep2\n";
  const ops = diffLines(before, after);
  assert.deepEqual(ops, [
    { kind: "eq", text: "keep" },
    { kind: "del", text: "old" },
    { kind: "add", text: "new" },
    { kind: "eq", text: "keep2" },
  ]);
});
