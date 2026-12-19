// Recognizes file reads and searches in Bash commands. Claude Code often reads
// with sed/cat/head and searches with grep/rg instead of its Read and Grep
// tools. Deliberately simple: anything it can't understand (variables, globs,
// substitutions) is ignored rather than guessed.

import { isAbsolute, join } from 'node:path';

/** @typedef {{ words: string[], piped: boolean }} Segment */

/** Remove heredoc bodies: they are data, not commands. */
export function stripHeredocs(command) {
  return command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?(?:\n[ \t]*\2(?=\s|$)|$)/g, ' $3\n');
}

/**
 * Split a command line into simple commands, respecting quotes.
 * @param {string} command @returns {Segment[]}
 */
function segments(command) {
  /** @type {Segment[]} */
  const out = [];
  let words = [], word = '', inWord = false, quote = '', piped = false;
  const endWord = () => { if (inWord) words.push(word); word = ''; inWord = false; };
  const endSegment = (nextPiped) => {
    endWord();
    if (words.length) out.push({ words, piped });
    words = []; piped = nextPiped;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; inWord = true; }
    else if (c === '\\' && i + 1 < command.length) { if (command[++i] !== '\n') { word += command[i]; inWord = true; } }
    else if (c === '|' && command[i + 1] !== '|') endSegment(true);
    else if (c === '|' || (c === '&' && command[i + 1] === '&')) { endSegment(false); i++; }
    else if (c === '&' && (command[i - 1] === '>' || command[i + 1] === '>')) { word += c; inWord = true; }
    else if (c === ';' || c === '\n' || c === '&') endSegment(false);
    else if (c === ' ' || c === '\t') endWord();
    else { word += c; inWord = true; }
  }
  endSegment(false);
  return out;
}

/** Arguments up to the first redirection; null if output goes to a file (a write, not a read). */
function argsOf(words) {
  const args = [];
  for (const w of words.slice(1)) {
    if (/^(2>|2>>|2>&1)/.test(w)) continue;
    if (/^(1|&)?>/.test(w)) return null;
    if (w.startsWith('<')) break;
    if (w !== '/dev/null') args.push(w);
  }
  return args;
}

const usablePath = (p) => p !== '' && p !== '-' && !/[$*?`{}()]/.test(p);

/** Operands of `args`, skipping options and the values of `valued` options. */
function operands(args, valued) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('-') && args[i] !== '-') { if (valued.includes(args[i])) i++; }
    else out.push(args[i]);
  }
  return out;
}

/**
 * @param {string} command
 * @param {string | null} cwd  directory the command starts in
 * @returns {{ reads: { path: string, sliced: boolean }[], broadSearches: number }}
 *   broadSearches: recursive searches with no path or file filter, or of .md files
 */
export function shellReads(command, cwd) {
  const reads = [];
  let broadSearches = 0;
  let dir = cwd;
  for (const { words, piped } of segments(stripHeredocs(command))) {
    const args = argsOf(words);
    if (!args) continue;
    const add = (path, sliced) => {
      if (!usablePath(path) || (!isAbsolute(path) && !dir)) return;
      reads.push({ path: isAbsolute(path) ? join(path) : join(dir ?? '', path), sliced });
    };
    switch (words[0]) {
      case 'cd':
        if (args.length === 1 && usablePath(args[0]) && !args[0].startsWith('~')) {
          dir = isAbsolute(args[0]) ? args[0] : dir && join(dir, args[0]);
        } else dir = null;
        break;
      case 'cat':
        for (const p of operands(args, [])) add(p, false);
        break;
      case 'head':
      case 'tail':
        for (const p of operands(args, ['-n', '-c'])) add(p, true);
        break;
      case 'sed': {
        // sed -n '10,40p' file…
        if (args.some(a => /^(-i|--in-place)/.test(a))) break;
        const ops = operands(args, []);
        if (args.includes('-n') && /^\d+(,\s*(\d+|\$))?p(;\s*\d+(,\s*(\d+|\$))?p)*$/.test(ops[0] ?? '')) {
          for (const p of ops.slice(1)) add(p, true);
        }
        break;
      }
      case 'rg':
      case 'grep': {
        if (piped) break;
        const recursive = words[0] === 'rg' || args.some(a => /^-[a-zA-Z]*[rR]/.test(a) || a === '--recursive');
        if (!recursive) break;
        const isFilter = /^(-g|-t|--include|--glob|--type)(=|$)/;
        const filters = args.filter((a, i) => isFilter.test(a) || isFilter.test(args[i - 1] ?? ''));
        const hasPattern = args.some(a => a === '-e' || a === '-f');
        const ops = operands(args, ['-e', '-f', '-g', '-t', '-A', '-B', '-C', '-m', '--glob', '--type', '--include']);
        const paths = hasPattern ? ops : ops.slice(1);
        const everywhere = paths.every(p => p === '.' || p === './');
        if ((everywhere && filters.length === 0) || filters.some(f => f.includes('.md'))) broadSearches++;
        break;
      }
    }
  }
  return { reads, broadSearches };
}
