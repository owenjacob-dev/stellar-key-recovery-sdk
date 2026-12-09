import { describe, expect, it } from 'vitest';
import { decodeTokenClaims, isSessionExpired, MemoryTokenStore } from '../../src/index.js';
import { sessionFromToken } from '../../src/session.js';
import { makeToken } from './helpers/fake-server.js';

describe('sessions', () => {
  it('reads the expiry from the token', () => {
    const session = sessionFromToken(makeToken('GABC', 3600), 'sep10', 'GABC');
    expect(session.kind).toBe('sep10');
    expect(session.subject).toBe('GABC');
    expect(session.expiresAt).toBeGreaterThan(Date.now() + 3_500_000);
    expect(isSessionExpired(session)).toBe(false);
  });

  it('counts a session as expired within the margin', () => {
    const session = sessionFromToken(makeToken('GABC', 30), 'sep10', 'GABC');
    expect(isSessionExpired(session)).toBe(true);
    expect(isSessionExpired(session, 0)).toBe(false);
  });

  it('accepts tokens it cannot read, without an expiry', () => {
    const session = sessionFromToken('opaque', 'email', 'person@example.com');
    expect(session.expiresAt).toBeUndefined();
    expect(isSessionExpired(session)).toBe(false);
    expect(decodeTokenClaims('opaque')).toBeUndefined();
    expect(decodeTokenClaims('a.!!!.c')).toBeUndefined();
  });

  it('decodes base64url claims', () => {
    expect(decodeTokenClaims(makeToken('person@example.com'))).toMatchObject({
      sub: 'person@example.com',
    });
  });

  it('keeps sessions in memory', () => {
    const store = new MemoryTokenStore();
    const session = sessionFromToken(makeToken('GABC'), 'sep10', 'GABC');
    store.set('k', session);
    expect(store.get('k')).toBe(session);
    store.delete('k');
    expect(store.get('k')).toBeUndefined();
    store.set('k', session);
    store.clear();
    expect(store.get('k')).toBeUndefined();
  });
});
