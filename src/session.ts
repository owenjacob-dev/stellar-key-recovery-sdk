import { base64UrlToString } from './internal/encoding.js';

/**
 * How a session was obtained, which decides what it can do:
 *
 * - `sep10`: a SEP-10 login as a `G...` account. As the account itself (the
 *   owner), it can register, read, update and delete the account's
 *   registration; as a `stellar_address` identity of other accounts, it can
 *   list them and have the server sign transactions for them.
 * - `sep45`: a SEP-45 login as a `C...` contract account, a `stellar_address`
 *   identity of the accounts that list it.
 * - `phone_number`, `email`: a verified one-time code, an identity of the
 *   accounts that list it, and the proof of the value needed to register it.
 */
export type SessionKind = 'sep10' | 'sep45' | 'phone_number' | 'email';

/**
 * A token from the server and what it proves. Sessions are plain data, so a
 * {@link TokenStore} can serialise them as JSON.
 *
 * Tokens are secrets: never log them or put them in URLs.
 */
export interface Session {
  /** The JSON Web Token, sent as `Authorization: Bearer <token>`. */
  readonly token: string;
  readonly kind: SessionKind;
  /** What the token proves: an account, a contract account, a phone number or an email address. */
  readonly subject: string;
  /** When the token expires, in milliseconds since the epoch, if the token says. */
  readonly expiresAt: number | undefined;
}

/** A {@link Session}, or a raw token obtained elsewhere. */
export type SessionLike = Session | string;

/** Returns the token of a session or raw token. */
export function tokenOf(session: SessionLike): string {
  return typeof session === 'string' ? session : session.token;
}

/**
 * Whether a session has expired, or will within `marginMs` (one minute by
 * default). Sessions whose token has no expiry never count as expired here;
 * the server still decides.
 */
export function isSessionExpired(session: Session, marginMs = 60_000, now = Date.now()): boolean {
  return session.expiresAt !== undefined && session.expiresAt - marginMs <= now;
}

/**
 * Reads the claims of a JSON Web Token without verifying it. Only the server
 * can verify its tokens; the SDK reads `exp` and `sub` to know when to log in
 * again and what a token is for.
 */
export function decodeTokenClaims(token: string): Record<string, unknown> | undefined {
  const payload = token.split('.')[1];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(base64UrlToString(payload));
    return typeof claims === 'object' && claims !== null
      ? (claims as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Builds a {@link Session} from a token, reading its expiry from the token. */
export function sessionFromToken(token: string, kind: SessionKind, subject: string): Session {
  const claims = decodeTokenClaims(token);
  const exp = claims?.exp;
  return {
    token,
    kind,
    subject,
    expiresAt: typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : undefined,
  };
}

/**
 * Where the SDK keeps sessions between calls, so that a wallet does not have
 * to ask its user to sign again while a token is valid. The default,
 * {@link MemoryTokenStore}, forgets them when the app closes; a wallet that
 * wants sessions to survive a restart can pass a store backed by secure
 * storage (the Keychain or Keystore on mobile). Tokens are secrets: do not
 * keep them in plain `localStorage`.
 *
 * Keys contain only letters, digits, `.`, `-` and `_`, as stores such as
 * `expo-secure-store` require. `get` may return `null` or `undefined` for a
 * key it does not hold. If the store fails, the SDK carries on without it
 * and reports a `token_store_error` event; a session it failed to save is
 * kept in memory, by that client, until the client is gone.
 */
export interface TokenStore {
  get(key: string): Session | null | undefined | Promise<Session | null | undefined>;
  set(key: string, session: Session): void | Promise<void>;
  delete(key: string): void | Promise<void>;
}

/** A {@link TokenStore} that keeps sessions in memory. */
export class MemoryTokenStore implements TokenStore {
  private readonly sessions = new Map<string, Session>();

  get(key: string): Session | undefined {
    return this.sessions.get(key);
  }

  set(key: string, session: Session): void {
    this.sessions.set(key, session);
  }

  delete(key: string): void {
    this.sessions.delete(key);
  }

  /** Forgets every session. */
  clear(): void {
    this.sessions.clear();
  }
}

/**
 * The key a session is stored under, such as
 * `stellar-key-recovery.testnet.email.person_40example.com`: only letters,
 * digits, `.`, `-` and `_`. In the subject, every other character is written
 * as `_` and the hex of each of its UTF-8 bytes, `_` itself included, so no
 * two subjects share a key.
 */
export function sessionKey(network: string, kind: SessionKind, subject: string): string {
  return `stellar-key-recovery.${network}.${kind}.${escapeKeyPart(subject)}`;
}

function escapeKeyPart(value: string): string {
  // encodeURIComponent leaves letters, digits and -_.!~*'() as they are, and
  // writes every other byte as %XX.
  return encodeURIComponent(value)
    .replace(/[_!~*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%/g, '_');
}
