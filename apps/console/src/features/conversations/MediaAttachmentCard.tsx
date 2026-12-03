import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import {
  issueMediaStreamTicketApi,
  type MediaAttachmentPublicDto,
  type MediaStreamTicketDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { Badge, Button } from '../../design-system/components';
import {
  formatChineseTime,
  formatFileSize,
  getMediaKindLabel,
  isAbortError,
  isPdfAttachment,
  isSafeMediaUrl,
  isTicketFresh,
} from './conversation-types';

export interface MediaAttachmentCardProps {
  readonly attachment: MediaAttachmentPublicDto;
  readonly variant: 'chat' | 'input' | 'deliverable';
  readonly className?: string;
}

function triggerBrowserDownload(url: string, filename: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Lazy-loaded authenticated OPC media attachment card.
 *
 * Security & Session Isolation Invariant (INV-7):
 * - Inline <img>/<video>/<audio> loads ONLY via short-lived same-origin stream tickets
 *   gated by IntersectionObserver (rootMargin: 220px 0px) and scoped to `sessionGen`.
 * - A playback / content 401 on an inline media element triggers ONLY a single bounded
 *   local ticket renewal and NEVER calls `handleUnauthorized()`.
 * - A Bearer 401 returned directly by `POST /api/media/:id/stream-ticket` DOES invoke
 *   `handleUnauthorized()`.
 */
export function MediaAttachmentCard({
  attachment,
  variant,
  className,
}: MediaAttachmentCardProps) {
  const { token, sessionGen, handleUnauthorized } = useAuth();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const ticketAbortRef = useRef<AbortController | null>(null);
  const ticketRef = useRef<MediaStreamTicketDto | null>(null);
  const retriedMediaRef = useRef<boolean>(false);
  const sessionGenRef = useRef<number>(sessionGen);
  sessionGenRef.current = sessionGen;

  const [visible, setVisible] = useState<boolean>(
    () => typeof IntersectionObserver === 'undefined',
  );
  const [ticket, setTicket] = useState<MediaStreamTicketDto | null>(null);
  const [loadingTicket, setLoadingTicket] = useState<boolean>(false);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [mediaFailed, setMediaFailed] = useState<boolean>(false);
  const [actionBusy, setActionBusy] = useState<boolean>(false);

  const isPlayableInline =
    attachment.mediaKind === 'image' ||
    attachment.mediaKind === 'video' ||
    attachment.mediaKind === 'audio';

  const requestTicket = useCallback(async (): Promise<MediaStreamTicketDto | null> => {
    const reqGen = sessionGenRef.current;
    if (token.trim().length === 0) {
      return null;
    }
    ticketAbortRef.current?.abort();
    const controller = new AbortController();
    ticketAbortRef.current = controller;

    setLoadingTicket(true);
    setTicketError(null);
    setMediaFailed(false);

    try {
      const issued = await issueMediaStreamTicketApi(
        token,
        attachment.attachmentId,
        controller.signal,
      );
      if (reqGen !== sessionGenRef.current || controller.signal.aborted) {
        return null;
      }
      if (!isSafeMediaUrl(issued.url) || !isSafeMediaUrl(issued.downloadUrl)) {
        setTicketError('媒体预览链接无效，请稍后重试。');
        return null;
      }
      ticketRef.current = issued;
      setTicket(issued);
      return issued;
    } catch (err: unknown) {
      if (reqGen !== sessionGenRef.current || controller.signal.aborted || isAbortError(err)) {
        return null;
      }
      // Bearer API 401 on stream-ticket issuance invalidates session
      if (isUnauthorizedApiError(err)) {
        handleUnauthorized();
        return null;
      }
      setTicketError('媒体预览暂不可用，可点击重试或直接下载。');
      return null;
    } finally {
      if (ticketAbortRef.current === controller) {
        ticketAbortRef.current = null;
      }
      if (reqGen === sessionGenRef.current) {
        setLoadingTicket(false);
      }
    }
  }, [attachment.attachmentId, handleUnauthorized, token]);

  useEffect(() => {
    const el = containerRef.current;
    if (el === null || visible || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '220px 0px', threshold: 0.01 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  // Reset ticket cache strictly on attachment, token, or sessionGen change
  useEffect(() => {
    ticketAbortRef.current?.abort();
    ticketAbortRef.current = null;
    ticketRef.current = null;
    retriedMediaRef.current = false;
    setTicket(null);
    setTicketError(null);
    setMediaFailed(false);
  }, [attachment.attachmentId, token, sessionGen]);

  useEffect(() => {
    if (!visible || !isPlayableInline || token.trim().length === 0) {
      return;
    }
    if (ticketRef.current !== null) {
      return;
    }
    void requestTicket();
    return () => {
      ticketAbortRef.current?.abort();
      ticketAbortRef.current = null;
    };
  }, [isPlayableInline, requestTicket, token, visible, sessionGen]);

  useEffect(() => {
    return () => {
      ticketAbortRef.current?.abort();
      ticketAbortRef.current = null;
    };
  }, []);

  // INV-7: Media content 401 / playback error triggers ONLY a single local ticket renewal.
  // Never invokes handleUnauthorized() here.
  const handleMediaElementError = useCallback((): void => {
    if (!retriedMediaRef.current) {
      retriedMediaRef.current = true;
      void requestTicket();
      return;
    }
    setMediaFailed(true);
  }, [requestTicket]);

  const handleDownloadAction = useCallback(
    async (e?: MouseEvent<HTMLAnchorElement | HTMLButtonElement>): Promise<void> => {
      if (e !== undefined && isTicketFresh(ticketRef.current)) {
        return;
      }
      e?.preventDefault();
      if (actionBusy) {
        return;
      }
      setActionBusy(true);
      try {
        const fresh = await requestTicket();
        if (fresh !== null && isSafeMediaUrl(fresh.downloadUrl)) {
          triggerBrowserDownload(fresh.downloadUrl, attachment.filename);
        }
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, attachment.filename, requestTicket],
  );

  const handlePreviewAction = useCallback(
    async (e?: MouseEvent<HTMLAnchorElement | HTMLButtonElement>): Promise<void> => {
      if (e !== undefined && isTicketFresh(ticketRef.current)) {
        return;
      }
      e?.preventDefault();
      if (actionBusy) {
        return;
      }
      setActionBusy(true);
      try {
        const fresh = await requestTicket();
        if (fresh !== null && isSafeMediaUrl(fresh.url)) {
          window.open(fresh.url, '_blank', 'noopener,noreferrer');
        }
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, requestTicket],
  );

  const downloadLabel =
    (variant === 'deliverable' || attachment.direction === 'output') &&
    (attachment.mediaKind === 'video' || attachment.mediaKind === 'audio')
      ? '下载成品'
      : '下载';
  const showPdfPreview = isPdfAttachment(attachment);
  const freshTicket = isTicketFresh(ticket) ? ticket : null;
  const rootClasses = [
    'conv-media-card',
    `conv-media-card--${variant}`,
    `conv-media-card--${attachment.mediaKind}`,
    className?.trim() ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div ref={containerRef} className={rootClasses}>
      {isPlayableInline && (
        <div className="conv-media-stage">
          {ticketError !== null ? (
            <div className="conv-media-placeholder">
              <span>{ticketError}</span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  retriedMediaRef.current = false;
                  void requestTicket();
                }}
              >
                重新加载
              </Button>
            </div>
          ) : mediaFailed ? (
            <div className="conv-media-placeholder">
              <span>在线预览暂不可用，可直接下载到本地查看。</span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  retriedMediaRef.current = false;
                  void requestTicket();
                }}
              >
                重试预览
              </Button>
            </div>
          ) : ticket === null ? (
            <div className="conv-media-placeholder">
              <span>
                {loadingTicket
                  ? `正在准备${getMediaKindLabel(attachment.mediaKind)}预览…`
                  : `等待加载${getMediaKindLabel(attachment.mediaKind)}预览…`}
              </span>
            </div>
          ) : attachment.mediaKind === 'video' ? (
            <video
              controls
              preload="metadata"
              className="conv-media-video"
              src={ticket.url}
              onError={handleMediaElementError}
            />
          ) : attachment.mediaKind === 'audio' ? (
            <audio
              controls
              preload="metadata"
              className="conv-media-audio"
              src={ticket.url}
              onError={handleMediaElementError}
            />
          ) : (
            <a
              href={ticket.url}
              target="_blank"
              rel="noopener noreferrer"
              className="conv-media-img-link"
              title="点击新窗口查看大图"
              onClick={(e) => void handlePreviewAction(e)}
            >
              <img
                className="conv-media-img"
                src={ticket.url}
                alt={attachment.filename}
                onError={handleMediaElementError}
              />
            </a>
          )}
        </div>
      )}

      <div className="conv-media-meta">
        <div className="conv-media-info">
          <div className="conv-media-title-row">
            <Badge tone="neutral" size="sm">
              {showPdfPreview ? 'PDF' : getMediaKindLabel(attachment.mediaKind)}
            </Badge>
            <span className="conv-media-filename" title={attachment.filename}>
              {attachment.filename}
            </span>
          </div>
          <div className="conv-media-sub">
            <span>{formatFileSize(attachment.byteLength)}</span>
            {attachment.createdAtIso.trim().length > 0 && (
              <span>{formatChineseTime(attachment.createdAtIso)}</span>
            )}
          </div>
          {attachment.summary !== null && attachment.summary.trim().length > 0 && (
            <div className="conv-media-summary">{attachment.summary}</div>
          )}
          {!isPlayableInline && ticketError !== null && (
            <div className="conv-media-inline-error">{ticketError}</div>
          )}
        </div>

        <div className="conv-media-actions">
          {showPdfPreview &&
            (freshTicket !== null ? (
              <a
                href={freshTicket.url}
                target="_blank"
                rel="noopener noreferrer"
                className="ds-btn ds-btn--secondary ds-btn--sm"
                onClick={(e) => void handlePreviewAction(e)}
              >
                预览
              </a>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                loading={actionBusy}
                onClick={() => void handlePreviewAction()}
              >
                预览
              </Button>
            ))}

          {freshTicket !== null ? (
            <a
              href={freshTicket.downloadUrl}
              download={attachment.filename}
              rel="noopener noreferrer"
              className="ds-btn ds-btn--primary ds-btn--sm"
              onClick={(e) => void handleDownloadAction(e)}
            >
              {downloadLabel}
            </a>
          ) : (
            <Button
              variant="primary"
              size="sm"
              loading={actionBusy}
              onClick={() => void handleDownloadAction()}
            >
              {downloadLabel}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
