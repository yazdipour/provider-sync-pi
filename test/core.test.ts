import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  backupStamp,
  configChangeSummary,
  encodeApiKeyLiteral,
  normalizeBaseUrl,
  parseApiKeyInput,
  providerApi,
  providerBaseUrl,
  readConfig,
  resolveApiKeyForRequest,
  serializeConfig,
  writeModelsFile,
  type Config,
} from "../core.ts";
import { unifiedDiff } from "../diff.ts";

test("backupStamp matches the documented format", () => {
  const date = new Date(2026, 11, 6, 20, 22); // 6 Dec 2026, 20:22
  assert.equal(backupStamp(date), "06-12-2026-20-22");
  const early = new Date(2026, 0, 3, 5, 9);
  assert.equal(backupStamp(early), "03-01-2026-05-09");
});

test("writeModelsFile backs up the previous content with a timestamped name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "provider-sync-"));
  try {
    const path = join(dir, "models.json");
    await writeFile(path, '{"providers":{}}\n');
    const next = '{"providers":{"p":{"models":[]}}}\n';
    const result = await writeModelsFile(path, next);
    assert.equal(result.changed, true);
    assert.ok(result.backup);
    assert.match(result.backup!, /models-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.json$/);
    assert.equal(await readFile(result.backup!, "utf8"), '{"providers":{}}\n');
    assert.equal(await readFile(path, "utf8"), next);
    const files = await readdir(dir);
    assert.equal(files.filter(f => f.startsWith("models-")).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeModelsFile is a no-op when content is identical", async () => {
  const dir = await mkdtemp(join(tmpdir(), "provider-sync-"));
  try {
    const path = join(dir, "models.json");
    await writeFile(path, "same\n");
    const result = await writeModelsFile(path, "same\n");
    assert.equal(result.changed, false);
    assert.equal(result.backup, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeModelsFile collides on the same minute without overwriting backups", async () => {
  const dir = await mkdtemp(join(tmpdir(), "provider-sync-"));
  try {
    const path = join(dir, "models.json");
    await writeFile(path, "one\n");
    await writeModelsFile(path, "two\n");
    await writeFile(path, "two\n");
    const result = await writeModelsFile(path, "three\n");
    assert.equal(result.changed, true);
    assert.match(result.backup!, /-1\.json$/);
    assert.equal(await readFile(result.backup!, "utf8"), "two\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeModelsFile creates a new file without a backup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "provider-sync-"));
  try {
    const path = join(dir, "models.json");
    const result = await writeModelsFile(path, "{}\n");
    assert.equal(result.changed, true);
    assert.equal(result.backup, undefined);
    assert.equal(result.before, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readConfig tolerates a missing file and rejects invalid JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "provider-sync-"));
  try {
    const missing = await readConfig(join(dir, "models.json"));
    assert.equal(missing.raw, undefined);
    assert.deepEqual(missing.config, { providers: {} });

    const path = join(dir, "models.json");
    await writeFile(path, "{ not json");
    await assert.rejects(() => readConfig(path), /not valid JSON/);

    await writeFile(path, '{"providers":{"p":{"models":[{"nope":1}]}}}');
    await assert.rejects(() => readConfig(path), /Invalid provider configuration: p/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseApiKeyInput handles env refs, commands, and literal escaping", () => {
  assert.deepEqual(parseApiKeyInput(""), { apiKey: "unused" });
  assert.deepEqual(parseApiKeyInput("  "), { apiKey: "unused" });
  assert.deepEqual(parseApiKeyInput("$MY_KEY"), { apiKey: "$MY_KEY" });
  assert.deepEqual(parseApiKeyInput("${MY_KEY}"), { apiKey: "${MY_KEY}" });
  assert.deepEqual(parseApiKeyInput("!get-key.sh"), { apiKey: "!get-key.sh" });
  assert.deepEqual(parseApiKeyInput("sk-abc"), { apiKey: "sk-abc" });
  assert.equal(parseApiKeyInput("sk-$abc").apiKey, "sk-$$abc");
  assert.equal(parseApiKeyInput("$$sk").apiKey, "$$sk"); // "$$sk" → literal "$sk" encoded
  assert.equal(parseApiKeyInput("$!key").apiKey, "$!key"); // "$!" escapes a literal "!"
  assert.equal(encodeApiKeyLiteral("a$b!c"), "a$$b!c"); // only a leading ! gets the $! escape
});

test("resolveApiKeyForRequest resolves env vars and never executes commands", () => {
  process.env.PROVIDER_SYNC_TEST_KEY = "secret";
  assert.deepEqual(resolveApiKeyForRequest(undefined), {});
  assert.deepEqual(resolveApiKeyForRequest("unused"), {});
  assert.deepEqual(resolveApiKeyForRequest("$PROVIDER_SYNC_TEST_KEY"), { key: "secret" });
  assert.ok(resolveApiKeyForRequest("$PROVIDER_SYNC_MISSING").error?.includes("PROVIDER_SYNC_MISSING"));
  assert.ok(resolveApiKeyForRequest("!cmd").error?.includes("!command"));
  assert.deepEqual(resolveApiKeyForRequest("sk-$$x"), { key: "sk-$x" });
  delete process.env.PROVIDER_SYNC_TEST_KEY;
});

test("providerBaseUrl and normalizeBaseUrl follow the SDK conventions", () => {
  assert.equal(providerBaseUrl("https://gw.example/v1", "anthropic-messages"), "https://gw.example");
  assert.equal(providerBaseUrl("https://gw.example/v1", "openai-completions"), "https://gw.example/v1");
  assert.equal(normalizeBaseUrl(" https://gw.example/v1/// "), "https://gw.example/v1");
  assert.throws(() => normalizeBaseUrl("ftp://x"));
  assert.throws(() => normalizeBaseUrl("https://u:p@example.com"));
});

test("providerApi accepts provider-level api and rejects mixed", () => {
  assert.equal(providerApi({ api: "openai-completions", models: [{ id: "a" }] }), "openai-completions");
  assert.equal(providerApi({ models: [{ id: "a", api: "anthropic-messages" }] }), "anthropic-messages");
  assert.throws(() => providerApi({}));
  assert.throws(() => providerApi({ api: "openai-completions", models: [{ id: "a", api: "anthropic-messages" }, { id: "b" }] }));
});

test("configChangeSummary reports adds, removes, updates, and field changes", () => {
  const before: Config = {
    providers: {
      kept: { baseUrl: "https://a", api: "openai-completions", models: [{ id: "m1" }, { id: "m2" }] },
      gone: { models: [{ id: "x" }] },
    },
  };
  const after: Config = {
    providers: {
      kept: {
        baseUrl: "https://b",
        api: "openai-completions",
        models: [{ id: "m1" }, { id: "m3", name: "New" }],
      },
      fresh: { models: [{ id: "n1" }] },
    },
  };
  const lines = configChangeSummary(before, after);
  assert.ok(lines.some(l => l.startsWith("gone: provider removed (1 models)")));
  assert.ok(lines.some(l => l.startsWith("fresh: provider added (1 models)")));
  const kept = lines.find(l => l.startsWith("kept:"))!;
  assert.ok(kept.includes("+1 model(s): m3"));
  assert.ok(kept.includes("-1 model(s): m2"));
  assert.ok(kept.includes("baseUrl changed"));
});

test("round trip: edit → backup + unified diff shows the model change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "provider-sync-"));
  try {
    const path = join(dir, "models.json");
    const original = serializeConfig({
      providers: { p: { baseUrl: "https://a/v1", api: "openai-completions", models: [{ id: "m1" }] } },
    });
    await writeFile(path, original);
    const { config } = await readConfig(path);
    config.providers.p.models!.push({ id: "m2", name: "Two" });
    const nextRaw = serializeConfig(config);
    const result = await writeModelsFile(path, nextRaw);
    assert.equal(result.changed, true);
    assert.ok(result.backup);
    assert.equal(await readFile(result.backup!, "utf8"), original);
    const diff = unifiedDiff(result.before, result.after, 3, "models-backup.json", "models.json");
    assert.ok(diff.split("\n").some(line => line === '+          "id": "m2",'));
    assert.ok(diff.includes("+++ models.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
