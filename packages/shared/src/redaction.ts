/**
 * Pure secret/credential redaction helpers for public projections (SSE outbox events,
 * action.prepared outbox envelopes, and destination strings).
 * Zero server/kernel/domain imports so `@opc/shared` stays at the foundation layer.
 */

const CREDENTIAL_KEY_GROUP =
  '(?:(?:x[-_]?)?api[-_]?key|apikey|access[-_]?key|access[-_]?token|auth[-_]?token|api[-_]?token|session[-_]?token|refresh[-_]?token|bearer[-_]?token|id[-_]?token|raw[-_]?token|founder[-_]?token|t0[-_]?worker[-_]?token|client[-_]?secret|webhook[-_]?secret|signing[-_]?secret|private[-_]?key(?:[-_]?pem)?|(?:proxy[-_]?)?authorization|auth|token|password|passwd|pwd|secret|credential|set[-_]?cookie|cookie|jwt)';

const CREDENTIAL_COLON_KEY_GROUP =
  '(?:(?:x[-_]?)?api[-_]?key|apikey|access[-_]?key|access[-_]?token|auth[-_]?token|api[-_]?token|session[-_]?token|refresh[-_]?token|bearer[-_]?token|id[-_]?token|raw[-_]?token|founder[-_]?token|t0[-_]?worker[-_]?token|client[-_]?secret|webhook[-_]?secret|signing[-_]?secret|private[-_]?key(?:[-_]?pem)?|(?:proxy[-_]?)?authorization|token|password|passwd|pwd|secret|credential|set[-_]?cookie|cookie|jwt)';

const CREDENTIAL_ASSIGNMENT_RE = new RegExp(
  String.raw`((?:^|[?&\s;,/(\[{:："'\x60=])${CREDENTIAL_KEY_GROUP}\s*=\s*)(?!(?:${CREDENTIAL_KEY_GROUP})\s*=)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|["'][^\s&;,]+|[^\s&;,"']+)`,
  'gi',
);

const CREDENTIAL_COLON_RE = new RegExp(
  String.raw`((?:^|[?&\s;,/(\[{'"\x60])${CREDENTIAL_COLON_KEY_GROUP}["']?[ \t]*:[ \t]*)(?!(?:Bearer|Basic|Token|Digest|Api[-_]?Key)[ \t]+\[REDACTED\])(?!\[REDACTED\])(?!(?:${CREDENTIAL_COLON_KEY_GROUP})["']?[ \t]*:)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&;,"')\]}]+)`,
  'gi',
);

const INLINE_SECRET_PATTERN = new RegExp(
  String.raw`(\b(?:Proxy-)?Authorization\s*:?\s*(?:Basic|Bearer|Token|Digest|Api[-_]?Key)\s+\S+|\b(?:Set-)?Cookie\s*:\s*\S+|\bBearer\s+\S+|\b(?:sk-[a-zA-Z0-9_-]{8,}|opc_tok_[a-f0-9]{16,})\b|(?:^|[?&\s;,/(\[{:："'\x60=])${CREDENTIAL_KEY_GROUP}\s*=\s*(?!(?:${CREDENTIAL_KEY_GROUP})\s*=)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&;#]+)|[^@\s/:]+:[^@\s]+@)`,
  'i',
);

const INLINE_SECRET_CS_PATTERN =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|xox[bpars]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/;

const PEM_PRIVATE_KEY_TEST_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_PRIVATE_KEY_BLOCK_GLOBAL_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_PRIVATE_KEY_TRUNCATED_GLOBAL_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;

const CREDENTIAL_HEADER_CANDIDATE_RE =
  /((?:proxy[-_])?authorization|(?:set[-_])?cookie)([ \t]*:[ \t]*)/gi;
const HEADER_DISCOVERY_PREFIX_CHAR_RE = /[\r\n\s"'(\[{,;`]/;
const AUTH_HEADER_NAME_RE = /^(?:proxy[-_])?authorization$/i;
const KNOWN_AUTH_SCHEME_PREFIX_RE = /^(Bearer|Basic|Token|Digest|Api[-_]?Key)([ \t]+)(?=\S)/i;
interface EnclosingContainerContext {
  readonly enclosingQuote: '"' | "'" | null;
  readonly hasEnclosingBrace: boolean;
  readonly hasEnclosingBracket: boolean;
}

function getEnclosingContainerContext(input: string, matchStart: number): EnclosingContainerContext {
  const lastNewline =
    matchStart > 0
      ? Math.max(input.lastIndexOf('\n', matchStart - 1), input.lastIndexOf('\r', matchStart - 1))
      : -1;
  const lineStart = lastNewline + 1;

  let enclosingQuote: '"' | "'" | null = null;
  let braceDepth = 0;
  let bracketDepth = 0;

  let idx = lineStart;
  while (idx < matchStart) {
    const ch = input[idx];
    if (enclosingQuote !== null) {
      if (ch === '\\' && idx + 1 < matchStart) {
        idx += 2;
        continue;
      }
      if (ch === enclosingQuote) {
        enclosingQuote = null;
      }
      idx += 1;
      continue;
    }

    if (ch === '"') {
      enclosingQuote = '"';
    } else if (ch === "'") {
      // Do not treat English apostrophes / possessives (e.g. `User's`, `don't`) as opening quotes.
      const prevChar = idx > lineStart ? input[idx - 1]! : '';
      if (prevChar === '' || !/[A-Za-z0-9_]/.test(prevChar)) {
        enclosingQuote = "'";
      }
    } else if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1;
      }
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      if (bracketDepth > 0) {
        bracketDepth -= 1;
      }
    }
    idx += 1;
  }

  return {
    enclosingQuote,
    hasEnclosingBrace: braceDepth > 0,
    hasEnclosingBracket: bracketDepth > 0,
  };
}

function isHeaderDiscoveryBoundary(
  input: string,
  matchStart: number,
  enclosingQuote: '"' | "'" | null,
): boolean {
  if (matchStart === 0) {
    return true;
  }
  const prevChar = input[matchStart - 1]!;
  if (HEADER_DISCOVERY_PREFIX_CHAR_RE.test(prevChar)) {
    return true;
  }
  if (
    enclosingQuote !== null &&
    matchStart >= 2 &&
    (prevChar === 'n' || prevChar === 'r' || prevChar === 't')
  ) {
    let slashCount = 0;
    let scan = matchStart - 2;
    while (scan >= 0 && input[scan] === '\\') {
      slashCount += 1;
      scan -= 1;
    }
    return slashCount % 2 === 1;
  }
  return false;
}

const AUTH_DIGEST_NO_COLON_CANDIDATE_RE =
  /((?:proxy[-_])?authorization[ \t]+digest[ \t]+)(?!\[REDACTED\])/gi;
const WHITESPACE_CHAR_RE = /\s/;
const AUTH_SCHEME_GLOBAL_RE =
  /(\b(?:Proxy[-_])?Authorization\s*:?\s*(?:Basic|Bearer|Token|Digest|Api[-_]?Key)\s+)(?!\[REDACTED\])[^\s"',;)}\]]+/gi;
const BEARER_TOKEN_GLOBAL_RE = /\bBearer\s+(?!\[REDACTED\])[^\s"',;)}\]]+/gi;
const STANDALONE_JWT_GLOBAL_RE = /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const VENDOR_TOKEN_PREFIX_CI_GLOBAL_RE = /\b(?:sk-[a-zA-Z0-9_-]{8,}|opc_tok_[a-f0-9]{16,})\b/gi;
const VENDOR_TOKEN_PREFIX_CS_GLOBAL_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|xox[bpars]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const USERINFO_AT_GLOBAL_RE = /[^@\s/:]+:[^@\s]+@/g;

const URL_COMPONENT_HEX_SECRET_PATTERN = /[0-9a-f]{32,}/i;
const LONG_HEX_SECRET_PATTERN = /\b[0-9a-f]{32,}\b/i;
const LONG_HEX_SECRET_GLOBAL_PATTERN = /\b[0-9a-f]{32,}\b/gi;

const NON_SECRET_OPERATIONAL_KEY_RE =
  /^(?:(?:total|prompt|completion|input|output|cached|reasoning|max|min|used|remaining|estimated|billed|billable|context|audio|text|image)[-_]?tokens?|tokens?[-_]?(?:budget|count|usage|used|estimate|limit|cost|rate|window)|(?:cost|price|rate)[-_]?per[-_]?token)$/i;

const SECRET_OBJECT_KEY_RE =
  /^(?:(?:proxy[-_]?)?authorization|passwd|pwd|credentials?|(?:set[-_]?)?cookie|.*(?:api[-_]?key|apikey|access[-_]?key|private[-_]?key(?:[-_]?pem)?|password|passphrase|secret|token|jwt))$/i;

function isSecretObjectKey(key: string): boolean {
  if (NON_SECRET_OPERATIONAL_KEY_RE.test(key)) {
    return false;
  }
  return SECRET_OBJECT_KEY_RE.test(key);
}

const DESTINATION_LIKE_KEY_RE =
  /(?:business[-_]?key|target[-_]?ref|destination|endpoint|url|uri|webhook|callback)/i;

const URL_SCHEME_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

function containsSensitiveSecret(value: string): boolean {
  return (
    INLINE_SECRET_PATTERN.test(value) ||
    INLINE_SECRET_CS_PATTERN.test(value) ||
    PEM_PRIVATE_KEY_TEST_RE.test(value) ||
    URL_COMPONENT_HEX_SECRET_PATTERN.test(value)
  );
}

function redactUrlMatch(matchedUrl: string): string {
  try {
    const parsed = new URL(matchedUrl);
    if (
      containsSensitiveSecret(parsed.hostname) ||
      containsSensitiveSecret(parsed.host)
    ) {
      return '[redacted-url]';
    }
    const hasSecretParts =
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0 ||
      INLINE_SECRET_PATTERN.test(matchedUrl) ||
      INLINE_SECRET_CS_PATTERN.test(matchedUrl) ||
      URL_COMPONENT_HEX_SECRET_PATTERN.test(parsed.pathname);
    if (hasSecretParts) {
      return parsed.hostname.length > 0 ? `${parsed.protocol}//${parsed.host}` : '[redacted-url]';
    }
    const pathname = parsed.pathname === '/' && !matchedUrl.endsWith('/') ? '' : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {
    return '[redacted-url]';
  }
}

const JSON_OBJECT_KEY_PREFIX_RE = /^(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')[ \t]*:/;

interface FoldedHeaderLineBreakContext {
  readonly checkOuterBraceClose: boolean;
  readonly checkOuterBracketClose: boolean;
  readonly stopQuote: '"' | "'" | null;
}

/**
 * Advances past one or more RFC 7230 `obs-fold` line breaks (`\r\n`, `\n`, or `\r` followed by
 * one or more SP/HTAB characters), skipping intermediate whitespace-only indented lines until
 * non-blank indented continuation content is reached. Returns the index of the first
 * non-whitespace character on the continuation line, or `-1` when a true blank line, EOF,
 * non-indented line, or enclosing container delimiter terminates the header value.
 */
function consumeFoldedHeaderLineBreak(
  input: string,
  idx: number,
  context: FoldedHeaderLineBreakContext,
): number {
  let cursor = idx;
  let contentStart = -1;

  while (cursor < input.length) {
    let nextLineStart = cursor;
    if (input[nextLineStart] === '\r') {
      nextLineStart += 1;
      if (nextLineStart < input.length && input[nextLineStart] === '\n') {
        nextLineStart += 1;
      }
    } else if (input[nextLineStart] === '\n') {
      nextLineStart += 1;
    } else {
      return -1;
    }

    if (nextLineStart >= input.length) {
      return -1;
    }

    // True empty blank lines (zero leading SP/HTAB) and non-indented lines always terminate.
    if (input[nextLineStart] !== ' ' && input[nextLineStart] !== '\t') {
      return -1;
    }

    let scan = nextLineStart;
    while (scan < input.length && (input[scan] === ' ' || input[scan] === '\t')) {
      scan += 1;
    }

    if (scan >= input.length) {
      return -1;
    }

    // Intermediate whitespace-only indented line: look ahead for another indented continuation.
    if (input[scan] === '\r' || input[scan] === '\n') {
      cursor = scan;
      continue;
    }

    contentStart = scan;
    break;
  }

  if (contentStart === -1) {
    return -1;
  }

  const nextChar = input[contentStart];
  if (context.stopQuote !== null && nextChar === context.stopQuote) {
    return -1;
  }

  if (context.checkOuterBraceClose) {
    if (nextChar === '}') {
      return -1;
    }
    if (
      (nextChar === '"' || nextChar === "'") &&
      JSON_OBJECT_KEY_PREFIX_RE.test(input.slice(contentStart))
    ) {
      return -1;
    }
  }

  if (context.checkOuterBracketClose && nextChar === ']') {
    return -1;
  }

  return contentStart;
}

/**
 * Advances past one or more escaped RFC 7230 `obs-fold` line breaks inside a serialized
 * quoted string (`\r\n`, `\n`, or `\r` encoded as literal backslash escapes, followed by
 * one or more SP, literal HTAB, or escaped `\t` characters), skipping intermediate
 * whitespace-only folded lines until non-blank indented continuation content is reached.
 * Returns the index of the first non-whitespace character on the continuation line, or `-1`
 * when an escaped blank line, EOF, non-indented line, or closing enclosing quote terminates
 * the header value.
 */
function consumeEscapedFoldedHeaderLineBreak(
  input: string,
  idx: number,
  stopQuote: '"' | "'" | null,
): number {
  let cursor = idx;

  while (cursor < input.length) {
    if (input[cursor] !== '\\' || cursor + 1 >= input.length) {
      return -1;
    }

    let nextLineStart: number;
    const esc = input[cursor + 1];
    if (esc === 'r') {
      nextLineStart = cursor + 2;
      if (
        nextLineStart + 1 < input.length &&
        input[nextLineStart] === '\\' &&
        input[nextLineStart + 1] === 'n'
      ) {
        nextLineStart += 2;
      }
    } else if (esc === 'n') {
      nextLineStart = cursor + 2;
    } else {
      return -1;
    }

    if (nextLineStart >= input.length) {
      return -1;
    }

    let scan = nextLineStart;
    while (scan < input.length) {
      if (input[scan] === ' ' || input[scan] === '\t') {
        scan += 1;
        continue;
      }
      if (input[scan] === '\\' && scan + 1 < input.length && input[scan + 1] === 't') {
        scan += 2;
        continue;
      }
      break;
    }

    // True escaped blank lines (zero leading SP/HTAB/`\t`) and non-indented lines terminate.
    if (scan === nextLineStart || scan >= input.length) {
      return -1;
    }

    // Intermediate whitespace-only folded line: look ahead for another indented continuation.
    if (
      input[scan] === '\\' &&
      scan + 1 < input.length &&
      (input[scan + 1] === 'r' || input[scan + 1] === 'n')
    ) {
      cursor = scan;
      continue;
    }

    if (stopQuote !== null && input[scan] === stopQuote) {
      return -1;
    }

    return scan;
  }

  return -1;
}

function redactCredentialHeaderValues(input: string): string {
  CREDENTIAL_HEADER_CANDIDATE_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = CREDENTIAL_HEADER_CANDIDATE_RE.exec(input)) !== null) {
    const matchStart = match.index;
    const headerName = match[1]!;
    const colonSep = match[2]!;
    const valueStart = matchStart + match[0].length;
    if (valueStart >= input.length) {
      break;
    }

    const { enclosingQuote, hasEnclosingBrace, hasEnclosingBracket } =
      getEnclosingContainerContext(input, matchStart);
    if (!isHeaderDiscoveryBoundary(input, matchStart, enclosingQuote)) {
      continue;
    }

    const firstChar = input[valueStart];
    let valueEnd = valueStart;
    let isQuotedLiteral = false;

    if ((firstChar === '"' || firstChar === "'") && firstChar !== enclosingQuote) {
      isQuotedLiteral = true;
      let idx = valueStart + 1;
      while (idx < input.length) {
        const ch = input[idx];
        if (ch === '\r' || ch === '\n') {
          const foldedNext = consumeFoldedHeaderLineBreak(input, idx, {
            checkOuterBraceClose: hasEnclosingBrace && enclosingQuote === null,
            checkOuterBracketClose: hasEnclosingBracket && enclosingQuote === null,
            stopQuote: enclosingQuote,
          });
          if (foldedNext !== -1) {
            idx = foldedNext;
            continue;
          }
          break;
        }
        if (ch === '\\') {
          if (
            enclosingQuote !== null &&
            idx + 1 < input.length &&
            (input[idx + 1] === 'r' || input[idx + 1] === 'n')
          ) {
            const escapedFoldedNext = consumeEscapedFoldedHeaderLineBreak(
              input,
              idx,
              enclosingQuote,
            );
            if (escapedFoldedNext !== -1) {
              idx = escapedFoldedNext;
              continue;
            }
            break;
          }
          if (
            idx + 1 < input.length &&
            input[idx + 1] !== '\r' &&
            input[idx + 1] !== '\n'
          ) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        if (enclosingQuote !== null && ch === enclosingQuote) {
          break;
        }
        if (ch === firstChar) {
          idx += 1;
          break;
        }
        idx += 1;
      }
      valueEnd = idx;
    } else if (enclosingQuote !== null) {
      let activeQuote: '"' | null = null;
      let idx = valueStart;
      while (idx < input.length) {
        const ch = input[idx];
        if (ch === '\r' || ch === '\n') {
          const foldedNext = consumeFoldedHeaderLineBreak(input, idx, {
            checkOuterBraceClose: false,
            checkOuterBracketClose: false,
            stopQuote: activeQuote === null ? enclosingQuote : null,
          });
          if (foldedNext !== -1) {
            idx = foldedNext;
            continue;
          }
          break;
        }
        if (ch === '\\') {
          if (idx + 1 < input.length && (input[idx + 1] === 'r' || input[idx + 1] === 'n')) {
            const escapedFoldedNext = consumeEscapedFoldedHeaderLineBreak(
              input,
              idx,
              activeQuote === null ? enclosingQuote : null,
            );
            if (escapedFoldedNext !== -1) {
              idx = escapedFoldedNext;
              continue;
            }
            break;
          }
          if (
            idx + 1 < input.length &&
            input[idx + 1] !== '\r' &&
            input[idx + 1] !== '\n'
          ) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        if (enclosingQuote === "'") {
          if (activeQuote !== null) {
            if (ch === activeQuote) {
              activeQuote = null;
            }
            idx += 1;
            continue;
          }
          if (ch === '"') {
            activeQuote = '"';
            idx += 1;
            continue;
          }
        }
        if (ch === enclosingQuote) {
          break;
        }
        idx += 1;
      }
      valueEnd = idx;
    } else {
      let braceDepth = 0;
      let bracketDepth = 0;
      let activeQuote: '"' | "'" | null = null;
      let idx = valueStart;
      while (idx < input.length) {
        const ch = input[idx];
        if (ch === '\r' || ch === '\n') {
          const foldedNext = consumeFoldedHeaderLineBreak(input, idx, {
            checkOuterBraceClose: hasEnclosingBrace && activeQuote === null && braceDepth === 0,
            checkOuterBracketClose:
              hasEnclosingBracket && activeQuote === null && bracketDepth === 0,
            stopQuote: null,
          });
          if (foldedNext !== -1) {
            idx = foldedNext;
            continue;
          }
          break;
        }
        if (activeQuote !== null) {
          if (
            ch === '\\' &&
            idx + 1 < input.length &&
            input[idx + 1] !== '\r' &&
            input[idx + 1] !== '\n'
          ) {
            idx += 2;
            continue;
          }
          if (ch === activeQuote) {
            activeQuote = null;
          }
          idx += 1;
          continue;
        }
        if (ch === '"' || ch === "'") {
          activeQuote = ch;
        } else if (ch === '{') {
          braceDepth += 1;
        } else if (ch === '}') {
          if (braceDepth === 0) {
            if (hasEnclosingBrace) {
              break;
            }
          } else {
            braceDepth -= 1;
          }
        } else if (ch === '[') {
          bracketDepth += 1;
        } else if (ch === ']') {
          if (bracketDepth === 0) {
            if (hasEnclosingBracket) {
              break;
            }
          } else {
            bracketDepth -= 1;
          }
        }
        idx += 1;
      }
      valueEnd = idx;
    }

    let trimmedEnd = valueEnd;
    if (!isQuotedLiteral) {
      while (
        trimmedEnd > valueStart &&
        (input[trimmedEnd - 1] === ' ' || input[trimmedEnd - 1] === '\t')
      ) {
        trimmedEnd -= 1;
      }
    }

    if (trimmedEnd === valueStart) {
      continue;
    }

    const rawValue = input.slice(valueStart, trimmedEnd);
    out += input.slice(cursor, matchStart);
    if (!isQuotedLiteral && AUTH_HEADER_NAME_RE.test(headerName)) {
      const schemeMatch = KNOWN_AUTH_SCHEME_PREFIX_RE.exec(rawValue);
      if (schemeMatch !== null) {
        out += `${headerName}${colonSep}${schemeMatch[1]}${schemeMatch[2]}[REDACTED]`;
      } else {
        out += `${headerName}${colonSep}[REDACTED]`;
      }
    } else {
      out += `${headerName}${colonSep}[REDACTED]`;
    }

    cursor = trimmedEnd;
    CREDENTIAL_HEADER_CANDIDATE_RE.lastIndex = trimmedEnd;
  }

  if (cursor === 0) {
    return input;
  }
  out += input.slice(cursor);
  return out;
}

function redactColonlessDigestHeaders(input: string): string {
  AUTH_DIGEST_NO_COLON_CANDIDATE_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = AUTH_DIGEST_NO_COLON_CANDIDATE_RE.exec(input)) !== null) {
    const matchStart = match.index;
    const prefix = match[1]!;
    const valueStart = matchStart + match[0].length;
    if (valueStart >= input.length) {
      break;
    }

    const { enclosingQuote, hasEnclosingBrace, hasEnclosingBracket } =
      getEnclosingContainerContext(input, matchStart);
    if (!isHeaderDiscoveryBoundary(input, matchStart, enclosingQuote)) {
      continue;
    }

    const skipDigestSeparatorSpaceAndFolds = (idx: number): number => {
      let p = idx;
      while (p < input.length) {
        const ch = input[p];
        if (ch === ' ' || ch === '\t') {
          p += 1;
          continue;
        }
        if (enclosingQuote !== null && ch === '\\' && p + 1 < input.length && input[p + 1] === 't') {
          p += 2;
          continue;
        }
        if (ch === '\r' || ch === '\n') {
          const foldedNext = consumeFoldedHeaderLineBreak(input, p, {
            checkOuterBraceClose: hasEnclosingBrace && enclosingQuote === null,
            checkOuterBracketClose: hasEnclosingBracket && enclosingQuote === null,
            stopQuote: enclosingQuote,
          });
          if (foldedNext !== -1) {
            p = foldedNext;
            continue;
          }
          break;
        }
        if (
          enclosingQuote !== null &&
          ch === '\\' &&
          p + 1 < input.length &&
          (input[p + 1] === 'r' || input[p + 1] === 'n')
        ) {
          const escapedFoldedNext = consumeEscapedFoldedHeaderLineBreak(input, p, enclosingQuote);
          if (escapedFoldedNext !== -1) {
            p = escapedFoldedNext;
            continue;
          }
          break;
        }
        break;
      }
      return p;
    };

    let scan = skipDigestSeparatorSpaceAndFolds(valueStart);
    let lastParamEnd = valueStart;
    let paramCount = 0;

    while (scan < input.length) {
      let nameEnd = scan;
      while (nameEnd < input.length) {
        const code = input.charCodeAt(nameEnd);
        const isNameChar =
          (code >= 65 && code <= 90) ||
          (code >= 97 && code <= 122) ||
          (code >= 48 && code <= 57) ||
          code === 95 ||
          code === 45;
        if (!isNameChar) {
          break;
        }
        nameEnd += 1;
      }
      if (nameEnd === scan || nameEnd >= input.length || input[nameEnd] !== '=') {
        break;
      }

      const valStart = nameEnd + 1;
      if (valStart >= input.length) {
        break;
      }

      let p = valStart;
      if (
        enclosingQuote !== null &&
        input[p] === '\\' &&
        p + 1 < input.length &&
        (input[p + 1] === '"' || input[p + 1] === "'")
      ) {
        const quoteChar = input[p + 1]!;
        p += 2;
        while (p < input.length) {
          const ch = input[p];
          if (ch === '\r' || ch === '\n') {
            const foldedNext = consumeFoldedHeaderLineBreak(input, p, {
              checkOuterBraceClose: false,
              checkOuterBracketClose: false,
              stopQuote: enclosingQuote,
            });
            if (foldedNext !== -1) {
              p = foldedNext;
              continue;
            }
            break;
          }
          if (ch === '\\') {
            if (p + 1 < input.length && (input[p + 1] === 'r' || input[p + 1] === 'n')) {
              const escapedFoldedNext = consumeEscapedFoldedHeaderLineBreak(
                input,
                p,
                enclosingQuote,
              );
              if (escapedFoldedNext !== -1) {
                p = escapedFoldedNext;
                continue;
              }
              break;
            }
            if (
              p + 3 < input.length &&
              input[p + 1] === '\\' &&
              input[p + 2] === '\\' &&
              (input[p + 3] === '\\' || input[p + 3] === quoteChar)
            ) {
              p += 4;
              continue;
            }
            if (p + 1 < input.length && input[p + 1] === '\\') {
              p += 2;
              continue;
            }
            if (p + 1 < input.length && input[p + 1] === quoteChar) {
              p += 2;
              break;
            }
            if (p + 1 < input.length && input[p + 1] !== '\r' && input[p + 1] !== '\n') {
              p += 2;
              continue;
            }
            p += 1;
            continue;
          }
          if (ch === enclosingQuote) {
            break;
          }
          p += 1;
        }
      } else if ((input[p] === '"' || input[p] === "'") && input[p] !== enclosingQuote) {
        const quoteChar = input[p]!;
        p += 1;
        while (p < input.length) {
          const ch = input[p];
          if (ch === '\r' || ch === '\n') {
            const foldedNext = consumeFoldedHeaderLineBreak(input, p, {
              checkOuterBraceClose: hasEnclosingBrace && enclosingQuote === null,
              checkOuterBracketClose: hasEnclosingBracket && enclosingQuote === null,
              stopQuote: enclosingQuote,
            });
            if (foldedNext !== -1) {
              p = foldedNext;
              continue;
            }
            break;
          }
          if (ch === '\\') {
            if (
              enclosingQuote !== null &&
              p + 1 < input.length &&
              (input[p + 1] === 'r' || input[p + 1] === 'n')
            ) {
              const escapedFoldedNext = consumeEscapedFoldedHeaderLineBreak(
                input,
                p,
                enclosingQuote,
              );
              if (escapedFoldedNext !== -1) {
                p = escapedFoldedNext;
                continue;
              }
              break;
            }
            if (
              enclosingQuote !== null &&
              p + 3 < input.length &&
              input[p + 1] === '\\' &&
              input[p + 2] === '\\' &&
              input[p + 3] === '\\'
            ) {
              p += 4;
              continue;
            }
            if (
              enclosingQuote !== null &&
              p + 2 < input.length &&
              input[p + 1] === '\\' &&
              input[p + 2] === quoteChar
            ) {
              p += 3;
              continue;
            }
            if (p + 1 < input.length && input[p + 1] !== '\r' && input[p + 1] !== '\n') {
              p += 2;
              continue;
            }
            p += 1;
            continue;
          }
          if (enclosingQuote !== null && ch === enclosingQuote) {
            break;
          }
          if (ch === quoteChar) {
            p += 1;
            break;
          }
          p += 1;
        }
      } else {
        while (p < input.length) {
          const ch = input[p]!;
          if (
            ch === ',' ||
            ch === ';' ||
            ch === '"' ||
            ch === "'" ||
            ch === ')' ||
            ch === '}' ||
            ch === ']' ||
            WHITESPACE_CHAR_RE.test(ch)
          ) {
            break;
          }
          if (enclosingQuote !== null && ch === '\\') {
            if (
              p + 1 < input.length &&
              (input[p + 1] === 'r' ||
                input[p + 1] === 'n' ||
                input[p + 1] === 't' ||
                input[p + 1] === '"' ||
                input[p + 1] === "'")
            ) {
              break;
            }
            if (p + 1 < input.length) {
              p += 2;
              continue;
            }
          }
          p += 1;
        }
      }

      if (p === valStart) {
        break;
      }

      paramCount += 1;
      lastParamEnd = p;

      const afterParam = skipDigestSeparatorSpaceAndFolds(p);
      if (afterParam < input.length && input[afterParam] === ',') {
        scan = skipDigestSeparatorSpaceAndFolds(afterParam + 1);
        continue;
      }
      break;
    }

    if (paramCount === 0) {
      continue;
    }

    out += `${input.slice(cursor, matchStart)}${prefix}[REDACTED]`;
    cursor = lastParamEnd;
    AUTH_DIGEST_NO_COLON_CANDIDATE_RE.lastIndex = lastParamEnd;
  }

  if (cursor === 0) {
    return input;
  }
  out += input.slice(cursor);
  return out;
}

function redactSensitiveTextInternal(raw: string, redactStandaloneHex: boolean): string {
  if (raw.length === 0) {
    return raw;
  }
  let out = raw.replace(PEM_PRIVATE_KEY_BLOCK_GLOBAL_RE, '[REDACTED]');
  out = out.replace(PEM_PRIVATE_KEY_TRUNCATED_GLOBAL_RE, '[REDACTED]');
  out = out.replace(URL_SCHEME_RE, (matchedUrl) => redactUrlMatch(matchedUrl));
  out = redactCredentialHeaderValues(out);
  out = redactColonlessDigestHeaders(out);
  out = out.replace(AUTH_SCHEME_GLOBAL_RE, '$1[REDACTED]');
  out = out.replace(BEARER_TOKEN_GLOBAL_RE, 'Bearer [REDACTED]');
  out = out.replace(CREDENTIAL_COLON_RE, '$1[REDACTED]');
  out = out.replace(CREDENTIAL_ASSIGNMENT_RE, '$1[REDACTED]');
  out = out.replace(STANDALONE_JWT_GLOBAL_RE, '[REDACTED]');
  out = out.replace(VENDOR_TOKEN_PREFIX_CI_GLOBAL_RE, '[REDACTED]');
  out = out.replace(VENDOR_TOKEN_PREFIX_CS_GLOBAL_RE, '[REDACTED]');
  out = out.replace(USERINFO_AT_GLOBAL_RE, '[REDACTED]@');
  if (redactStandaloneHex && LONG_HEX_SECRET_PATTERN.test(out)) {
    out = out.replace(LONG_HEX_SECRET_GLOBAL_PATTERN, '[REDACTED]');
  }
  return out;
}

/**
 * Redacts embedded URL credentials, query strings, fragments, bearer/API tokens,
 * inline `key=value` secrets, and standalone 32+ hex secrets from a destination or business key string.
 */
export function redactSensitiveDestinationText(raw: string): string {
  return redactSensitiveTextInternal(raw, true);
}

const MAX_SANITIZE_DEPTH = 16;

function sanitizeValueForPublicView(
  value: unknown,
  parentKey: string | null,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    const isDestinationKey = parentKey !== null && DESTINATION_LIKE_KEY_RE.test(parentKey);
    return redactSensitiveTextInternal(value, isDestinationKey);
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_SANITIZE_DEPTH || seen.has(value)) {
    return '[redacted-nested]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValueForPublicView(item, parentKey, depth + 1, seen));
    }
    const record = value as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};
    for (const [key, entryVal] of Object.entries(record)) {
      if (isSecretObjectKey(key) && entryVal !== null && entryVal !== undefined) {
        sanitized[key] = '[REDACTED]';
      } else {
        sanitized[key] = sanitizeValueForPublicView(entryVal, key, depth + 1, seen);
      }
    }
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

/**
 * Produces a deep-sanitized copy of an outbox event payload safe for public SSE projections,
 * redacting secret keys, embedded URL credentials/query parameters/fragments, and inline tokens
 * while preserving legitimate SHA-256 hashes (e.g., `paramsHash`, `contentHash`) and UUIDs.
 */
export function sanitizeEventPayloadForPublicView(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return sanitizeValueForPublicView(payload, null, 0, new WeakSet<object>()) as Record<
    string,
    unknown
  >;
}
