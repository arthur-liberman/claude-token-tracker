# Claude Code Token Tracker

> Real-time Claude Code token usage — live in your status bar and sidebar panel.

Track every token you spend with Claude Code without leaving VSCode. The extension automatically discovers your active session, watches the transcript file as Claude responds, and updates your status bar in real time. At session end, all usage is persisted to a local SQLite database so you have a full history across all projects.

**No API keys. No network requests. Everything stays on your machine.**

---

## Install

The extension is not published to a marketplace yet. Build it and install the `.vsix` package:

```bash
git clone https://github.com/Asanovichoff/claude-token-tracker.git
cd claude-token-tracker/vscode-extension
npm ci
npx vsce package          # produces claude-code-token-tracker-1.0.0.vsix
```

Then install it into your editor:

```bash
code --install-extension claude-code-token-tracker-1.0.0.vsix     # VSCode
cursor --install-extension claude-code-token-tracker-1.0.0.vsix   # Cursor
```

Or use **Extensions → `…` → Install from VSIX…** in either editor, then reload the window.

No manual setup is required after that. The extension registers a Stop hook in `~/.claude/settings.json` when it first activates, so usage is recorded after every Claude Code turn, including sessions run in a terminal while the editor is closed.

The hook stays registered until you uninstall the extension; the editor then removes it. Updating the extension replaces the old version's hook. With the extension installed in several editors (say VS Code and Cursor), each registers its own hook; they record the same data, and uninstalling from one editor leaves the others' hooks in place. If `settings.json` isn't valid JSON, the extension leaves it untouched and shows a warning instead of registering the hook. Your recorded usage in `~/.claude/token-tracker/` is kept after uninstalling.

---

## What you get

### Status bar — live token count
The bottom-right corner of your editor window shows the token usage of the Claude Code session you are looking at, updating as Claude responds:

```
⬡ 1.4M · $0.87
```

With several Claude Code tabs open, the status bar follows whichever tab is selected. Hover over it for a per-model breakdown; click it to open the sidebar panel.

### Sidebar panel — full history
Click the icon in the activity bar to open the **Token Usage** sidebar with five tabs:

| Tab | Shows |
|-----|-------|
| **Session** | The session the status bar follows, per model (calls, tokens, cost), updating live |
| **Today** | Today's usage grouped by project |
| **Week** | Last 7 days grouped by date |
| **All Time** | Lifetime totals + top 10 projects |
| **By Model** | All-time usage per model: sessions, calls, input, cache writes, cache reads and output, with what each costs |

Each view shows input tokens, output tokens, cache reads, and estimated USD cost. Usage includes subagents and Claude Code's background calls; rows marked `*` come from Claude Code's own running totals, which also cover calls it doesn't log. See [Per-model usage](../README.md#per-model-usage). Sessions from before the extension was installed are imported from their transcripts when it starts and every five minutes after (see [Sessions from before the hook was installed](../README.md#sessions-from-before-the-hook-was-installed)).

### Session drill-down
The **Session** tab follows the same session as the status bar. To open it, click **Browse responses** in the status bar hover, or run *Claude Token Tracker: Browse Responses in Current Session*. From the top down it shows:

- **The session:** tokens and cost per model, and efficiency totals.
- **Responses:** one entry per prompt you sent, with its tokens, cost (subagents and background calls included) and grade. Sort by newest, oldest or most expensive.
- **Inside a response:** the per-model breakdown, efficiency checks, the subagents it started, and every turn (API call).
- **Inside a turn:** model, effort, the cost of each kind of token, and the tools it used.

**Recent sessions** lists your latest sessions in all projects for comparison; click one to open it. This needs the session's transcript, which Claude Code deletes after 30 days by default.

Prompts and subagents are graded on their number of turns: *Excellent* (10 or fewer, and no wasteful reads), *Good* (12 or fewer), *Moderate* (22 or fewer), *High churn* (more). These checks count as wasteful reads:

| Check | Counts |
|-------|--------|
| Sliced reads | Partial reads of source files under 800 lines (by their current length) |
| Repeated reads | Reads of a file already read for the same prompt |
| Rule / plan reads | Reads of rules, `CLAUDE.md`, `AGENTS.md`, `docs/plan.md` or `docs/closed/` |
| Git history | Commands using `git log`, `show` or `blame` |

Broad searches (the whole tree, or `.md` files) and build/test runs are shown but don't affect the grade. File reads and searches are also recognized in simple shell commands (`sed -n`, `cat`, `head`, `tail`, `grep`, `rg`); files in `/tmp` and logs are ignored. Treat the checks as hints: a repeated read after an edit can be perfectly reasonable.

### Live session bar
At the bottom of the sidebar a live bar pulses green during an active Claude Code session, showing running totals that update turn-by-turn — before the session even ends.

---

## Requirements

- VSCode 1.94 or later, or Cursor
- [Claude Code](https://claude.ai/code) installed and used at least once in the current workspace
- Node.js 22.5+ (only needed for the Stop hook subprocess — not for the extension itself)

---

## How it works

1. The extension finds the Claude Code session to show by scanning `~/.claude/projects/` for this workspace's transcripts:
   - If a Claude Code editor tab is selected, it picks the transcript whose session title matches that tab's title.
   - Otherwise (Claude Code in the sidebar, or a new session that has no title yet), it picks the transcript written most recently.
2. It watches that session's JSONL transcript file with `fs.watch` for instant updates as Claude writes new responses
3. Token counts are parsed from assistant messages using the same deduplication logic Claude Code uses internally
4. After every Claude Code turn, the Stop hook (a small bundled Node.js script) persists the session's totals to `~/.claude/token-tracker/usage.db`
5. The sidebar panel refreshes as soon as the hook writes to the database, with a 30-second refresh as a backup, or immediately when you click **Refresh**

The extension and the [CLI tool](https://github.com/Asanovichoff/claude-token-tracker) share the same database — if you use both, your history is always in sync.

---

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `claudeTokenTracker.statusBarFormat` | `both` | What to show in the status bar: `tokens`, `cost`, or `both` |
| `claudeTokenTracker.showCosts` | `true` | Show estimated USD costs in the sidebar panel |
| `claudeTokenTracker.pollIntervalMs` | `2000` | How often to poll the transcript file for new tokens (ms) |

---

## Cost estimation

Costs are computed per API response, from that response's model and usage, using the rates on the [Claude pricing page](https://platform.claude.com/docs/en/about-claude/pricing) for Claude 3 through the Claude 5 family. They account for 5-minute vs 1-hour cache writes, Claude Haiku 5.5's long-prompt rates, fast mode and US-only inference. They are **API-equivalent**: on a Claude subscription you don't pay per token.

Sessions recorded before costs were stored are filled in automatically when the extension starts. See the [main README](../README.md#cost-estimation) for details.

---

## Data & privacy

All data is stored locally at `~/.claude/token-tracker/usage.db` (SQLite). The extension makes no network requests. Nothing is ever sent to any server.

To delete all recorded data:
```bash
rm -rf ~/.claude/token-tracker
```

---

## CLI companion

This extension pairs with the `claude-token-tracker` CLI for terminal-based views and JSON output:

```bash
git clone https://github.com/Asanovichoff/claude-token-tracker.git
cd claude-token-tracker
./install.sh

claude-tokens today --cost
claude-tokens week --json
claude-tokens --by-model --cost
```

---

## License

MIT — [Akan Abdireshov](https://github.com/Asanovichoff)
