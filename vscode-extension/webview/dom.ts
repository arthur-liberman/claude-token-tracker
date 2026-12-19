// Formatting and DOM helpers shared by the panel's tabs.

import { costParts } from '../../shared/pricing.js';

export function fmtT(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return `${n}`;
}

export function fmtC(usd: number | undefined): string {
  // !(>=) also covers undefined/NaN, e.g. state saved by an older version
  if (!(usd !== undefined && usd >= 0.01)) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

export function shortPath(p: string): string {
  const home = p.match(/^\/[^/]+\/[^/]+/)?.[0] ?? '';
  return p.startsWith(home) ? '~' + p.slice(home.length) : p;
}

export function e(tag: string, attrs: Record<string, string> = {}, children: (Node | string)[] = []): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) el.append(c);
  return el;
}

export function shortModel(m: string): string {
  return m.replace(/^claude-/, '');
}

export function pct(part: number, whole: number): string {
  if (!(whole > 0)) return '';
  const p = part / whole * 100;
  return p >= 1 || p === 0 ? `${Math.round(p)}%` : '<1%';
}

// Every kind of token, with the share of the cost each accounts for, split by
// list rates and scaled to the recorded cost.
export function breakdownTable(
  model: string | null,
  row: { input: number; output: number; cache_create: number; cache_read: number; cost: number },
): HTMLElement {
  const parts = costParts(model, row.input, row.output, row.cache_create, row.cache_read);
  const listTotal = parts.input + parts.cacheWrite + parts.cacheRead + parts.output;
  const scale = listTotal > 0 ? row.cost / listTotal : 0;

  const lines: [string, number, number, string][] = [
    ['Input', row.input, parts.input, 'Uncached input tokens'],
    ['Cache write', row.cache_create, parts.cacheWrite, 'Tokens written to the prompt cache'],
    ['Cache read', row.cache_read, parts.cacheRead, 'Tokens read from the prompt cache'],
    ['Output', row.output, parts.output, 'Output tokens, including thinking'],
  ];
  const tbody = document.createElement('tbody');
  for (const [label, tokens, listCost, tip] of lines) {
    const cost = listCost * scale;
    tbody.append(e('tr', { title: `${tip}: ${tokens.toLocaleString()}` }, [
      e('td', {}, [label]),
      e('td', {}, [fmtT(tokens)]),
      e('td', { class: 'cost' }, [tokens ? fmtC(cost) : '—']),
      e('td', { class: 'share' }, [tokens ? pct(cost, row.cost) : '']),
    ]));
  }
  const total = row.input + row.cache_create + row.cache_read + row.output;
  tbody.append(e('tr', { class: 'total-row' }, [
    e('td', {}, ['Total']),
    e('td', { title: total.toLocaleString() }, [fmtT(total)]),
    e('td', { class: 'cost' }, [fmtC(row.cost)]),
    e('td', { class: 'share' }, ['']),
  ]));
  const table = e('table', { class: 'breakdown' });
  table.append(tbody);
  return table;
}
