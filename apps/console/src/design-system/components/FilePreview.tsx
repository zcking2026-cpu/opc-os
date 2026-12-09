import { useEffect, useMemo, useRef, useState } from 'react';
import { MarkdownView } from '../../components/MarkdownView';
import { Badge } from './Badge';
import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { ErrorState } from './ErrorState';
import { LoadingState } from './LoadingState';
import './composites.css';

export type DeliverableFileKind =
  | 'markdown'
  | 'table'
  | 'pdf'
  | 'image'
  | 'video'
  | 'audio'
  | 'code'
  | 'text'
  | 'file';

export interface FilePreviewProps {
  readonly kind: DeliverableFileKind;
  readonly title: string;
  readonly textContent?: string | null | undefined;
  readonly language?: string | null | undefined;
  readonly mediaUrl?: string | null | undefined;
  readonly mimeType?: string | null | undefined;
  readonly fileSizeBytes?: number | null | undefined;
  readonly onDownload?: (() => void) | undefined;
  readonly hideDownload?: boolean | undefined;
  readonly onOpenExternal?: (() => void) | undefined;
  readonly loading?: boolean | undefined;
  readonly error?: string | null | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly className?: string | undefined;
}

const KIND_LABELS: Readonly<Record<DeliverableFileKind, string>> = {
  markdown: 'Markdown 文档',
  table: '结构化表格',
  pdf: 'PDF 文档',
  image: '图片预览',
  video: '视频预览',
  audio: '音频预览',
  code: '代码 / 差异',
  text: '纯文本',
  file: '交付文件',
};

interface ParsedTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

/**
 * Strictly permits ONLY authenticated same-origin OPC media stream URLs (/api/media/...)
 * or local in-memory blob: URLs. Never auto-loads untrusted external third-party URLs or data: URIs.
 */
function resolveSafeAuthenticatedMediaUrl(rawUrl: string | null | undefined): string | null {
  if (rawUrl === undefined || rawUrl === null) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith('blob:')) {
    return trimmed;
  }
  if (trimmed.startsWith('/api/media/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    try {
      const parsed = new URL(trimmed, window.location.origin);
      if (parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/media/')) {
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function formatFileSize(bytes: number | null | undefined): string | null {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    return null;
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

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) {
    return '—';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseDelimitedLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTabularContent(raw: string): ParsedTable | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // 1. JSON array of objects or JSON array of arrays
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const first: unknown = parsed[0];
        if (Array.isArray(first)) {
          const headers = first.map((cell, idx) => {
            const text = formatCellValue(cell).trim();
            return text.length > 0 ? text : `列 ${idx + 1}`;
          });
          if (headers.length > 0 && parsed.length >= 2) {
            const rows = parsed.slice(1).map((row) => {
              const arr = Array.isArray(row) ? row : [row];
              return headers.map((_, colIdx) => formatCellValue(arr[colIdx]));
            });
            return { headers, rows };
          }
        } else if (first !== null && typeof first === 'object') {
          const keySet = new Set<string>();
          for (const item of parsed) {
            if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
              for (const key of Object.keys(item as Record<string, unknown>)) {
                keySet.add(key);
                if (keySet.size >= 40) {
                  break;
                }
              }
            }
            if (keySet.size >= 40) {
              break;
            }
          }
          const headers = Array.from(keySet);
          if (headers.length > 0) {
            const rows = parsed.map((item) => {
              const record =
                item !== null && typeof item === 'object' && !Array.isArray(item)
                  ? (item as Record<string, unknown>)
                  : {};
              return headers.map((header) => formatCellValue(record[header]));
            });
            return { headers, rows };
          }
        }
      }
    } catch {
      // Not valid JSON; continue to CSV/TSV check
    }
  }

  // 2. CSV / TSV (ignore Markdown pipe tables so MarkdownView handles them cleanly)
  const lines = trimmed
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => line.trim().length > 0);
  if (lines.length < 2) {
    return null;
  }
  const firstLine = lines[0] ?? '';
  if (firstLine.trim().startsWith('|') || firstLine.trim().startsWith('#')) {
    return null;
  }

  const delimiter = firstLine.includes('\t') ? '\t' : firstLine.includes(',') ? ',' : null;
  if (delimiter === null) {
    return null;
  }

  const headers = parseDelimitedLine(firstLine, delimiter);
  if (headers.length < 2) {
    return null;
  }

  const rows: string[][] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const parsedRow = parseDelimitedLine(lines[i]!, delimiter);
    if (Math.abs(parsedRow.length - headers.length) > 1) {
      return null;
    }
    rows.push(headers.map((_, colIdx) => parsedRow[colIdx] ?? ''));
  }

  return { headers, rows };
}

function isDiffContent(code: string, language: string | null | undefined): boolean {
  const normalizedLang = language?.trim().toLowerCase() ?? '';
  if (normalizedLang === 'diff' || normalizedLang === 'patch') {
    return true;
  }
  const lines = code.replace(/\r\n/g, '\n').split('\n');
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
  return hasHunk || (hasAdd && hasDel);
}

function classifyDiffLine(line: string, diffMode: boolean): string {
  if (!diffMode) {
    return 'ds-code-line';
  }
  if (line.startsWith('@@')) {
    return 'ds-code-line ds-code-line--diff-hunk';
  }
  if (line.startsWith('+') && !line.startsWith('+++')) {
    return 'ds-code-line ds-code-line--diff-add';
  }
  if (line.startsWith('-') && !line.startsWith('---')) {
    return 'ds-code-line ds-code-line--diff-del';
  }
  return 'ds-code-line';
}

function downloadTextAsFile(
  title: string,
  textContent: string,
  kind: DeliverableFileKind,
  mimeType?: string | null,
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return;
  }
  const sanitizedBase =
    title
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 80) || 'deliverable';
  const defaultExt =
    kind === 'markdown' ? '.md' : kind === 'table' ? '.csv' : kind === 'code' ? '.txt' : '.txt';
  const filename = /\.[a-z0-9]{1,8}$/i.test(sanitizedBase)
    ? sanitizedBase
    : `${sanitizedBase}${defaultExt}`;
  const blob = new Blob([textContent], {
    type: mimeType && mimeType.trim().length > 0 ? mimeType : 'text/plain;charset=utf-8',
  });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1000);
}

export function FilePreview({
  kind,
  title,
  textContent,
  language,
  mediaUrl,
  mimeType,
  fileSizeBytes,
  onDownload,
  hideDownload = false,
  onOpenExternal,
  loading = false,
  error,
  onRetry,
  className,
}: FilePreviewProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const hasText = typeof textContent === 'string' && textContent.length > 0;
  const hasRawMediaUrl = typeof mediaUrl === 'string' && mediaUrl.trim().length > 0;
  const safeMediaUrl = useMemo(() => resolveSafeAuthenticatedMediaUrl(mediaUrl), [mediaUrl]);
  const isBlockedUntrustedMedia = hasRawMediaUrl && safeMediaUrl === null;
  const canDownload = !hideDownload && (onDownload !== undefined || hasText);
  const formattedSize = formatFileSize(fileSizeBytes);

  const parsedTable = useMemo(() => {
    if (kind !== 'table' || !hasText) {
      return null;
    }
    return parseTabularContent(textContent);
  }, [kind, hasText, textContent]);

  const codeLines = useMemo(() => {
    if (kind !== 'code' || !hasText) {
      return null;
    }
    const normalized = textContent.replace(/\r\n/g, '\n');
    const diffMode = isDiffContent(normalized, language);
    return {
      diffMode,
      lines: normalized.split('\n'),
    };
  }, [kind, hasText, textContent, language]);

  const handleCopy = (): void => {
    if (!hasText) {
      return;
    }
    const writeText = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText : undefined;
    if (typeof writeText !== 'function') {
      return;
    }
    void navigator.clipboard
      .writeText(textContent)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1800);
      })
      .catch(() => {
        // Ignore clipboard denial silently
      });
  };

  const handleDownload = (): void => {
    if (onDownload !== undefined) {
      onDownload();
      return;
    }
    if (hasText) {
      downloadTextAsFile(title, textContent, kind, mimeType);
    }
  };

  const rootClasses = ['ds-file-preview', className?.trim() ?? ''].filter(Boolean).join(' ');
  const isFlushBody =
    !loading &&
    !(typeof error === 'string' && error.trim().length > 0) &&
    kind === 'code' &&
    codeLines !== null;

  const renderContent = () => {
    if (loading) {
      return <LoadingState label="正在加载交付内容预览…" />;
    }

    if (typeof error === 'string' && error.trim().length > 0) {
      return (
        <ErrorState
          title="预览加载失败"
          message={error.trim()}
          {...(onRetry !== undefined ? { onRetry } : {})}
        />
      );
    }

    switch (kind) {
      case 'markdown':
        if (!hasText) {
          return <EmptyState title="暂无文档正文" description="该交付成果尚未生成可预览的文本内容。" />;
        }
        return <MarkdownView content={textContent} />;

      case 'table':
        if (!hasText) {
          return <EmptyState title="暂无表格数据" description="该数据表当前没有可展示的行记录。" />;
        }
        if (parsedTable !== null) {
          return (
            <div className="ds-file-preview-table-wrap">
              <table className="ds-file-preview-table">
                <thead>
                  <tr>
                    {parsedTable.headers.map((header, idx) => (
                      <th key={`th-${idx}`} scope="col">
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {parsedTable.rows.map((row, rIdx) => (
                    <tr key={`tr-${rIdx}`}>
                      {row.map((cell, cIdx) => (
                        <td key={`td-${rIdx}-${cIdx}`}>{cell}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return <MarkdownView content={textContent} />;

      case 'code':
        if (codeLines === null) {
          return <EmptyState title="暂无代码内容" description="当前文件不包含可预览的代码文本。" />;
        }
        return (
          <div className="ds-file-preview-code-wrap">
            <pre className="ds-file-preview-code">
              <code>
                {codeLines.lines.map((line, idx) => (
                  <span key={`line-${idx}`} className={classifyDiffLine(line, codeLines.diffMode)}>
                    <span className="ds-code-line-no" aria-hidden="true">
                      {idx + 1}
                    </span>
                    <span className="ds-code-line-text">{line.length > 0 ? line : ' '}</span>
                  </span>
                ))}
              </code>
            </pre>
          </div>
        );

      case 'text':
        if (!hasText) {
          return <EmptyState title="暂无文本内容" description="当前交付物不包含可预览的文本。" />;
        }
        return <pre className="ds-file-preview-text">{textContent}</pre>;

      case 'image':
        if (isBlockedUntrustedMedia) {
          return (
            <div className="ds-file-preview-notice" role="status">
              为保障安全，系统不会自动加载未经认证的外部图片地址。仅支持通过 OPC 受控流式凭据加载工作空间附件。
            </div>
          );
        }
        if (safeMediaUrl === null) {
          return <EmptyState title="图片暂不可预览" description="尚未获取到受控媒体预览凭据。" />;
        }
        return (
          <div className="ds-file-preview-media">
            <img src={safeMediaUrl} alt={title} className="ds-file-preview-img" loading="lazy" />
          </div>
        );

      case 'video':
        if (isBlockedUntrustedMedia) {
          return (
            <div className="ds-file-preview-notice" role="status">
              为保障安全，系统不会自动加载未经认证的外部视频地址。
            </div>
          );
        }
        if (safeMediaUrl === null) {
          return <EmptyState title="视频暂不可预览" description="尚未获取到受控媒体预览凭据。" />;
        }
        return (
          <div className="ds-file-preview-media">
            <video controls preload="metadata" src={safeMediaUrl} className="ds-file-preview-video" />
          </div>
        );

      case 'audio':
        if (isBlockedUntrustedMedia) {
          return (
            <div className="ds-file-preview-notice" role="status">
              为保障安全，系统不会自动加载未经认证的外部音频地址。
            </div>
          );
        }
        if (safeMediaUrl === null) {
          return <EmptyState title="音频暂不可预览" description="尚未获取到受控媒体预览凭据。" />;
        }
        return (
          <div className="ds-file-preview-media">
            <audio controls preload="metadata" src={safeMediaUrl} className="ds-file-preview-audio" />
          </div>
        );

      case 'pdf':
        if (isBlockedUntrustedMedia) {
          return (
            <div className="ds-file-preview-notice" role="status">
              为保障安全，系统不会自动嵌入未经认证的外部 PDF 链接。
            </div>
          );
        }
        if (safeMediaUrl === null && !hasText) {
          return <EmptyState title="PDF 暂不可预览" description="当前未获取到受控 PDF 预览地址。" />;
        }
        return (
          <div className="ds-file-preview-pdf-card">
            <h4 className="ds-file-preview-pdf-title">{title}</h4>
            <p className="ds-file-preview-pdf-desc">
              PDF 文档已通过工作空间受控通道校验，可在新标签页安全查看完整排版，或下载到本地审阅。
            </p>
            <div className="ds-file-preview-actions">
              {safeMediaUrl !== null && (
                <a
                  href={safeMediaUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ds-btn ds-btn--primary ds-btn--sm"
                >
                  新标签页打开 PDF
                </a>
              )}
              {onOpenExternal !== undefined && safeMediaUrl === null && (
                <Button variant="primary" size="sm" onClick={onOpenExternal}>
                  打开 PDF
                </Button>
              )}
              {canDownload && (
                <Button variant="secondary" size="sm" onClick={handleDownload}>
                  下载文件
                </Button>
              )}
            </div>
          </div>
        );

      case 'file':
        if (hasText) {
          return <pre className="ds-file-preview-text">{textContent}</pre>;
        }
        return (
          <div className="ds-file-preview-generic-card">
            <h4 className="ds-file-preview-pdf-title">{title}</h4>
            <p className="ds-file-preview-pdf-desc">
              该文件类型暂不支持行内渲染
              {mimeType ? `（类型：${mimeType}）` : ''}
              {formattedSize ? `，大小 ${formattedSize}` : ''}。
            </p>
            {canDownload && (
              <Button variant="secondary" size="sm" onClick={handleDownload}>
                下载文件
              </Button>
            )}
          </div>
        );
    }
  };

  return (
    <section className={rootClasses} aria-label={`文件预览：${title}`}>
      <header className="ds-file-preview-header">
        <div className="ds-file-preview-title-wrap">
          <Badge tone={kind === 'code' ? 'info' : kind === 'table' ? 'success' : 'neutral'} size="sm">
            {KIND_LABELS[kind]}
          </Badge>
          {language !== undefined && language !== null && language.trim().length > 0 && (
            <Badge tone="neutral" size="sm">
              {language.trim()}
            </Badge>
          )}
          <h3 className="ds-file-preview-title">{title}</h3>
          <div className="ds-file-preview-meta">
            {formattedSize !== null && <span>{formattedSize}</span>}
            {mimeType !== undefined && mimeType !== null && mimeType.trim().length > 0 && (
              <span>{mimeType.trim()}</span>
            )}
          </div>
        </div>

        <div className="ds-file-preview-actions">
          {hasText && (kind === 'code' || kind === 'markdown' || kind === 'text' || kind === 'table') && (
            <Button variant="ghost" size="sm" onClick={handleCopy}>
              {copied ? '已复制' : '复制内容'}
            </Button>
          )}
          {onOpenExternal !== undefined && kind !== 'pdf' && (
            <Button variant="ghost" size="sm" onClick={onOpenExternal}>
              新窗口打开
            </Button>
          )}
          {kind === 'pdf' && safeMediaUrl !== null && (
            <a
              href={safeMediaUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="ds-btn ds-btn--ghost ds-btn--sm"
            >
              新标签页打开
            </a>
          )}
          {canDownload && (
            <Button variant="secondary" size="sm" onClick={handleDownload}>
              下载
            </Button>
          )}
        </div>
      </header>

      <div className={`ds-file-preview-body${isFlushBody ? ' ds-file-preview-body--flush' : ''}`}>
        {renderContent()}
      </div>
    </section>
  );
}
