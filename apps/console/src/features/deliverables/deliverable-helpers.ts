import type {
  AcceptanceCheckDto,
  DeliverableSourceDto,
  MediaAttachmentPublicDto,
  MediaStreamTicketDto,
  TaskDeliverableStepUserDto,
  TaskDeliverablesUserDto,
  TaskDto,
} from '../../api';
import type { DeliverableFileKind } from '../../design-system/components';

export interface DeliverableEntry {
  readonly id: string;
  readonly sourceKind: 'text' | 'media';
  readonly taskId: string;
  readonly taskTitle: string;
  readonly stepId: string;
  readonly stepTitle: string;
  readonly resultId: string | null;
  readonly title: string;
  readonly kind: DeliverableFileKind;
  readonly language: string | null;
  readonly summary: string | null;
  readonly textContent: string | null;
  readonly attachment: MediaAttachmentPublicDto | null;
  readonly planVersion: number | null;
  readonly versionLabel: string | null;
  readonly verdict: string | null;
  readonly verificationNotes: string | null;
  readonly sources: readonly DeliverableSourceDto[];
  readonly acceptanceChecks: readonly AcceptanceCheckDto[];
  readonly limitations: readonly string[];
  readonly deliverableTruncated: boolean;
  readonly updatedAt: string | null;
  readonly canDownload: boolean;
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi', 'ogv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus', 'weba']);
const TABLE_EXTS = new Set(['csv', 'tsv', 'xlsx', 'xls']);
const MARKDOWN_EXTS = new Set(['md', 'mdx', 'markdown']);
const TEXT_EXTS = new Set(['txt', 'log', 'rtf']);
const CODE_EXT_LANG_MAP: Readonly<Record<string, string>> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'jsx',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  h: 'c',
  hpp: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  sql: 'sql',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  less: 'less',
  diff: 'diff',
  patch: 'diff',
  dockerfile: 'dockerfile',
  ini: 'ini',
  env: 'ini',
};

export function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

/**
 * Strictly validates that a media URL points to our authenticated same-origin `/api/media/` route.
 * Never allows arbitrary third-party URLs, protocol-relative URLs, or `javascript:`/`data:` URIs.
 */
export function isSafeSameOriginMediaUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (typeof rawUrl !== 'string') {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith('/api/media/') && !trimmed.startsWith('//')) {
    return true;
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    try {
      const parsed = new URL(trimmed, window.location.origin);
      return parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/media/');
    } catch {
      return false;
    }
  }
  return false;
}

export function isMediaTicketFresh(
  ticket: MediaStreamTicketDto | null | undefined,
  marginMs = 10_000,
): ticket is MediaStreamTicketDto {
  if (ticket === null || ticket === undefined) {
    return false;
  }
  const expMs = Date.parse(ticket.expiresAtIso);
  if (!Number.isFinite(expMs)) {
    return false;
  }
  return Date.now() + marginMs < expMs;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  }
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatDateTimeFull(iso: string | null | undefined): string {
  if (iso === undefined || iso === null || iso.trim().length === 0) {
    return '—';
  }
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) {
    return iso;
  }
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function getSafeExternalHttpUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function extractExtension(filename: string): string {
  const clean = filename.trim().split(/[?#]/)[0] ?? '';
  const lastDot = clean.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === clean.length - 1) {
    return '';
  }
  return clean.slice(lastDot + 1).toLowerCase();
}

export function inferMediaDeliverableKind(attachment: MediaAttachmentPublicDto): {
  readonly kind: DeliverableFileKind;
  readonly language: string | null;
} {
  const mime = attachment.mimeType.trim().toLowerCase();
  const ext = extractExtension(attachment.filename);

  if (mime === 'application/pdf' || mime.endsWith('/pdf') || ext === 'pdf') {
    return { kind: 'pdf', language: null };
  }
  if (mime.startsWith('image/') || attachment.mediaKind === 'image' || IMAGE_EXTS.has(ext)) {
    return { kind: 'image', language: null };
  }
  if (mime.startsWith('video/') || attachment.mediaKind === 'video' || VIDEO_EXTS.has(ext)) {
    return { kind: 'video', language: null };
  }
  if (mime.startsWith('audio/') || attachment.mediaKind === 'audio' || AUDIO_EXTS.has(ext)) {
    return { kind: 'audio', language: null };
  }
  if (
    mime === 'text/csv' ||
    mime === 'text/tab-separated-values' ||
    mime.includes('spreadsheet') ||
    mime.includes('excel') ||
    TABLE_EXTS.has(ext)
  ) {
    return { kind: 'table', language: null };
  }
  if (mime === 'text/markdown' || mime === 'text/x-markdown' || MARKDOWN_EXTS.has(ext)) {
    return { kind: 'markdown', language: null };
  }
  const codeLang = CODE_EXT_LANG_MAP[ext];
  if (codeLang !== undefined) {
    return { kind: 'code', language: codeLang };
  }
  if (
    mime === 'application/json' ||
    mime.endsWith('+json') ||
    mime.includes('javascript') ||
    mime.includes('typescript') ||
    mime === 'text/html' ||
    mime === 'text/css' ||
    mime === 'application/xml' ||
    mime === 'text/xml'
  ) {
    const inferredLang =
      mime.includes('json')
        ? 'json'
        : mime.includes('html')
          ? 'html'
          : mime.includes('css')
            ? 'css'
            : mime.includes('xml')
              ? 'xml'
              : mime.includes('typescript')
                ? 'typescript'
                : 'javascript';
    return { kind: 'code', language: inferredLang };
  }
  if (mime.startsWith('text/') || TEXT_EXTS.has(ext)) {
    return { kind: 'text', language: null };
  }
  return { kind: 'file', language: null };
}

function isCsvOrTsvText(trimmed: string): boolean {
  const lines = trimmed
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => line.trim().length > 0);
  if (lines.length < 2) {
    return false;
  }
  const first = lines[0] ?? '';
  if (first.trim().startsWith('|') || first.trim().startsWith('#') || first.trim().startsWith('- ')) {
    return false;
  }
  const delimiter = first.includes('\t') ? '\t' : first.includes(',') ? ',' : null;
  if (delimiter === null) {
    return false;
  }
  const expectedCols = first.split(delimiter).length;
  if (expectedCols < 2 || expectedCols > 40) {
    return false;
  }
  const sampleLimit = Math.min(lines.length, 20);
  for (let i = 1; i < sampleLimit; i += 1) {
    const cols = (lines[i] ?? '').split(delimiter).length;
    if (Math.abs(cols - expectedCols) > 1) {
      return false;
    }
  }
  return true;
}

function isPrimaryGfmTable(trimmed: string): boolean {
  const lines = trimmed
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 3) {
    return false;
  }
  let delimIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const prev = lines[i - 1] ?? '';
    if (
      prev.includes('|') &&
      /^\|?[\s:]*-{2,}[\s:]*(?:\|[\s:]*-{2,}[\s:]*)+\|?$/.test(line)
    ) {
      delimIdx = i;
      break;
    }
  }
  if (delimIdx === -1) {
    return false;
  }
  const tableLines = lines.filter((line) => line.includes('|')).length;
  return tableLines >= 3 && tableLines / lines.length >= 0.55;
}

function unwrapSingleFencedCodeBlock(
  trimmed: string,
): { readonly language: string | null; readonly code: string } | null {
  const lines = trimmed.replace(/\r\n/g, '\n').split('\n');
  if (lines.length < 3) {
    return null;
  }
  const firstLine = lines[0] ?? '';
  const lastLine = lines[lines.length - 1] ?? '';
  const openMatch = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+#.-]*)\s*$/.exec(firstLine);
  if (openMatch === null) {
    return null;
  }
  const fence = openMatch[1] ?? '```';
  const fenceChar = fence[0] ?? '`';
  const closeRe = new RegExp(`^ {0,3}${fenceChar === '`' ? '`' : '~'}{${fence.length},}\\s*$`);
  if (!closeRe.test(lastLine)) {
    return null;
  }
  // Ensure there is no inner closing fence before the last line
  for (let i = 1; i < lines.length - 1; i += 1) {
    if (closeRe.test(lines[i] ?? '')) {
      return null;
    }
  }
  const lang = (openMatch[2] ?? '').trim();
  return {
    language: lang.length > 0 ? lang : null,
    code: lines.slice(1, -1).join('\n'),
  };
}

function isUnifiedDiffText(trimmed: string): boolean {
  const lines = trimmed.replace(/\r\n/g, '\n').split('\n');
  let hasHunk = false;
  let hasAdd = false;
  let hasDel = false;
  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      hasHunk = true;
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      hasAdd = true;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      hasDel = true;
    }
  }
  return hasHunk && (hasAdd || hasDel);
}

function hasMarkdownFormatting(trimmed: string): boolean {
  return (
    /^ {0,3}#{1,6}\s+\S/m.test(trimmed) ||
    /\*\*[^*\n]+\*\*/.test(trimmed) ||
    /^ {0,3}[-*+]\s+\S/m.test(trimmed) ||
    /^ {0,3}\d+[.)]\s+\S/m.test(trimmed) ||
    /^ {0,3}>\s+\S/m.test(trimmed) ||
    /^ {0,3}(?:```|~~~)/m.test(trimmed) ||
    /\[[^\]]+\]\(https?:\/\/[^)]+\)/.test(trimmed) ||
    /^\|?.+\|.+\n\|?[\s:]*-{2,}[\s:]*(?:\|[\s:]*-{2,}[\s:]*)+\|?$/m.test(trimmed)
  );
}

export function inferTextDeliverableKind(
  content: string,
  title: string,
): {
  readonly kind: DeliverableFileKind;
  readonly language: string | null;
  readonly previewText: string;
} {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return { kind: 'text', language: null, previewText: '' };
  }

  // 1. Check explicit filename extension hint if title ends with a known extension
  const titleExt = extractExtension(title);
  if (TABLE_EXTS.has(titleExt)) {
    return { kind: 'table', language: null, previewText: content };
  }
  const titleCodeLang = CODE_EXT_LANG_MAP[titleExt];
  if (titleCodeLang !== undefined) {
    const unwrapped = unwrapSingleFencedCodeBlock(trimmed);
    return {
      kind: 'code',
      language: unwrapped?.language ?? titleCodeLang,
      previewText: unwrapped?.code ?? content,
    };
  }

  // 2. JSON array of objects/arrays -> table; other JSON object/array -> code (json)
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const first: unknown = parsed[0];
        if (
          (Array.isArray(first) && parsed.length >= 2) ||
          (first !== null && typeof first === 'object' && !Array.isArray(first))
        ) {
          return { kind: 'table', language: 'json', previewText: content };
        }
      }
      return { kind: 'code', language: 'json', previewText: content };
    } catch {
      // Not valid JSON; continue structural inspection
    }
  }

  // 3. Single fenced code block -> code
  const unwrappedFence = unwrapSingleFencedCodeBlock(trimmed);
  if (unwrappedFence !== null) {
    if (unwrappedFence.language === 'csv' || unwrappedFence.language === 'tsv') {
      return { kind: 'table', language: unwrappedFence.language, previewText: unwrappedFence.code };
    }
    return {
      kind: 'code',
      language: unwrappedFence.language,
      previewText: unwrappedFence.code,
    };
  }

  // 4. Unified diff -> code (diff)
  if (isUnifiedDiffText(trimmed)) {
    return { kind: 'code', language: 'diff', previewText: content };
  }

  // 5. CSV/TSV or primary GFM table -> table
  if (isCsvOrTsvText(trimmed) || isPrimaryGfmTable(trimmed)) {
    return { kind: 'table', language: null, previewText: content };
  }

  // 6. Markdown structure -> markdown
  if (MARKDOWN_EXTS.has(titleExt) || hasMarkdownFormatting(trimmed)) {
    return { kind: 'markdown', language: null, previewText: content };
  }

  return { kind: 'text', language: null, previewText: content };
}

export function buildCompactTextExcerpt(raw: string, maxLength = 180): string {
  const flattened = raw
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, '[代码块]')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (flattened.length <= maxLength) {
    return flattened;
  }
  return `${flattened.slice(0, maxLength - 1).trimEnd()}…`;
}

export function resolveStepVerdict(step: TaskDeliverableStepUserDto): string | null {
  if (step.reviewStatus !== 'NONE') {
    return step.reviewStatus;
  }
  const upper = step.status.toUpperCase();
  if (upper === 'VERIFYING') {
    return 'PENDING_REVIEW';
  }
  if (upper === 'FAILED') {
    return 'FAILED';
  }
  return null;
}

/**
 * Extracts ONLY real deliverables from hydrated user deliverables DTOs:
 * - Real text deliverables when `step.deliverableText` or `step.summary` is non-empty
 * - Real media attachments from `step.mediaDeliverables`
 * Never fabricates placeholder files or fake download entries.
 */
export function extractDeliverableEntries(
  orderedTaskIds: readonly string[],
  userDeliverablesByTask: Readonly<Record<string, TaskDeliverablesUserDto>>,
  taskById: ReadonlyMap<string, TaskDto>,
): DeliverableEntry[] {
  const entries: DeliverableEntry[] = [];

  for (const taskId of orderedTaskIds) {
    const dto = userDeliverablesByTask[taskId];
    if (dto === undefined) {
      continue;
    }
    const overviewTask = taskById.get(taskId);
    const taskTitle =
      dto.title.trim().length > 0
        ? dto.title.trim()
        : (overviewTask?.title.trim() ?? taskId);

    for (const step of dto.steps) {
      const stepTitle = step.title.trim().length > 0 ? step.title.trim() : step.stepId;
      const planVersion = step.planVersion ?? dto.planVersion ?? overviewTask?.planVersion ?? null;
      const versionLabel = planVersion !== null ? `v${planVersion}` : null;
      const verdict = resolveStepVerdict(step);
      const verificationNotes =
        typeof step.verificationNotes === 'string' && step.verificationNotes.trim().length > 0
          ? step.verificationNotes.trim()
          : null;
      const sources = step.sources ?? [];
      const acceptanceChecks = step.acceptanceChecks ?? [];
      const limitations = step.limitations ?? [];
      const updatedAt = step.submittedAtIso ?? overviewTask?.updatedAt ?? null;

      const rawDeliverableText =
        typeof step.deliverableText === 'string' && step.deliverableText.trim().length > 0
          ? step.deliverableText
          : null;
      const rawSummary =
        typeof step.summary === 'string' && step.summary.trim().length > 0
          ? step.summary.trim()
          : null;
      const primaryText = rawDeliverableText ?? rawSummary;

      if (primaryText !== null) {
        const inferred = inferTextDeliverableKind(primaryText, stepTitle);
        const cardSummary =
          rawSummary !== null
            ? buildCompactTextExcerpt(rawSummary, 180)
            : buildCompactTextExcerpt(primaryText, 180);

        entries.push({
          id: `text::${taskId}::${step.stepId}::${step.resultId ?? 'current'}`,
          sourceKind: 'text',
          taskId,
          taskTitle,
          stepId: step.stepId,
          stepTitle,
          resultId: step.resultId,
          title: stepTitle,
          kind: inferred.kind,
          language: inferred.language,
          summary: cardSummary.length > 0 ? cardSummary : null,
          textContent: inferred.previewText,
          attachment: null,
          planVersion,
          versionLabel,
          verdict,
          verificationNotes,
          sources,
          acceptanceChecks,
          limitations,
          deliverableTruncated: step.deliverableTruncated,
          updatedAt,
          canDownload: true,
        });
      }

      const mediaList = step.mediaDeliverables ?? [];
      for (const att of mediaList) {
        const inferredMedia = inferMediaDeliverableKind(att);
        const sizeLabel = formatBytes(att.byteLength);
        const attSummary =
          typeof att.summary === 'string' && att.summary.trim().length > 0
            ? att.summary.trim()
            : [sizeLabel, att.mimeType.trim()].filter((part) => part.length > 0).join(' · ') || null;

        entries.push({
          id: `media::${taskId}::${step.stepId}::${att.attachmentId}`,
          sourceKind: 'media',
          taskId,
          taskTitle,
          stepId: step.stepId,
          stepTitle,
          resultId: step.resultId,
          title: att.filename.trim().length > 0 ? att.filename.trim() : '交付附件',
          kind: inferredMedia.kind,
          language: inferredMedia.language,
          summary: attSummary,
          textContent: null,
          attachment: att,
          planVersion,
          versionLabel,
          verdict,
          verificationNotes,
          sources,
          acceptanceChecks,
          limitations,
          deliverableTruncated: false,
          updatedAt: att.createdAtIso || updatedAt,
          canDownload: true,
        });
      }
    }
  }

  return entries;
}

export function triggerTextBlobDownload(
  title: string,
  textContent: string,
  kind: DeliverableFileKind,
  language?: string | null,
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || textContent.length === 0) {
    return;
  }
  const sanitized =
    title
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 80) || 'deliverable';

  let ext = '.txt';
  let mime = 'text/plain;charset=utf-8';
  if (kind === 'markdown') {
    ext = '.md';
    mime = 'text/markdown;charset=utf-8';
  } else if (kind === 'table') {
    if (language === 'json') {
      ext = '.json';
      mime = 'application/json;charset=utf-8';
    } else {
      ext = '.csv';
      mime = 'text/csv;charset=utf-8';
    }
  } else if (kind === 'code') {
    if (language === 'json') {
      ext = '.json';
      mime = 'application/json;charset=utf-8';
    } else if (language === 'diff') {
      ext = '.diff';
    } else {
      ext = '.txt';
    }
  }

  const filename = /\.[a-z0-9]{1,8}$/i.test(sanitized) ? sanitized : `${sanitized}${ext}`;
  const blob = new Blob([textContent], { type: mime });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1500);
}

export function triggerAuthenticatedMediaDownload(downloadUrl: string, filename: string): void {
  if (typeof document === 'undefined' || !isSafeSameOriginMediaUrl(downloadUrl)) {
    return;
  }
  const anchor = document.createElement('a');
  anchor.href = downloadUrl;
  anchor.download = filename.trim().length > 0 ? filename.trim() : 'download';
  anchor.rel = 'noopener noreferrer';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

export function mapSourceKindLabel(kind: DeliverableSourceDto['kind']): string {
  switch (kind) {
    case 'attachment':
      return '输入附件';
    case 'memory':
      return '组织记忆';
    case 'execution_rag':
      return '检索依据';
    case 'upstream_step':
      return '上游步骤';
  }
}
