import type { Context } from '../config.js';
import { isSessionExpired, type Session, type SessionKind, sessionKey } from '../session.js';

/**
 * Sessions the token store failed to save, by client and then by key, kept
 * in memory for as long as the client lives so that it still finds them.
 */
const unsaved = new WeakMap<Context, Map<string, Session>>();

/** Returns the stored session for a subject, if there is one that has not expired. */
export async function getValidSession(
  ctx: Context,
  kind: SessionKind,
  subject: string,
): Promise<Session | undefined> {
  // A session the store failed to save is newer than any it holds.
  const session =
    unsaved.get(ctx)?.get(sessionKey(ctx.config.network, kind, subject)) ??
    (await readSession(ctx, kind, subject));
  return session !== undefined && !isSessionExpired(session) ? session : undefined;
}

/**
 * Stores a session under its kind and subject. A store that fails is
 * reported, not thrown, and the client keeps the session in memory instead:
 * it is still valid, and losing it would waste a one-time code the server
 * has already used up.
 */
export async function storeSession(ctx: Context, session: Session): Promise<void> {
  const key = sessionKey(ctx.config.network, session.kind, session.subject);
  try {
    await ctx.tokens.set(key, session);
    unsaved.get(ctx)?.delete(key);
  } catch (error) {
    let sessions = unsaved.get(ctx);
    if (sessions === undefined) {
      sessions = new Map();
      unsaved.set(ctx, sessions);
    }
    sessions.set(key, session);
    ctx.http.emit({ type: 'token_store_error', operation: 'set', error });
  }
}

/** Forgets the stored session for a subject. */
export async function forgetSession(
  ctx: Context,
  kind: SessionKind,
  subject: string,
): Promise<void> {
  const key = sessionKey(ctx.config.network, kind, subject);
  unsaved.get(ctx)?.delete(key);
  await ctx.tokens.delete(key);
}

/**
 * Forgets a stored session the server refused, so that the next login signs
 * a new challenge instead of returning it again. A newer session stored
 * under the same key in the meantime is kept.
 */
export async function forgetRefusedSession(ctx: Context, session: Session): Promise<void> {
  const key = sessionKey(ctx.config.network, session.kind, session.subject);
  const held = unsaved.get(ctx);
  if (held?.get(key)?.token === session.token) held.delete(key);
  const stored = await readSession(ctx, session.kind, session.subject);
  if (stored?.token !== session.token) return;
  try {
    await ctx.tokens.delete(key);
  } catch (error) {
    ctx.http.emit({ type: 'token_store_error', operation: 'delete', error });
  }
}

/**
 * Reads a stored session. A store that fails, or that holds anything but a
 * session for this kind and subject (`null` for a missing key, say), holds none.
 */
async function readSession(
  ctx: Context,
  kind: SessionKind,
  subject: string,
): Promise<Session | undefined> {
  let value: unknown;
  try {
    value = await ctx.tokens.get(sessionKey(ctx.config.network, kind, subject));
  } catch (error) {
    ctx.http.emit({ type: 'token_store_error', operation: 'get', error });
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const stored = value as Partial<Record<keyof Session, unknown>>;
  if (typeof stored.token !== 'string' || stored.token === '') return undefined;
  if (stored.kind !== kind || stored.subject !== subject) return undefined;
  const expiresAt =
    typeof stored.expiresAt === 'number' && Number.isFinite(stored.expiresAt)
      ? stored.expiresAt
      : undefined;
  return { token: stored.token, kind, subject, expiresAt };
}
