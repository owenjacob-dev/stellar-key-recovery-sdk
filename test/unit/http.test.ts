import { describe, expect, it, vi } from 'vitest';
import { HttpClient, type SdkEvent } from '../../src/http.js';
import { ApiError, ConfigurationError, NetworkError } from '../../src/index.js';
import { json } from './helpers/fake-server.js';

describe('HttpClient', () => {
  it('sends JSON with a bearer token and parses the response', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      json(200, { ok: true }),
    );
    const http = new HttpClient({ fetch, timeoutMs: 1000 });
    const response = await http.api<{ ok: boolean }>({
      method: 'POST',
      url: 'https://api.example.com/v1/x',
      query: { a: '1', b: undefined },
      json: { hello: 'world' },
      token: 'secret-token',
    });
    expect(response.data).toEqual({ ok: true });
    expect(response.traceId).toMatch(/^[0-9a-f]{32}$/);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/x?a=1');
    expect(init.body).toBe('{"hello":"world"}');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer secret-token',
      'Content-Type': 'application/json',
    });
  });

  it('maps error statuses to ApiError with the server message and reason', async () => {
    const http = new HttpClient({
      fetch: async () =>
        json(
          400,
          { error: 'threshold not met', reason: 'threshold_not_met' },
          { 'X-Trace-Id': 'abc' },
        ),
      timeoutMs: 1000,
    });
    const error = await http.api({ method: 'GET', url: 'https://api.example.com' }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      code: 'bad_request',
      status: 400,
      serverMessage: 'threshold not met',
      reason: 'threshold_not_met',
      traceId: 'abc',
    });
  });

  it.each([
    [401, 'unauthorized'],
    [402, 'payment_required'],
    [404, 'not_found'],
    [409, 'conflict'],
    [413, 'payload_too_large'],
    [429, 'rate_limited'],
    [500, 'server_error'],
    [503, 'unavailable'],
    [418, 'http_error'],
  ])('maps %i to %s', async (status, code) => {
    const http = new HttpClient({
      fetch: async () => json(status, { error: 'x' }),
      timeoutMs: 1000,
    });
    await expect(http.api({ method: 'GET', url: 'https://api.example.com' })).rejects.toMatchObject(
      { code, status },
    );
  });

  it('times out', async () => {
    const http = new HttpClient({
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
      timeoutMs: 20,
    });
    await expect(
      http.send({ method: 'GET', url: 'https://api.example.com' }),
    ).rejects.toMatchObject({
      name: 'NetworkError',
      code: 'timeout',
    });
  });

  it("honours the caller's abort signal", async () => {
    const controller = new AbortController();
    const http = new HttpClient({
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
      timeoutMs: 10_000,
    });
    const pending = http.send({
      method: 'GET',
      url: 'https://api.example.com',
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
  });

  it('wraps network failures', async () => {
    const http = new HttpClient({
      fetch: async () => {
        throw new TypeError('Failed to fetch');
      },
      timeoutMs: 1000,
    });
    const error = await http
      .send({ method: 'GET', url: 'https://api.example.com' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.code).toBe('network_error');
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  it('reports events without query strings, headers or bodies', async () => {
    const events: SdkEvent[] = [];
    const http = new HttpClient({
      fetch: async () => json(200, {}),
      timeoutMs: 1000,
      onEvent: (event) => {
        events.push(event);
        throw new Error('a broken handler must not break requests');
      },
    });
    await http.send({
      method: 'POST',
      url: 'https://api.example.com/v1/auth/sep10',
      query: { account: 'GSECRET' },
      json: { transaction: 'xdr' },
      token: 'secret-token',
    });
    expect(events.map((event) => event.type)).toEqual(['request', 'response']);
    expect(JSON.stringify(events)).not.toMatch(/GSECRET|secret-token|xdr/);
    expect(events[1]).toMatchObject({ url: 'https://api.example.com/v1/auth/sep10', status: 200 });
  });

  it('refuses a body that is not JSON', async () => {
    const http = new HttpClient({
      fetch: async () => new Response('<html>', { status: 200 }),
      timeoutMs: 1000,
    });
    await expect(http.api({ method: 'GET', url: 'https://api.example.com' })).rejects.toMatchObject(
      {
        code: 'invalid_response',
      },
    );
  });

  it('calls a custom fetch without itself as `this`, as a native fetch requires', async () => {
    const receivers: unknown[] = [];
    const http = new HttpClient({
      fetch(this: unknown) {
        receivers.push(this);
        return Promise.resolve(json(200, {}));
      },
      timeoutMs: 1000,
    });
    await http.api({ method: 'GET', url: 'https://api.example.com' });
    await http.fetch('https://api.example.com');
    expect(receivers).toEqual([undefined, undefined]);
  });

  it('reads the body within the timeout', async () => {
    const http = new HttpClient({
      // A response whose body stalls, and fails when the request is aborted, as fetch's does.
      fetch: async (_input, init) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"quantity":'));
            init?.signal?.addEventListener('abort', () =>
              controller.error(new DOMException('The operation was aborted.', 'AbortError')),
            );
          },
        });
        return new Response(body, { status: 200 });
      },
      timeoutMs: 50,
    });
    await expect(http.fetch('https://api.example.com/v1/auth/email/codes')).rejects.toMatchObject({
      name: 'NetworkError',
      code: 'timeout',
    });
  });

  it('gives libraries a response with its body already read', async () => {
    const answers = [
      json(200, { ok: true }, { 'X-Trace-Id': 'abc' }),
      new Response(null, { status: 204 }),
    ];
    const http = new HttpClient({
      fetch: async () => answers.shift() as Response,
      timeoutMs: 1000,
    });
    const response = await http.fetch('https://api.example.com');
    expect(response.headers.get('X-Trace-Id')).toBe('abc');
    expect(await response.json()).toEqual({ ok: true });
    expect((await http.fetch('https://api.example.com')).status).toBe(204);
  });

  it('explains a missing fetch', async () => {
    const original = globalThis.fetch;
    // @ts-expect-error simulating a platform without fetch
    globalThis.fetch = undefined;
    try {
      const http = new HttpClient({ timeoutMs: 1000 });
      await expect(
        http.send({ method: 'GET', url: 'https://api.example.com' }),
      ).rejects.toBeInstanceOf(ConfigurationError);
    } finally {
      globalThis.fetch = original;
    }
  });
});
