import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

export interface MarkdownViewProps {
  readonly content: string;
  readonly className?: string;
}

type ColumnAlign = 'left' | 'center' | 'right' | undefined;

interface ListItemNode {
  readonly lines: string[];
  readonly sublists: ListBlockNode[];
}

interface ListBlockNode {
  readonly kind: 'list';
  readonly ordered: boolean;
  readonly start: number;
  readonly items: ListItemNode[];
}

type MarkdownBlock =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4; readonly text: string }
  | { readonly kind: 'paragraph'; readonly lines: readonly string[] }
  | { readonly kind: 'code'; readonly language: string; readonly code: string }
  | { readonly kind: 'hr' }
  | { readonly kind: 'blockquote'; readonly blocks: readonly MarkdownBlock[] }
  | ListBlockNode
  | {
      readonly kind: 'table';
      readonly headers: readonly string[];
      readonly alignments: readonly ColumnAlign[];
      readonly rows: readonly (readonly string[])[];
    };

const MAX_INLINE_DEPTH = 8;

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+#.-]*)\s*$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const HR_RE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const BLOCKQUOTE_RE = /^ {0,3}>\s?(.*)$/;
const UL_ITEM_RE = /^([ \t]*)([-*+])\s+(.*)$/;
const OL_ITEM_RE = /^([ \t]*)(\d+)[.)]\s+(.*)$/;
const DELIM_CELL_RE = /^:?-{1,}:?$/;

function measureIndent(rawIndent: string): number {
  let width = 0;
  for (let i = 0; i < rawIndent.length; i += 1) {
    width += rawIndent[i] === '\t' ? 2 : 1;
  }
  return width;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = '';
  let inCode = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableDelimiter(line: string): ColumnAlign[] | null {
  if (!line.includes('-') || (!line.includes('|') && !DELIM_CELL_RE.test(line.trim()))) {
    return null;
  }
  const cells = splitTableRow(line);
  if (cells.length === 0) {
    return null;
  }
  const alignments: ColumnAlign[] = [];
  for (const cell of cells) {
    if (!DELIM_CELL_RE.test(cell)) {
      return null;
    }
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) {
      alignments.push('center');
    } else if (right) {
      alignments.push('right');
    } else if (left) {
      alignments.push('left');
    } else {
      alignments.push(undefined);
    }
  }
  return alignments;
}

function isTableStart(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) {
    return false;
  }
  const headerLine = lines[index]!;
  const delimLine = lines[index + 1]!;
  if (!headerLine.includes('|')) {
    return false;
  }
  if (FENCE_OPEN_RE.test(headerLine) || HEADING_RE.test(headerLine) || BLOCKQUOTE_RE.test(headerLine)) {
    return false;
  }
  const alignments = parseTableDelimiter(delimLine);
  if (alignments === null) {
    return false;
  }
  const headers = splitTableRow(headerLine);
  return headers.length >= 1 && alignments.length === headers.length;
}

function matchListMarker(
  line: string,
): { readonly indent: number; readonly ordered: boolean; readonly start: number; readonly text: string } | null {
  if (HR_RE.test(line)) {
    return null;
  }
  const ulMatch = UL_ITEM_RE.exec(line);
  if (ulMatch !== null) {
    return {
      indent: measureIndent(ulMatch[1] ?? ''),
      ordered: false,
      start: 1,
      text: ulMatch[3] ?? '',
    };
  }
  const olMatch = OL_ITEM_RE.exec(line);
  if (olMatch !== null) {
    const startNum = Number.parseInt(olMatch[2] ?? '1', 10);
    return {
      indent: measureIndent(olMatch[1] ?? ''),
      ordered: true,
      start: Number.isFinite(startNum) && startNum >= 0 ? startNum : 1,
      text: olMatch[3] ?? '',
    };
  }
  return null;
}

function parseList(
  lines: readonly string[],
  startIndex: number,
  baseIndent: number,
  ordered: boolean,
): { readonly block: ListBlockNode; readonly nextIndex: number } {
  const items: ListItemNode[] = [];
  let listStart = 1;
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      // Allow a single blank line inside a loose list only if the next non-blank line
      // continues this list or a nested sublist.
      let lookahead = i + 1;
      while (lookahead < lines.length && lines[lookahead]!.trim().length === 0) {
        lookahead += 1;
      }
      if (lookahead >= lines.length) {
        i = lookahead;
        break;
      }
      const nextMarker = matchListMarker(lines[lookahead]!);
      if (
        nextMarker !== null &&
        ((nextMarker.indent >= baseIndent && nextMarker.indent <= baseIndent + 1 && nextMarker.ordered === ordered) ||
          nextMarker.indent >= baseIndent + 2)
      ) {
        i = lookahead;
        continue;
      }
      break;
    }

    const marker = matchListMarker(line);
    if (marker !== null) {
      if (marker.indent < baseIndent) {
        break;
      }
      if (marker.indent <= baseIndent + 1) {
        if (marker.ordered !== ordered) {
          break;
        }
        if (items.length === 0) {
          listStart = marker.start;
        }
        items.push({ lines: [marker.text], sublists: [] });
        i += 1;
        continue;
      }
      // Nested list indented by >= 2 spaces relative to current list level
      if (items.length === 0) {
        break;
      }
      const nested = parseList(lines, i, marker.indent, marker.ordered);
      items[items.length - 1]!.sublists.push(nested.block);
      i = nested.nextIndex;
      continue;
    }

    // Check for indented continuation line belonging to the current list item
    const leadingMatch = /^([ \t]+)/.exec(line);
    const lineIndent = leadingMatch !== null ? measureIndent(leadingMatch[1] ?? '') : 0;
    if (
      items.length > 0 &&
      lineIndent >= baseIndent + 2 &&
      !FENCE_OPEN_RE.test(line) &&
      !HEADING_RE.test(line) &&
      !HR_RE.test(line) &&
      !BLOCKQUOTE_RE.test(line)
    ) {
      items[items.length - 1]!.lines.push(line.trim());
      i += 1;
      continue;
    }

    break;
  }

  return {
    block: {
      kind: 'list',
      ordered,
      start: listStart,
      items,
    },
    nextIndex: i,
  };
}

function isBlockInterrupt(lines: readonly string[], index: number): boolean {
  const line = lines[index]!;
  if (line.trim().length === 0) {
    return true;
  }
  if (FENCE_OPEN_RE.test(line)) {
    return true;
  }
  if (HEADING_RE.test(line)) {
    return true;
  }
  if (isTableStart(lines, index)) {
    return true;
  }
  if (HR_RE.test(line)) {
    return true;
  }
  if (BLOCKQUOTE_RE.test(line)) {
    return true;
  }
  if (matchListMarker(line) !== null) {
    return true;
  }
  return false;
}

function parseBlocks(raw: string): MarkdownBlock[] {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // 1. Fenced code block
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch !== null) {
      const fence = fenceMatch[1]!;
      const fenceChar = fence[0]!;
      const fenceLen = fence.length;
      const language = (fenceMatch[2] ?? '').trim();
      const closeRe = new RegExp(`^ {0,3}${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) {
        i += 1; // consume closing fence
      }
      blocks.push({
        kind: 'code',
        language,
        code: codeLines.join('\n'),
      });
      continue;
    }

    // 2. Headings (# .. ####, mapping #####/###### to h4)
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch !== null) {
      const hashLen = headingMatch[1]!.length;
      const level = (hashLen <= 4 ? hashLen : 4) as 1 | 2 | 3 | 4;
      blocks.push({
        kind: 'heading',
        level,
        text: (headingMatch[2] ?? '').trim(),
      });
      i += 1;
      continue;
    }

    // 3. GFM Pipe Table (checked before HR so `| --- |` is never misread)
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]!);
      const alignments = parseTableDelimiter(lines[i + 1]!) ?? headers.map(() => undefined);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (
          rowLine.trim().length === 0 ||
          !rowLine.includes('|') ||
          FENCE_OPEN_RE.test(rowLine) ||
          HEADING_RE.test(rowLine) ||
          BLOCKQUOTE_RE.test(rowLine) ||
          HR_RE.test(rowLine)
        ) {
          break;
        }
        const parsedRow = splitTableRow(rowLine);
        const normalizedRow: string[] = [];
        for (let c = 0; c < headers.length; c += 1) {
          normalizedRow.push(parsedRow[c] ?? '');
        }
        rows.push(normalizedRow);
        i += 1;
      }
      blocks.push({
        kind: 'table',
        headers,
        alignments,
        rows,
      });
      continue;
    }

    // 4. Horizontal Rule
    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    // 5. Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qMatch = BLOCKQUOTE_RE.exec(lines[i]!);
        if (qMatch === null) {
          break;
        }
        quoteLines.push(qMatch[1] ?? '');
        i += 1;
      }
      blocks.push({
        kind: 'blockquote',
        blocks: parseBlocks(quoteLines.join('\n')),
      });
      continue;
    }

    // 6. Lists (Unordered / Ordered with nesting)
    const listMarker = matchListMarker(line);
    if (listMarker !== null) {
      const parsed = parseList(lines, i, listMarker.indent, listMarker.ordered);
      blocks.push(parsed.block);
      i = parsed.nextIndex;
      continue;
    }

    // 7. Paragraph
    const paraLines: string[] = [line.trimEnd()];
    i += 1;
    while (i < lines.length && !isBlockInterrupt(lines, i)) {
      paraLines.push(lines[i]!.trimEnd());
      i += 1;
    }
    blocks.push({
      kind: 'paragraph',
      lines: paraLines,
    });
  }

  return blocks;
}

function getSafeHttpHref(rawUrl: string): string | null {
  let candidate = rawUrl.trim();
  if (candidate.startsWith('<') && candidate.endsWith('>')) {
    candidate = candidate.slice(1, -1).trim();
  }
  // Strip optional Markdown link title after whitespace: [text](https://example.com "title")
  const spaceIdx = candidate.search(/\s/);
  if (spaceIdx !== -1) {
    candidate = candidate.slice(0, spaceIdx);
  }
  if (candidate.length === 0) {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(candidate)) {
    return null;
  }
  if (!/^https?:\/\//i.test(candidate)) {
    return null;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function isWordChar(ch: string | undefined): boolean {
  if (ch === undefined) {
    return false;
  }
  return /[A-Za-z0-9_]/.test(ch);
}

function findMatchingBracket(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findClosingDelimiter(
  text: string,
  fromIndex: number,
  delimiter: string,
  requireNonSpaceInside: boolean,
  requireNonWordAfter: boolean,
): number {
  let searchFrom = fromIndex;
  while (searchFrom < text.length) {
    const idx = text.indexOf(delimiter, searchFrom);
    if (idx === -1) {
      return -1;
    }
    // Skip escaped delimiter
    if (idx > 0 && text[idx - 1] === '\\') {
      searchFrom = idx + 1;
      continue;
    }
    // When scanning for single * or _, skip double ** or __ markers inside the span
    if (
      delimiter.length === 1 &&
      (text[idx + 1] === delimiter || (idx > fromIndex && text[idx - 1] === delimiter))
    ) {
      searchFrom = idx + 1;
      continue;
    }
    if (requireNonSpaceInside && idx > fromIndex && /\s/.test(text[idx - 1]!)) {
      searchFrom = idx + 1;
      continue;
    }
    if (requireNonWordAfter && isWordChar(text[idx + delimiter.length])) {
      searchFrom = idx + 1;
      continue;
    }
    if (idx === fromIndex) {
      searchFrom = idx + 1;
      continue;
    }
    return idx;
  }
  return -1;
}

function renderInline(
  text: string,
  keyPrefix: string,
  depth = 0,
  insideLink = false,
): ReactNode[] {
  if (text.length === 0) {
    return [];
  }
  if (depth >= MAX_INLINE_DEPTH) {
    return [text];
  }

  const nodes: ReactNode[] = [];
  let plainBuffer = '';
  let nodeCounter = 0;
  let i = 0;

  const flushPlain = (): void => {
    if (plainBuffer.length > 0) {
      nodes.push(plainBuffer);
      plainBuffer = '';
    }
  };

  while (i < text.length) {
    const ch = text[i]!;

    // 1. Backslash escape
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1]!;
      if ('\\`*_{}[]()#+-.!~|'.includes(next)) {
        plainBuffer += next;
        i += 2;
        continue;
      }
    }

    // 2. Inline code (`...` or ``...``)
    if (ch === '`') {
      let tickCount = 1;
      while (i + tickCount < text.length && text[i + tickCount] === '`') {
        tickCount += 1;
      }
      const fence = '`'.repeat(tickCount);
      const closeIdx = text.indexOf(fence, i + tickCount);
      if (closeIdx !== -1) {
        flushPlain();
        const rawCode = text.slice(i + tickCount, closeIdx);
        const trimmedCode =
          rawCode.length >= 2 && rawCode.startsWith(' ') && rawCode.endsWith(' ') && rawCode.trim().length > 0
            ? rawCode.slice(1, -1)
            : rawCode;
        nodes.push(
          <code key={`${keyPrefix}-c-${nodeCounter++}`} className="md-inline-code">
            {trimmedCode}
          </code>,
        );
        i = closeIdx + tickCount;
        continue;
      }
    }

    // 2.5. Images: ![alt](url) — NEVER auto-load external images as <img>; render safe clickable link only
    if (ch === '!' && text[i + 1] === '[' && !insideLink) {
      const closeBracket = findMatchingBracket(text, i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = findMatchingParen(text, closeBracket + 1);
        if (closeParen !== -1) {
          const alt = text.slice(i + 2, closeBracket).trim();
          const rawUrl = text.slice(closeBracket + 2, closeParen);
          const safeHref = getSafeHttpHref(rawUrl);
          if (safeHref !== null) {
            flushPlain();
            const imgLinkKey = `${keyPrefix}-imglink-${nodeCounter++}`;
            nodes.push(
              <a
                key={imgLinkKey}
                className="md-link md-image-link"
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
              >
                {alt.length > 0 ? `[图片链接] ${alt}` : `[图片链接] ${safeHref}`}
              </a>,
            );
            i = closeParen + 1;
            continue;
          }
          // Unsafe URL scheme (e.g. javascript:, data:, file:): render strictly as plain text
          plainBuffer += text.slice(i, closeParen + 1);
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 3. Links: [label](url) — strictly allow only http:// or https://
    if (ch === '[' && !insideLink) {
      const closeBracket = findMatchingBracket(text, i);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = findMatchingParen(text, closeBracket + 1);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const rawUrl = text.slice(closeBracket + 2, closeParen);
          const safeHref = getSafeHttpHref(rawUrl);
          if (safeHref !== null) {
            flushPlain();
            const linkKey = `${keyPrefix}-a-${nodeCounter++}`;
            nodes.push(
              <a
                key={linkKey}
                className="md-link"
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
              >
                {renderInline(label, linkKey, depth + 1, true)}
              </a>,
            );
            i = closeParen + 1;
            continue;
          }
          // Unsafe URL scheme (e.g. javascript:, data:, file:): render strictly as plain text
          plainBuffer += text.slice(i, closeParen + 1);
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 4. Bold + Italic (***text*** or ___text___)
    if ((text.startsWith('***', i) || text.startsWith('___', i)) && i + 3 < text.length) {
      const delim = text.slice(i, i + 3);
      const isUnderscore = delim[0] === '_';
      if (
        (!isUnderscore || !isWordChar(text[i - 1])) &&
        !/\s/.test(text[i + 3]!)
      ) {
        const closeIdx = findClosingDelimiter(text, i + 3, delim, true, isUnderscore);
        if (closeIdx !== -1) {
          flushPlain();
          const k = `${keyPrefix}-bi-${nodeCounter++}`;
          nodes.push(
            <strong key={k}>
              <em>{renderInline(text.slice(i + 3, closeIdx), k, depth + 1, insideLink)}</em>
            </strong>,
          );
          i = closeIdx + 3;
          continue;
        }
      }
    }

    // 5. Bold (**text** or __text__)
    if ((text.startsWith('**', i) || text.startsWith('__', i)) && i + 2 < text.length) {
      const delim = text.slice(i, i + 2);
      const isUnderscore = delim[0] === '_';
      if (
        (!isUnderscore || !isWordChar(text[i - 1])) &&
        !/\s/.test(text[i + 2]!)
      ) {
        const closeIdx = findClosingDelimiter(text, i + 2, delim, true, isUnderscore);
        if (closeIdx !== -1) {
          flushPlain();
          const k = `${keyPrefix}-b-${nodeCounter++}`;
          nodes.push(
            <strong key={k}>
              {renderInline(text.slice(i + 2, closeIdx), k, depth + 1, insideLink)}
            </strong>,
          );
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 6. Strikethrough (~~text~~)
    if (text.startsWith('~~', i) && i + 2 < text.length && !/\s/.test(text[i + 2]!)) {
      const closeIdx = findClosingDelimiter(text, i + 2, '~~', true, false);
      if (closeIdx !== -1) {
        flushPlain();
        const k = `${keyPrefix}-s-${nodeCounter++}`;
        nodes.push(
          <del key={k} className="md-del">
            {renderInline(text.slice(i + 2, closeIdx), k, depth + 1, insideLink)}
          </del>,
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // 7. Italic (*text* or _text_)
    if ((ch === '*' || ch === '_') && i + 1 < text.length && text[i + 1] !== ch) {
      const isUnderscore = ch === '_';
      if (
        (!isUnderscore || !isWordChar(text[i - 1])) &&
        !/\s/.test(text[i + 1]!)
      ) {
        const closeIdx = findClosingDelimiter(text, i + 1, ch, true, isUnderscore);
        if (closeIdx !== -1) {
          flushPlain();
          const k = `${keyPrefix}-i-${nodeCounter++}`;
          nodes.push(
            <em key={k}>
              {renderInline(text.slice(i + 1, closeIdx), k, depth + 1, insideLink)}
            </em>,
          );
          i = closeIdx + 1;
          continue;
        }
      }
    }

    plainBuffer += ch;
    i += 1;
  }

  flushPlain();
  return nodes;
}

function renderLinesWithBreaks(lines: readonly string[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      out.push(<br key={`${keyPrefix}-br-${i}`} />);
    }
    out.push(
      <Fragment key={`${keyPrefix}-ln-${i}`}>
        {renderInline(lines[i]!, `${keyPrefix}-ln-${i}`)}
      </Fragment>,
    );
  }
  return out;
}

function renderListBlock(block: ListBlockNode, keyPrefix: string): ReactNode {
  const listItems = block.items.map((item, idx) => {
    const itemKey = `${keyPrefix}-li-${idx}`;
    return (
      <li key={itemKey} className="md-li">
        {renderLinesWithBreaks(item.lines, itemKey)}
        {item.sublists.map((sub, subIdx) => renderListBlock(sub, `${itemKey}-sub-${subIdx}`))}
      </li>
    );
  });

  if (block.ordered) {
    return (
      <ol
        key={keyPrefix}
        className="md-list md-ol"
        {...(block.start !== 1 ? { start: block.start } : {})}
      >
        {listItems}
      </ol>
    );
  }
  return (
    <ul key={keyPrefix} className="md-list md-ul">
      {listItems}
    </ul>
  );
}

function MarkdownCodeBlock({
  language,
  code,
}: {
  readonly language: string;
  readonly code: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = (): void => {
    const writeText = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText : undefined;
    if (typeof writeText !== 'function') {
      return;
    }
    void navigator.clipboard
      .writeText(code)
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          setCopied(false);
          timerRef.current = null;
        }, 1800);
      })
      .catch(() => {
        // Clipboard permission denied or unavailable; fail silently without disrupting reading
      });
  };

  return (
    <div className="md-code-wrap">
      <div className="md-code-header">
        <span className="md-code-lang">{language.length > 0 ? language : 'text'}</span>
        <button
          type="button"
          className={`md-code-copy-btn${copied ? ' is-copied' : ''}`}
          onClick={handleCopy}
          aria-label={copied ? '已复制代码' : '复制代码'}
        >
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="md-code-block">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderBlock(block: MarkdownBlock, keyPrefix: string): ReactNode {
  switch (block.kind) {
    case 'heading': {
      const children = renderInline(block.text, keyPrefix);
      if (block.level === 1) {
        return (
          <h1 key={keyPrefix} className="md-h1">
            {children}
          </h1>
        );
      }
      if (block.level === 2) {
        return (
          <h2 key={keyPrefix} className="md-h2">
            {children}
          </h2>
        );
      }
      if (block.level === 3) {
        return (
          <h3 key={keyPrefix} className="md-h3">
            {children}
          </h3>
        );
      }
      return (
        <h4 key={keyPrefix} className="md-h4">
          {children}
        </h4>
      );
    }

    case 'paragraph':
      return (
        <p key={keyPrefix} className="md-p">
          {renderLinesWithBreaks(block.lines, keyPrefix)}
        </p>
      );

    case 'code':
      return <MarkdownCodeBlock key={keyPrefix} language={block.language} code={block.code} />;

    case 'hr':
      return <hr key={keyPrefix} className="md-hr" />;

    case 'blockquote':
      return (
        <blockquote key={keyPrefix} className="md-blockquote">
          {block.blocks.map((child, idx) => renderBlock(child, `${keyPrefix}-q-${idx}`))}
        </blockquote>
      );

    case 'list':
      return renderListBlock(block, keyPrefix);

    case 'table':
      return (
        <div key={keyPrefix} className="md-table-scroll">
          <table className="md-table">
            <thead>
              <tr>
                {block.headers.map((header, colIdx) => {
                  const align = block.alignments[colIdx];
                  const cellProps: { readonly style?: CSSProperties } =
                    align !== undefined ? { style: { textAlign: align } } : {};
                  return (
                    <th key={`${keyPrefix}-th-${colIdx}`} {...cellProps}>
                      {renderInline(header, `${keyPrefix}-th-${colIdx}`)}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIdx) => (
                <tr key={`${keyPrefix}-tr-${rowIdx}`}>
                  {row.map((cell, colIdx) => {
                    const align = block.alignments[colIdx];
                    const cellProps: { readonly style?: CSSProperties } =
                      align !== undefined ? { style: { textAlign: align } } : {};
                    return (
                      <td key={`${keyPrefix}-td-${rowIdx}-${colIdx}`} {...cellProps}>
                        {renderInline(cell, `${keyPrefix}-td-${rowIdx}-${colIdx}`)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

export function MarkdownView({ content, className }: MarkdownViewProps) {
  const blocks = parseBlocks(content);
  const rootClass = className !== undefined && className.trim().length > 0
    ? `md-view ${className}`
    : 'md-view';

  if (blocks.length === 0) {
    return null;
  }

  return (
    <div className={rootClass}>
      {blocks.map((block, idx) => renderBlock(block, `mdb-${idx}`))}
    </div>
  );
}
