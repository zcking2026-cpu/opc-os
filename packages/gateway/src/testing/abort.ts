/**
 * Creates a standard `AbortError` from an optional `AbortSignal`.
 */
export function createAbortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const message =
    typeof reason === 'string' && reason.length > 0 ? reason : 'Operation aborted';
  return new DOMException(message, 'AbortError');
}

/**
 * Throws an `AbortError` immediately if the provided `AbortSignal` is already aborted.
 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

/**
 * Waits for `ms` milliseconds while cancelling promptly if `signal` aborts.
 */
export async function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
