import * as vscode from 'vscode';
import { LiveTokenCounts } from './transcriptWatcher';

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return `${n}`;
}

function fmtCost(usd: number): string {
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

// Markdown escapes for table cells ('<$0.01' would otherwise start an HTML tag).
function md(text: string): string {
  return text.replace(/[\\`*_<>|[\]]/g, c => '\\' + c);
}

// The hover's table has no padding setting; non-breaking spaces before each
// right-aligned cell widen the gap between columns.
const GAP = '&nbsp;'.repeat(3);

const BROWSE_COMMAND = 'claudeTokenTracker.showResponses';

// The hover: one table row per model with every kind of token, then the session total.
function tooltip(counts: LiveTokenCounts): vscode.MarkdownString {
  const out = ['**Claude Token Tracker** — current session (API-equivalent cost)', ''];
  out.push(
    '| Model' + ['Calls', 'Input', 'Cache write', 'Cache read', 'Output', 'Cost'].map(h => ` | ${GAP}${h}`).join('') + ' |',
    '|:--|--:|--:|--:|--:|--:|--:|',
  );
  const row = (name: string, calls: string, i: number, cw: number, cr: number, o: number, cost: number) =>
    `| ${name}` + [calls, fmtTokens(i), fmtTokens(cw), fmtTokens(cr), fmtTokens(o), md(fmtCost(cost))]
      .map(c => ` | ${GAP}${c}`).join('') + ' |';
  for (const m of counts.models) {
    const mark = m.source === 'claude-code' ? ' \\*' : '';
    out.push(row(md(m.model.replace(/^claude-/, '')) + mark, m.calls ? `${m.calls}` : '—',
      m.input, m.cacheCreate, m.cacheRead, m.output, m.cost));
  }
  if (counts.models.length !== 1) {
    out.push(row('**Total**', `${counts.turnCount}`, counts.inputTokens, counts.cacheCreateTokens,
      counts.cacheReadTokens, counts.outputTokens, counts.costUsd));
  }
  out.push('', `[$(list-tree) Browse responses](command:${BROWSE_COMMAND} "Cost, tokens and efficiency of each response")`);
  out.push('', 'Includes subagents and logged background calls. Click the status bar item to open the panel.');
  if (counts.models.some(m => m.source === 'claude-code')) {
    out.push('', "\\* Claude Code's own running totals, which also cover calls not written to any log (e.g. session titles).");
  }
  const text = new vscode.MarkdownString(out.join('\n'), true);
  text.isTrusted = { enabledCommands: [BROWSE_COMMAND] };
  return text;
}

export class TokenStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.command = 'claudeTokenTracker.openPanel';
    this.item.tooltip = 'Claude Token Usage — click to open panel';
    this.item.text = '$(chip) Claude: loading…';
    this.item.show();
  }

  update(counts: LiveTokenCounts | null, format: string): void {
    if (!counts || (counts.inputTokens === 0 && counts.outputTokens === 0 && counts.cacheReadTokens === 0)) {
      this.item.text = '$(chip) Claude: no session';
      this.item.tooltip = 'Claude Token Tracker — no active session detected. Open a project and start Claude Code.';
      return;
    }

    const totalIn = counts.inputTokens + counts.cacheReadTokens;
    const tokStr = fmtTokens(totalIn);
    const costStr = fmtCost(counts.costUsd);

    switch (format) {
      case 'tokens': this.item.text = `$(chip) ${tokStr}`; break;
      case 'cost':   this.item.text = `$(chip) ${costStr}`; break;
      default:       this.item.text = `$(chip) ${tokStr} · ${costStr}`; break;
    }

    this.item.tooltip = tooltip(counts);
  }

  dispose(): void {
    this.item.dispose();
  }
}
