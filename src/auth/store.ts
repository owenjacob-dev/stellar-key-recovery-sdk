import type { Context } from '../config.js';
import { isSessionExpired, type Session, type SessionKind, sessionKey } from '../session.js';

/** Returns the stored session for a subject, if there is one that has not expired. */
export async function getValidSession(
  ctx: Context,
  kind: SessionKind,
  subject: string,
): Promise<Session | undefined> {
  const session = await ctx.tokens.get(sessionKey(ctx.config.network, kind, subject));
  return session !== undefined && !isSessionExpired(session) ? session : undefined;
}

/** Stores a session under its kind and subject. */
export async function storeSession(ctx: Context, session: Session): Promise<void> {
  await ctx.tokens.set(sessionKey(ctx.config.network, session.kind, session.subject), session);
}

/** Forgets the stored session for a subject. */
export async function forgetSession(
  ctx: Context,
  kind: SessionKind,
  subject: string,
): Promise<void> {
  await ctx.tokens.delete(sessionKey(ctx.config.network, kind, subject));
}
