import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import type { SdkEvent } from '../../src/http.js';
import {
  decodeTokenClaims,
  isSessionExpired,
  MemoryTokenStore,
  type Session,
  type TokenStore,
} from '../../src/index.js';
import { sessionFromToken, sessionKey } from '../../src/session.js';
import { type FakeServer, makeToken } from './helpers/fake-server.js';
import { createTestClient } from './helpers/sdk.js';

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

describe('sessionKey', () => {
  it('builds keys that secure stores accept, a different one for every subject', () => {
    const subjects = [
      '+14155550100',
      'person+tag@example.com',
      Keypair.random().publicKey(),
      'a_b',
      'a%5Fb',
      'a.b-c',
      "!~*'() ",
      'ünï/cødé',
    ];
    const keys = subjects.map((subject) => sessionKey('testnet', 'email', subject));
    for (const key of keys) expect(key).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(new Set(keys).size).toBe(subjects.length);
    expect(sessionKey('pubnet', 'phone_number', '+14155550100')).toBe(
      'stellar-key-recovery.pubnet.phone_number._2B14155550100',
    );
  });
});

describe('token stores', () => {
  const email = 'person@example.com';

  /** Like expo-secure-store: keys of letters, digits, '.', '-' and '_' only, and null for a missing key. */
  function secureStore(): TokenStore & { values: Map<string, string> } {
    const values = new Map<string, string>();
    const check = (key: string) => {
      if (!/^[A-Za-z0-9._-]+$/.test(key)) throw new Error('Invalid key provided to SecureStore');
    };
    return {
      values,
      async get(key) {
        check(key);
        const value = values.get(key);
        return value === undefined ? null : (JSON.parse(value) as Session);
      },
      async set(key, session) {
        check(key);
        values.set(key, JSON.stringify(session));
      },
      async delete(key) {
        check(key);
        values.delete(key);
      },
    };
  }

  /** A store that fails at everything, as a locked Keychain might. */
  const brokenStore: TokenStore = {
    get() {
      throw new Error('locked');
    },
    async set() {
      throw new Error('locked');
    },
    async delete() {
      throw new Error('locked');
    },
  };

  async function verifyEmail(
    target: {
      requestCode(o: { type: 'email'; value: string }): Promise<string>;
      verifyCode(o: { type: 'email'; value: string; code: string }): Promise<Session>;
    },
    server: FakeServer,
  ): Promise<Session> {
    server.paidCodes.set(email, (server.paidCodes.get(email) ?? 0) + 1);
    await target.requestCode({ type: 'email', value: email });
    return target.verifyCode({
      type: 'email',
      value: email,
      code: server.sentCodes.get(email) ?? '',
    });
  }

  it('works with a store that restricts keys and answers null', async () => {
    const store = secureStore();
    const { server, skr } = createTestClient({ tokenStore: store });
    const owner = Keypair.random();
    const login = await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    const verified = await verifyEmail(skr.auth, server);
    expect(store.values.size).toBe(2);
    expect(await skr.auth.getSession('sep10', owner.publicKey())).toEqual(login);
    expect(await skr.auth.getSession('email', email)).toEqual(verified);
    expect(await skr.auth.getSession('email', 'someone@example.com')).toBeUndefined();
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    expect(server.requestsTo('GET', '/v1/auth/sep10')).toHaveLength(1);
  });

  it('ignores whatever a store holds that is not a session', async () => {
    const owner = Keypair.random();
    const junk = new Map<string, unknown>();
    const { server, skr } = createTestClient({
      tokenStore: {
        get: (key) => junk.get(key) as Session,
        set: (key, session) => void junk.set(key, session),
        delete: (key) => void junk.delete(key),
      },
    });
    const key = sessionKey('testnet', 'sep10', owner.publicKey());
    for (const value of [null, 'token', { token: '' }, { token: 'x', kind: 'email' }]) {
      junk.set(key, value);
      expect(await skr.auth.getSession('sep10', owner.publicKey())).toBeUndefined();
    }
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner }),
    ).resolves.toMatchObject({ kind: 'sep10' });
    expect(server.requestsTo('GET', '/v1/auth/sep10')).toHaveLength(1);
  });

  it('carries on when the store fails, keeping new sessions in memory', async () => {
    const events: SdkEvent[] = [];
    const { server, skr } = createTestClient({
      tokenStore: brokenStore,
      onEvent: (event) => events.push(event),
    });
    const storeErrors = () =>
      events.flatMap((event) => (event.type === 'token_store_error' ? [event.operation] : []));

    // The server has used the code up: the session it gave must not be lost.
    const verified = await verifyEmail(skr.auth, server);
    expect(storeErrors()).toEqual(['set']);
    expect(await skr.auth.getSession('email', email)).toEqual(verified);

    const owner = Keypair.random();
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    expect(server.requestsTo('GET', '/v1/auth/sep10')).toHaveLength(1);
    expect(storeErrors()).toEqual(['set', 'get', 'set']);

    // Logging out forgets the session in memory, and reports that the store could not.
    await expect(skr.auth.logout('email', email)).rejects.toThrow('locked');
    expect(await skr.auth.getSession('email', email)).toBeUndefined();
  });

  it('registers with a code verified while the store was failing', async () => {
    const { server, skr } = createTestClient({ tokenStore: brokenStore });
    const owner = Keypair.random();
    server.createAccount(owner.publicKey());
    const setup = skr.setup({ account: owner.publicKey(), signer: owner });
    await verifyEmail(setup, server);
    await expect(
      setup.register({
        identities: [{ role: 'owner', authMethods: [{ type: 'email', value: email }] }],
      }),
    ).resolves.toMatchObject({ address: owner.publicKey() });
  });
});
