import { NetworkError } from '../errors.js';

/**
 * Waits for a promise that others may share, giving up when `signal` aborts.
 * The work behind the promise carries on for whoever else is waiting.
 *
 * @param what - what is being waited for, for the error's message
 */
export function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  what: string,
): Promise<T> {
  if (signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new NetworkError(`${what} was aborted`, { code: 'aborted' }));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
