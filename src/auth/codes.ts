import type { Context } from '../config.js';
import { SecurityError } from '../errors.js';
import { type Session, sessionFromToken } from '../session.js';
import { type CodeIdentityType, normalizeCode, normalizeIdentityValue } from '../validation.js';
import { storeSession } from './store.js';

/** The API paths and body field for each kind of code identity. */
export const CODE_ENDPOINTS: Readonly<
  Record<CodeIdentityType, { request: string; verify: string; buy: string; field: string }>
> = Object.freeze({
  phone_number: {
    request: '/v1/auth/phone',
    verify: '/v1/auth/phone/verify',
    buy: '/v1/auth/phone/codes',
    field: 'phone_number',
  },
  email: {
    request: '/v1/auth/email',
    verify: '/v1/auth/email/verify',
    buy: '/v1/auth/email/codes',
    field: 'email',
  },
});

export interface RequestCodeOptions {
  /** `'phone_number'` or `'email'`. */
  readonly type: CodeIdentityType;
  /** The phone number (E.164, such as `+15555550100`) or email address. Formatting is normalised. */
  readonly value: string;
  readonly signal?: AbortSignal;
}

export interface VerifyCodeOptions extends RequestCodeOptions {
  /** The code the user received. Spaces and dashes are ignored. */
  readonly code: string;
}

/**
 * Asks the server to send a one-time code to a phone number or email
 * address. A code is sent only if the value has a prepaid code (see
 * `codes.buy`), and at most one a minute and ten a day; the server answers
 * the same either way, so this never reveals whether one was sent.
 *
 * @returns the normalised value the code was requested for
 */
export async function requestCode(ctx: Context, options: RequestCodeOptions): Promise<string> {
  const value = normalizeIdentityValue(options.type, options.value);
  const endpoint = CODE_ENDPOINTS[options.type];
  await ctx.http.api(
    {
      method: 'POST',
      url: `${ctx.config.apiUrl}${endpoint.request}`,
      json: { [endpoint.field]: value },
      signal: options.signal,
    },
    [200, 202, 204],
  );
  return value;
}

/**
 * Checks a one-time code and returns a session for the phone number or email
 * address, valid for an hour. The session is stored, and used to prove the
 * value when registering it as an auth method.
 *
 * A wrong, expired or already used code fails with an `ApiError` of code
 * `unauthorized`: ask for a new one. After five wrong codes, no code for the
 * value can be checked, or sent, until 10 minutes after the last was sent.
 *
 * An `ApiError` of code `unavailable` (503) means the code was not checked,
 * for example because the server is checking too many at once: try the same
 * code again shortly, rather than asking for a new one.
 */
export async function verifyCode(ctx: Context, options: VerifyCodeOptions): Promise<Session> {
  const value = normalizeIdentityValue(options.type, options.value);
  const code = normalizeCode(options.code);
  const endpoint = CODE_ENDPOINTS[options.type];
  const response = await ctx.http.api<{ token: string }>({
    method: 'POST',
    url: `${ctx.config.apiUrl}${endpoint.verify}`,
    json: { [endpoint.field]: value, code },
    signal: options.signal,
  });
  const token = response.data?.token;
  if (typeof token !== 'string' || token === '') {
    throw new SecurityError('The code verification response has no token', {
      code: 'invalid_response',
      ...(response.traceId !== undefined && { traceId: response.traceId }),
    });
  }
  const session = sessionFromToken(token, options.type, value);
  await storeSession(ctx, session);
  return session;
}
