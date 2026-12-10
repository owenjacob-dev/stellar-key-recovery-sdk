import { Keypair, nativeToScVal, StrKey, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { readSep45Challenge } from '../../src/auth/sep45.js';
import type { EntrySigner } from '../../src/index.js';
import { json, PASSPHRASE, randomBytes } from './helpers/fake-server.js';
import { createTestClient } from './helpers/sdk.js';

/** A contract account whose `__check_auth` accepts an Ed25519 signature from one key. */
function contractAccount(server: { contractSigners: Map<string, string> }): {
  address: string;
  signer: EntrySigner;
} {
  const address = StrKey.encodeContract(randomBytes(32));
  const key = Keypair.random();
  server.contractSigners.set(address, key.publicKey());
  return {
    address,
    signer: async (_preimage, payload) => ({
      signature: key.sign(payload),
      publicKey: key.publicKey(),
    }),
  };
}

describe('loginWithSep45', () => {
  it('logs in a contract account, signing only its own entry', async () => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    const session = await skr.auth.loginWithSep45({
      account: wallet.address,
      signer: wallet.signer,
    });
    expect(session).toMatchObject({ kind: 'sep45', subject: wallet.address });

    const challenge = server.requestsTo('GET', '/v1/auth/sep45')[0];
    expect(new URL(challenge?.url ?? '').searchParams.get('home_domain')).toBe(
      'testnet.stellar-key-recovery.com',
    );
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).resolves.toEqual(session);
  });

  it('refuses a challenge whose server entry is not signed by the server key', async () => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    const impostor = createTestClient().server;
    impostor.contractSigners.set(wallet.address, 'unused');
    server.overrides.set('GET /v1/auth/sep45', async (_request, url) => {
      // A challenge from another server key, with this server's toml.
      const response = await impostor.fetch(url.toString());
      return response;
    });
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).rejects.toMatchObject({
      name: 'SecurityError',
      code: 'invalid_challenge',
    });
    expect(server.requestsTo('POST', '/v1/auth/sep45')).toHaveLength(0);
  });

  it('refuses a contract account that is not a C address', async () => {
    const { skr } = createTestClient();
    await expect(
      skr.auth.loginWithSep45({ account: Keypair.random().publicKey(), signer: Keypair.random() }),
    ).rejects.toMatchObject({ code: 'invalid_address' });
  });

  it('refuses entries the server altered', async () => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    server.overrides.set('GET /v1/auth/sep45', async (request, url) => {
      server.overrides.delete('GET /v1/auth/sep45');
      const response = await server.fetch(url.toString());
      const body = (await response.json()) as { authorization_entries: string };
      const entries = xdr.decodeArray(
        xdr.SorobanAuthorizationEntry,
        body.authorization_entries,
        'base64',
      );
      // A sub-invocation on the client's entry: it would authorize more than web_auth_verify.
      const client = entries[1] as xdr.SorobanAuthorizationEntry;
      client.rootInvocation.subInvocations.push(
        xdr.SorobanAuthorizedInvocation.fromXdr(client.rootInvocation.toXdr('base64'), 'base64'),
      );
      void request;
      return json(200, {
        authorization_entries: xdr.encodeArray(xdr.SorobanAuthorizationEntry, entries, 'base64'),
        network_passphrase: PASSPHRASE,
      });
    });
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).rejects.toMatchObject({
      code: 'invalid_challenge',
    });
  });
});

describe('readSep45Challenge', () => {
  async function challenge(
    server = createTestClient().server,
    account = StrKey.encodeContract(randomBytes(32)),
  ) {
    const response = await server.fetch(
      `https://testnet-api.stellar-key-recovery.com/v1/auth/sep45?account=${account}&home_domain=testnet.stellar-key-recovery.com`,
    );
    const { authorization_entries } = (await response.json()) as { authorization_entries: string };
    const expected = {
      account,
      homeDomain: 'testnet.stellar-key-recovery.com',
      webAuthDomain: 'testnet-api.stellar-key-recovery.com',
      serverAccount: server.serverKey.publicKey(),
      webAuthContractId: server.webAuthContract,
      networkPassphrase: PASSPHRASE,
    };
    return { encoded: authorization_entries, expected, server };
  }

  it('accepts a valid challenge', async () => {
    const { encoded, expected } = await challenge();
    const checked = readSep45Challenge(encoded, expected);
    expect(checked.entries).toHaveLength(2);
    expect(checked.nonce).toMatch(/^[0-9a-f]{16}$/);
    expect(checked.clientDomainAccount).toBeUndefined();
  });

  it.each([
    ['account', { account: StrKey.encodeContract(new Uint8Array(32)) }],
    ['home domain', { homeDomain: 'evil.example.com' }],
    ['web auth domain', { webAuthDomain: 'evil.example.com' }],
    ['server account', { serverAccount: Keypair.random().publicKey() }],
    ['contract', { webAuthContractId: StrKey.encodeContract(new Uint8Array(32)) }],
    ['client domain', { clientDomain: 'wallet.example.com' }],
  ])('refuses a challenge with the wrong %s', async (_name, override) => {
    const { encoded, expected } = await challenge();
    expect(() => readSep45Challenge(encoded, { ...expected, ...override })).toThrow(
      /SEP-45 challenge failed/,
    );
  });

  it('refuses entries with different arguments, or extra entries', async () => {
    const { encoded, expected } = await challenge();
    const entries = xdr.decodeArray(xdr.SorobanAuthorizationEntry, encoded, 'base64');
    const changed = xdr.SorobanAuthorizationEntry.fromXdr(
      (entries[1] as xdr.SorobanAuthorizationEntry).toXdr('base64'),
      'base64',
    );
    const fn = changed.rootInvocation.function;
    if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') throw new Error('unexpected');
    fn.contractFn.args[0] = nativeToScVal(
      { nonce: 'other' },
      { type: { nonce: ['symbol', 'string'] } },
    );
    expect(() =>
      readSep45Challenge(
        xdr.encodeArray(xdr.SorobanAuthorizationEntry, [entries[0] as never, changed], 'base64'),
        expected,
      ),
    ).toThrow(/same arguments/);
    expect(() =>
      readSep45Challenge(
        xdr.encodeArray(xdr.SorobanAuthorizationEntry, [...entries, entries[1] as never], 'base64'),
        expected,
      ),
    ).toThrow(/two entries/);
    expect(() => readSep45Challenge('not xdr', expected)).toThrow(/decoded/);
  });
});
