/**
 * provider-sync-pi — /provider-sync command for pi.
 *
 * Menus for adding, editing, and removing providers and models in models.json. Every write goes
 * through core.ts (timestamped backup + atomic rename) and is reported as a unified diff entry.
 */
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  getAgentDir,
  withFileMutationQueue,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  API_CHOICES,
  BACKUP_FILE_RE,
  PROVIDER_NAME_RE,
  configChangeSummary,
  configFromText,
  fetchProviderModels,
  normalizeBaseUrl,
  parseApiKeyInput,
  providerApi,
  providerBaseUrl,
  readConfig,
  resolveApiKeyForRequest,
  serializeConfig,
  writeModelsFile,
  type Config,
  type Model,
  type Provider,
} from "./core.ts";
import { unifiedDiff } from "./diff.ts";

type SyncEntryData = {
  title: string;
  summary?: string[];
  backup?: string;
  diff?: string[];
};

type Snapshot = { raw: string | undefined; config: Config };

const modelsPath = () => join(getAgentDir(), "models.json");
const SUMMARY_WIDGET = "provider-sync-summary";
/** Diffs longer than this collapse in the transcript until the user expands them. */
const COLLAPSED_DIFF_LINES = 30;

const msg = (error: unknown) => (error instanceof Error ? error.message : String(error));

const apiLabel = (value: string | undefined) =>
  API_CHOICES.find(choice => choice.value === value)?.label ?? (value || "(none)");

const providerLabel = (name: string, provider: Provider) =>
  `${name} — ${provider.baseUrl ?? "no BaseURL"} · ${(provider.models ?? []).length} models`;

const modelLabel = (model: Model) =>
  `${model.id}${typeof model.name === "string" && model.name && model.name !== model.id ? ` — ${model.name}` : ""}`;

function newProviderFrom(baseUrl: string, api: string, apiKey: string, models: Model[]): Provider {
  // Anthropic BaseURLs drop /v1 (the SDK appends the path); OpenAI-style keep it.
  return { baseUrl: providerBaseUrl(baseUrl, api), api, apiKey, ...(models.length ? { models } : {}) };
}

function withProvider(config: Config, name: string, provider: Provider): Config {
  return { ...config, providers: { ...config.providers, [name]: provider } };
}

function withoutProvider(config: Config, name: string): Config {
  const providers: Config["providers"] = {};
  for (const [key, value] of Object.entries(config.providers)) {
    if (key !== name) providers[key] = value;
  }
  return { ...config, providers };
}

function withRenamedProvider(config: Config, oldName: string, newName: string, provider: Provider): Config {
  const providers: Config["providers"] = {};
  for (const [key, value] of Object.entries(config.providers)) {
    providers[key === oldName ? newName : key] = key === oldName ? provider : value;
  }
  return { ...config, providers };
}

/** The theme surface used here, without importing pi's Theme type (not exported by pi-tui). */
type SimpleTheme = { fg(role: string, text: string): string; bold(text: string): string };

function colorizeDiffLine(line: string, theme: SimpleTheme): string {
  if (line.startsWith("+++") || line.startsWith("---")) return theme.fg("muted", theme.bold(line));
  if (line.startsWith("@@")) return theme.fg("dim", line);
  if (line.startsWith("+")) return theme.fg("success", line);
  if (line.startsWith("-")) return theme.fg("error", line);
  return theme.fg("dim", line);
}

/** `+N −N` for the notify line, so a change is legible without the rendered diff. */
function diffStat(diff: string | undefined): string {
  if (!diff) return "";
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  if (!added && !removed) return "";
  return ` (${added ? `+${added}` : "+0"} ${removed ? `−${removed}` : "−0"})`;
}

export default function (pi: ExtensionAPI) {
  let running = false;

  /** Backup (when the file exists), write, and show a git-style diff as a transcript entry. */
  async function persist(ctx: ExtensionContext, title: string, before: Snapshot, afterRaw: string, afterConfig: Config) {
    const path = modelsPath();
    if (before.raw !== undefined && JSON.stringify(configFromText(before.raw)) === JSON.stringify(afterConfig)) {
      ctx.ui.notify("No changes to models.json.", "info");
      return;
    }
    const result = await withFileMutationQueue(path, () => writeModelsFile(path, afterRaw));
    if (!result.changed) {
      ctx.ui.notify("No changes to models.json.", "info");
      return;
    }
    const summary = configChangeSummary(before.config, afterConfig);
    const diffText = unifiedDiff(
      result.before,
      result.after,
      3,
      result.backup ? basename(result.backup) : "(new file)",
      "models.json",
    );
    pi.appendEntry<SyncEntryData>("provider-sync", {
      title,
      summary: summary.length ? summary : undefined,
      backup: result.backup,
      diff: diffText ? diffText.split("\n") : undefined,
    });
    ctx.ui.notify(
      `Saved models.json${diffStat(diffText)}${result.backup ? ` — backup: ${basename(result.backup)}` : ""}`,
      "info",
    );
  }

  async function pickProvider(ctx: ExtensionContext, config: Config): Promise<[string, Provider] | undefined> {
    const names = Object.keys(config.providers);
    if (!names.length) {
      ctx.ui.notify("No providers in models.json yet. Run /provider-sync → Add provider first.", "warning");
      return undefined;
    }
    const labels = names.map(name => providerLabel(name, config.providers[name]));
    const selected = await ctx.ui.select("Provider", labels);
    if (selected === undefined) return undefined;
    const name = names[labels.indexOf(selected)];
    return [name, config.providers[name]];
  }

  async function pickModel(ctx: ExtensionContext, provider: Provider, action: string): Promise<Model | undefined> {
    const models = provider.models ?? [];
    if (!models.length) {
      ctx.ui.notify("This provider has no models.", "warning");
      return undefined;
    }
    const selected = await ctx.ui.select(`${action} which model?`, models.map(modelLabel));
    if (selected === undefined) return undefined;
    return models.find(model => modelLabel(model) === selected);
  }

  async function promptProviderName(ctx: ExtensionContext, config: Config, current?: string): Promise<string | undefined> {
    while (true) {
      const value = await ctx.ui.input(
        "Provider name (models show up as provider/model in /model)",
        current ?? "my-gateway",
      );
      if (value === undefined) return undefined;
      const name = value.trim();
      if (!PROVIDER_NAME_RE.test(name)) {
        ctx.ui.notify("Use letters, digits, '.', '_', '-' — starting with a letter or digit.", "error");
        continue;
      }
      if (current !== name && Object.hasOwn(config.providers, name)) {
        ctx.ui.notify(`Provider "${name}" already exists.`, "error");
        continue;
      }
      return name;
    }
  }

  async function promptBaseUrl(ctx: ExtensionContext, current?: string): Promise<string | undefined> {
    while (true) {
      const value = await ctx.ui.input(
        "BaseURL (include /v1 for OpenAI-style endpoints if required)",
        current ?? "https://api.example.com/v1",
      );
      if (value === undefined) return undefined;
      try {
        return normalizeBaseUrl(value);
      } catch (error) {
        ctx.ui.notify(msg(error), "error");
      }
    }
  }

  async function promptApiKey(ctx: ExtensionContext, current?: string): Promise<string | undefined> {
    while (true) {
      const value = await ctx.ui.input(
        "API key — literal, $ENV_VAR, !command, or blank for keyless",
        current ?? "$MY_PROVIDER_API_KEY",
      );
      if (value === undefined) return undefined;
      const parsed = parseApiKeyInput(value);
      if (parsed.error) {
        ctx.ui.notify(parsed.error, "error");
        continue;
      }
      return parsed.apiKey;
    }
  }

  /** Model JSON editor; returns undefined on cancel or invalid JSON (after notifying). */
  async function editModelJson(ctx: ExtensionContext, model: Model): Promise<Model | undefined> {
    while (true) {
      const text = await ctx.ui.editor(
        `Model JSON (id is required): ${model.id}`,
        JSON.stringify(model, null, 2),
      );
      if (text === undefined) return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        ctx.ui.notify(`Invalid JSON: ${msg(error)}`, "error");
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        ctx.ui.notify("Model must be a JSON object.", "error");
        continue;
      }
      const candidate = parsed as Model;
      if (typeof candidate.id !== "string" || !candidate.id.trim()) {
        ctx.ui.notify("Model JSON must contain a non-empty string \"id\".", "error");
        continue;
      }
      return candidate;
    }
  }

  async function manualModelLoop(ctx: ExtensionContext, initial: Model[]): Promise<Model[] | undefined> {
    const models = [...initial];
    while (true) {
      const id = await ctx.ui.input(`Model ID to add (${models.length} added; leave blank to finish)`);
      if (id === undefined) return undefined;
      const trimmed = id.trim();
      if (!trimmed) return models;
      if (models.some(model => model.id === trimmed)) {
        ctx.ui.notify("That ID is already in the list.", "error");
        continue;
      }
      const name = await ctx.ui.input("Display name (blank = same as ID)");
      if (name === undefined) return undefined;
      const displayName = name.trim();
      models.push(displayName ? { id: trimmed, name: displayName } : { id: trimmed });
    }
  }

  async function addProvider(ctx: ExtensionContext): Promise<void> {
    const before = await readConfig(modelsPath());
    const name = await promptProviderName(ctx, before.config);
    if (name === undefined) return;
    const baseUrl = await promptBaseUrl(ctx);
    if (baseUrl === undefined) return;
    const apiChoice = await ctx.ui.select("API type", API_CHOICES.map(choice => choice.label));
    if (apiChoice === undefined) return;
    const api = API_CHOICES.find(choice => choice.label === apiChoice)!.value;
    const apiKey = await promptApiKey(ctx);
    if (apiKey === undefined) return;

    let models: Model[] = [];
    const source = await ctx.ui.select("Add models", ["Pull from endpoint now", "Add manually", "No models yet"]);
    if (source === undefined) return;
    if (source.startsWith("Pull")) {
      const resolution = resolveApiKeyForRequest(apiKey);
      if (resolution.error) {
        ctx.ui.notify(`${resolution.error} You can add models manually instead.`, "warning");
      } else {
        try {
          ctx.ui.setStatus("provider-sync", "Fetching models…");
          models = await fetchProviderModels(baseUrl, resolution.key, api);
          ctx.ui.notify(`Found ${models.length} models.`, "info");
        } catch (error) {
          ctx.ui.notify(`${msg(error)} You can add models manually instead.`, "warning");
        } finally {
          ctx.ui.setStatus("provider-sync", undefined);
        }
      }
      if (!models.length) {
        const fallback = await ctx.ui.select("Model list is empty", ["Add manually", "Save without models"]);
        if (fallback === undefined) return;
        if (fallback.startsWith("Add")) {
          const manual = await manualModelLoop(ctx, []);
          if (manual === undefined) return;
          models = manual;
        }
      }
    } else if (source.startsWith("Add manually")) {
      const manual = await manualModelLoop(ctx, []);
      if (manual === undefined) return;
      models = manual;
    }

    const provider = newProviderFrom(baseUrl, api, apiKey, models);
    const preview = models.slice(0, 12).map(model => model.id).join("\n");
    const ok = await ctx.ui.confirm("Create provider?", [
      `${name} — ${provider.baseUrl}`,
      `API: ${apiLabel(api)}`,
      `${models.length} model(s)`,
      preview + (models.length > 12 ? "\n…" : ""),
    ].filter(Boolean).join("\n"));
    if (!ok) return;

    const afterConfig = withProvider(before.config, name, provider);
    await persist(ctx, `Added provider ${name}`, before, serializeConfig(afterConfig), afterConfig);
  }

  async function editProvider(ctx: ExtensionContext): Promise<void> {
    const before = await readConfig(modelsPath());
    const picked = await pickProvider(ctx, before.config);
    if (!picked) return;
    const [originalName, original] = picked;
    let name = originalName;
    let provider: Provider = structuredClone(original);

    while (true) {
      const field = await ctx.ui.select(`Edit ${name}`, [
        "Base URL",
        "API type",
        "API key",
        "Display name",
        "Rename provider",
        "Done",
      ]);
      if (field === undefined || field === "Done") break;
      if (field === "Base URL") {
        const next = await promptBaseUrl(ctx, provider.baseUrl);
        if (next !== undefined) provider.baseUrl = next;
      } else if (field === "API type") {
        const label = await ctx.ui.select("API type", API_CHOICES.map(choice => choice.label));
        if (label === undefined) continue;
        const api = API_CHOICES.find(choice => choice.label === label)!.value;
        if (api !== provider.api) {
          provider.api = api;
          const adjust = await ctx.ui.confirm(
            "Adjust BaseURL?",
            `API changed to ${api}. Current BaseURL:\n${provider.baseUrl ?? "(none)"}\n\nAdjust it for the new API type?`,
          );
          if (adjust) {
            const next = await promptBaseUrl(ctx, provider.baseUrl);
            if (next !== undefined) provider.baseUrl = next;
          }
        }
      } else if (field === "API key") {
        const next = await promptApiKey(ctx, provider.apiKey);
        if (next !== undefined) provider.apiKey = next;
      } else if (field === "Display name") {
        const value = await ctx.ui.input("Display name", provider.name ?? "");
        if (value !== undefined) {
          const trimmed = value.trim();
          if (trimmed) provider.name = trimmed;
          else delete provider.name;
        }
      } else if (field === "Rename provider") {
        const next = await promptProviderName(ctx, before.config, name);
        if (next !== undefined) name = next;
      }
    }

    const nextConfig = name === originalName
      ? withProvider(before.config, name, provider)
      : withRenamedProvider(before.config, originalName, name, provider);
    await persist(ctx, `Edited provider ${name}${name !== originalName ? ` (renamed from ${originalName})` : ""}`,
      before, serializeConfig(nextConfig), nextConfig);
  }

  async function manageModels(ctx: ExtensionContext): Promise<void> {
    let state = await readConfig(modelsPath());
    const picked = await pickProvider(ctx, state.config);
    if (!picked) return;
    const [name] = picked;

    while (true) {
      const provider = state.config.providers[name];
      if (!provider) return; // provider was removed elsewhere
      const models = provider.models ?? [];
      const action = await ctx.ui.select(`Models of ${name} (${models.length})`, [
        "Add model",
        "Edit model",
        "Remove model",
        "Pull/refresh from endpoint",
        "Show models",
        "Done",
      ]);
      if (action === undefined || action === "Done") return;

      if (action === "Add model") {
        const id = await ctx.ui.input("New model ID");
        if (id === undefined) continue;
        const trimmed = id.trim();
        if (!trimmed) continue;
        if (models.some(model => model.id === trimmed)) {
          ctx.ui.notify(`Model "${trimmed}" already exists — use Edit model.`, "error");
          continue;
        }
        const displayName = await ctx.ui.input("Display name (blank = same as ID)");
        if (displayName === undefined) continue;
        const nameValue = displayName.trim();
        let model: Model = nameValue ? { id: trimmed, name: nameValue } : { id: trimmed };
        const deep = await ctx.ui.confirm("Edit full JSON now?", [
          `Starter JSON:\n${JSON.stringify(model)}`,
          "Edit the full model JSON (contextWindow, cost, reasoning, …)?",
        ].join("\n\n"));
        if (deep) {
          const edited = await editModelJson(ctx, model);
          if (edited === undefined) continue;
          model = edited;
        }
        const afterConfig = withProvider(state.config, name, { ...provider, models: [...models, model] });
        const afterRaw = serializeConfig(afterConfig);
        await persist(ctx, `Added model ${model.id} to ${name}`, state, afterRaw, afterConfig);
        state = { raw: afterRaw, config: afterConfig };
      } else if (action === "Edit model") {
        const model = await pickModel(ctx, provider, "Edit");
        if (model === undefined) continue;
        const edited = await editModelJson(ctx, model);
        if (edited === undefined) continue;
        const nextModels = models.map(existing => (existing === model ? edited : existing));
        const afterConfig = withProvider(state.config, name, { ...provider, models: nextModels });
        const afterRaw = serializeConfig(afterConfig);
        await persist(ctx, `Updated model ${edited.id} in ${name}`, state, afterRaw, afterConfig);
        state = { raw: afterRaw, config: afterConfig };
      } else if (action === "Remove model") {
        const model = await pickModel(ctx, provider, "Remove");
        if (model === undefined) continue;
        if (!await ctx.ui.confirm("Remove model?", `${model.id} will be removed from ${name}.`)) continue;
        const afterConfig = withProvider(state.config, name, {
          ...provider,
          models: models.filter(existing => existing.id !== model.id),
        });
        const afterRaw = serializeConfig(afterConfig);
        await persist(ctx, `Removed model ${model.id} from ${name}`, state, afterRaw, afterConfig);
        state = { raw: afterRaw, config: afterConfig };
      } else if (action === "Pull/refresh from endpoint") {
        if (!provider.baseUrl) {
          ctx.ui.notify("This provider has no BaseURL.", "warning");
          continue;
        }
        let api: string;
        try {
          api = providerApi(provider);
        } catch (error) {
          ctx.ui.notify(msg(error), "error");
          continue;
        }
        const resolution = resolveApiKeyForRequest(provider.apiKey);
        if (resolution.error) {
          ctx.ui.notify(resolution.error, "error");
          continue;
        }
        ctx.ui.setStatus("provider-sync", "Fetching models…");
        let fetched: Model[];
        try {
          fetched = await fetchProviderModels(provider.baseUrl, resolution.key, api);
        } catch (error) {
          ctx.ui.setStatus("provider-sync", undefined);
          ctx.ui.notify(msg(error), "error");
          continue;
        }
        ctx.ui.setStatus("provider-sync", undefined);
        const strategy = await ctx.ui.select(
          `Found ${fetched.length} models — how should the list be updated?`,
          ["Merge (add missing, keep existing)", "Replace whole list"],
        );
        if (strategy === undefined) continue;
        const replace = strategy.startsWith("Replace");
        const existingIds = new Set(models.map(model => model.id));
        const incoming = fetched.map(model => model.id);
        const addedCount = incoming.filter(id => !existingIds.has(id)).length;
        const removedCount = replace ? models.filter(model => !incoming.includes(model.id)).length : 0;
        if (!addedCount && !removedCount) {
          ctx.ui.notify("Endpoint list already matches models.json.", "info");
          continue;
        }
        const ok = await ctx.ui.confirm(replace ? "Replace model list?" : "Merge models?", [
          `${fetched.length} models from ${provider.baseUrl}`,
          replace
            ? `Replaces the current ${models.length}: +${addedCount} new, -${removedCount} dropped.`
            : `Adds ${addedCount} missing model(s); existing entries are kept untouched.`,
        ].join("\n"));
        if (!ok) continue;
        const nextModels = replace ? fetched : [...models, ...fetched.filter(model => !existingIds.has(model.id))];
        const afterConfig = withProvider(state.config, name, { ...provider, models: nextModels });
        const afterRaw = serializeConfig(afterConfig);
        await persist(ctx, `${replace ? "Replaced" : "Merged"} models of ${name} from endpoint`, state, afterRaw, afterConfig);
        state = { raw: afterRaw, config: afterConfig };
      } else if (action === "Show models") {
        const view = models.slice(0, 40).map(modelLabel).concat(models.length > 40 ? ["…"] : []);
        pi.appendEntry<SyncEntryData>("provider-sync", {
          title: `Models of ${name} (${models.length})`,
          summary: view,
        });
        // Widget + notify so the list is visible even if custom entries aren't rendered.
        ctx.ui.setWidget(SUMMARY_WIDGET, [`${name} — ${models.length} model(s)`, ...view], {
          placement: "aboveEditor",
        });
        ctx.ui.notify(`${name}: ${models.length} model(s)`, "info");
      }
    }
  }

  async function removeProvider(ctx: ExtensionContext): Promise<void> {
    const before = await readConfig(modelsPath());
    const picked = await pickProvider(ctx, before.config);
    if (!picked) return;
    const [name, provider] = picked;
    const ok = await ctx.ui.confirm("Remove provider?", [
      `${name} and its ${(provider.models ?? []).length} model(s) will be removed from models.json.`,
      "The current file is backed up first; the diff is shown after saving.",
    ].join("\n"));
    if (!ok) return;
    const afterConfig = withoutProvider(before.config, name);
    await persist(ctx, `Removed provider ${name}`, before, serializeConfig(afterConfig), afterConfig);
  }

  async function restoreBackup(ctx: ExtensionContext): Promise<void> {
    const dir = getAgentDir();
    const backups = (await readdir(dir).catch(() => [] as string[]))
      .filter(file => BACKUP_FILE_RE.test(file))
      .sort()
      .reverse();
    if (!backups.length) {
      ctx.ui.notify("No /provider-sync backups found in the pi agent directory.", "warning");
      return;
    }
    const file = await ctx.ui.select("Restore which backup? (current models.json is backed up first)", backups);
    if (file === undefined) return;
    const backupRaw = await readFile(join(dir, file), "utf8");
    let backupConfig: Config;
    try {
      backupConfig = configFromText(backupRaw);
    } catch (error) {
      ctx.ui.notify(msg(error), "error");
      return;
    }
    const before = await readConfig(modelsPath());
    const totalModels = Object.values(backupConfig.providers)
      .reduce((count, provider) => count + (provider.models ?? []).length, 0);
    const ok = await ctx.ui.confirm("Restore backup?", [
      `${file} — ${Object.keys(backupConfig.providers).length} provider(s), ${totalModels} model(s).`,
      "Replaces the current models.json (which is backed up first).",
    ].join("\n"));
    if (!ok) return;
    const afterRaw = backupRaw.endsWith("\n") ? backupRaw : `${backupRaw}\n`;
    await persist(ctx, `Restored ${file}`, before, afterRaw, backupConfig);
  }

  async function showSummary(ctx: ExtensionContext): Promise<void> {
    const { config } = await readConfig(modelsPath());
    const lines: string[] = [];
    let totals = { providers: 0, models: 0 };
    for (const [name, provider] of Object.entries(config.providers)) {
      lines.push(providerLabel(name, provider));
      for (const model of (provider.models ?? []).slice(0, 8)) lines.push(`  · ${modelLabel(model)}`);
      const total = (provider.models ?? []).length;
      if (total > 8) lines.push(`  · … ${total - 8} more`);
      totals = { providers: totals.providers + 1, models: totals.models + total };
    }
    if (!lines.length) lines.push("models.json has no providers.");
    // Entry for the transcript (rendered by the custom entry renderer)…
    pi.appendEntry<SyncEntryData>("provider-sync", { title: "models.json summary", summary: lines });
    // …plus a widget, so the summary is visible even if custom entries aren't rendered.
    ctx.ui.setWidget(SUMMARY_WIDGET, lines, { placement: "aboveEditor" });
    ctx.ui.notify(
      `models.json: ${totals.providers} provider(s), ${totals.models} model(s)`,
      "info",
    );
  }

  pi.registerCommand("provider-sync", {
    description: "Manage providers and model lists in models.json (auto-backup + git-style diff)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      if (running) {
        ctx.ui.notify("/provider-sync is already running.", "warning");
        return;
      }
      running = true;
      try {
        while (true) {
          const choice = await ctx.ui.select("Provider sync", [
            "Add provider…",
            "Edit provider…",
            "Manage models…",
            "Remove provider…",
            "Restore from backup…",
            "Show summary",
            "Done",
          ]);
          if (choice === undefined || choice === "Done") return;
          if (choice.startsWith("Add")) await addProvider(ctx);
          else if (choice.startsWith("Edit provider")) await editProvider(ctx);
          else if (choice.startsWith("Manage models")) await manageModels(ctx);
          else if (choice.startsWith("Remove provider")) await removeProvider(ctx);
          else if (choice.startsWith("Restore")) await restoreBackup(ctx);
          else if (choice.startsWith("Show summary")) await showSummary(ctx);
        }
      } catch (error) {
        ctx.ui.notify(`Provider sync failed: ${msg(error)}`, "error");
      } finally {
        ctx.ui.setStatus("provider-sync", undefined);
        ctx.ui.setWidget(SUMMARY_WIDGET, undefined);
        running = false;
      }
    },
  });

  pi.registerEntryRenderer<SyncEntryData>("provider-sync", (entry, options, theme) => {
    const data = (entry.data ?? { title: "provider-sync" }) as SyncEntryData;
    const lines: string[] = [theme.fg("accent", theme.bold(data.title))];
    for (const line of data.summary ?? []) lines.push(theme.fg("muted", line));
    if (data.backup) lines.push(theme.fg("dim", `Backup: ${data.backup}`));
    const diff = data.diff ?? [];
    if (diff.length) {
      const cap = options.expanded ? diff.length : COLLAPSED_DIFF_LINES;
      for (const line of diff.slice(0, cap)) lines.push(colorizeDiffLine(line, theme));
      if (diff.length > cap) {
        const hint = options.keyHint?.("app.tools.expand", "to expand") ?? "ctrl+o to expand";
        lines.push(theme.fg("dim", `… ${diff.length - cap} more diff line(s) (${hint})`));
      }
    }
    return new Text(lines.join("\n"), 0, 0);
  });
}
