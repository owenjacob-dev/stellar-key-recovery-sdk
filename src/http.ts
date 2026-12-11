import {
  ApiError,
  type ApiErrorCode,
  ConfigurationError,
  NetworkError,
  StellarKeyRecoveryError,
} from './errors.js';
import { encodeForm } from './internal/url.js';

/** A `fetch` implementation: the platform's, or one the wallet provides. */
export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * What the SDK reports through `onEvent`, for logging and metrics. Events
 * never carry headers, bodies, tokens or query strings: `url` is the origin
 * and path only.
 */
export type SdkEvent =
  | { readonly type: 'request'; readonly method: string; readonly url: string }
  | {
      readonly type: 'response';
      readonly method: string;
      readonly url: string;
      readonly status: number;
      /** The response's `X-Trace-Id`, to quote when reporting a problem. */
      readonly traceId: string | undefined;
      readonly durationMs: number;
    }
  | {
      readonly type: 'error';
      readonly method: string;
      readonly url: string;
      readonly error: StellarKeyRecoveryError;
      readonly durationMs: number;
    }
  | {
      /**
       * The token store failed. The SDK carries on without it: a session it
       * could not read means logging in again, and one it could not save is
       * still returned, and kept in memory by the client, but lost when the
       * app closes.
       */
      readonly type: 'token_store_error';
      readonly operation: 'get' | 'set' | 'delete';
      readonly error: unknown;
    };

export interface HttpClientOptions {
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs: number;
  readonly onEvent?: ((event: SdkEvent) => void) | undefined;
}

export interface HttpRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly url: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
  /** A JSON body. */
  readonly json?: unknown;
  /** A form-encoded body. */
  readonly form?: Readonly<Record<string, string>>;
  /** A bearer token. */
  readonly token?: string | undefined;
  readonly accept?: string;
  readonly signal?: AbortSignal | undefined;
}

export interface RawResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly traceId: string | undefined;
}

export interface ApiResponse<T> {
  readonly status: number;
  readonly data: T;
  readonly headers: Headers;
  readonly traceId: string | undefined;
}

/** Runs every request of the SDK: timeouts, cancellation, error mapping and events. */
export class HttpClient {
  private readonly fetchImpl: FetchLike | undefined;
  private readonly timeoutMs: number;
  private readonly onEvent: ((event: SdkEvent) => void) | undefined;

  constructor(options: HttpClientOptions) {
    this.fetchImpl = options.fetch;
    this.timeoutMs = options.timeoutMs;
    this.onEvent = options.onEvent;
  }

  /**
   * A `fetch` with the SDK's timeout, cancellation and events, for libraries
   * that make their own requests (the x402 payment wrapper). The response's
   * body is read before it returns, so the timeout and cancellation cover it too.
   */
  readonly fetch: FetchLike = (input, init) => {
    const method = (init?.method ?? requestOf(input)?.method ?? 'GET').toUpperCase();
    const url = urlOf(input);
    const signal = init?.signal ?? requestOf(input)?.signal ?? undefined;
    return this.run(method, url, signal, async (deadline) => {
      const response = await bufferBody(await this.callFetch(input, { ...init, signal: deadline }));
      return { response, value: response };
    });
  };

  /** Sends a request and returns the response whatever its status. */
  async send(request: HttpRequest): Promise<RawResponse> {
    const url = withQuery(request.url, request.query);
    const headers: Record<string, string> = { Accept: request.accept ?? 'application/json' };
    let body: string | undefined;
    if (request.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(request.json);
    } else if (request.form !== undefined) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = encodeForm(request.form);
    }
    if (request.token !== undefined) {
      headers.Authorization = `Bearer ${request.token}`;
    }
    return this.run(request.method, url, request.signal, async (deadline) => {
      const response = await this.callFetch(url, {
        method: request.method,
        headers,
        ...(body !== undefined && { body }),
        signal: deadline,
      });
      const text = await response.text();
      const raw: RawResponse = {
        status: response.status,
        headers: response.headers,
        text,
        traceId: response.headers.get('X-Trace-Id') ?? undefined,
      };
      return { response, value: raw };
    });
  }

  /**
   * Sends a request to the Stellar Key Recovery API and parses its JSON
   * response, throwing {@link ApiError} for any status but those in `ok`.
   */
  async api<T>(request: HttpRequest, ok: readonly number[] = [200]): Promise<ApiResponse<T>> {
    const raw = await this.send(request);
    const body = parseJson(raw.text);
    if (!ok.includes(raw.status)) {
      throw apiErrorFrom(raw.status, body, raw.traceId);
    }
    if (raw.text !== '' && body === undefined) {
      throw new ApiError(`The API answered ${raw.status} with a body that is not JSON`, {
        code: 'invalid_response',
        status: raw.status,
        traceId: raw.traceId,
      });
    }
    return { status: raw.status, data: body as T, headers: raw.headers, traceId: raw.traceId };
  }

  private async callFetch(input: RequestInfo | URL, init: RequestInit): Promise<Response> {
    // Called unbound: called as a method, a native fetch would get the client
    // as `this` and fail in browsers ("Illegal invocation").
    const fetchImpl = this.fetchImpl;
    if (fetchImpl) return fetchImpl(input, init);
    if (typeof globalThis.fetch !== 'function') {
      throw new ConfigurationError(
        'No fetch implementation: this platform has no global fetch, so pass one as `fetch`',
        { code: 'fetch_unavailable' },
      );
    }
    // Called through globalThis: an unbound reference fails in browsers ("Illegal invocation").
    return globalThis.fetch(input, init);
  }

  private async run<T>(
    method: string,
    url: string,
    signal: AbortSignal | null | undefined,
    run: (deadline: AbortSignal) => Promise<{ response: Response; value: T }>,
  ): Promise<T> {
    const safeUrl = stripQuery(url);
    const started = Date.now();
    this.emit({ type: 'request', method, url: safeUrl });

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onAbort = (): void => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const { response, value } = await run(controller.signal);
      this.emit({
        type: 'response',
        method,
        url: safeUrl,
        status: response.status,
        traceId: response.headers.get('X-Trace-Id') ?? undefined,
        durationMs: Date.now() - started,
      });
      return value;
    } catch (cause) {
      let error: StellarKeyRecoveryError;
      if (timedOut) {
        error = new NetworkError(`${method} ${safeUrl} timed out after ${this.timeoutMs} ms`, {
          code: 'timeout',
          cause,
        });
      } else if (signal?.aborted) {
        error = new NetworkError(`${method} ${safeUrl} was aborted`, { code: 'aborted', cause });
      } else if (cause instanceof StellarKeyRecoveryError) {
        error = cause;
      } else {
        error = new NetworkError(`${method} ${safeUrl} failed: ${describe(cause)}`, {
          code: 'network_error',
          cause,
        });
      }
      this.emit({ type: 'error', method, url: safeUrl, error, durationMs: Date.now() - started });
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Reports an event to `onEvent`. Internal: for the SDK's own modules. */
  emit(event: SdkEvent): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      // A failing event handler must never break a request.
    }
  }
}

/** Maps an error response of the API to an {@link ApiError}. */
export function apiErrorFrom(status: number, body: unknown, traceId: string | undefined): ApiError {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const serverMessage = typeof record.error === 'string' ? record.error : undefined;
  const reason = typeof record.reason === 'string' ? record.reason : undefined;
  const code = codeForStatus(status);
  let message = `The Stellar Key Recovery API answered ${status}`;
  if (serverMessage) message += `: ${serverMessage}`;
  if (reason) message += ` (${reason})`;
  if (traceId) message += ` [trace ${traceId}]`;
  return new ApiError(message, { code, status, serverMessage, reason, traceId });
}

function codeForStatus(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return 'bad_request';
    case 401:
      return 'unauthorized';
    case 402:
      return 'payment_required';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 413:
      return 'payload_too_large';
    case 429:
      return 'rate_limited';
    case 503:
      return 'unavailable';
    default:
      return status >= 500 ? 'server_error' : 'http_error';
  }
}

export function parseJson(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function withQuery(url: string, query: HttpRequest['query']): string {
  if (!query) return url;
  const encoded = encodeForm(query);
  if (encoded === '') return url;
  return `${url}${url.includes('?') ? '&' : '?'}${encoded}`;
}

function stripQuery(url: string): string {
  const index = url.search(/[?#]/);
  return index === -1 ? url : url.slice(0, index);
}

/** Reads a response's body into memory, and returns a response that holds it. */
async function bufferBody(response: Response): Promise<Response> {
  if (typeof Response === 'undefined') return response;
  const text = await response.text();
  const status = response.status;
  // These statuses cannot carry a body.
  const empty = status === 204 || status === 205 || status === 304;
  return new Response(empty ? null : text, {
    status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function requestOf(input: RequestInfo | URL): Request | undefined {
  return typeof Request !== 'undefined' && input instanceof Request ? input : undefined;
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (typeof URL !== 'undefined' && input instanceof URL) return input.toString();
  return requestOf(input)?.url ?? String(input);
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
