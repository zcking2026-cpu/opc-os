import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const THIS_DIR = dirname(THIS_FILE);
const REPO_ROOT = resolve(THIS_DIR, '..');

const SAFE_INTEGRATION_PATTERN_RE = /^tests\/integration\/[A-Za-z0-9_.*\/-]+\.test\.ts$/;
const MATRIX_FILES_EXPR_RE = /^\$\{\{\s*matrix\.files\s*\}\}$/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const VITEST_FLAGS_WITH_VALUE = new Set([
  '-c',
  '--config',
  '-r',
  '--root',
  '--dir',
  '--project',
  '--reporter',
  '--outputFile',
  '--pool',
  '--maxWorkers',
  '--minWorkers',
  '--maxConcurrency',
  '--testTimeout',
  '--hookTimeout',
  '--teardownTimeout',
  '--mode',
  '--environment',
  '--shard',
  '--bail',
  '-t',
  '--testNamePattern',
]);

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '#' && (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t')) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    let out = '';
    for (let i = 1; i < trimmed.length - 1; i += 1) {
      const ch = trimmed[i];
      if (ch === '\\' && i + 1 < trimmed.length - 1) {
        const next = trimmed[i + 1];
        i += 1;
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === '"') out += '"';
        else if (next === '\\') out += '\\';
        else out += `\\${next}`;
      } else {
        out += ch;
      }
    }
    return out;
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === '[]') return [];
  if (trimmed === '{}') return {};
  return trimmed;
}

function parseBlockScalarHeader(raw) {
  const match = raw.trim().match(/^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?(?:\s+#.*)?$/);
  if (!match) {
    return null;
  }
  return {
    style: match[1],
    chomp: match[2] || match[5] || '',
    explicitIndent: Number(match[3] || match[4] || 0),
  };
}

function splitKeyValue(trimmed) {
  let i = 0;
  if (trimmed[0] === "'" || trimmed[0] === '"') {
    const quote = trimmed[0];
    i = 1;
    while (i < trimmed.length) {
      if (quote === '"' && trimmed[i] === '\\') {
        i += 2;
        continue;
      }
      if (quote === "'" && trimmed[i] === "'" && trimmed[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (trimmed[i] === quote) {
        i += 1;
        break;
      }
      i += 1;
    }
    while (i < trimmed.length && trimmed[i] === ' ') {
      i += 1;
    }
    if (trimmed[i] !== ':') {
      return null;
    }
    const next = trimmed[i + 1];
    if (next !== undefined && next !== ' ' && next !== '\t') {
      return null;
    }
    const key = String(parseScalar(trimmed.slice(0, i)));
    const rawValue = trimmed.slice(i + 1).trim();
    return { key, rawValue };
  }

  for (let idx = 0; idx < trimmed.length; idx += 1) {
    const ch = trimmed[idx];
    if (ch === ':') {
      const next = trimmed[idx + 1];
      if (next === undefined || next === ' ' || next === '\t') {
        const key = trimmed.slice(0, idx).trim();
        if (key.length === 0) {
          return null;
        }
        const rawValue = trimmed.slice(idx + 1).trim();
        return { key, rawValue };
      }
    }
  }
  return null;
}

function parseYamlDocument(yamlText) {
  const rawLines = yamlText.replace(/^\uFEFF/, '').split(/\r?\n/);
  const state = { index: 0 };

  function lineIndent(line) {
    let count = 0;
    while (count < line.length && line[count] === ' ') {
      count += 1;
    }
    return count;
  }

  function isBlankOrComment(line) {
    const trimmed = line.trim();
    return trimmed.length === 0 || trimmed.startsWith('#');
  }

  function skipIgnored() {
    while (state.index < rawLines.length && isBlankOrComment(rawLines[state.index])) {
      state.index += 1;
    }
  }

  function peekNextNonIgnored() {
    let idx = state.index;
    while (idx < rawLines.length && isBlankOrComment(rawLines[idx])) {
      idx += 1;
    }
    if (idx >= rawLines.length) {
      return null;
    }
    const line = rawLines[idx];
    return {
      index: idx,
      line,
      indent: lineIndent(line),
      trimmed: line.trim(),
    };
  }

  function parseBlockScalar(parentIndent, header) {
    let blockIndent = header.explicitIndent > 0 ? parentIndent + header.explicitIndent : -1;
    const collected = [];

    if (blockIndent < 0) {
      let scan = state.index;
      while (scan < rawLines.length) {
        const l = rawLines[scan];
        if (l.trim().length === 0) {
          scan += 1;
          continue;
        }
        const ind = lineIndent(l);
        if (ind <= parentIndent) {
          break;
        }
        blockIndent = ind;
        break;
      }
    }

    if (blockIndent < 0) {
      while (state.index < rawLines.length && rawLines[state.index].trim().length === 0) {
        state.index += 1;
      }
      return '';
    }

    while (state.index < rawLines.length) {
      const l = rawLines[state.index];
      if (l.trim().length === 0) {
        collected.push(l.length > blockIndent ? l.slice(blockIndent) : '');
        state.index += 1;
        continue;
      }
      const ind = lineIndent(l);
      if (ind < blockIndent) {
        break;
      }
      collected.push(l.slice(blockIndent));
      state.index += 1;
    }

    let trailingEmpty = 0;
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop();
      trailingEmpty += 1;
    }

    let body = '';
    if (header.style === '|') {
      body = collected.join('\n');
    } else {
      for (let i = 0; i < collected.length; i += 1) {
        const current = collected[i];
        if (current === '') {
          body += '\n';
          continue;
        }
        body += current;
        if (i + 1 < collected.length) {
          const next = collected[i + 1];
          const currentMoreIndented = current.startsWith(' ') || current.startsWith('\t');
          const nextMoreIndented = next.startsWith(' ') || next.startsWith('\t');
          if (next === '') {
            if (currentMoreIndented) {
              body += '\n';
            }
          } else if (currentMoreIndented || nextMoreIndented) {
            body += '\n';
          } else {
            body += ' ';
          }
        }
      }
    }

    if (header.chomp === '-') {
      return body;
    }
    if (header.chomp === '+') {
      const suffix = collected.length > 0 ? '\n' + '\n'.repeat(trailingEmpty) : '\n'.repeat(trailingEmpty);
      return body + suffix;
    }
    return body.length > 0 ? `${body}\n` : '';
  }

  function parseValue(rawValue, parentIndent) {
    const blockHeader = parseBlockScalarHeader(rawValue);
    if (blockHeader) {
      return parseBlockScalar(parentIndent, blockHeader);
    }
    const cleaned = stripInlineComment(rawValue);
    if (cleaned.length === 0) {
      const next = peekNextNonIgnored();
      if (!next) {
        return null;
      }
      if (next.indent > parentIndent) {
        return parseNode(next.indent);
      }
      if (next.indent === parentIndent && (next.trimmed === '-' || next.trimmed.startsWith('- '))) {
        return parseSequence(parentIndent);
      }
      return null;
    }
    return parseScalar(cleaned);
  }

  function parseMapping(expectedIndent, initialEntry = null) {
    const map = {};
    if (initialEntry) {
      map[initialEntry.key] = initialEntry.value;
    }
    while (true) {
      skipIgnored();
      if (state.index >= rawLines.length) {
        break;
      }
      const line = rawLines[state.index];
      const ind = lineIndent(line);
      if (ind < expectedIndent) {
        break;
      }
      if (ind > expectedIndent) {
        throw new Error(`Unexpected indentation at line ${state.index + 1}: ${line}`);
      }
      const trimmed = line.trim();
      if (trimmed === '-' || trimmed.startsWith('- ')) {
        break;
      }
      const kv = splitKeyValue(trimmed);
      if (!kv) {
        throw new Error(`Expected YAML mapping entry at line ${state.index + 1}: ${line}`);
      }
      state.index += 1;
      map[kv.key] = parseValue(kv.rawValue, expectedIndent);
    }
    return map;
  }

  function parseSequence(expectedIndent) {
    const list = [];
    while (true) {
      skipIgnored();
      if (state.index >= rawLines.length) {
        break;
      }
      const line = rawLines[state.index];
      const ind = lineIndent(line);
      if (ind < expectedIndent) {
        break;
      }
      if (ind > expectedIndent) {
        throw new Error(`Unexpected sequence indentation at line ${state.index + 1}: ${line}`);
      }
      const trimmed = line.trim();
      if (trimmed !== '-' && !trimmed.startsWith('- ')) {
        break;
      }
      state.index += 1;
      if (trimmed === '-') {
        const next = peekNextNonIgnored();
        if (next && next.indent > expectedIndent) {
          list.push(parseNode(next.indent));
        } else {
          list.push(null);
        }
        continue;
      }

      const afterDashRaw = line.slice(ind + 2);
      const extraSpaces = afterDashRaw.length - afterDashRaw.trimStart().length;
      const entryIndent = ind + 2 + extraSpaces;
      const entryText = afterDashRaw.trim();

      const blockHeader = parseBlockScalarHeader(entryText);
      if (blockHeader) {
        list.push(parseBlockScalar(ind, blockHeader));
        continue;
      }

      const kv = splitKeyValue(entryText);
      if (kv) {
        const firstValue = parseValue(kv.rawValue, entryIndent);
        list.push(parseMapping(entryIndent, { key: kv.key, value: firstValue }));
      } else {
        list.push(parseScalar(stripInlineComment(entryText)));
      }
    }
    return list;
  }

  function parseNode(expectedIndent) {
    skipIgnored();
    if (state.index >= rawLines.length) {
      return null;
    }
    const line = rawLines[state.index];
    const trimmed = line.trim();
    if (trimmed === '-' || trimmed.startsWith('- ')) {
      return parseSequence(expectedIndent);
    }
    return parseMapping(expectedIndent);
  }

  const first = peekNextNonIgnored();
  if (!first) {
    return {};
  }
  return parseNode(first.indent);
}

/**
 * Splits a POSIX/bash shell snippet into individual simple commands (arrays of argument tokens),
 * stripping shell comments, honoring single/double quotes and line continuations, and preserving
 * GitHub Actions `${{ ... }}` expressions as single tokens.
 */
function extractShellCommands(scriptText) {
  const commands = [];
  let currentCommand = [];
  let currentToken = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const flushToken = () => {
    if (hasToken) {
      currentCommand.push(currentToken);
      currentToken = '';
      hasToken = false;
    }
  };

  const flushCommand = () => {
    flushToken();
    if (currentCommand.length > 0) {
      commands.push(currentCommand);
      currentCommand = [];
    }
  };

  for (let i = 0; i < scriptText.length; i += 1) {
    const ch = scriptText[i];

    // Preserve GitHub Actions expressions `${{ ... }}` as atomic tokens even when containing spaces
    if (!inSingle && ch === '$' && scriptText[i + 1] === '{' && scriptText[i + 2] === '{') {
      const closeIdx = scriptText.indexOf('}}', i + 3);
      if (closeIdx !== -1) {
        currentToken += scriptText.slice(i, closeIdx + 2);
        hasToken = true;
        i = closeIdx + 1;
        continue;
      }
    }

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        currentToken += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '\\') {
        const next = scriptText[i + 1];
        if (next === '\n') {
          i += 1;
          continue;
        }
        if (next === '\r' && scriptText[i + 2] === '\n') {
          i += 2;
          continue;
        }
        if (next !== undefined) {
          currentToken += next;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        currentToken += ch;
      }
      continue;
    }

    // Backslash escape or line continuation outside quotes
    if (ch === '\\') {
      const next = scriptText[i + 1];
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (next === '\r' && scriptText[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (next !== undefined) {
        currentToken += next;
        hasToken = true;
        i += 1;
        continue;
      }
    }

    // Shell comment outside quotes at token start
    if (ch === '#' && !hasToken) {
      while (i < scriptText.length && scriptText[i] !== '\n') {
        i += 1;
      }
      flushCommand();
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }

    if (ch === '\n' || ch === '\r' || ch === ';') {
      flushCommand();
      continue;
    }

    if (ch === '&' || ch === '|') {
      if (scriptText[i + 1] === ch) {
        i += 1;
      }
      flushCommand();
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      flushToken();
      continue;
    }

    currentToken += ch;
    hasToken = true;
  }

  flushCommand();
  return commands;
}

function splitLogicalShellLines(scriptText) {
  const lines = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < scriptText.length; i += 1) {
    const ch = scriptText[i];
    if (inSingle) {
      current += ch;
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        const next = scriptText[i + 1];
        if (next === '\n') {
          i += 1;
          continue;
        }
        if (next === '\r' && scriptText[i + 2] === '\n') {
          i += 2;
          continue;
        }
        if (next !== undefined) {
          current += ch + next;
          i += 1;
          continue;
        }
      }
      current += ch;
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === '\\') {
      const next = scriptText[i + 1];
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (next === '\r' && scriptText[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (next !== undefined) {
        current += ch + next;
        i += 1;
        continue;
      }
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === '\r') {
      continue;
    }
    if (ch === '\n') {
      lines.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    lines.push(current);
  }
  return lines;
}

const SHELL_UNSAFE_START_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'select',
  'function',
  'time',
  '!',
  '{',
  '}',
  '(',
  ')',
]);

function stripUnquotedCommentAndDetectControlFlow(line) {
  let inSingle = false;
  let inDouble = false;
  let hasControlOperator = false;
  let parenDelta = 0;
  let braceDelta = 0;
  let stripped = '';

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];

    // Preserve GitHub Actions expressions `${{ ... }}`
    if (!inSingle && ch === '$' && line[i + 1] === '{' && line[i + 2] === '{') {
      const closeIdx = line.indexOf('}}', i + 3);
      if (closeIdx !== -1) {
        stripped += line.slice(i, closeIdx + 2);
        i = closeIdx + 1;
        continue;
      }
    }

    if (inSingle) {
      stripped += ch;
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && line[i + 1] !== undefined) {
        stripped += ch + line[i + 1];
        i += 1;
        continue;
      }
      if (ch === '`' || (ch === '$' && line[i + 1] === '(')) {
        hasControlOperator = true;
      }
      stripped += ch;
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === '\\' && line[i + 1] !== undefined) {
      stripped += ch + line[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      stripped += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      stripped += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      break;
    }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '`') {
      hasControlOperator = true;
    } else if (ch === '(') {
      hasControlOperator = true;
      parenDelta += 1;
    } else if (ch === ')') {
      hasControlOperator = true;
      parenDelta -= 1;
    } else if (ch === '{') {
      hasControlOperator = true;
      braceDelta += 1;
    } else if (ch === '}') {
      hasControlOperator = true;
      braceDelta -= 1;
    }
    stripped += ch;
  }

  return {
    stripped: stripped.trim(),
    hasControlOperator,
    unbalancedQuotes: inSingle || inDouble,
    parenDelta,
    braceDelta,
  };
}

/**
 * Extracts ONLY standalone top-level unconditional simple shell commands from a script.
 * Rejects any runner invocation inside conditional/loop/function blocks (`if`/`for`/`while`/`until`/`case`/`{...}`),
 * short-circuit/pipeline/chained control flow (`||`, `&&`, `|`, `&`, `;`, subshells), or after a top-level `exit`/`return`.
 */
function extractUnconditionalShellCommands(scriptText) {
  const lines = splitLogicalShellLines(scriptText);
  const commands = [];
  let blockDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let terminated = false;
  let continuedFromControlOp = false;

  for (const rawLine of lines) {
    const info = stripUnquotedCommentAndDetectControlFlow(rawLine);
    const trimmed = info.stripped;
    if (trimmed.length === 0) {
      continue;
    }

    const endsWithControlOp = /(?:&&|\|\||\|)\s*$/.test(trimmed);

    // Track compound keywords at token boundaries outside quotes
    const firstWordMatch = trimmed.match(/^([A-Za-z_!{}()]+)\b/);
    const firstWord = firstWordMatch ? firstWordMatch[1] : '';

    // Count openers and closers across unquoted command-separator boundaries on this line
    const clauseStarts = trimmed
      .split(/\s*(?:;|&&|\|\|)\s*/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    let netBlockDelta = 0;
    let sawCompoundKeyword = false;
    for (const clause of clauseStarts) {
      const m = clause.match(/^([A-Za-z_!]+)\b/);
      const kw = m ? m[1] : '';
      if (kw === 'if' || kw === 'for' || kw === 'while' || kw === 'until' || kw === 'case' || kw === 'select') {
        netBlockDelta += 1;
        sawCompoundKeyword = true;
      } else if (kw === 'fi' || kw === 'done' || kw === 'esac') {
        netBlockDelta -= 1;
        sawCompoundKeyword = true;
      } else if (kw === 'then' || kw === 'elif' || kw === 'else' || kw === 'do' || kw === 'function') {
        sawCompoundKeyword = true;
      }
    }

    const wasAtTopLevel =
      !terminated &&
      !continuedFromControlOp &&
      blockDepth === 0 &&
      parenDepth === 0 &&
      braceDepth === 0;

    if (
      wasAtTopLevel &&
      !info.hasControlOperator &&
      !info.unbalancedQuotes &&
      !sawCompoundKeyword &&
      !SHELL_UNSAFE_START_KEYWORDS.has(firstWord)
    ) {
      const parsed = extractShellCommands(trimmed);
      if (parsed.length === 1) {
        const cmdTokens = parsed[0];
        const normalizedTokens = stripLeadingEnvAssignments(cmdTokens);
        if (normalizedTokens[0] === 'exit' || normalizedTokens[0] === 'return') {
          terminated = true;
        } else {
          commands.push(cmdTokens);
        }
      }
    }

    blockDepth = Math.max(0, blockDepth + netBlockDelta);
    parenDepth = Math.max(0, parenDepth + info.parenDelta);
    braceDepth = Math.max(0, braceDepth + info.braceDelta);
    continuedFromControlOp = endsWithControlOp;
  }

  return commands;
}

function stripLeadingEnvAssignments(tokens) {
  let start = 0;
  while (start < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[start])) {
    start += 1;
  }
  return tokens.slice(start);
}

function extractVitestRunArgs(rawTokens) {
  const tokens = stripLeadingEnvAssignments(rawTokens);
  if (tokens.length < 2) {
    return null;
  }
  if (tokens[0] === 'vitest' && tokens[1] === 'run') {
    return tokens.slice(2);
  }
  if (tokens[0] === 'pnpm' && tokens[1] === 'exec' && tokens[2] === 'vitest' && tokens[3] === 'run') {
    return tokens.slice(4);
  }
  if (tokens[0] === 'pnpm' && tokens[1] === 'vitest' && tokens[2] === 'run') {
    return tokens.slice(3);
  }
  if (tokens[0] === 'npx' && tokens[1] === 'vitest' && tokens[2] === 'run') {
    return tokens.slice(3);
  }
  return null;
}

function isPnpmTestSandboxCommand(rawTokens) {
  const tokens = stripLeadingEnvAssignments(rawTokens);
  if (tokens[0] !== 'pnpm') {
    return false;
  }
  if (tokens[1] === 'test:sandbox') {
    return true;
  }
  if (tokens[1] === 'run' && tokens[2] === 'test:sandbox') {
    return true;
  }
  return false;
}

function isStepUnconditionallyActive(step) {
  if (!step || typeof step !== 'object') {
    return false;
  }
  if (step.if === undefined || step.if === null || step.if === true) {
    return true;
  }
  if (step.if === false) {
    return false;
  }
  if (typeof step.if !== 'string') {
    return false;
  }
  const normalized = step.if
    .trim()
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '')
    .trim();
  return normalized === 'true' || normalized === 'success()' || normalized === 'always()';
}

function isSafeIntegrationPattern(token) {
  if (!SAFE_INTEGRATION_PATTERN_RE.test(token)) {
    return false;
  }
  if (token.includes('..') || token.includes('**') || token.includes('//')) {
    return false;
  }
  return true;
}

function compilePatternMatcher(pattern) {
  if (pattern.includes('*')) {
    const regex = new RegExp(`^${escapeRegExp(pattern).replace(/\\\*/g, '[^/]+')}$`);
    return (file) => regex.test(file);
  }
  return (file) => file === pattern;
}

function extractPositionalVitestArgs(args) {
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith('-')) {
      if (!token.includes('=') && VITEST_FLAGS_WITH_VALUE.has(token)) {
        i += 1;
      }
      continue;
    }
    positional.push(token);
  }
  return positional;
}

export function extractCiJobCheckNames(ciYamlText) {
  const workflow = parseYamlDocument(ciYamlText);
  const jobs = workflow && typeof workflow === 'object' ? workflow.jobs : null;
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) {
    return [];
  }
  const names = [];
  for (const [jobId, job] of Object.entries(jobs)) {
    if (!job || typeof job !== 'object' || Array.isArray(job)) {
      continue;
    }
    const template = typeof job.name === 'string' && job.name.trim().length > 0 ? job.name : jobId;
    const includeEntries = job.strategy?.matrix?.include;
    if (Array.isArray(includeEntries) && includeEntries.length > 0) {
      for (const entry of includeEntries) {
        if (!entry || typeof entry !== 'object') {
          continue;
        }
        const resolved = template.replace(/\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g, (_match, key) =>
          entry[key] !== undefined && entry[key] !== null ? String(entry[key]) : '',
        );
        names.push(resolved);
      }
    } else {
      names.push(template);
    }
  }
  return names;
}

export function collectOnDiskIntegrationFiles(integrationDir = resolve(REPO_ROOT, 'tests/integration')) {
  return readdirSync(integrationDir, { recursive: true })
    .map((entry) => String(entry).replaceAll('\\', '/'))
    .filter((entry) => entry.endsWith('.test.ts'))
    .sort()
    .map((entry) => `tests/integration/${entry}`);
}

/**
 * Verifies that every integration test file is scheduled by an actual CI test runner:
 *  1. `pg-integration` job's `strategy.matrix.include[].files` AND an unconditional `vitest run`
 *     step consuming `${{ matrix.files }}`.
 *  2. `docker-sandbox` job invoking `pnpm test:sandbox`, with scheduled integration test files
 *     extracted strictly from `package.json` `scripts["test:sandbox"]` `vitest run` arguments.
 *
 * Arbitrary workflow text mentions, step names, comments, env vars, and bash existence-check
 * arrays are NEVER counted as scheduled coverage.
 */
export function verifyCiIntegrationCoverage({ ciYamlText, packageJsonText, integrationFiles }) {
  const errors = [];
  const normalizedFiles = [...new Set(integrationFiles.map((f) => String(f).replaceAll('\\', '/')))].sort();

  if (normalizedFiles.length === 0) {
    errors.push('No integration test files were provided for coverage verification.');
  }

  let workflow;
  try {
    workflow = parseYamlDocument(ciYamlText);
  } catch (err) {
    errors.push(`Failed to parse CI workflow YAML: ${err instanceof Error ? err.message : String(err)}`);
    workflow = null;
  }

  const jobs = workflow && typeof workflow === 'object' && !Array.isArray(workflow) ? workflow.jobs : null;
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) {
    errors.push('CI workflow YAML is missing a top-level "jobs" mapping.');
  }

  // 1. Parse `pg-integration` job: `strategy.matrix.include[].files` + active `vitest run ${{ matrix.files }}`
  const pgIntegrationEntries = [];
  const scheduledPatterns = [];

  const pgJob = jobs && typeof jobs === 'object' ? jobs['pg-integration'] : null;
  if (!pgJob || typeof pgJob !== 'object' || Array.isArray(pgJob)) {
    errors.push('CI workflow is missing the "pg-integration" job.');
  } else if (!isStepUnconditionallyActive(pgJob)) {
    errors.push('CI job "pg-integration" must not be disabled or conditionally gated by "if".');
  } else {
    const excludeEntries = pgJob.strategy?.matrix?.exclude;
    if (Array.isArray(excludeEntries) && excludeEntries.length > 0) {
      errors.push('CI job "pg-integration" must not use "strategy.matrix.exclude" to drop shards.');
    }
    const includeEntries = pgJob.strategy?.matrix?.include;
    if (!Array.isArray(includeEntries) || includeEntries.length === 0) {
      errors.push('CI job "pg-integration" must define a non-empty "strategy.matrix.include" list.');
    } else {
      for (let i = 0; i < includeEntries.length; i += 1) {
        const entry = includeEntries[i];
        const shard = typeof entry?.shard === 'string' ? entry.shard.trim() : '';
        const rawFiles = typeof entry?.files === 'string' ? entry.files.trim() : '';
        if (!shard) {
          errors.push(`"pg-integration" matrix.include[${i}] is missing a non-empty "shard" name.`);
          continue;
        }
        if (!rawFiles) {
          errors.push(`"pg-integration" matrix.include[${i}] (${shard}) is missing a non-empty "files" string.`);
          continue;
        }
        if (/[\r\n]/.test(rawFiles)) {
          errors.push(
            `"pg-integration" matrix.include[${i}] (${shard}) "files" contains embedded newlines; use a single-line or folded (>-) scalar.`,
          );
          continue;
        }
        const tokens = rawFiles.split(/\s+/).filter((t) => t.length > 0);
        const validTokens = [];
        for (const token of tokens) {
          if (!isSafeIntegrationPattern(token)) {
            errors.push(
              `"pg-integration" matrix.include[${i}] (${shard}) contains invalid integration test pattern: ${token}`,
            );
          } else {
            validTokens.push(token);
          }
        }
        pgIntegrationEntries.push({ shard, files: validTokens });
      }
    }

    const pgSteps = Array.isArray(pgJob.steps) ? pgJob.steps : [];
    let pgInvokesVitestWithMatrixFiles = false;
    for (const step of pgSteps) {
      if (!isStepUnconditionallyActive(step) || typeof step.run !== 'string') {
        continue;
      }
      const commands = extractUnconditionalShellCommands(step.run);
      for (const tokens of commands) {
        const vitestArgs = extractVitestRunArgs(tokens);
        if (!vitestArgs) {
          continue;
        }
        if (vitestArgs.some((arg) => MATRIX_FILES_EXPR_RE.test(arg))) {
          pgInvokesVitestWithMatrixFiles = true;
          break;
        }
      }
      if (pgInvokesVitestWithMatrixFiles) {
        break;
      }
    }

    if (!pgInvokesVitestWithMatrixFiles) {
      errors.push(
        'CI job "pg-integration" must include an active unconditional step invoking "vitest run" with "${{ matrix.files }}".',
      );
    } else {
      for (const entry of pgIntegrationEntries) {
        scheduledPatterns.push(...entry.files);
      }
    }
  }

  // 2. Parse `docker-sandbox` job + `package.json` `scripts["test:sandbox"]`
  const dockerSandboxIntegrationFiles = [];
  const dockerSandboxJob = jobs && typeof jobs === 'object' ? jobs['docker-sandbox'] : null;
  if (!dockerSandboxJob || typeof dockerSandboxJob !== 'object' || Array.isArray(dockerSandboxJob)) {
    errors.push('CI workflow is missing the "docker-sandbox" job.');
  } else if (!isStepUnconditionallyActive(dockerSandboxJob)) {
    errors.push('CI job "docker-sandbox" must not be disabled or conditionally gated by "if".');
  } else {
    const sandboxSteps = Array.isArray(dockerSandboxJob.steps) ? dockerSandboxJob.steps : [];
    let invokesPnpmTestSandbox = false;
    for (const step of sandboxSteps) {
      if (!isStepUnconditionallyActive(step) || typeof step.run !== 'string') {
        continue;
      }
      const commands = extractUnconditionalShellCommands(step.run);
      if (commands.some((tokens) => isPnpmTestSandboxCommand(tokens))) {
        invokesPnpmTestSandbox = true;
        break;
      }
    }

    if (!invokesPnpmTestSandbox) {
      errors.push('CI job "docker-sandbox" must include an active step invoking "pnpm test:sandbox".');
    } else {
      let pkg = null;
      try {
        pkg = JSON.parse(packageJsonText);
      } catch (err) {
        errors.push(`Failed to parse package.json: ${err instanceof Error ? err.message : String(err)}`);
      }

      const sandboxScript = pkg?.scripts?.['test:sandbox'];
      if (typeof sandboxScript !== 'string' || sandboxScript.trim().length === 0) {
        errors.push('package.json is missing a non-empty scripts["test:sandbox"] command.');
      } else {
        const scriptCommands = extractUnconditionalShellCommands(sandboxScript);
        let foundVitestRun = false;
        for (const tokens of scriptCommands) {
          const vitestArgs = extractVitestRunArgs(tokens);
          if (!vitestArgs) {
            continue;
          }
          foundVitestRun = true;
          const positional = extractPositionalVitestArgs(vitestArgs);
          for (const arg of positional) {
            const normalizedArg = arg.replaceAll('\\', '/');
            if (normalizedArg.startsWith('tests/integration/')) {
              if (!isSafeIntegrationPattern(normalizedArg)) {
                errors.push(
                  `package.json scripts["test:sandbox"] contains invalid integration test pattern: ${normalizedArg}`,
                );
              } else {
                dockerSandboxIntegrationFiles.push(normalizedArg);
                scheduledPatterns.push(normalizedArg);
              }
            }
          }
        }
        if (!foundVitestRun) {
          errors.push('package.json scripts["test:sandbox"] must invoke "vitest run".');
        }
      }
    }
  }

  // 3. Match scheduled patterns against on-disk integration test files
  const coveredSet = new Set();
  const unmatchedPatterns = [];
  for (const pattern of scheduledPatterns) {
    const matches = compilePatternMatcher(pattern);
    let matchedCount = 0;
    for (const file of normalizedFiles) {
      if (matches(file)) {
        coveredSet.add(file);
        matchedCount += 1;
      }
    }
    if (matchedCount === 0) {
      unmatchedPatterns.push(pattern);
    }
  }

  if (unmatchedPatterns.length > 0) {
    errors.push(
      `Scheduled CI integration test patterns matched zero files on disk: ${unmatchedPatterns.join(', ')}`,
    );
  }

  const coveredFiles = normalizedFiles.filter((f) => coveredSet.has(f));
  const uncoveredFiles = normalizedFiles.filter((f) => !coveredSet.has(f));

  return {
    ok: errors.length === 0 && uncoveredFiles.length === 0 && normalizedFiles.length > 0,
    totalIntegrationFiles: normalizedFiles.length,
    coveredFiles,
    uncoveredFiles,
    unmatchedPatterns,
    pgIntegrationEntries,
    dockerSandboxIntegrationFiles,
    jobCheckNames: workflow ? extractCiJobCheckNames(ciYamlText) : [],
    errors,
  };
}

function parseCliArgs(argv) {
  let ciPath = resolve(REPO_ROOT, '.github/workflows/ci.yml');
  let packageJsonPath = resolve(REPO_ROOT, 'package.json');
  let integrationDir = resolve(REPO_ROOT, 'tests/integration');

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ci' && argv[i + 1]) {
      ciPath = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--package-json' && argv[i + 1]) {
      packageJsonPath = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--integration-dir' && argv[i + 1]) {
      integrationDir = resolve(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete CLI argument: ${arg}`);
    }
  }

  return { ciPath, packageJsonPath, integrationDir };
}

function normalizePathForCompare(filePath) {
  const abs = resolve(filePath);
  let canonical = abs;
  try {
    canonical = realpathSync(abs);
  } catch {
    canonical = abs;
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function isDirectMainExecution() {
  if (!process.argv[1]) {
    return false;
  }
  return normalizePathForCompare(process.argv[1]) === normalizePathForCompare(THIS_FILE);
}

if (isDirectMainExecution()) {
  try {
    const { ciPath, packageJsonPath, integrationDir } = parseCliArgs(process.argv.slice(2));
    const ciYamlText = readFileSync(ciPath, 'utf8');
    const packageJsonText = readFileSync(packageJsonPath, 'utf8');
    const integrationFiles = collectOnDiskIntegrationFiles(integrationDir);

    const result = verifyCiIntegrationCoverage({
      ciYamlText,
      packageJsonText,
      integrationFiles,
    });

    if (!result.ok) {
      if (result.errors.length > 0) {
        console.error(
          `ERROR: CI integration coverage verification failed:\n${result.errors.map((e) => `  - ${e}`).join('\n')}`,
        );
      }
      if (result.uncoveredFiles.length > 0) {
        console.error(
          `ERROR: Uncovered integration test files not scheduled by any CI runner:\n${result.uncoveredFiles.map((f) => `  - ${f}`).join('\n')}`,
        );
      }
      process.exit(1);
    }

    console.log(
      `Verified ${result.coveredFiles.length}/${result.totalIntegrationFiles} integration test files are scheduled by CI runners (pg-integration matrix + docker-sandbox test:sandbox).`,
    );
  } catch (err) {
    console.error(
      `ERROR: Failed to verify CI integration test coverage: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
