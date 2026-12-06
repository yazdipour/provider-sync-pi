# provider-sync-pi

A [pi](https://pi.dev) extension that adds a `/provider-sync` command for editing `models.json` — the file that tells pi which providers and models it can talk to.

Every write is preceded by a timestamped backup and followed by a git-style diff in the transcript, so a wrong keystroke in a provider's config is always recoverable.

```
/provider-sync
```

```
 Provider sync

 → Add provider…
   Edit provider…
   Manage models…
   Remove provider…
   Restore from backup…
   Show summary
   Done
```

## Why

`~/.pi/agent/models.json` is hand-edited JSON. One missing comma, one provider block pasted in the wrong place, one `baseUrl` with the `/v1` where the SDK does not expect it, and half your model list disappears from `/model` with no error message. `/provider-sync` keeps you out of the file for routine work and shows exactly what changed when it writes.

## Install

As a pi package (git):

```bash
pi install git:github.com/yazdipour/provider-sync-pi
```

As a plain extension:

```bash
git clone https://github.com/yazdipour/provider-sync-pi ~/.pi/agent/extensions/provider-sync
```

Then run `/reload` in pi, or restart it. For a one-off try without touching your settings:

```bash
pi -e ./provider-sync-pi
```

## What each menu does

| Menu | Actions |
| --- | --- |
| **Add provider** | Name → BaseURL → API type → API key → model list (pull from the endpoint, enter by hand, or start empty) → confirm |
| **Edit provider** | BaseURL, API type, API key, display name, rename provider. Closing with `Done` writes once, so a multi-field edit produces one backup and one diff |
| **Manage models** | Add (with optional full-JSON edit for `contextWindow`, `cost`, `reasoning`, …), edit JSON, remove, pull/refresh from the endpoint (merge or replace), show the list |
| **Remove provider** | Deletes the provider and its models after confirmation |
| **Restore from backup** | Lists this extension's `models-*.json` backups and restores one (the current file is backed up first) |
| **Show summary** | Providers, model counts, and the first models of each provider |

`Esc` at any dialog cancels the current action without touching `models.json`.

## Backups

Before overwriting an existing `models.json`, the previous content is saved next to it in the pi agent directory:

```
~/.pi/agent/models-06-12-2026-20-22.json
```

Format is `models-DD-MM-YYYY-HH-MM.json`; two saves in the same minute get `-1`, `-2`, … instead of overwriting. Backups are created with mode `0600` (same as `models.json`) and are never deleted automatically — that is your call.

Writes are atomic (temp file + `rename`) and serialized through pi's own file mutation queue, so a crashed write cannot leave a half-written `models.json`. If the new content is byte-identical to the old one, nothing is written, no backup is created, and pi reports "No changes to models.json."

## Diffs

Each save appends a transcript entry with a per-provider summary and a unified diff (3 lines of context, `@@` hunks, `+`/`-` colouring). Diffs longer than 30 lines collapse; `ctrl+o` expands them.

```diff
--- models-06-12-2026-20-22.json
+++ models.json
@@ -12,6 +12,7 @@
         {
           "id": "claude-sonnet-4-5",
           "name": "Claude Sonnet 4.5"
         },
+        { "id": "claude-opus-4-5" }
       ]
     }
   }
```

The diff engine is local (LCS over lines, prefix/suffix trimming) and byte-compatible with `git diff --unified=3 --no-index` for hunk headers and bodies.

The summary is also shown as a widget above the editor and as a notification line, so it stays visible even if custom transcript entries cannot be rendered in your client.

## API keys

pi resolves an API key field in four ways; the prompt accepts all of them:

| Input | Stored as | Meaning |
| --- | --- | --- |
| `sk-...` | `sk-...` | Literal key (`$` becomes `$$`, a leading `!` becomes `$!`) |
| `$MY_KEY` or `${MY_KEY}` | unchanged | Environment variable reference |
| `!get-key.sh` | unchanged | Command substitution, resolved by pi |
| *(blank)* | `unused` | Keyless endpoint — pi still needs an auth marker to list custom models |

Automatic model discovery never runs a `!command` key; it says so and offers manual entry instead. Keys are written to `models.json` but never printed in dialogs, notifications, or diffs of the summary.

## BaseURL handling

- `openai-completions` / `openai-responses` keep the BaseURL as entered (e.g. `https://gateway.example/v1`).
- `anthropic-messages` drops a trailing `/v1`, because the Anthropic SDK appends `/v1/messages` itself.
- Model discovery calls `GET {baseUrl}/models`; for native Anthropic it retries `{baseUrl}/v1/models` on a 404, follows `has_more` / `last_id` pagination with `after_id`, uses a 30 s timeout, and refuses redirects.

## Requirements

- pi 1.6.1 or newer (the extension uses `registerEntryRenderer`, `ctx.ui.setWidget`, and `withFileMutationQueue`; developed and tested against pi 1.8.0).
- A UI: TUI or RPC mode. In `-p` / JSON mode the command exits immediately.
- Only the three API types listed above; OAuth-based providers are not configured here.

## Development

```bash
git clone https://github.com/yazdipour/provider-sync-pi
cd provider-sync-pi
node --test test/*.test.ts    # 20 tests, no dependencies to install
```

Layout:

| File | Purpose |
| --- | --- |
| `index.ts` | Command menus, prompts, entry renderer |
| `core.ts` | Config read/validate, backups, atomic write, model discovery, change summary |
| `diff.ts` | Line diff + unified diff formatting |
| `test/` | `node:test` suites for `core.ts` and `diff.ts` |

Tests run on Node's built-in test runner with native TypeScript type stripping, so there is no build step and no `node_modules`.

## License

MIT — see [LICENSE](LICENSE).
