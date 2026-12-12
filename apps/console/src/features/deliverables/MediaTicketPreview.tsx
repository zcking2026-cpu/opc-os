import { useCallback, useEffect, useRef, useState } from 'react';
import type * as React from 'react';
import {
  formatUserFacingError,
  issueMediaStreamTicketApi,
  type MediaAttachmentPublicDto,
  type MediaStreamTicketDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { FilePreview, type DeliverableFileKind } from '../../design-system/components';
import {
  inferMediaDeliverableKind,
  isAbortError,
  isMediaTicketFresh,
  isSafeSameOriginMediaUrl,
  triggerAuthenticatedMediaDownload,
} from './deliverable-helpers';

export interface MediaTicketPreviewProps {
  readonly attachment: MediaAttachmentPublicDto;
  readonly kind?: DeliverableFileKind | undefined;
  readonly title?: string | undefined;
  readonly eager?: boolean | undefined;
  readonly hideDownload?: boolean | undefined;
  readonly className?: string | undefined;
}

const MAX_INLINE_TEXT_PREVIEW_BYTES = 512 * 1024;

function isTextFetchableAttachment(
  attachment: MediaAttachmentPublicDto,
  kind: DeliverableFileKind,
): boolean {
  if (kind !== 'markdown' && kind !== 'table' && kind !== 'code' && kind !== 'text') {
    return false;
  }
  if (attachment.byteLength > MAX_INLINE_TEXT_PREVIEW_BYTES) {
    return false;
  }
  const mime = attachment.mimeType.trim().toLowerCase();
  const name = attachment.filename.trim().toLowerCase();
  if (
    mime.includes('spreadsheetml') ||
    mime.includes('ms-excel') ||
    name.endsWith('.xlsx') ||
    name.endsWith('.xls')
  ) {
    return false;
  }
  return true;
}

/**
 * Renders an authenticated OPC media deliverable inside `FilePreview` using short-lived
 * stream tickets (`POST /api/media/:id/stream-ticket`).
 *
 * Enforces INV-7:
 * - Strictly scoped to `sessionGen` and `attachment.attachmentId`.
 * - A Bearer `401` on `POST /api/media/:id/stream-ticket` itself triggers `handleUnauthorized()`.
 * - A `401` or playback/fetch error on the media content stream (`/api/media/:id/content?ticket=...`)
 *   is isolated to ONE local ticket renewal and NEVER triggers global Bearer session logout.
 */
export function MediaTicketPreview({
  attachment,
  kind,
  title,
  eager = false,
  hideDownload = false,
  className,
}: MediaTicketPreviewProps): React.JSX.Element {
  const { token, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const [ticket, setTicket] = useState<MediaStreamTicketDto | null>(null);
  const [fetchedText, setFetchedText] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [isInViewport, setIsInViewport] = useState<boolean>(
    () => eager === true || typeof IntersectionObserver === 'undefined',
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const ticketRef = useRef<MediaStreamTicketDto | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const retriedOnceRef = useRef<boolean>(false);
  const downloadBusyRef = useRef<boolean>(false);

  const inferred = inferMediaDeliverableKind(attachment);
  const resolvedKind = kind ?? inferred.kind;
  const resolvedTitle =
    title !== undefined && title.trim().length > 0
      ? title.trim()
      : attachment.filename.trim() || '交付附件';
  const shouldFetchInlineText = isTextFetchableAttachment(attachment, resolvedKind);

  const requestTicketAndOptionalText = useCallback(
    async (allowContentRetry = true): Promise<MediaStreamTicketDto | null> => {
      const reqGen = getLiveSessionGen();
      if (token.trim().length === 0) {
        setError('当前未连接有效会话，无法获取媒体预览凭据。');
        return null;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setLoading(true);
      setError(null);

      try {
        const issued = await issueMediaStreamTicketApi(
          token,
          attachment.attachmentId,
          controller.signal,
        );
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return null;
        }
        if (!isSafeSameOriginMediaUrl(issued.url) || !isSafeSameOriginMediaUrl(issued.downloadUrl)) {
          setError('服务端返回的媒体受控链接无效，已拒绝加载。');
          return null;
        }
        ticketRef.current = issued;
        setTicket(issued);

        if (shouldFetchInlineText) {
          const contentRes = await fetch(issued.url, { signal: controller.signal });
          if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
            return null;
          }
          // Media content ticket 401 is isolated to ONE local renewal — NEVER Bearer logout!
          if (contentRes.status === 401) {
            if (allowContentRetry && !retriedOnceRef.current) {
              retriedOnceRef.current = true;
              ticketRef.current = null;
              setTicket(null);
              return await requestTicketAndOptionalText(false);
            }
            setError('受控文件预览凭据已失效，请点击重试或直接下载到本地查看。');
            return issued;
          }
          if (!contentRes.ok) {
            setError('在线文本预览读取失败，请点击重试或直接下载到本地查看。');
            return issued;
          }
          const bodyText = await contentRes.text();
          if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
            return null;
          }
          setFetchedText(bodyText);
        }

        return issued;
      } catch (err: unknown) {
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen || isAbortError(err)) {
          return null;
        }
        // Bearer 401 on the ticket-issuing API itself follows authenticated Bearer 401 session hygiene
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return null;
        }
        setError(formatUserFacingError(err));
        return null;
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setLoading(false);
        }
      }
    },
    [attachment.attachmentId, getLiveSessionGen, handleUnauthorized, shouldFetchInlineText, token],
  );

  useEffect(() => {
    if (eager === true) {
      setIsInViewport(true);
    }
  }, [eager]);

  useEffect(() => {
    if (isInViewport) {
      return undefined;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setIsInViewport(true);
      return undefined;
    }
    const target = containerRef.current;
    if (target === null) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setIsInViewport(true);
            observer.disconnect();
            return;
          }
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(target);
    return () => {
      observer.disconnect();
    };
  }, [isInViewport]);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    ticketRef.current = null;
    retriedOnceRef.current = false;
    setTicket(null);
    setFetchedText(null);
    setError(null);

    if (!isInViewport) {
      setLoading(false);
      return undefined;
    }

    void requestTicketAndOptionalText(true);

    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [attachment.attachmentId, isInViewport, requestTicketAndOptionalText, sessionGen]);

  // Capture-phase error handler isolates media-content 401 / playback errors to 1 local ticket renewal
  const handleMediaErrorCapture = useCallback(
    (event: React.SyntheticEvent<HTMLDivElement>): void => {
      if (!isInViewport) {
        return;
      }
      const target = event.target;
      const isMediaEl =
        target instanceof HTMLImageElement ||
        target instanceof HTMLVideoElement ||
        target instanceof HTMLAudioElement;
      if (!isMediaEl) {
        return;
      }

      if (!retriedOnceRef.current) {
        retriedOnceRef.current = true;
        ticketRef.current = null;
        setTicket(null);
        void requestTicketAndOptionalText(false);
        return;
      }

      setError('媒体在线预览加载失败（流式凭据可能已过期或浏览器不支持该编码），可重试或直接下载查看。');
    },
    [isInViewport, requestTicketAndOptionalText],
  );

  const handleRetry = useCallback((): void => {
    retriedOnceRef.current = false;
    ticketRef.current = null;
    setTicket(null);
    setFetchedText(null);
    setIsInViewport(true);
    void requestTicketAndOptionalText(true);
  }, [requestTicketAndOptionalText]);

  const handleDownload = useCallback((): void => {
    if (downloadBusyRef.current) {
      return;
    }
    const existing = ticketRef.current;
    if (isMediaTicketFresh(existing) && isSafeSameOriginMediaUrl(existing.downloadUrl)) {
      triggerAuthenticatedMediaDownload(existing.downloadUrl, attachment.filename);
      return;
    }
    downloadBusyRef.current = true;
    void requestTicketAndOptionalText(true)
      .then((fresh) => {
        if (fresh !== null && isSafeSameOriginMediaUrl(fresh.downloadUrl)) {
          triggerAuthenticatedMediaDownload(fresh.downloadUrl, attachment.filename);
        }
      })
      .finally(() => {
        downloadBusyRef.current = false;
      });
  }, [attachment.filename, requestTicketAndOptionalText]);

  const handleOpenExternal = useCallback((): void => {
    const existing = ticketRef.current;
    if (isMediaTicketFresh(existing) && isSafeSameOriginMediaUrl(existing.url)) {
      window.open(existing.url, '_blank', 'noopener,noreferrer');
      return;
    }
    void requestTicketAndOptionalText(true).then((fresh) => {
      if (fresh !== null && isSafeSameOriginMediaUrl(fresh.url)) {
        window.open(fresh.url, '_blank', 'noopener,noreferrer');
      }
    });
  }, [requestTicketAndOptionalText]);

  const freshUrl = ticket !== null && isSafeSameOriginMediaUrl(ticket.url) ? ticket.url : null;
  const effectivePreviewKind: DeliverableFileKind =
    (resolvedKind === 'markdown' ||
      resolvedKind === 'table' ||
      resolvedKind === 'code' ||
      resolvedKind === 'text') &&
    !shouldFetchInlineText
      ? 'file'
      : resolvedKind;

  return (
    <div ref={containerRef} onErrorCapture={handleMediaErrorCapture}>
      <FilePreview
        kind={effectivePreviewKind}
        title={resolvedTitle}
        textContent={shouldFetchInlineText ? fetchedText : null}
        language={inferred.language}
        mediaUrl={freshUrl}
        mimeType={attachment.mimeType}
        fileSizeBytes={attachment.byteLength}
        loading={loading}
        error={error}
        onRetry={handleRetry}
        onDownload={handleDownload}
        hideDownload={hideDownload}
        {...(effectivePreviewKind === 'pdf' ? { onOpenExternal: handleOpenExternal } : {})}
        {...(className !== undefined ? { className } : {})}
      />
    </div>
  );
}
