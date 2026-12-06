/**
 * Config, persistence, and model discovery for provider-sync-pi.
 *
 * Everything here is UI-free and covered by test/core.test.ts: reading and validating models.json,
 * timestamped backups, atomic writes, API-key encoding, and GET /models discovery.
 */
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export type Model = { id: string; name?: string; [key: string]: unknown };
export type Provider = {
  name?: string;
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  authHeader?: boolean;
  models?: Model[];
  [key: string]: unknown;
};
export type Config = { providers: Record<string, Provider>; [key: string]: unknown };

export const API_CHOICES = [
  { label: "OpenAI Chat Completions", value: "openai-completions" },
  { label: "Anthropic Messages", value: "anthropic-messages" },
  { label: "OpenAI Responses", value: "openai-responses" },
] as const;

export const PROVIDER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Backup files created by /provider-sync, e.g. models-06-12-2026-20-22.json */
export const BACKUP_FILE_RE = /^models-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}(-\d+)?\.json$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateConfig(value: unknown): Config {
  if (!isObject(value) || (value.providers !== undefined && !isObject(value.providers))) {
    throw new Error("models.json must contain an object with a providers object.");
  }
  const config = value as Config;
  config.providers ??= {};
  for (const [name, provider] of Object.entries(config.providers)) {
    if (!isObject(provider)) throw new Error(`Invalid provider configuration: ${name}`);
    if (provider.models !== undefined) {
      const models = provider.models as unknown;
      if (!Array.isArray(models) || models.some(m => !isObject(m) || typeof (m as Model).id !== "string")) {
        throw new Error(`Invalid provider configuration: ${name}`);
      }
    }
  }
  return config;
}

export function configFromText(text: string): Config {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("models.json is not valid JSON. Fix it before running /provider-sync.");
  }
  return validateConfig(parsed);
}

export async function readFileOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function readConfig(path: string): Promise<{ raw: string | undefined; config: Config }> {
  const raw = await readFileOrUndefined(path);
  return { raw, config: raw === undefined ? { providers: {} } : configFromText(raw) };
}

export function serializeConfig(config: Config): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function normalizeBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("Enter a valid absolute HTTP(S) BaseURL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTP(S) BaseURL without credentials, query parameters, or a fragment.");
  }
  return url.toString().replace(/\/+$/, "");
}

/** Anthropic's SDK appends /v1/messages itself; OpenAI-style SDKs append /chat/completions. */
export function providerBaseUrl(baseUrl: string, api: string): string {
  return api === "anthropic-messages" ? baseUrl.replace(/\/v1$/, "") : baseUrl;
}

/** Encode a literal key so pi does not treat $ or ! as references. */
export function encodeApiKeyLiteral(value: string): string {
  return value.replace(/\$/g, () => "$$").replace(/^!/, () => "$!");
}

export function parseApiKeyInput(value: string): { apiKey: string; error?: string } {
  const trimmed = value.trim();
  if (!trimmed) return { apiKey: "unused" }; // pi requires an auth marker to list keyless custom models
  if (trimmed.startsWith("$$") || trimmed.startsWith("$!")) {
    return { apiKey: encodeApiKeyLiteral(trimmed.slice(1)) };
  }
  if (/^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(trimmed)) {
    return { apiKey: trimmed }; // environment variable reference
  }
  if (trimmed.startsWith("!")) return { apiKey: trimmed }; // !command reference, kept verbatim
  return { apiKey: encodeApiKeyLiteral(trimmed) };
}

/** Best-effort resolution for network discovery. Never executes !command keys. */
export function resolveApiKeyForRequest(apiKey: string | undefined): { key?: string; error?: string } {
  if (!apiKey || apiKey === "unused") return {};
  if (apiKey.startsWith("!")) {
    return { error: "This provider uses a !command API key; automatic model discovery cannot resolve it." };
  }
  const env = apiKey.match(/^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/);
  if (env) {
    const variable = env[1] ?? env[2];
    const value = process.env[variable];
    if (!value) return { error: `Environment variable ${variable} is not set in this pi process.` };
    return { key: value };
  }
  return { key: apiKey.replace(/\$\$/g, () => "$").replace(/^\$!/, () => "!") };
}

export function backupStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()}-${pad(date.getHours())}-${pad(date.getMinutes())}`;
}

async function createBackup(dir: string, content: string, stamp: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const candidate = join(dir, i === 0 ? `models-${stamp}.json` : `models-${stamp}-${i}.json`);
    try {
      await writeFile(candidate, content, { flag: "wx", mode: 0o600 });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not find an unused backup file name.");
}

export type SaveResult = { changed: boolean; backup?: string; before: string; after: string };

/**
 * Write nextRaw to path. Caller must hold pi's file mutation queue and must have validated nextRaw.
 * When the file already exists and changes, its previous content is saved to a timestamped backup first.
 */
export async function writeModelsFile(path: string, nextRaw: string): Promise<SaveResult> {
  const before = await readFileOrUndefined(path);
  if (before === nextRaw) return { changed: false, before: before ?? "", after: nextRaw };
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const backup = before === undefined ? undefined : await createBackup(dir, before, backupStamp());
  const temp = join(dir, `.models-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, nextRaw, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
  return { changed: true, backup, before: before ?? "", after: nextRaw };
}

/** The provider's effective API, from the provider or its models; errors when mixed or unknown. */
export function providerApi(provider: Provider): string {
  const apis = new Set(
    provider.models?.length
      ? provider.models.map(model => String(model.api ?? provider.api ?? ""))
      : [String(provider.api ?? "")],
  );
  if (apis.size !== 1) throw new Error("Provider has mixed or missing API types; set its API explicitly first.");
  const api = [...apis][0];
  if (!API_CHOICES.some(choice => choice.value === api)) {
    throw new Error(`Unsupported API "${api || "(none)"}". Supported: ${API_CHOICES.map(c => c.value).join(", ")}.`);
  }
  return api;
}

/** GET /models against an OpenAI-compatible or native Anthropic endpoint, following has_more pagination. */
export async function fetchProviderModels(
  rawBaseUrl: string,
  apiKey: string | undefined,
  api: string,
): Promise<Model[]> {
  const anthropic = api === "anthropic-messages";
  const base = normalizeBaseUrl(rawBaseUrl);
  const headers = new Headers({ accept: "application/json" });
  if (anthropic) {
    if (apiKey) headers.set("x-api-key", apiKey);
    headers.set("anthropic-version", "2023-06-01");
  } else if (apiKey) {
    headers.set("authorization", `Bearer ${apiKey}`);
  }

  const collected = new Map<string, Model>();
  let url = `${base}/models`;
  for (let page = 0; page < 100; page++) {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000), redirect: "error" });
    // Native Anthropic serves /v1/models even though its SDK BaseURL has no /v1.
    if (page === 0 && response.status === 404 && anthropic && !base.endsWith("/v1")) {
      await response.body?.cancel();
      url = `${base}/v1/models`;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Model discovery returned HTTP ${response.status}. Check BaseURL, API format, and authentication.`);
    }
    const payload: unknown = await response.json();
    const rows = Array.isArray(payload) ? payload : isObject(payload) ? (payload.data ?? payload.models) : undefined;
    if (!Array.isArray(rows)) throw new Error("Endpoint did not return a models array.");
    for (const row of rows) {
      if (!isObject(row) || typeof row.id !== "string" || !row.id.trim()) continue;
      const name = typeof row.display_name === "string" ? row.display_name : row.name;
      collected.set(row.id, { id: row.id, ...(typeof name === "string" && name.trim() ? { name } : {}) });
    }
    if (isObject(payload) && payload.has_more === true) {
      const cursor = typeof payload.last_id === "string" && payload.last_id
        ? payload.last_id
        : [...collected.values()].at(-1)?.id;
      if (cursor) {
        const next = new URL(url);
        next.searchParams.set("after_id", cursor);
        url = next.toString();
        continue;
      }
    }
    if (!collected.size) throw new Error("Endpoint returned no usable models.");
    return [...collected.values()];
  }
  throw new Error("Model discovery exceeded 100 pages.");
}

export function modelEquals(a: Model | undefined, b: Model | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Human-readable per-provider change summary between two configs. */
export function configChangeSummary(before: Config, after: Config): string[] {
  const lines: string[] = [];
  const names = new Set([...Object.keys(before.providers), ...Object.keys(after.providers)]);
  for (const name of [...names].sort()) {
    const oldProvider = before.providers[name];
    const newProvider = after.providers[name];
    if (!newProvider) {
      lines.push(`${name}: provider removed (${(oldProvider?.models ?? []).length} models)`);
      continue;
    }
    if (!oldProvider) {
      lines.push(`${name}: provider added (${(newProvider.models ?? []).length} models)`);
      continue;
    }
    const oldIds = new Set((oldProvider.models ?? []).map(model => model.id));
    const newModels = newModelsById(newProvider);
    const added = [...newModels.keys()].filter(id => !oldIds.has(id));
    const removed = [...oldIds].filter(id => !newModels.has(id));
    const updated = [...newModels.keys()].filter(id => oldIds.has(id) && !modelEquals(
      (oldProvider.models ?? []).find(model => model.id === id),
      newModels.get(id),
    ));
    const bits: string[] = [];
    if (added.length) bits.push(`+${added.length} model(s): ${added.slice(0, 6).join(", ")}${added.length > 6 ? ", …" : ""}`);
    if (removed.length) bits.push(`-${removed.length} model(s): ${removed.slice(0, 6).join(", ")}${removed.length > 6 ? ", …" : ""}`);
    if (updated.length) bits.push(`~${updated.length} updated: ${updated.slice(0, 6).join(", ")}${updated.length > 6 ? ", …" : ""}`);
    for (const field of ["baseUrl", "api", "apiKey", "name", "headers", "authHeader"] as const) {
      if (JSON.stringify(oldProvider[field]) !== JSON.stringify(newProvider[field])) bits.push(`${field} changed`);
    }
    if (bits.length) lines.push(`${name}: ${bits.join("; ")}`);
  }
  return lines;
}

function newModelsById(provider: Provider): Map<string, Model> {
  return new Map((provider.models ?? []).map(model => [model.id, model]));
}
