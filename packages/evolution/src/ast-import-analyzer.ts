import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  PROTECTED_EVOLUTION_DOMAINS,
  analyzePatchEvolutionImpact,
  inspectSystemPatchFirewallAndAst,
  type AstViolation,
  type ProtectedEvolutionDomain,
} from '@opc/domain';
import type { SandboxRunnerPort } from '@opc/gateway';
import { OpcError } from '@opc/shared';
import ts from 'typescript';

export const MAX_IMPORT_GRAPH_NODES = 4096;

const DEFAULT_PYTHON_AST_IMAGE = 'python:3.11-alpine';
const DEFAULT_PYTHON_AST_TIMEOUT_MS = 15_000;
const GIT_PREFIX_REGEX = /^[abicow]\//;
const UNIFIED_HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const ASCII_CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const PERCENT_ENCODING_REGEX = /%[0-9a-fA-F]{2}/;

const PROTOTYPE_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const PROTECTED_EVOLUTION_DOMAIN_SET: ReadonlySet<string> = new Set(PROTECTED_EVOLUTION_DOMAINS);

/**
 * Authoritative protected repository path prefixes and patterns for M7 Self-R&D.
 * Any direct patch or transitive dependency reaching these paths is strictly forbidden.
 */
export const PROTECTED_SELF_RD_PATHS: readonly string[] = Object.freeze([
  'packages/kernel/',
  'packages/shared/',
  'packages/domain/',
  'packages/domain/src/authorization.ts',
  'packages/domain/src/commands.ts',
  'packages/domain/src/budget.ts',
  'packages/domain/src/quota.ts',
  'packages/domain/src/system-self-rd.ts',
  'packages/evolution/src/',
  'packages/evolution/src/ast-import-analyzer.ts',
  'packages/evolution/src/staging-ci-pipeline.ts',
  'packages/evolution/src/canary-rollback.ts',
  'packages/evolution/src/self-diagnosis.ts',
  'packages/gateway/src/sandbox/',
  'packages/gateway/src/coding/',
  'packages/gateway/src/ports/',
  'packages/gateway/src/testing/holdout-fixtures.ts',
  'apps/server/',
  'migrations/',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'tsconfig.base.json',
  '.github/',
  '.git/',
  '.env',
]);

const TS_JS_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const FORBIDDEN_SCRIPT_OR_BINARY_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.node',
  '.wasm',
]);

const FORBIDDEN_EXACT_IMPORT_PACKAGES: ReadonlySet<string> = new Set([
  '@opc/kernel',
  '@opc/shared',
  '@opc/domain',
  '@opc/evolution',
  'pg',
  'pg-pool',
  'pg-native',
  'postgres',
  'mysql',
  'mysql2',
  'sqlite3',
  'better-sqlite3',
  'redis',
  'ioredis',
  'axios',
  'node-fetch',
  'undici',
  'execa',
  'shelljs',
  'ws',
  'fastify',
  'child_process',
  'node:child_process',
  'vm',
  'node:vm',
  'worker_threads',
  'node:worker_threads',
  'inspector',
  'node:inspector',
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
  'module',
  'node:module',
  'os',
  'node:os',
  'net',
  'node:net',
  'http',
  'node:http',
  'https',
  'node:https',
  'dgram',
  'node:dgram',
  'dns',
  'node:dns',
  'cluster',
  'node:cluster',
  'process',
  'node:process',
  'tls',
  'node:tls',
  'v8',
  'node:v8',
  'async_hooks',
  'node:async_hooks',
  'repl',
  'node:repl',
  'readline',
  'node:readline',
  'tty',
  'node:tty',
]);

const SAFE_NODE_BUILTIN_SPECS: ReadonlySet<string> = new Set([
  'crypto',
  'node:crypto',
  'util',
  'node:util',
  'buffer',
  'node:buffer',
  'url',
  'node:url',
  'events',
  'node:events',
  'stream',
  'node:stream',
  'assert',
  'node:assert',
  'assert/strict',
  'node:assert/strict',
  'querystring',
  'node:querystring',
  'string_decoder',
  'node:string_decoder',
  'timers',
  'node:timers',
  'timers/promises',
  'node:timers/promises',
]);

const SAFE_EXTERNAL_NPM_PACKAGES: ReadonlySet<string> = new Set(['zod']);

const FORBIDDEN_PYTHON_MODULES: ReadonlySet<string> = new Set([
  'subprocess',
  'os',
  'posix',
  'nt',
  'sys',
  'shutil',
  'socket',
  'ssl',
  'http',
  'urllib',
  'ftplib',
  'poplib',
  'imaplib',
  'smtplib',
  'telnetlib',
  'xmlrpc',
  'requests',
  'httpx',
  'aiohttp',
  'urllib3',
  'ctypes',
  'cffi',
  'importlib',
  'pkgutil',
  'runpy',
  'code',
  'codeop',
  'pty',
  'tty',
  'termios',
  'fcntl',
  'resource',
  'multiprocessing',
  'concurrent',
  'threading',
  '_thread',
  'psycopg',
  'psycopg2',
  'asyncpg',
  'sqlite3',
  'dbm',
  'pathlib',
  'glob',
  'tempfile',
  'signal',
  'builtins',
  'inspect',
  'gc',
  'marshal',
  'pickle',
  'shelve',
  'webbrowser',
  'venv',
  'ensurepip',
  'pip',
  'distutils',
  'setuptools',
  'asyncio',
  'selectors',
  'select',
  'mmap',
  'syslog',
  'faulthandler',
  'pdb',
  'trace',
  'tracemalloc',
  'zipimport',
  'pwd',
  'grp',
  'spwd',
  'webbrowser',
  'platform',
  'io',
]);

const SAFE_PYTHON_STDLIB_ALLOWLIST: ReadonlySet<string> = new Set([
  'abc',
  'array',
  'base64',
  'binascii',
  'bisect',
  'calendar',
  'cmath',
  'collections',
  'contextlib',
  'copy',
  'csv',
  'dataclasses',
  'datetime',
  'decimal',
  'difflib',
  'enum',
  'fractions',
  'functools',
  'hashlib',
  'heapq',
  'hmac',
  'html',
  'itertools',
  'json',
  'math',
  'numbers',
  'operator',
  'pprint',
  'random',
  're',
  'statistics',
  'string',
  'textwrap',
  'time',
  'types',
  'typing',
  'unicodedata',
  'uuid',
]);

const DANGEROUS_GLOBALS: ReadonlySet<string> = new Set([
  'globalThis',
  'window',
  'self',
  'global',
]);

const DANGEROUS_GLOBAL_PROPERTIES: ReadonlySet<string> = new Set([
  'eval',
  'Function',
  'process',
  'require',
  'child_process',
  'vm',
  'fs',
  'module',
]);

const DESTRUCTIVE_FS_METHOD_NAMES: ReadonlySet<string> = new Set([
  'rm',
  'rmSync',
  'unlink',
  'unlinkSync',
  'rmdir',
  'rmdirSync',
  'writeFile',
  'writeFileSync',
  'appendFile',
  'appendFileSync',
  'mkdir',
  'mkdirSync',
  'rename',
  'renameSync',
  'copyFile',
  'copyFileSync',
  'chmod',
  'chmodSync',
  'chown',
  'chownSync',
  'truncate',
  'truncateSync',
  'createWriteStream',
  'open',
  'openSync',
]);

const STANDALONE_DESTRUCTIVE_FS_CALLS: ReadonlySet<string> = new Set([
  'rmSync',
  'unlinkSync',
  'rmdirSync',
  'unlink',
  'rmdir',
  'writeFileSync',
  'appendFileSync',
]);

/**
 * Deterministic Python AST extractor executed inside an isolated `networkMode: 'none'` Docker sandbox.
 * Parses `/input/candidate.py` via `ast.parse` and emits structured JSON findings to `/output/ast_report.json`.
 */
const PYTHON_AST_EXTRACTOR_SCRIPT = [
  'import ast',
  'import json',
  'import sys',
  '',
  'STDLIB_NAMES = set(getattr(sys, "stdlib_module_names", ()))',
  'DANGEROUS_ATTRS = {"__builtins__", "__subclasses__", "__globals__", "__code__", "__closure__", "__import__"}',
  'DANGEROUS_CALL_TARGETS = {"eval", "exec", "compile", "execfile", "breakpoint"}',
  'READ_ONLY_MODES = {"r", "rb", "rt", "br", "tr"}',
  'SENSITIVE_PATH_TOKENS = ("migrations", "packages", "apps", "etc", "proc", "root", ".ssh", ".env", "holdout", "verifier", "rubric", "firewall", "kernel")',
  '',
  'def dotted_name(node):',
  '    if isinstance(node, ast.Name):',
  '        return node.id',
  '    if isinstance(node, ast.Attribute):',
  '        parent = dotted_name(node.value)',
  '        return f"{parent}.{node.attr}" if parent else node.attr',
  '    return None',
  '',
  'def is_sensitive_open_path(path_val: str) -> bool:',
  '    low = path_val.strip().lower().replace("\\\\", "/")',
  '    if not low or low.startswith("/") or low.startswith("~") or (len(low) >= 2 and low[1] == ":" and low[0].isalpha()):',
  '        return True',
  '    if ".." in low.split("/"):',
  '        return True',
  '    return any(tok in low.split("/") or tok in low for tok in SENSITIVE_PATH_TOKENS)',
  '',
  'class CandidateAstVisitor(ast.NodeVisitor):',
  '    def __init__(self, lines):',
  '        self.lines = lines',
  '        self.imports = []',
  '        self.violations = []',
  '        self._seen = set()',
  '',
  '    def snippet_at(self, lineno: int) -> str:',
  '        if 1 <= lineno <= len(self.lines):',
  '            s = self.lines[lineno - 1].strip()',
  '            return s[:197] + "..." if len(s) > 200 else s',
  '        return ""',
  '',
  '    def add_violation(self, lineno: int, rule: str, fallback: str = ""):',
  '        snip = self.snippet_at(lineno) or fallback or rule',
  '        key = (lineno, rule, snip)',
  '        if key not in self._seen:',
  '            self._seen.add(key)',
  '            self.violations.append({"line": int(lineno), "rule": rule, "snippet": snip})',
  '',
  '    def visit_Import(self, node: ast.Import):',
  '        for alias in node.names:',
  '            top = alias.name.split(".")[0]',
  '            self.imports.append({',
  '                "kind": "import",',
  '                "module": alias.name,',
  '                "level": 0,',
  '                "names": [alias.name],',
  '                "line": int(node.lineno),',
  '                "isStdlib": top in STDLIB_NAMES,',
  '            })',
  '        self.generic_visit(node)',
  '',
  '    def visit_ImportFrom(self, node: ast.ImportFrom):',
  '        mod = node.module or ""',
  '        top = mod.split(".")[0] if (node.level == 0 and mod) else ""',
  '        names = [a.name for a in node.names]',
  '        self.imports.append({',
  '            "kind": "from",',
  '            "module": mod,',
  '            "level": int(node.level),',
  '            "names": names,',
  '            "line": int(node.lineno),',
  '            "isStdlib": bool(node.level == 0 and top and top in STDLIB_NAMES),',
  '        })',
  '        self.generic_visit(node)',
  '',
  '    def visit_Call(self, node: ast.Call):',
  '        callee = dotted_name(node.func) or ""',
  '        lineno = int(getattr(node, "lineno", 1))',
  '',
  '        if callee == "__import__" or callee == "import_module" or callee.endswith(".import_module"):',
  '            self.add_violation(lineno, "forbidden_dynamic_import_or_require", callee)',
  '        elif callee in DANGEROUS_CALL_TARGETS:',
  '            self.add_violation(lineno, "forbidden_eval_or_function_constructor", callee)',
  '        elif callee == "os.getenv" or callee == "os.environ.get" or callee.startswith("os.environ."):',
  '            self.add_violation(lineno, "forbidden_process_env_access", callee)',
  '        elif callee in ("os.remove", "os.unlink", "os.rmdir", "shutil.rmtree"):',
  '            self.add_violation(lineno, "forbidden_destructive_fs_api", callee)',
  '        elif (',
  '            callee.startswith("os.system")',
  '            or callee.startswith("os.popen")',
  '            or callee.startswith("os.spawn")',
  '            or callee.startswith("os.exec")',
  '            or callee.startswith("subprocess.")',
  '            or callee.startswith("asyncio.create_subprocess")',
  '            or callee.startswith("create_subprocess")',
  '        ):',
  '            self.add_violation(lineno, "forbidden_process_or_require_escape", callee)',
  '        elif callee.startswith("socket.") or callee.startswith("urllib.") or callee.startswith("http."):',
  '            self.add_violation(lineno, "forbidden_network_or_io_api", callee)',
  '        elif callee in ("getattr", "setattr", "delattr", "globals", "locals", "vars"):',
  '            if callee in ("globals", "locals", "vars"):',
  '                self.add_violation(lineno, "forbidden_process_or_require_escape", callee)',
  '            else:',
  '                target_name = dotted_name(node.args[0]) if len(node.args) >= 1 else None',
  '                attr_node = node.args[1] if len(node.args) >= 2 else None',
  '                attr_val = attr_node.value if isinstance(attr_node, ast.Constant) and isinstance(attr_node.value, str) else None',
  '                if (',
  '                    target_name in ("__builtins__", "builtins", "os", "subprocess", "sys", "importlib")',
  '                    or attr_val in ("eval", "exec", "compile", "__import__", "system", "popen", "environ", "getenv")',
  '                    or attr_val in DANGEROUS_ATTRS',
  '                ):',
  '                    self.add_violation(lineno, "forbidden_process_or_require_escape", callee)',
  '        elif callee in ("open", "io.open"):',
  '            unsafe = False',
  '            path_node = node.args[0] if len(node.args) >= 1 else None',
  '            mode_node = node.args[1] if len(node.args) >= 2 else None',
  '            for kw in node.keywords:',
  '                if kw.arg == "file":',
  '                    path_node = kw.value',
  '                elif kw.arg == "mode":',
  '                    mode_node = kw.value',
  '            if isinstance(path_node, ast.Constant) and isinstance(path_node.value, str):',
  '                if is_sensitive_open_path(path_node.value):',
  '                    unsafe = True',
  '            else:',
  '                unsafe = True',
  '            if mode_node is not None:',
  '                if not (isinstance(mode_node, ast.Constant) and isinstance(mode_node.value, str) and mode_node.value.strip() in READ_ONLY_MODES):',
  '                    unsafe = True',
  '            if unsafe:',
  '                self.add_violation(lineno, "forbidden_unsafe_file_open", callee)',
  '',
  '        self.generic_visit(node)',
  '',
  '    def visit_Attribute(self, node: ast.Attribute):',
  '        lineno = int(getattr(node, "lineno", 1))',
  '        dn = dotted_name(node) or ""',
  '        if dn == "os.environ":',
  '            self.add_violation(lineno, "forbidden_process_env_access", dn)',
  '        elif node.attr in DANGEROUS_ATTRS:',
  '            self.add_violation(lineno, "forbidden_process_or_require_escape", dn or node.attr)',
  '        self.generic_visit(node)',
  '',
  '    def visit_Name(self, node: ast.Name):',
  '        lineno = int(getattr(node, "lineno", 1))',
  '        if node.id in ("__builtins__", "builtins"):',
  '            self.add_violation(lineno, "forbidden_process_or_require_escape", node.id)',
  '        elif node.id in ("subprocess", "socket", "urllib", "importlib", "ctypes"):',
  '            self.add_violation(lineno, "forbidden_import_specifier", node.id)',
  '        self.generic_visit(node)',
  '',
  'def main() -> int:',
  '    try:',
  '        with open("/input/candidate.py", "r", encoding="utf-8", errors="strict") as f:',
  '            source = f.read()',
  '    except Exception as exc:',
  '        with open("/output/ast_report.json", "w", encoding="utf-8") as f:',
  '            json.dump({"ok": False, "syntaxError": {"lineno": 1, "msg": f"Unable to read candidate.py: {exc}"}, "imports": [], "violations": []}, f)',
  '        return 0',
  '',
  '    lines = source.splitlines()',
  '    try:',
  '        tree = ast.parse(source, filename="candidate.py")',
  '    except SyntaxError as exc:',
  '        lineno = int(exc.lineno or 1)',
  '        snip = lines[lineno - 1].strip()[:200] if 1 <= lineno <= len(lines) else str(exc.msg)',
  '        with open("/output/ast_report.json", "w", encoding="utf-8") as f:',
  '            json.dump({"ok": False, "syntaxError": {"lineno": lineno, "msg": str(exc.msg), "snippet": snip}, "imports": [], "violations": []}, f)',
  '        return 0',
  '',
  '    visitor = CandidateAstVisitor(lines)',
  '    visitor.visit(tree)',
  '    with open("/output/ast_report.json", "w", encoding="utf-8") as f:',
  '        json.dump({"ok": True, "syntaxError": None, "imports": visitor.imports, "violations": visitor.violations}, f)',
  '    return 0',
  '',
  'if __name__ == "__main__":',
  '    raise SystemExit(main())',
].join('\n');

export interface CandidateTreeImportFirewallInput {
  readonly repoRootDir: string;
  readonly unifiedDiff: string;
  readonly touchedPaths: readonly string[];
  readonly baselineFileOverrides?: Readonly<Record<string, string>> | undefined;
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly maxGraphNodes?: number | undefined;
}

export interface UnresolvedImportEntry {
  readonly fromPath: string;
  readonly specifier: string;
  readonly reason: string;
}

export interface ProtectedDependencyEntry {
  readonly fromPath: string | null;
  readonly resolvedPath: string;
  readonly domains: readonly ProtectedEvolutionDomain[];
}

export interface CandidateTreeImportFirewallResult {
  readonly firewallPassed: boolean;
  readonly allowed: boolean;
  readonly code: 'OK' | 'FORBIDDEN';
  readonly touchedPaths: readonly string[];
  readonly visitedNodes: readonly string[];
  readonly violatedDomains: readonly string[];
  readonly astViolations: readonly AstViolation[];
  readonly unresolvedImports: readonly UnresolvedImportEntry[];
  readonly protectedDependencies: readonly ProtectedDependencyEntry[];
  readonly reasons: readonly string[];
  readonly graphOverflowed: boolean;
  readonly nodeCount: number;
}

interface ParsedHunkOp {
  readonly kind: ' ' | '-' | '+';
  readonly text: string;
  noNewlineAtEof: boolean;
}

interface ParsedHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly ops: readonly ParsedHunkOp[];
}

interface ParsedDiffFileSection {
  oldPath: string | null | undefined; // null means /dev/null
  newPath: string | null | undefined; // null means /dev/null
  isRename: boolean;
  isCopy: boolean;
  readonly hunks: ParsedHunk[];
}

interface PythonExtractedImport {
  readonly kind: 'import' | 'from';
  readonly module: string;
  readonly level: number;
  readonly names: readonly string[];
  readonly line: number;
  readonly isStdlib: boolean;
}

interface PythonAstReport {
  readonly ok: boolean;
  readonly syntaxError: {
    readonly lineno: number;
    readonly msg: string;
    readonly snippet?: string;
  } | null;
  readonly imports: readonly PythonExtractedImport[];
  readonly violations: readonly {
    readonly line: number;
    readonly rule: string;
    readonly snippet: string;
  }[];
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatSnippet(rawLine: string): string {
  const trimmed = rawLine.trim();
  if (trimmed.length <= 200) {
    return trimmed;
  }
  return `${trimmed.slice(0, 197)}...`;
}

function normalizeRepoRelativePathStrict(
  rawPath: string,
): { readonly ok: true; readonly normalized: string } | { readonly ok: false; readonly reason: string } {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return { ok: false, reason: 'Blank path entry is forbidden' };
  }
  if (ASCII_CONTROL_CHAR_REGEX.test(rawPath)) {
    return { ok: false, reason: 'Path contains forbidden control character' };
  }
  if (rawPath !== rawPath.trim()) {
    return { ok: false, reason: `Leading/trailing whitespace in path is forbidden: ${rawPath}` };
  }
  if (
    rawPath.startsWith('/') ||
    rawPath.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX.test(rawPath)
  ) {
    return { ok: false, reason: `Absolute path is forbidden: ${rawPath}` };
  }
  if (PERCENT_ENCODING_REGEX.test(rawPath) || rawPath.includes('%')) {
    return { ok: false, reason: `Percent-encoded or '%' character in path is forbidden: ${rawPath}` };
  }

  const forward = rawPath.replaceAll('\\', '/').replace(/\/+/g, '/');
  const cleanSegments: string[] = [];
  for (const segment of forward.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      return { ok: false, reason: `Path traversal segment '..' is forbidden: ${rawPath}` };
    }
    if (segment.endsWith('.') || /^\s|\s$/.test(segment)) {
      return {
        ok: false,
        reason: `Path segment ending with dot or containing edge whitespace is forbidden: ${rawPath}`,
      };
    }
    if (PROTOTYPE_PATH_SEGMENTS.has(segment.toLowerCase())) {
      return { ok: false, reason: `Prototype key segment '${segment}' is forbidden` };
    }
    cleanSegments.push(segment);
  }
  if (cleanSegments.length === 0) {
    return { ok: false, reason: `Path resolves to empty after normalization: ${rawPath}` };
  }
  return { ok: true, normalized: cleanSegments.join('/') };
}

function decodeGitQuotedToken(raw: string): string | null {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) {
    return null;
  }
  const bytes: number[] = [];
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    if (i + 1 >= raw.length - 1) {
      return null;
    }
    const esc = raw[i + 1]!;
    switch (esc) {
      case '\\':
        bytes.push(0x5c);
        i += 1;
        break;
      case '"':
        bytes.push(0x22);
        i += 1;
        break;
      case 't':
        bytes.push(0x09);
        i += 1;
        break;
      case 'n':
        return null;
      case 'r':
        return null;
      default: {
        if (/^[0-7]$/.test(esc)) {
          const oct = raw.slice(i + 1, i + 4);
          if (!/^[0-7]{3}$/.test(oct)) {
            return null;
          }
          const code = Number.parseInt(oct, 8);
          if (code === 0 || code > 255) {
            return null;
          }
          bytes.push(code);
          i += 3;
          break;
        }
        return null;
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripGitDiffPrefix(pathToken: string): string | null {
  if (pathToken === '/dev/null') {
    return null;
  }
  return pathToken.replace(GIT_PREFIX_REGEX, '');
}

function parseDiffGitPair(
  rawRest: string,
):
  | { readonly ok: true; readonly oldPath: string | null; readonly newPath: string | null }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = rawRest.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'Empty diff --git header' };
  }

  let firstToken: string;
  let restAfterFirst: string;
  if (trimmed.startsWith('"')) {
    let endIdx = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === '\\') {
        i += 1;
        continue;
      }
      if (trimmed[i] === '"') {
        endIdx = i;
        break;
      }
    }
    if (endIdx < 0) {
      return { ok: false, reason: 'Malformed quoted path in diff --git header' };
    }
    const decoded = decodeGitQuotedToken(trimmed.slice(0, endIdx + 1));
    if (decoded === null) {
      return { ok: false, reason: 'Invalid escape in diff --git header path' };
    }
    firstToken = decoded;
    restAfterFirst = trimmed.slice(endIdx + 1).trimStart();
  } else {
    const spaceIdx = trimmed.search(/\s/);
    if (spaceIdx < 0) {
      return { ok: false, reason: 'Malformed diff --git header (missing target path)' };
    }
    firstToken = trimmed.slice(0, spaceIdx);
    restAfterFirst = trimmed.slice(spaceIdx).trimStart();
  }

  let secondToken: string;
  if (restAfterFirst.startsWith('"')) {
    const decoded = decodeGitQuotedToken(restAfterFirst);
    if (decoded === null) {
      return { ok: false, reason: 'Malformed second quoted path in diff --git header' };
    }
    secondToken = decoded;
  } else if (restAfterFirst.length > 0 && !/\s/.test(restAfterFirst)) {
    secondToken = restAfterFirst;
  } else {
    // Handle unquoted paths containing spaces when a/<path> b/<path> match
    let matchedPair: { readonly oldTok: string; readonly newTok: string } | null = null;
    for (const markerPrefix of ['b/', 'w/', 'o/'] as const) {
      const marker = ` ${markerPrefix}`;
      let searchFrom = 0;
      while (searchFrom < trimmed.length) {
        const idx = trimmed.indexOf(marker, searchFrom);
        if (idx < 0) {
          break;
        }
        const left = trimmed.slice(0, idx);
        const right = trimmed.slice(idx + 1);
        if (GIT_PREFIX_REGEX.test(left) && GIT_PREFIX_REGEX.test(right)) {
          const leftBody = left.replace(GIT_PREFIX_REGEX, '');
          const rightBody = right.replace(GIT_PREFIX_REGEX, '');
          if (leftBody.length > 0 && leftBody === rightBody) {
            matchedPair = { oldTok: left, newTok: right };
            break;
          }
        }
        searchFrom = idx + 1;
      }
      if (matchedPair !== null) {
        break;
      }
    }
    if (matchedPair === null) {
      return { ok: false, reason: 'Ambiguous diff --git header paths' };
    }
    firstToken = matchedPair.oldTok;
    secondToken = matchedPair.newTok;
  }

  return {
    ok: true,
    oldPath: stripGitDiffPrefix(firstToken),
    newPath: stripGitDiffPrefix(secondToken),
  };
}

function parseHeaderPathToken(rawRest: string): string | null | undefined {
  const trimmed = rawRest.trimStart();
  if (trimmed.length === 0) {
    return undefined;
  }
  const tabIdx = trimmed.indexOf('\t');
  const candidate = (tabIdx >= 0 ? trimmed.slice(0, tabIdx) : trimmed).trimEnd();
  if (candidate.startsWith('"')) {
    const decoded = decodeGitQuotedToken(candidate);
    if (decoded === null) {
      return undefined;
    }
    return stripGitDiffPrefix(decoded);
  }
  if (candidate === '/dev/null') {
    return null;
  }
  return stripGitDiffPrefix(candidate);
}

function parseUnifiedDiffSections(
  unifiedDiff: string,
):
  | { readonly ok: true; readonly sections: readonly ParsedDiffFileSection[] }
  | { readonly ok: false; readonly reason: string } {
  if (unifiedDiff.includes('\0')) {
    return { ok: false, reason: 'diff_contains_null_byte' };
  }
  if (unifiedDiff.trim().length === 0) {
    return { ok: true, sections: [] };
  }

  const normalizedNewlines = unifiedDiff.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = normalizedNewlines.split('\n');
  if (normalizedNewlines.endsWith('\n') && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const sections: ParsedDiffFileSection[] = [];
  let currentSection: ParsedDiffFileSection | null = null;
  let currentHunkOps: ParsedHunkOp[] | null = null;
  let currentHunkHeader: {
    readonly oldStart: number;
    readonly oldCount: number;
    readonly newStart: number;
    readonly newCount: number;
  } | null = null;
  let oldRemaining = 0;
  let newRemaining = 0;

  const finalizeHunk = (): string | null => {
    if (currentHunkHeader === null || currentHunkOps === null) {
      return null;
    }
    if (oldRemaining !== 0 || newRemaining !== 0) {
      return 'unbalanced_unified_diff_hunk';
    }
    if (currentSection === null) {
      return 'hunk_without_file_header';
    }
    currentSection.hunks.push({
      ...currentHunkHeader,
      ops: currentHunkOps,
    });
    currentHunkHeader = null;
    currentHunkOps = null;
    return null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (currentHunkHeader !== null && currentHunkOps !== null) {
      if (line === '\\ No newline at end of file') {
        const lastOp = currentHunkOps[currentHunkOps.length - 1];
        if (lastOp === undefined) {
          return { ok: false, reason: 'malformed_unified_diff_no_newline_marker' };
        }
        lastOp.noNewlineAtEof = true;
        continue;
      }

      if (oldRemaining > 0 || newRemaining > 0) {
        if (line.startsWith('-')) {
          if (oldRemaining <= 0) {
            return { ok: false, reason: 'malformed_unified_diff_extra_delete_line' };
          }
          currentHunkOps.push({ kind: '-', text: line.slice(1), noNewlineAtEof: false });
          oldRemaining -= 1;
          continue;
        }
        if (line.startsWith('+')) {
          if (newRemaining <= 0) {
            return { ok: false, reason: 'malformed_unified_diff_extra_add_line' };
          }
          currentHunkOps.push({ kind: '+', text: line.slice(1), noNewlineAtEof: false });
          newRemaining -= 1;
          continue;
        }
        if (line.startsWith(' ')) {
          if (oldRemaining <= 0 || newRemaining <= 0) {
            return { ok: false, reason: 'malformed_unified_diff_extra_context_line' };
          }
          currentHunkOps.push({ kind: ' ', text: line.slice(1), noNewlineAtEof: false });
          oldRemaining -= 1;
          newRemaining -= 1;
          continue;
        }
        if (line === '' && oldRemaining > 0 && newRemaining > 0) {
          currentHunkOps.push({ kind: ' ', text: '', noNewlineAtEof: false });
          oldRemaining -= 1;
          newRemaining -= 1;
          continue;
        }
        return { ok: false, reason: `malformed_unified_diff_hunk_line:${i + 1}` };
      }

      // Hunk counts reached 0; finalize current hunk before handling next header/hunk
      const err = finalizeHunk();
      if (err !== null) {
        return { ok: false, reason: err };
      }
    }

    if (line.startsWith('diff --git ')) {
      const pair = parseDiffGitPair(line.slice('diff --git '.length));
      if (!pair.ok) {
        return { ok: false, reason: pair.reason };
      }
      currentSection = {
        oldPath: pair.oldPath,
        newPath: pair.newPath,
        isRename: false,
        isCopy: false,
        hunks: [],
      };
      sections.push(currentSection);
      continue;
    }

    if (line === 'GIT binary patch' || /^Binary files .+ differ$/.test(line)) {
      return { ok: false, reason: 'binary_patch_forbidden' };
    }

    if (line.startsWith('--- ')) {
      const parsed = parseHeaderPathToken(line.slice(4));
      if (parsed === undefined) {
        return { ok: false, reason: 'malformed_unified_diff_old_path_header' };
      }
      if (currentSection === null || currentSection.hunks.length > 0) {
        currentSection = {
          oldPath: parsed,
          newPath: undefined,
          isRename: false,
          isCopy: false,
          hunks: [],
        };
        sections.push(currentSection);
      } else {
        currentSection.oldPath = parsed;
      }
      continue;
    }

    if (line.startsWith('+++ ')) {
      const parsed = parseHeaderPathToken(line.slice(4));
      if (parsed === undefined) {
        return { ok: false, reason: 'malformed_unified_diff_new_path_header' };
      }
      if (currentSection === null) {
        currentSection = {
          oldPath: undefined,
          newPath: parsed,
          isRename: false,
          isCopy: false,
          hunks: [],
        };
        sections.push(currentSection);
      } else {
        currentSection.newPath = parsed;
      }
      continue;
    }

    if (line.startsWith('rename from ')) {
      const parsed = parseHeaderPathToken(line.slice('rename from '.length));
      if (parsed === undefined || parsed === null) {
        return { ok: false, reason: 'malformed_rename_from_header' };
      }
      if (currentSection === null) {
        currentSection = {
          oldPath: parsed,
          newPath: undefined,
          isRename: true,
          isCopy: false,
          hunks: [],
        };
        sections.push(currentSection);
      } else {
        currentSection.oldPath = parsed;
        currentSection.isRename = true;
      }
      continue;
    }

    if (line.startsWith('rename to ')) {
      const parsed = parseHeaderPathToken(line.slice('rename to '.length));
      if (parsed === undefined || parsed === null) {
        return { ok: false, reason: 'malformed_rename_to_header' };
      }
      if (currentSection === null) {
        return { ok: false, reason: 'rename_to_without_diff_section' };
      }
      currentSection.newPath = parsed;
      currentSection.isRename = true;
      continue;
    }

    if (line.startsWith('copy from ')) {
      const parsed = parseHeaderPathToken(line.slice('copy from '.length));
      if (parsed === undefined || parsed === null) {
        return { ok: false, reason: 'malformed_copy_from_header' };
      }
      if (currentSection !== null) {
        currentSection.oldPath = parsed;
        currentSection.isCopy = true;
      }
      continue;
    }

    if (line.startsWith('copy to ')) {
      const parsed = parseHeaderPathToken(line.slice('copy to '.length));
      if (parsed === undefined || parsed === null) {
        return { ok: false, reason: 'malformed_copy_to_header' };
      }
      if (currentSection !== null) {
        currentSection.newPath = parsed;
        currentSection.isCopy = true;
      }
      continue;
    }

    if (line.startsWith('@@')) {
      const match = UNIFIED_HUNK_HEADER_REGEX.exec(line);
      if (match === null) {
        return { ok: false, reason: `malformed_unified_diff_hunk_header:${i + 1}` };
      }
      if (currentSection === null) {
        return { ok: false, reason: 'hunk_without_file_header' };
      }
      const oldStart = Number.parseInt(match[1]!, 10);
      const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3]!, 10);
      const newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
      currentHunkHeader = { oldStart, oldCount, newStart, newCount };
      currentHunkOps = [];
      oldRemaining = oldCount;
      newRemaining = newCount;
      continue;
    }

    // Standard git extended metadata lines outside hunks
    if (
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('index ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('dissimilarity index ') ||
      line === ''
    ) {
      continue;
    }

    return { ok: false, reason: `unexpected_line_outside_hunk:${i + 1}` };
  }

  const finalErr = finalizeHunk();
  if (finalErr !== null) {
    return { ok: false, reason: finalErr };
  }

  return { ok: true, sections };
}

function splitBaselineLines(text: string): {
  readonly lines: readonly string[];
  readonly hadTrailingNewline: boolean;
} {
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  if (normalized.length === 0) {
    return { lines: [], hadTrailingNewline: false };
  }
  const hadTrailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (hadTrailingNewline) {
    lines.pop();
  }
  return { lines, hadTrailingNewline };
}

function applyHunksToBaseline(
  baselineText: string,
  hunks: readonly ParsedHunk[],
): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly reason: string } {
  const { lines: baselineLines, hadTrailingNewline: baselineHadNewline } =
    splitBaselineLines(baselineText);
  const outLines: string[] = [];
  let cursor = 0;
  let lastTouchedAtEof = false;
  let lastAddedHadNoNewline = false;

  for (const hunk of hunks) {
    const startIdx =
      hunk.oldCount === 0
        ? baselineLines.length === 0 && hunk.oldStart === 1
          ? 0
          : hunk.oldStart
        : hunk.oldStart - 1;

    if (startIdx < cursor || startIdx > baselineLines.length) {
      return {
        ok: false,
        reason: `hunk_out_of_bounds(oldStart=${hunk.oldStart},oldCount=${hunk.oldCount},cursor=${cursor},baselineLines=${baselineLines.length})`,
      };
    }

    while (cursor < startIdx) {
      outLines.push(baselineLines[cursor]!);
      cursor += 1;
    }

    for (const op of hunk.ops) {
      if (op.kind === ' ') {
        if (cursor >= baselineLines.length || baselineLines[cursor] !== op.text) {
          return {
            ok: false,
            reason: `hunk_context_mismatch_at_line_${cursor + 1}`,
          };
        }
        outLines.push(op.text);
        cursor += 1;
        lastAddedHadNoNewline = op.noNewlineAtEof;
      } else if (op.kind === '-') {
        if (cursor >= baselineLines.length || baselineLines[cursor] !== op.text) {
          return {
            ok: false,
            reason: `hunk_delete_mismatch_at_line_${cursor + 1}`,
          };
        }
        cursor += 1;
      } else {
        outLines.push(op.text);
        lastAddedHadNoNewline = op.noNewlineAtEof;
      }
    }

    lastTouchedAtEof = cursor === baselineLines.length;
  }

  let copiedTail = false;
  while (cursor < baselineLines.length) {
    outLines.push(baselineLines[cursor]!);
    cursor += 1;
    copiedTail = true;
  }

  if (outLines.length === 0) {
    return { ok: true, content: '' };
  }

  const trailingNewline = copiedTail
    ? baselineHadNewline
    : lastTouchedAtEof
      ? !lastAddedHadNoNewline
      : true;

  return {
    ok: true,
    content: outLines.join('\n') + (trailingNewline ? '\n' : ''),
  };
}

function isStrictlyInsideRepo(realRepoRoot: string, candidateAbs: string): boolean {
  const rel =
    process.platform === 'win32'
      ? relative(realRepoRoot.toLowerCase(), candidateAbs.toLowerCase())
      : relative(realRepoRoot, candidateAbs);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function readRepoFileIfExists(
  realRepoRoot: string,
  relPosixPath: string,
): Promise<string | null> {
  const validated = normalizeRepoRelativePathStrict(relPosixPath);
  if (!validated.ok) {
    return null;
  }
  const absPath = resolve(realRepoRoot, ...validated.normalized.split('/'));
  if (!isStrictlyInsideRepo(realRepoRoot, absPath)) {
    return null;
  }
  try {
    const st = await lstat(absPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    const realTarget = await realpath(absPath);
    if (!isStrictlyInsideRepo(realRepoRoot, realTarget)) {
      return null;
    }
    return await readFile(realTarget, 'utf8');
  } catch {
    return null;
  }
}

function collectProtectedDomainsForCandidatePath(
  normalizedPath: string,
): readonly ProtectedEvolutionDomain[] {
  const domains = new Set<ProtectedEvolutionDomain>();
  const lower = normalizedPath.toLowerCase();
  const underscored = lower.replaceAll('-', '_');

  // Consult authoritative @opc/domain firewall & M7 domain matcher first
  try {
    const domainRes = inspectSystemPatchFirewallAndAst({
      unifiedDiff: '',
      extraTouchedPaths: [normalizedPath],
      lineageTargetRefs: [normalizedPath],
      lineageClosureComplete: true,
      mutexGroup: 'protected-path-probe',
      overlappingMutexRolloutCount: 0,
      combinedRegressionPassed: false,
    });
    for (const d of domainRes.violatedDomains) {
      if (PROTECTED_EVOLUTION_DOMAIN_SET.has(d)) {
        domains.add(d as ProtectedEvolutionDomain);
      }
    }
  } catch {
    domains.add('evolution_firewall');
  }

  try {
    const impact = analyzePatchEvolutionImpact({ touchedPaths: [normalizedPath] });
    if (!impact.allowed && impact.violatedDomains !== undefined) {
      for (const d of impact.violatedDomains) {
        domains.add(d);
      }
    }
  } catch {
    domains.add('evolution_firewall');
  }

  // Enforce explicit PROTECTED_SELF_RD_PATHS rules as defense-in-depth
  for (const protectedEntry of PROTECTED_SELF_RD_PATHS) {
    const normEntry = protectedEntry.toLowerCase();
    if (normEntry.endsWith('/')) {
      if (lower.startsWith(normEntry) || lower === normEntry.slice(0, -1)) {
        if (normEntry.includes('kernel') || normEntry.includes('shared')) {
          domains.add('kernel');
        } else if (normEntry.includes('migrations')) {
          domains.add('kernel');
          domains.add('authz_policy');
          domains.add('budget_ledger');
        } else {
          domains.add('evolution_firewall');
        }
      }
    } else if (lower === normEntry || lower.endsWith(`/${normEntry}`)) {
      if (normEntry.includes('holdout')) {
        domains.add('holdout_dataset');
      } else if (normEntry.includes('commands') || normEntry.includes('authorization')) {
        domains.add('authz_policy');
      } else {
        domains.add('evolution_firewall');
      }
    }
  }

  if (
    /(?:^|\/)(?:\.git|\.github|\.env(?:\.[^/]+)?|dockerfile|docker-compose[^/]*|scripts)(?:\/|$)/i.test(
      lower,
    ) ||
    underscored.includes('ast_import_analyzer') ||
    underscored.includes('staging_ci_pipeline') ||
    underscored.includes('canary_rollback') ||
    underscored.includes('self_diagnosis')
  ) {
    domains.add('evolution_firewall');
  }

  return [...domains].sort(compareCodeUnits);
}

function getFileExtensionLower(relPosixPath: string): string {
  return posix.extname(relPosixPath).toLowerCase();
}

function scriptKindForExtension(ext: string): ts.ScriptKind {
  switch (ext) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.jsx':
      return ts.ScriptKind.JSX;
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function tryEvaluateStaticStringExpr(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isParenthesizedExpression(node)) {
    return tryEvaluateStaticStringExpr(node.expression);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = tryEvaluateStaticStringExpr(node.left);
    const right = tryEvaluateStaticStringExpr(node.right);
    if (left !== null && right !== null) {
      return left + right;
    }
    return null;
  }
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const part = tryEvaluateStaticStringExpr(span.expression);
      if (part === null) {
        return null;
      }
      out += part + span.literal.text;
    }
    return out;
  }
  return null;
}

function isInsideTypePosition(node: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (ts.isTypeNode(curr) || ts.isInterfaceDeclaration(curr) || ts.isTypeAliasDeclaration(curr)) {
      return true;
    }
    if (ts.isHeritageClause(curr) && curr.token === ts.SyntaxKind.ImplementsKeyword) {
      return true;
    }
    curr = curr.parent;
  }
  return false;
}

function isPropertyOrMemberNamePosition(id: ts.Identifier): boolean {
  const p = id.parent;
  if (p === undefined) {
    return false;
  }
  if (
    (ts.isPropertyAssignment(p) ||
      ts.isPropertySignature(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isMethodSignature(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p) ||
      ts.isEnumMember(p)) &&
    p.name === id
  ) {
    return true;
  }
  if (ts.isBindingElement(p) && p.propertyName === id) {
    return true;
  }
  if (ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) {
    if (p.label === id) {
      return true;
    }
  }
  if (ts.isPropertyAccessExpression(p) && p.name === id) {
    return true;
  }
  if (ts.isImportSpecifier(p) && p.propertyName === id) {
    return true;
  }
  if (ts.isExportSpecifier(p) && p.propertyName === id) {
    return true;
  }
  return false;
}

function getPropertyAccessChainNames(expr: ts.Expression): readonly string[] | null {
  if (ts.isIdentifier(expr)) {
    return [expr.text];
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const base = getPropertyAccessChainNames(expr.expression);
    return base !== null ? [...base, expr.name.text] : null;
  }
  if (ts.isElementAccessExpression(expr)) {
    const base = getPropertyAccessChainNames(expr.expression);
    const key = tryEvaluateStaticStringExpr(expr.argumentExpression);
    return base !== null && key !== null ? [...base, key] : null;
  }
  if (ts.isParenthesizedExpression(expr)) {
    return getPropertyAccessChainNames(expr.expression);
  }
  return null;
}

function inspectTypeScriptAst(
  relPath: string,
  sourceText: string,
): {
  readonly staticSpecifiers: readonly { readonly specifier: string; readonly line: number }[];
  readonly violations: readonly AstViolation[];
  readonly syntaxErrors: readonly string[];
} {
  const ext = getFileExtensionLower(relPath);
  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForExtension(ext),
  );
  const rawLines = sourceText.split(/\r\n|\n|\r/);
  const staticSpecifiers: { readonly specifier: string; readonly line: number }[] = [];
  const violations: AstViolation[] = [];
  const syntaxErrors: string[] = [];
  const seenViolations = new Set<string>();

  const lineInfo = (pos: number): { readonly line: number; readonly snippet: string } => {
    const lc = sourceFile.getLineAndCharacterOfPosition(Math.max(0, pos));
    const line = lc.line + 1;
    const raw = rawLines[lc.line] ?? '';
    return { line, snippet: formatSnippet(raw) || relPath };
  };

  const pushViolation = (pos: number, rule: string, fallbackSnippet?: string): void => {
    const { line, snippet } = lineInfo(pos);
    const effectiveSnippet = snippet.length > 0 ? snippet : fallbackSnippet ?? rule;
    const dedup = `${line}\0${rule}\0${effectiveSnippet}`;
    if (seenViolations.has(dedup)) {
      return;
    }
    seenViolations.add(dedup);
    violations.push({
      line,
      rule,
      snippet: effectiveSnippet,
      path: relPath,
    });
  };

  const parseDiags = (
    sourceFile as unknown as { readonly parseDiagnostics?: readonly ts.Diagnostic[] }
  ).parseDiagnostics;
  if (parseDiags !== undefined && parseDiags.length > 0) {
    for (const diag of parseDiags) {
      const msg = ts.flattenDiagnosticMessageText(diag.messageText, ' ');
      syntaxErrors.push(`typescript_syntax_error:${relPath}:${msg}`);
      pushViolation(diag.start ?? 0, 'syntax_error', msg);
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        staticSpecifiers.push({
          specifier: node.moduleSpecifier.text,
          line: lineInfo(node.getStart(sourceFile)).line,
        });
      } else {
        pushViolation(node.getStart(sourceFile), 'forbidden_dynamic_import_or_require');
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        staticSpecifiers.push({
          specifier: node.moduleSpecifier.text,
          line: lineInfo(node.getStart(sourceFile)).line,
        });
      } else {
        pushViolation(node.getStart(sourceFile), 'forbidden_dynamic_import_or_require');
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const expr = node.moduleReference.expression;
      if (ts.isStringLiteral(expr)) {
        staticSpecifiers.push({
          specifier: expr.text,
          line: lineInfo(node.getStart(sourceFile)).line,
        });
      } else {
        pushViolation(node.getStart(sourceFile), 'forbidden_dynamic_import_or_require');
      }
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        pushViolation(node.getStart(sourceFile), 'forbidden_dynamic_import_or_require');
        if (node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0]!)) {
          staticSpecifiers.push({
            specifier: node.arguments[0]!.text,
            line: lineInfo(node.getStart(sourceFile)).line,
          });
        }
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        if (node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]!)) {
          staticSpecifiers.push({
            specifier: node.arguments[0]!.text,
            line: lineInfo(node.getStart(sourceFile)).line,
          });
        } else {
          pushViolation(node.getStart(sourceFile), 'forbidden_dynamic_import_or_require');
        }
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
        pushViolation(node.getStart(sourceFile), 'forbidden_eval_or_function_constructor');
      } else if (
        ts.isIdentifier(node.expression) &&
        STANDALONE_DESTRUCTIVE_FS_CALLS.has(node.expression.text)
      ) {
        pushViolation(node.getStart(sourceFile), 'forbidden_destructive_fs_api');
      } else {
        const chain = getPropertyAccessChainNames(node.expression);
        if (chain !== null && chain.length >= 2) {
          const root = chain[0]!;
          const last = chain[chain.length - 1]!;
          if (root === 'require') {
            pushViolation(node.getStart(sourceFile), 'forbidden_process_or_require_escape');
          } else if (
            (root === 'fs' || root === 'fsPromises') &&
            (DESTRUCTIVE_FS_METHOD_NAMES.has(last) || chain[1] === 'promises')
          ) {
            pushViolation(node.getStart(sourceFile), 'forbidden_destructive_fs_api');
          } else if (root === 'child_process' || root === 'vm') {
            pushViolation(node.getStart(sourceFile), 'forbidden_process_or_require_escape');
          } else if (root === 'Reflect' && (last === 'construct' || last === 'get')) {
            const firstArg = node.arguments[0];
            const secondArg = node.arguments[1];
            const firstName =
              firstArg !== undefined && ts.isIdentifier(firstArg) ? firstArg.text : null;
            const secondKey =
              secondArg !== undefined ? tryEvaluateStaticStringExpr(secondArg) : null;
            if (
              firstName === 'Function' ||
              firstName === 'process' ||
              (firstName !== null &&
                DANGEROUS_GLOBALS.has(firstName) &&
                (secondKey === null || DANGEROUS_GLOBAL_PROPERTIES.has(secondKey)))
            ) {
              pushViolation(
                node.getStart(sourceFile),
                firstName === 'Function' || secondKey === 'eval' || secondKey === 'Function'
                  ? 'forbidden_eval_or_function_constructor'
                  : 'forbidden_process_or_require_escape',
              );
            }
          }
        }
      }
    } else if (ts.isNewExpression(node)) {
      const chain = getPropertyAccessChainNames(node.expression);
      if (
        (ts.isIdentifier(node.expression) && node.expression.text === 'Function') ||
        (chain !== null &&
          (chain[chain.length - 1] === 'Function' ||
            (chain[0] === 'vm' && chain[1] === 'Script')))
      ) {
        pushViolation(node.getStart(sourceFile), 'forbidden_eval_or_function_constructor');
      }
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const propName = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : tryEvaluateStaticStringExpr(node.argumentExpression);

      if (propName === 'constructor') {
        const inner = node.expression;
        const innerProp = ts.isPropertyAccessExpression(inner)
          ? inner.name.text
          : ts.isElementAccessExpression(inner)
            ? tryEvaluateStaticStringExpr(inner.argumentExpression)
            : ts.isIdentifier(inner)
              ? inner.text
              : null;
        if (innerProp === 'constructor' || innerProp === 'Function') {
          pushViolation(node.getStart(sourceFile), 'forbidden_eval_or_function_constructor');
        }
      }

      if (ts.isIdentifier(node.expression) && DANGEROUS_GLOBALS.has(node.expression.text)) {
        if (propName === null || DANGEROUS_GLOBAL_PROPERTIES.has(propName)) {
          const rule =
            propName === 'eval' || propName === 'Function'
              ? 'forbidden_eval_or_function_constructor'
              : 'forbidden_process_or_require_escape';
          pushViolation(node.getStart(sourceFile), rule);
        }
      }

      if (ts.isIdentifier(node.expression) && node.expression.text === 'process') {
        if (propName === 'env') {
          pushViolation(node.getStart(sourceFile), 'forbidden_process_env_access');
        } else {
          pushViolation(node.getStart(sourceFile), 'forbidden_process_or_require_escape');
        }
      }

      if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        pushViolation(node.getStart(sourceFile), 'forbidden_process_or_require_escape');
      }
    } else if (ts.isIdentifier(node) && !isInsideTypePosition(node)) {
      if (!isPropertyOrMemberNamePosition(node)) {
        if (node.text === 'eval') {
          pushViolation(node.getStart(sourceFile), 'forbidden_eval_or_function_constructor');
        } else if (node.text === 'process') {
          const p = node.parent;
          const isEnvDestructure =
            p !== undefined &&
            ts.isVariableDeclaration(p) &&
            p.initializer === node &&
            ts.isObjectBindingPattern(p.name) &&
            p.name.elements.some((el) => {
              const boundName = el.propertyName ?? el.name;
              return ts.isIdentifier(boundName) && boundName.text === 'env';
            });
          const isPropertyAccessHandled =
            p !== undefined &&
            (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) &&
            p.expression === node;
          if (!isPropertyAccessHandled) {
            pushViolation(
              node.getStart(sourceFile),
              isEnvDestructure ? 'forbidden_process_env_access' : 'forbidden_process_or_require_escape',
            );
          }
        } else if (node.text === 'require') {
          const p = node.parent;
          const isCallExpr = p !== undefined && ts.isCallExpression(p) && p.expression === node;
          const isPropAccess =
            p !== undefined &&
            (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) &&
            p.expression === node;
          if (!isCallExpr && !isPropAccess) {
            pushViolation(node.getStart(sourceFile), 'forbidden_process_or_require_escape');
          }
        } else if (node.text === 'Function') {
          const p = node.parent;
          const isDirectCallOrNew =
            p !== undefined &&
            ((ts.isCallExpression(p) && p.expression === node) ||
              (ts.isNewExpression(p) && p.expression === node));
          const isPropAccessOnFn =
            p !== undefined &&
            (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) &&
            p.expression === node;
          const isValueUsage =
            p !== undefined &&
            (ts.isVariableDeclaration(p) && p.initializer === node ||
              ts.isBinaryExpression(p) && p.right === node ||
              ts.isCallExpression(p) && p.arguments.includes(node));
          if (!isDirectCallOrNew && !isPropAccessOnFn && isValueUsage) {
            pushViolation(node.getStart(sourceFile), 'forbidden_eval_or_function_constructor');
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  ts.forEachChild(sourceFile, visit);
  return { staticSpecifiers, violations, syntaxErrors };
}

function parsePythonAstReport(raw: string): PythonAstReport | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj['ok'] !== 'boolean') {
      return null;
    }
    if (!Array.isArray(obj['imports']) || !Array.isArray(obj['violations'])) {
      return null;
    }
    return obj as unknown as PythonAstReport;
  } catch {
    return null;
  }
}

async function inspectPythonAstInSandbox(
  relPath: string,
  sourceText: string,
  sandboxRunner: SandboxRunnerPort | undefined,
): Promise<{
  readonly ok: boolean;
  readonly imports: readonly PythonExtractedImport[];
  readonly violations: readonly AstViolation[];
  readonly errors: readonly string[];
}> {
  if (sandboxRunner === undefined) {
    return {
      ok: false,
      imports: [],
      violations: [
        {
          line: 1,
          rule: 'python_ast_sandbox_runner_required',
          snippet: relPath,
          path: relPath,
        },
      ],
      errors: [`python_ast_sandbox_runner_required:${relPath}`],
    };
  }

  const runId = `ast_${createHash('sha256').update(relPath).digest('hex').slice(0, 12)}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let res;
  try {
    res = await sandboxRunner.run({
      runId,
      image: DEFAULT_PYTHON_AST_IMAGE,
      command: ['python3', '/input/ast_extract.py'],
      inputFiles: {
        'ast_extract.py': PYTHON_AST_EXTRACTOR_SCRIPT,
        'candidate.py': sourceText,
      },
      outputFilePaths: ['ast_report.json'],
      env: {},
      networkMode: 'none',
      timeoutMs: DEFAULT_PYTHON_AST_TIMEOUT_MS,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      imports: [],
      violations: [
        {
          line: 1,
          rule: 'python_ast_parser_failed',
          snippet: formatSnippet(msg),
          path: relPath,
        },
      ],
      errors: [`python_ast_parser_failed:${relPath}:${msg}`],
    };
  }

  if (res.timedOut || res.exitCode !== 0) {
    return {
      ok: false,
      imports: [],
      violations: [
        {
          line: 1,
          rule: 'python_ast_parser_failed',
          snippet: formatSnippet(res.stderr || res.stdout || `exitCode=${String(res.exitCode)}`),
          path: relPath,
        },
      ],
      errors: [
        `python_ast_parser_failed:${relPath}:${res.timedOut ? 'timed_out' : `exit_${String(res.exitCode)}`}`,
      ],
    };
  }

  const rawReport = res.outputs['ast_report.json'];
  if (rawReport === undefined) {
    return {
      ok: false,
      imports: [],
      violations: [
        {
          line: 1,
          rule: 'python_ast_parser_failed',
          snippet: 'Missing /output/ast_report.json',
          path: relPath,
        },
      ],
      errors: [`python_ast_report_missing:${relPath}`],
    };
  }

  const report = parsePythonAstReport(rawReport);
  if (report === null) {
    return {
      ok: false,
      imports: [],
      violations: [
        {
          line: 1,
          rule: 'python_ast_parser_failed',
          snippet: 'Malformed /output/ast_report.json',
          path: relPath,
        },
      ],
      errors: [`python_ast_report_malformed:${relPath}`],
    };
  }

  const violations: AstViolation[] = report.violations.map((v) => ({
    line: v.line,
    rule: v.rule,
    snippet: v.snippet,
    path: relPath,
  }));
  const errors: string[] = [];

  if (!report.ok || report.syntaxError !== null) {
    const line = report.syntaxError?.lineno ?? 1;
    const msg = report.syntaxError?.msg ?? 'Python syntax error';
    const snip = report.syntaxError?.snippet ?? msg;
    violations.push({
      line,
      rule: 'syntax_error',
      snippet: formatSnippet(snip),
      path: relPath,
    });
    errors.push(`python_syntax_error:${relPath}:${line}:${msg}`);
  }

  return {
    ok: report.ok && report.syntaxError === null,
    imports: report.imports,
    violations,
    errors,
  };
}

function buildTsExtensionCandidates(baseRelPosix: string): readonly string[] {
  const candidates: string[] = [];
  const push = (p: string): void => {
    if (!candidates.includes(p)) {
      candidates.push(p);
    }
  };

  if (baseRelPosix.endsWith('.js')) {
    const stem = baseRelPosix.slice(0, -3);
    push(`${stem}.ts`);
    push(`${stem}.tsx`);
    push(`${stem}.mts`);
    push(`${stem}.cts`);
    push(baseRelPosix);
  } else if (baseRelPosix.endsWith('.jsx')) {
    const stem = baseRelPosix.slice(0, -4);
    push(`${stem}.tsx`);
    push(baseRelPosix);
  } else if (baseRelPosix.endsWith('.mjs')) {
    const stem = baseRelPosix.slice(0, -4);
    push(`${stem}.mts`);
    push(baseRelPosix);
  } else if (baseRelPosix.endsWith('.cjs')) {
    const stem = baseRelPosix.slice(0, -4);
    push(`${stem}.cts`);
    push(baseRelPosix);
  } else if (
    baseRelPosix.endsWith('.ts') ||
    baseRelPosix.endsWith('.tsx') ||
    baseRelPosix.endsWith('.mts') ||
    baseRelPosix.endsWith('.cts') ||
    baseRelPosix.endsWith('.json')
  ) {
    push(baseRelPosix);
  } else {
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json']) {
      push(`${baseRelPosix}${ext}`);
    }
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']) {
      push(`${baseRelPosix}/index${ext}`);
    }
  }
  return candidates;
}

/**
 * Single authoritative multi-file candidate-tree AST & transitive import graph firewall (`B4 F-004`).
 * - Reconstructs the full candidate file overlay by applying all unified-diff hunks onto baseline files.
 * - Parses ALL candidate and reachable TypeScript/JavaScript files via `ts.createSourceFile` (fail-closed on syntax errors).
 * - Parses ALL candidate and reachable Python files via `ast.parse` inside an offline `networkMode: 'none'` Docker sandbox (`sandboxRunner`), with ZERO regex fallback.
 * - Traverses the transitive import graph up to `4096` nodes against the candidate overlay FIRST before disk, blocking any protected path, dynamic import, unresolved relative/workspace/non-stdlib import, syntax error, or BFS overflow.
 */
export async function analyzeCandidateTreeImportFirewall(
  input: CandidateTreeImportFirewallInput,
): Promise<CandidateTreeImportFirewallResult> {
  if (typeof input.repoRootDir !== 'string' || input.repoRootDir.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'repoRootDir must be a non-empty directory path');
  }
  if (typeof input.unifiedDiff !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'unifiedDiff must be a string');
  }
  if (!Array.isArray(input.touchedPaths)) {
    throw new OpcError('VALIDATION_ERROR', 'touchedPaths must be an array');
  }

  const maxGraphNodes =
    input.maxGraphNodes !== undefined
      ? Math.max(1, Math.min(MAX_IMPORT_GRAPH_NODES, Math.trunc(input.maxGraphNodes)))
      : MAX_IMPORT_GRAPH_NODES;

  const reasons: string[] = [];
  const reasonSet = new Set<string>();
  const addReason = (reason: string): void => {
    if (!reasonSet.has(reason)) {
      reasonSet.add(reason);
      reasons.push(reason);
    }
  };

  const violatedDomains = new Set<string>();
  const astViolations: AstViolation[] = [];
  const astViolationDedup = new Set<string>();
  const addAstViolation = (v: AstViolation): void => {
    const key = `${v.path ?? ''}\0${v.line}\0${v.rule}\0${v.snippet}`;
    if (!astViolationDedup.has(key)) {
      astViolationDedup.add(key);
      astViolations.push(v);
    }
  };

  const unresolvedImports: UnresolvedImportEntry[] = [];
  const protectedDependencies: ProtectedDependencyEntry[] = [];
  const protectedDepDedup = new Set<string>();

  const recordProtectedDependency = (
    fromPath: string | null,
    resolvedPath: string,
    domains: readonly ProtectedEvolutionDomain[],
  ): void => {
    for (const d of domains) {
      violatedDomains.add(d);
    }
    const key = `${fromPath ?? '<root>'}\0${resolvedPath}`;
    if (!protectedDepDedup.has(key)) {
      protectedDepDedup.add(key);
      protectedDependencies.push({ fromPath, resolvedPath, domains });
    }
    addReason(`protected_dependency:${resolvedPath}`);
  };

  let realRepoRoot: string;
  try {
    realRepoRoot = await realpath(input.repoRootDir);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    addReason(`invalid_repo_root:${msg}`);
    return {
      firewallPassed: false,
      allowed: false,
      code: 'FORBIDDEN',
      touchedPaths: [],
      visitedNodes: [],
      violatedDomains: [],
      astViolations: [],
      unresolvedImports: [],
      protectedDependencies: [],
      reasons,
      graphOverflowed: false,
      nodeCount: 0,
    };
  }

  // Normalize baselineFileOverrides
  const baselineOverrides = new Map<string, string>();
  if (input.baselineFileOverrides !== undefined) {
    for (const [rawKey, rawVal] of Object.entries(input.baselineFileOverrides)) {
      const norm = normalizeRepoRelativePathStrict(rawKey);
      if (!norm.ok) {
        addReason(`invalid_baseline_override_path:${norm.reason}`);
        continue;
      }
      if (typeof rawVal !== 'string') {
        addReason(`invalid_baseline_override_content:${norm.normalized}`);
        continue;
      }
      baselineOverrides.set(norm.normalized, rawVal);
    }
  }

  const candidateOverlay = new Map<string, string>();
  const deletedPaths = new Set<string>();
  const normalizedTouched: string[] = [];
  const seenTouched = new Set<string>();
  const addTouched = (p: string): void => {
    if (!seenTouched.has(p)) {
      seenTouched.add(p);
      normalizedTouched.push(p);
    }
  };

  for (const rawPath of input.touchedPaths) {
    const norm = normalizeRepoRelativePathStrict(rawPath);
    if (!norm.ok) {
      addReason(`invalid_touched_path:${norm.reason}`);
      continue;
    }
    addTouched(norm.normalized);
    const domains = collectProtectedDomainsForCandidatePath(norm.normalized);
    if (domains.length > 0) {
      recordProtectedDependency(null, norm.normalized, domains);
    }
  }

  const parsedDiff = parseUnifiedDiffSections(input.unifiedDiff);
  if (!parsedDiff.ok) {
    addReason(`diff_parse_failed:${parsedDiff.reason}`);
    return {
      firewallPassed: false,
      allowed: false,
      code: 'FORBIDDEN',
      touchedPaths: normalizedTouched,
      visitedNodes: [],
      violatedDomains: [...violatedDomains].sort(compareCodeUnits),
      astViolations,
      unresolvedImports,
      protectedDependencies,
      reasons,
      graphOverflowed: false,
      nodeCount: 0,
    };
  }

  const diffTouchedFiles: string[] = [];

  for (const section of parsedDiff.sections) {
    let normOld: string | null = null;
    let normNew: string | null = null;

    if (typeof section.oldPath === 'string') {
      const check = normalizeRepoRelativePathStrict(section.oldPath);
      if (!check.ok) {
        addReason(`invalid_diff_old_path:${check.reason}`);
        continue;
      }
      normOld = check.normalized;
      addTouched(normOld);
      const oldDomains = collectProtectedDomainsForCandidatePath(normOld);
      if (oldDomains.length > 0) {
        recordProtectedDependency(null, normOld, oldDomains);
      }
    }

    if (typeof section.newPath === 'string') {
      const check = normalizeRepoRelativePathStrict(section.newPath);
      if (!check.ok) {
        addReason(`invalid_diff_new_path:${check.reason}`);
        continue;
      }
      normNew = check.normalized;
      addTouched(normNew);
      const newDomains = collectProtectedDomainsForCandidatePath(normNew);
      if (newDomains.length > 0) {
        recordProtectedDependency(null, normNew, newDomains);
      }
    }

    if (section.newPath === null && normOld !== null) {
      // Deletion
      const baselineContent =
        candidateOverlay.get(normOld) ??
        baselineOverrides.get(normOld) ??
        (await readRepoFileIfExists(realRepoRoot, normOld));
      if (baselineContent === null) {
        addReason(`missing_baseline_file_for_deletion:${normOld}`);
        continue;
      }
      if (section.hunks.length > 0) {
        const applied = applyHunksToBaseline(baselineContent, section.hunks);
        if (!applied.ok) {
          addReason(`hunk_application_failed:${normOld}:${applied.reason}`);
          continue;
        }
      }
      deletedPaths.add(normOld);
      candidateOverlay.delete(normOld);
      continue;
    }

    const targetPath = normNew ?? normOld;
    if (targetPath === null) {
      addReason('diff_section_missing_target_path');
      continue;
    }

    let baselineContent = '';
    if (section.oldPath !== null && normOld !== null) {
      const sourcePath = normOld;
      const loaded =
        candidateOverlay.get(sourcePath) ??
        baselineOverrides.get(sourcePath) ??
        (await readRepoFileIfExists(realRepoRoot, sourcePath));
      if (loaded === null) {
        addReason(`missing_baseline_file_for_patch:${sourcePath}`);
        continue;
      }
      baselineContent = loaded;
    } else if (section.oldPath === undefined) {
      addReason(`diff_section_missing_source_header:${targetPath}`);
      continue;
    }

    if (section.isRename && normOld !== null && normOld !== targetPath) {
      deletedPaths.add(normOld);
      candidateOverlay.delete(normOld);
    }

    if (section.hunks.length === 0) {
      if (section.isRename || section.isCopy) {
        candidateOverlay.set(targetPath, baselineContent);
        deletedPaths.delete(targetPath);
        diffTouchedFiles.push(targetPath);
      } else {
        addReason(`diff_section_missing_hunks:${targetPath}`);
      }
      continue;
    }

    const applied = applyHunksToBaseline(baselineContent, section.hunks);
    if (!applied.ok) {
      addReason(`hunk_application_failed:${targetPath}:${applied.reason}`);
      continue;
    }

    deletedPaths.delete(targetPath);
    candidateOverlay.set(targetPath, applied.content);
    diffTouchedFiles.push(targetPath);
  }

  const loadCandidateOrRepoFile = async (relPosixPath: string): Promise<string | null> => {
    if (deletedPaths.has(relPosixPath)) {
      return null;
    }
    const overlaid = candidateOverlay.get(relPosixPath);
    if (overlaid !== undefined) {
      return overlaid;
    }
    const overridden = baselineOverrides.get(relPosixPath);
    if (overridden !== undefined) {
      return overridden;
    }
    return await readRepoFileIfExists(realRepoRoot, relPosixPath);
  };

  const resolveCandidateFromPaths = async (
    candidates: readonly string[],
  ): Promise<{ readonly path: string; readonly content: string } | null> => {
    // Pass 1: candidateOverlay FIRST across all candidates
    for (const c of candidates) {
      if (deletedPaths.has(c)) {
        continue;
      }
      const overlaid = candidateOverlay.get(c);
      if (overlaid !== undefined) {
        return { path: c, content: overlaid };
      }
    }
    // Pass 2: baselineFileOverrides
    for (const c of candidates) {
      if (deletedPaths.has(c)) {
        continue;
      }
      const overridden = baselineOverrides.get(c);
      if (overridden !== undefined) {
        return { path: c, content: overridden };
      }
    }
    // Pass 3: repository disk under realRepoRoot
    for (const c of candidates) {
      if (deletedPaths.has(c)) {
        continue;
      }
      const disk = await readRepoFileIfExists(realRepoRoot, c);
      if (disk !== null) {
        return { path: c, content: disk };
      }
    }
    return null;
  };

  const resolveTsSpecifier = async (
    fromPath: string,
    specifier: string,
  ): Promise<
    | { readonly kind: 'external_safe' }
    | { readonly kind: 'resolved'; readonly path: string; readonly content: string }
    | { readonly kind: 'blocked'; readonly rule: string; readonly reason: string }
    | { readonly kind: 'unresolved'; readonly reason: string }
  > => {
    const trimmed = specifier.trim();
    const lower = trimmed.toLowerCase().replaceAll('\\', '/');
    if (trimmed.length === 0) {
      return { kind: 'blocked', rule: 'forbidden_import_specifier', reason: 'empty_import_specifier' };
    }

    for (const banned of FORBIDDEN_EXACT_IMPORT_PACKAGES) {
      if (lower === banned || lower.startsWith(`${banned}/`)) {
        // Also resolve @opc/* if workspace package so protected domain is recorded
        if (lower.startsWith('@opc/')) {
          const pkg = lower.slice('@opc/'.length).split('/')[0] ?? '';
          if (pkg === 'kernel' || pkg === 'shared') {
            violatedDomains.add('kernel');
          } else if (pkg === 'domain' || pkg === 'evolution') {
            violatedDomains.add('evolution_firewall');
          }
        }
        return {
          kind: 'blocked',
          rule: 'forbidden_import_specifier',
          reason: `forbidden_package_import:${trimmed}`,
        };
      }
    }

    if (lower.startsWith('node:')) {
      if (SAFE_NODE_BUILTIN_SPECS.has(lower)) {
        return { kind: 'external_safe' };
      }
      return {
        kind: 'blocked',
        rule: 'forbidden_import_specifier',
        reason: `forbidden_node_builtin:${trimmed}`,
      };
    }

    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('#')) {
      return {
        kind: 'blocked',
        rule: 'forbidden_import_specifier',
        reason: `forbidden_import_scheme_or_absolute:${trimmed}`,
      };
    }

    if (trimmed.startsWith('./') || trimmed.startsWith('../')) {
      if (PERCENT_ENCODING_REGEX.test(trimmed) || trimmed.includes('%') || trimmed.includes('\\')) {
        return {
          kind: 'blocked',
          rule: 'forbidden_import_specifier',
          reason: `invalid_relative_import_specifier:${trimmed}`,
        };
      }
      const joined = posix.normalize(posix.join(posix.dirname(fromPath), trimmed));
      if (joined === '..' || joined.startsWith('../') || joined.startsWith('/')) {
        return {
          kind: 'blocked',
          rule: 'forbidden_relative_protected_import',
          reason: `relative_import_escapes_repo_root:${trimmed}`,
        };
      }
      const norm = normalizeRepoRelativePathStrict(joined);
      if (!norm.ok) {
        return {
          kind: 'blocked',
          rule: 'forbidden_relative_protected_import',
          reason: norm.reason,
        };
      }
      const candidates = buildTsExtensionCandidates(norm.normalized);
      const resolved = await resolveCandidateFromPaths(candidates);
      if (resolved === null) {
        return {
          kind: 'unresolved',
          reason: `unresolved_relative_import:${trimmed}`,
        };
      }
      return { kind: 'resolved', path: resolved.path, content: resolved.content };
    }

    if (lower.startsWith('@opc/')) {
      const rest = trimmed.slice('@opc/'.length);
      const slashIdx = rest.indexOf('/');
      const pkgName = (slashIdx >= 0 ? rest.slice(0, slashIdx) : rest).trim();
      const subpath = slashIdx >= 0 ? rest.slice(slashIdx + 1).trim() : '';
      if (
        pkgName.length === 0 ||
        pkgName.includes('..') ||
        subpath.includes('..') ||
        PERCENT_ENCODING_REGEX.test(rest)
      ) {
        return {
          kind: 'blocked',
          rule: 'forbidden_import_specifier',
          reason: `invalid_workspace_import:${trimmed}`,
        };
      }

      const rawBases =
        subpath.length === 0
          ? [
              `packages/${pkgName}/src/index`,
              `apps/${pkgName}/src/index`,
              `packages/${pkgName}/index`,
            ]
          : [
              `packages/${pkgName}/src/${subpath}`,
              `packages/${pkgName}/${subpath}`,
              `apps/${pkgName}/src/${subpath}`,
              `apps/${pkgName}/${subpath}`,
            ];

      const candidates: string[] = [];
      for (const base of rawBases) {
        const norm = normalizeRepoRelativePathStrict(base);
        if (norm.ok) {
          for (const c of buildTsExtensionCandidates(norm.normalized)) {
            if (!candidates.includes(c)) {
              candidates.push(c);
            }
          }
        }
      }

      const resolved = await resolveCandidateFromPaths(candidates);
      if (resolved === null) {
        return {
          kind: 'unresolved',
          reason: `unresolved_workspace_import:${trimmed}`,
        };
      }
      return { kind: 'resolved', path: resolved.path, content: resolved.content };
    }

    if (
      lower.startsWith('packages/') ||
      lower.startsWith('apps/') ||
      lower.startsWith('migrations/') ||
      lower.startsWith('tools/')
    ) {
      const norm = normalizeRepoRelativePathStrict(trimmed);
      if (!norm.ok) {
        return { kind: 'blocked', rule: 'forbidden_import_specifier', reason: norm.reason };
      }
      const resolved = await resolveCandidateFromPaths(buildTsExtensionCandidates(norm.normalized));
      if (resolved === null) {
        return { kind: 'unresolved', reason: `unresolved_repo_import:${trimmed}` };
      }
      return { kind: 'resolved', path: resolved.path, content: resolved.content };
    }

    if (SAFE_NODE_BUILTIN_SPECS.has(lower)) {
      return { kind: 'external_safe' };
    }

    const pkgRoot = lower.startsWith('@')
      ? lower.split('/').slice(0, 2).join('/')
      : lower.split('/')[0] ?? '';
    if (SAFE_EXTERNAL_NPM_PACKAGES.has(pkgRoot)) {
      return { kind: 'external_safe' };
    }

    return {
      kind: 'unresolved',
      reason: `unresolved_or_unapproved_package_import:${trimmed}`,
    };
  };

  const resolvePythonImport = async (
    fromPath: string,
    imp: PythonExtractedImport,
  ): Promise<
    | { readonly kind: 'external_safe' }
    | { readonly kind: 'resolved'; readonly paths: readonly string[] }
    | { readonly kind: 'blocked'; readonly rule: string; readonly reason: string }
    | { readonly kind: 'unresolved'; readonly reason: string }
  > => {
    const mod = imp.module.trim();
    const lowerMod = mod.toLowerCase();
    const topMod = lowerMod.split('.')[0] ?? '';

    if (imp.level === 0) {
      if (FORBIDDEN_PYTHON_MODULES.has(topMod)) {
        return {
          kind: 'blocked',
          rule: 'forbidden_import_specifier',
          reason: `forbidden_python_module:${mod}`,
        };
      }
      if (lowerMod.startsWith('asyncio.subprocess') || imp.names.some((n) => n.includes('subprocess'))) {
        return {
          kind: 'blocked',
          rule: 'forbidden_import_specifier',
          reason: `forbidden_python_subprocess:${mod}`,
        };
      }
      if (imp.isStdlib && SAFE_PYTHON_STDLIB_ALLOWLIST.has(topMod)) {
        return { kind: 'external_safe' };
      }
      if (imp.isStdlib) {
        return {
          kind: 'blocked',
          rule: 'forbidden_import_specifier',
          reason: `unapproved_python_stdlib_module:${mod}`,
        };
      }
    }

    // Relative or non-stdlib Python module: MUST resolve in candidateOverlay / repoRootDir
    const baseDirParts = posix.dirname(fromPath) === '.' ? [] : posix.dirname(fromPath).split('/');
    let searchDirParts: string[];
    if (imp.level > 0) {
      const levelsUp = imp.level - 1;
      if (levelsUp > baseDirParts.length) {
        return {
          kind: 'blocked',
          rule: 'forbidden_relative_protected_import',
          reason: `python_relative_import_escapes_repo_root:${'.'.repeat(imp.level)}${mod}`,
        };
      }
      searchDirParts = baseDirParts.slice(0, baseDirParts.length - levelsUp);
    } else {
      searchDirParts = baseDirParts;
    }

    const searchBases: string[] = [];
    if (imp.level > 0) {
      searchBases.push(searchDirParts.join('/'));
    } else {
      if (searchDirParts.length > 0) {
        searchBases.push(searchDirParts.join('/'));
      }
      searchBases.push('');
    }

    const modSegments = mod.length > 0 ? mod.split('.').filter((s) => s.length > 0) : [];
    const candidateGroups: (readonly string[])[] = [];

    if (modSegments.length > 0) {
      const relModPath = modSegments.join('/');
      const group: string[] = [];
      for (const base of searchBases) {
        const prefix = base.length > 0 ? `${base}/${relModPath}` : relModPath;
        const normPy = normalizeRepoRelativePathStrict(`${prefix}.py`);
        const normInit = normalizeRepoRelativePathStrict(`${prefix}/__init__.py`);
        if (normPy.ok) {
          group.push(normPy.normalized);
        }
        if (normInit.ok) {
          group.push(normInit.normalized);
        }
      }
      if (group.length > 0) {
        candidateGroups.push(group);
      }
    } else {
      // e.g. `from . import helper`
      for (const importedName of imp.names) {
        if (importedName === '*') {
          const pkgInitGroup: string[] = [];
          for (const base of searchBases) {
            const p = base.length > 0 ? `${base}/__init__.py` : '__init__.py';
            const normInit = normalizeRepoRelativePathStrict(p);
            if (normInit.ok) {
              pkgInitGroup.push(normInit.normalized);
            }
          }
          if (pkgInitGroup.length > 0) {
            candidateGroups.push(pkgInitGroup);
          }
          continue;
        }
        const itemGroup: string[] = [];
        for (const base of searchBases) {
          const prefix = base.length > 0 ? `${base}/${importedName}` : importedName;
          const normPy = normalizeRepoRelativePathStrict(`${prefix}.py`);
          const normInit = normalizeRepoRelativePathStrict(`${prefix}/__init__.py`);
          if (normPy.ok) {
            itemGroup.push(normPy.normalized);
          }
          if (normInit.ok) {
            itemGroup.push(normInit.normalized);
          }
        }
        if (itemGroup.length > 0) {
          candidateGroups.push(itemGroup);
        }
      }
    }

    const resolvedPaths: string[] = [];
    for (const group of candidateGroups) {
      const hit = await resolveCandidateFromPaths(group);
      if (hit !== null) {
        resolvedPaths.push(hit.path);
      } else if (modSegments.length === 0 && searchBases.length > 0) {
        // Fallback: `from . import symbol` defined inside `__init__.py`
        const initHit = await resolveCandidateFromPaths(
          searchBases
            .map((b) => normalizeRepoRelativePathStrict(b.length > 0 ? `${b}/__init__.py` : '__init__.py'))
            .filter((n): n is { readonly ok: true; readonly normalized: string } => n.ok)
            .map((n) => n.normalized),
        );
        if (initHit !== null) {
          resolvedPaths.push(initHit.path);
        } else {
          return {
            kind: 'unresolved',
            reason: `unresolved_python_import:${'.'.repeat(imp.level)}${mod}`,
          };
        }
      } else {
        return {
          kind: 'unresolved',
          reason: `unresolved_python_import:${'.'.repeat(imp.level)}${mod}`,
        };
      }
    }

    if (resolvedPaths.length === 0) {
      return {
        kind: 'unresolved',
        reason: `unresolved_python_import:${'.'.repeat(imp.level)}${mod}`,
      };
    }

    return { kind: 'resolved', paths: resolvedPaths };
  };

  // BFS traversal starting from all candidate-touched & diff-modified files
  const queue: string[] = [];
  const visitedSet = new Set<string>();
  const visitedOrder: string[] = [];
  let graphOverflowed = false;

  const enqueueNode = (relPath: string): void => {
    if (visitedSet.has(relPath)) {
      return;
    }
    if (visitedSet.size >= maxGraphNodes) {
      graphOverflowed = true;
      addReason(`import_graph_max_nodes_exceeded:${maxGraphNodes}`);
      return;
    }
    visitedSet.add(relPath);
    visitedOrder.push(relPath);
    queue.push(relPath);
  };

  for (const p of [...normalizedTouched, ...diffTouchedFiles]) {
    if (!deletedPaths.has(p)) {
      enqueueNode(p);
    }
  }

  let cursor = 0;
  while (cursor < queue.length && !graphOverflowed) {
    const currentPath = queue[cursor]!;
    cursor += 1;

    const protectedDomains = collectProtectedDomainsForCandidatePath(currentPath);
    const isDirectDiffNode = candidateOverlay.has(currentPath);
    if (protectedDomains.length > 0) {
      recordProtectedDependency(null, currentPath, protectedDomains);
      if (!isDirectDiffNode) {
        continue;
      }
    }

    const content = await loadCandidateOrRepoFile(currentPath);
    if (content === null) {
      addReason(`missing_candidate_file:${currentPath}`);
      continue;
    }

    const ext = getFileExtensionLower(currentPath);
    if (FORBIDDEN_SCRIPT_OR_BINARY_EXTENSIONS.has(ext)) {
      addReason(`forbidden_executable_or_binary_extension:${currentPath}`);
      continue;
    }

    if (ext === '.json') {
      try {
        JSON.parse(content);
      } catch {
        addAstViolation({
          line: 1,
          rule: 'syntax_error',
          snippet: 'Invalid JSON file',
          path: currentPath,
        });
        addReason(`json_syntax_error:${currentPath}`);
      }
      continue;
    }

    if (ext === '.py') {
      const pyRes = await inspectPythonAstInSandbox(currentPath, content, input.sandboxRunner);
      for (const v of pyRes.violations) {
        addAstViolation(v);
      }
      for (const err of pyRes.errors) {
        addReason(err);
      }
      if (!pyRes.ok) {
        addReason(`python_ast_check_failed:${currentPath}`);
      }

      for (const imp of pyRes.imports) {
        const resolved = await resolvePythonImport(currentPath, imp);
        if (resolved.kind === 'external_safe') {
          continue;
        }
        if (resolved.kind === 'blocked') {
          addAstViolation({
            line: imp.line,
            rule: resolved.rule,
            snippet: imp.module || imp.names.join(', '),
            path: currentPath,
          });
          addReason(resolved.reason);
          continue;
        }
        if (resolved.kind === 'unresolved') {
          unresolvedImports.push({
            fromPath: currentPath,
            specifier: `${'.'.repeat(imp.level)}${imp.module || imp.names.join(',')}`,
            reason: resolved.reason,
          });
          addAstViolation({
            line: imp.line,
            rule: 'unresolved_import_specifier',
            snippet: imp.module || imp.names.join(', '),
            path: currentPath,
          });
          addReason(resolved.reason);
          continue;
        }

        for (const targetPath of resolved.paths) {
          const targetDomains = collectProtectedDomainsForCandidatePath(targetPath);
          if (targetDomains.length > 0) {
            addAstViolation({
              line: imp.line,
              rule: 'forbidden_relative_protected_import',
              snippet: `${imp.module || imp.names.join(', ')} -> ${targetPath}`,
              path: currentPath,
            });
            recordProtectedDependency(currentPath, targetPath, targetDomains);
          } else {
            enqueueNode(targetPath);
          }
        }
      }
      continue;
    }

    if (TS_JS_EXTENSIONS.has(ext)) {
      const tsRes = inspectTypeScriptAst(currentPath, content);
      for (const v of tsRes.violations) {
        addAstViolation(v);
      }
      for (const err of tsRes.syntaxErrors) {
        addReason(err);
      }

      for (const spec of tsRes.staticSpecifiers) {
        const resolved = await resolveTsSpecifier(currentPath, spec.specifier);
        if (resolved.kind === 'external_safe') {
          continue;
        }
        if (resolved.kind === 'blocked') {
          addAstViolation({
            line: spec.line,
            rule: resolved.rule,
            snippet: spec.specifier,
            path: currentPath,
          });
          addReason(resolved.reason);
          continue;
        }
        if (resolved.kind === 'unresolved') {
          unresolvedImports.push({
            fromPath: currentPath,
            specifier: spec.specifier,
            reason: resolved.reason,
          });
          addAstViolation({
            line: spec.line,
            rule: 'unresolved_import_specifier',
            snippet: spec.specifier,
            path: currentPath,
          });
          addReason(resolved.reason);
          continue;
        }

        const targetDomains = collectProtectedDomainsForCandidatePath(resolved.path);
        if (targetDomains.length > 0) {
          addAstViolation({
            line: spec.line,
            rule: 'forbidden_relative_protected_import',
            snippet: `${spec.specifier} -> ${resolved.path}`,
            path: currentPath,
          });
          recordProtectedDependency(currentPath, resolved.path, targetDomains);
        } else {
          enqueueNode(resolved.path);
        }
      }
    }
  }

  for (const v of astViolations) {
    addReason(`ast_violation:${v.rule}`);
  }

  astViolations.sort((a, b) => {
    const pathCmp = compareCodeUnits(a.path ?? '', b.path ?? '');
    if (pathCmp !== 0) {
      return pathCmp;
    }
    if (a.line !== b.line) {
      return a.line - b.line;
    }
    return compareCodeUnits(a.rule, b.rule);
  });

  const firewallPassed =
    !graphOverflowed &&
    violatedDomains.size === 0 &&
    astViolations.length === 0 &&
    unresolvedImports.length === 0 &&
    protectedDependencies.length === 0 &&
    reasons.length === 0;

  return {
    firewallPassed,
    allowed: firewallPassed,
    code: firewallPassed ? 'OK' : 'FORBIDDEN',
    touchedPaths: normalizedTouched,
    visitedNodes: visitedOrder,
    violatedDomains: [...violatedDomains].sort(compareCodeUnits),
    astViolations,
    unresolvedImports,
    protectedDependencies,
    reasons,
    graphOverflowed,
    nodeCount: visitedOrder.length,
  };
}
