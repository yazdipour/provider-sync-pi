# Changelog

## [0.1.0] - 2026-12-06

Initial release.

- `/provider-sync` command with menus for adding, editing, and removing providers, and for managing their model lists.
- Timestamped backups (`models-DD-MM-YYYY-HH-MM.json`) before every write, with `-1`, `-2`, … suffixes for saves within the same minute.
- Atomic writes serialized through pi's file mutation queue; identical content is a no-op.
- Unified diff of each change, byte-compatible with `git diff --unified=3 --no-index` for hunk headers and bodies, rendered as a collapsible transcript entry.
- Model discovery from OpenAI-compatible and native Anthropic endpoints, with merge-or-replace, pagination, and no-op detection.
- Provider field editing, including rename, API type switching with BaseURL adjustment, and full model JSON editing.
- Restore from backup.
- Summary and model-list views shown as entry, widget, and notification.
