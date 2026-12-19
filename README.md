# claude-token-tracker

Automatically tracks Claude Code input/output token usage across all sessions and projects. Zero dependencies. One-command install.

## Two ways to use it

| | VSCode Extension | CLI |
|---|---|---|
| **Install** | Build and install the `.vsix` (see extension README) | `./install.sh` |
| **Live updates** | Status bar follows the selected Claude Code tab as Claude responds | — |
| **History** | Sidebar panel (Today / Week / All-time) | `claude-tokens today/week/all` |
| **Cost view** | Built-in | `--cost` flag |
| **JSON output** | — | `--json` flag |
| **Data** | Shared SQLite DB at `~/.claude/token-tracker/usage.db` | Same |

Both tools share the same database — install one or both, your history stays in sync.

→ **[VSCode Extension README](vscode-extension/README.md)**

## How it works

Claude Code fires a `Stop` hook at the end of every turn. This tool registers a lightweight Node.js script as that hook. The script reads the session transcript (a JSONL file Claude Code maintains locally), extracts token counts from each API response, and stores them in a local SQLite database at `~/.claude/token-tracker/usage.db`.

No API keys. No network requests. No background server. Works completely offline.

## Requirements

- Node.js 22.5+
- Claude Code (any recent version)

## Install

```bash
git clone https://github.com/Asanovichoff/claude-token-tracker.git
cd claude-token-tracker
./install.sh
```

That's it. Token tracking is immediately active for all future Claude Code sessions.

## Usage

### Views

```bash
claude-tokens              # today's usage by project (default)
claude-tokens today        # same as above
claude-tokens week         # last 7 days
claude-tokens all          # all-time totals + top projects
claude-tokens project ~/path/to/project   # per-session breakdown for one project
```

### Flags

Flags work with any view and can be combined freely.

```bash
claude-tokens --cost                      # add estimated cost columns (USD)
claude-tokens --json                      # output raw JSON instead of a table
claude-tokens --by-model                  # group all-time usage by model

claude-tokens today --cost                # today's spend by project
claude-tokens week --cost --json          # last 7 days as JSON with cost fields
claude-tokens --by-model --cost           # per-model spend totals
```

### Session replay

After a session ends, you can see a per-call breakdown (with each call's model and cost, then the whole session by model) to debug why a session was expensive:

```bash
# List sessions for a project — the REPLAY column shows which ones support replay
claude-tokens project ~/path/to/project

# Get full session IDs as JSON (includes transcript_path so you can verify replay availability)
claude-tokens project ~/path/to/project --json

# Then replay any session
claude-tokens replay <session-id>
```

> **Note:** Replay requires a `transcript_path` recorded at session end. Sessions captured before installing this tool won't have it; all new sessions do. The `REPLAY` column in the project table shows `yes`/`no` at a glance.

---

### Example output

**Default view (`claude-tokens today`)**

```
Claude Code Token Usage  2026-05-16
────────────────────────────────────────────────────────────────────────
PROJECT                                  SESS      INPUT    OUTPUT  CACHE RD
────────────────────────────────────────────────────────────────────────
~/Desktop/my-api                            3     26.50M   219.0K    24.80M
~/Desktop/devTool                           1    122.00K    14.0K   118.0K
────────────────────────────────────────────────────────────────────────
TOTAL                                       4     26.62M   233.0K    24.92M
```

**With cost estimation (`claude-tokens today --cost`)**

```
Claude Code Token Usage  2026-05-16
───────────────────────────────────────────────────────────────────────────────────
PROJECT                                  SESS      INPUT    OUTPUT  CACHE RD       COST
───────────────────────────────────────────────────────────────────────────────────
~/Desktop/my-api                            3     26.50M   219.0K    24.80M     $87.08
~/Desktop/devTool                           1    122.00K    14.0K   118.0K      $2.25
───────────────────────────────────────────────────────────────────────────────────
TOTAL                                       4     26.62M   233.0K    24.92M     $89.33
```

**By model (`claude-tokens --by-model --cost`)**

```
By Model  (all time)
───────────────────────────────────────────────────────────────────────────────────
MODEL                            SESS      INPUT    OUTPUT  CACHE RD       COST
───────────────────────────────────────────────────────────────────────────────────
claude-opus-4-7                     5     14.20M    98.0K    12.10M    $215.40
claude-sonnet-4-6                  12      3.80M   312.0K     3.20M     $16.22
───────────────────────────────────────────────────────────────────────────────────
TOTAL                                                                   $231.62
```

**Project view (`claude-tokens project ~/Desktop/devTool`)**

```
Project: ~/Desktop/devTool
────────────────────────────────────────────────────────────────────────────────────
DATE         SESSION          INPUT    OUTPUT  CACHE RD  MODEL                REPLAY
────────────────────────────────────────────────────────────────────────────────────
2026-05-16   efc4c0a5…      122.0K    14.0K   118.0K   claude-sonnet-4-6    yes
2026-05-15   3ab7f12e…       88.5K     9.2K    84.1K   claude-sonnet-4-6    yes
────────────────────────────────────────────────────────────────────────────────────
TOTAL                        210.5K    23.2K
```

**Session replay (`claude-tokens replay <id>`)**

```
Session efc4c0a5…  ~/Desktop/devTool
────────────────────────────────────────────────────────────────────────
TURN      INPUT    OUTPUT  CACHE RD   CUMUL IN  CUMUL OUT
────────────────────────────────────────────────────────────────────────
   1      4.2K       312     3.8K        4.2K       312
   2      1.1K       890   118.0K        5.3K     1.2K
   3       890     2.1K   121.0K        6.2K     3.3K
   4       780     4.4K   123.0K        7.0K     7.7K
────────────────────────────────────────────────────────────────────────
  4 API calls
```

**Token columns:**
| Column | Description |
|---|---|
| `INPUT` | Base input tokens (typically small due to caching) |
| `OUTPUT` | Tokens generated by the model |
| `CACHE RD` | Tokens read from prompt cache (billed at a fraction of the input rate) |
| `COST` | Estimated USD spend (see [Cost estimation](#cost-estimation)) |

---

## Cost estimation

Each API response's cost is computed when it is recorded, from its own model and usage, and stored with the session. Costs are **API-equivalent**: on a Claude subscription you don't pay per token, but this is what the same usage would cost on the Claude API.

The calculation follows the [Claude pricing page](https://platform.claude.com/docs/en/about-claude/pricing):

- Per-model input, output and cache-read rates for Claude 3 through the Claude 5 family (Fable, Opus, Sonnet, Haiku). Rates live in [`shared/pricing.js`](shared/pricing.js).
- Cache writes at 1.25× input (5-minute cache) or 2× input (1-hour cache, which Claude Code uses), from each response's own breakdown.
- Claude Haiku 5.5's higher rates for requests whose prompt is over 100,000 tokens.
- Fast mode and US-only inference (`inference_geo: "us"`, 1.1×) when a response used them.

A newer model the table doesn't know yet is priced like the newest known model of its family.

Sessions recorded by older versions, before costs were stored, are filled in automatically the next time you run `claude-tokens` (or the extension starts): from the session's transcript when it still exists, otherwise estimated from its token totals.

## Sessions from before the hook was installed

The hook only records sessions that end a turn while it is registered. Transcripts already in `~/.claude/projects/` for sessions the database doesn't have — from before installation, or from Claude Code running where the hook wasn't registered — are imported automatically when you run `claude-tokens`, and by the extension when it starts and every five minutes. An imported session gets its project from the transcript, its date from its last message, and the same per-model counts the hook would have recorded. Transcripts with no API calls are remembered and skipped until they change.

Claude Code deletes transcripts older than `cleanupPeriodDays` (30 days by default), so sessions older than that can't be imported.

## Per-model usage

Every session is broken down by model, the way Claude Code's own `/cost` does. After each turn the hook recounts the whole session from every file Claude Code writes for it:

- the main transcript (`~/.claude/projects/<project>/<session>.jsonl`), so a session that switches models (`/model`) is split correctly;
- subagent transcripts and background-call logs (such as conversation compaction) in `~/.claude/projects/<project>/<session>/subagents/`.

Some calls, such as generating session titles, are written to no log. Claude Code keeps its own running per-model totals in the transcript (`cost-state` entries), which cover them. For each model the tracker uses whichever is larger: Claude Code's totals when they include unlogged calls, or its own exact count when those totals lag behind the latest turns. Rows that come from Claude Code's totals are marked `*`. `cost-state` is an internal Claude Code format; if it changes, the tracker falls back to its exact count.

`claude-tokens --by-model` totals each model across all sessions; `project` shows each session's models (e.g. `opus-5-5 +1`, and the full list in `--json`); `replay` ends with a whole-session table by model.

---

## Building dashboards / scripting

All views support `--json` output for piping into other tools:

```bash
# Today's usage as JSON
claude-tokens today --json

# Pipe to jq
claude-tokens --by-model --cost --json | jq '.[] | {model: .model, cost: .cost}'

# Save a daily snapshot
claude-tokens today --cost --json >> ~/token-log.jsonl
```

The JSON shape mirrors the table columns. When `--cost` is added, each row gains a `cost` field with the estimated USD total:

```json
{
  "model": "claude-opus-5-5",
  "input": 98,
  "output": 52142,
  "cache_create": 91898,
  "cache_read": 3758316,
  "cost": 2.530079,
  "sessions": 2
}
```

---

## Uninstall

```bash
./uninstall.sh
```

Your usage data remains at `~/.claude/token-tracker/usage.db`. Delete that file to remove all recorded data.

---

## Data stored

All data is local. The SQLite database stores per-session rows with:

| Field | Description |
|---|---|
| `session_id` | UUID from Claude Code |
| `project_path` | Working directory |
| `date` | ISO date (YYYY-MM-DD) |
| `model` | Model used (e.g. `claude-sonnet-4-6`) |
| `input_tokens` | Base input tokens |
| `output_tokens` | Output tokens |
| `cache_create_tokens` | Tokens written to prompt cache |
| `cache_read_tokens` | Tokens read from prompt cache |
| `cost_usd` | Estimated USD cost, summed per API response |
| `transcript_path` | Path to session JSONL (used by `replay`) |

The model and token columns of `sessions` hold totals over all models (`model` is the most expensive one). A second table, `session_models`, holds each session's usage per model, with the number of API calls and a `source`: `counted`, `claude-code` (Claude Code's own totals) or `estimate` (a session recorded by an older version whose transcript is gone).

---

## Project structure

```
claude-token-tracker/
├── install.sh            # one-command installer
├── uninstall.sh          # cleanup
├── bin/tokens.js         # claude-tokens CLI
├── shared/               # used by both the CLI and the VSCode extension
│   ├── stop-hook.js      # Stop hook: recompute the session → write DB
│   ├── session.js        # whole-session, per-model usage from all session files
│   ├── detail.js         # drill-down: prompts, turns, subagents, efficiency checks
│   ├── shell-reads.js    # recognizes file reads and searches in Bash commands
│   ├── db.js             # SQLite schema, rebuild of old sessions, queries
│   ├── pricing.js        # per-model rates + per-response cost
│   └── usage.js          # per-call usage (for replay)
├── src/
│   ├── hook.js           # CLI entry point for the Stop hook
│   ├── db.js             # re-exports shared/db.js
│   ├── stats.js          # formatted output + JSON serialization
│   └── install-hook.js   # safe settings.json merger
└── vscode-extension/     # VSCode / Cursor extension
```

## License

MIT
