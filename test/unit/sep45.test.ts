import {
  Address,
  Keypair,
  nativeToScVal,
  SorobanDataBuilder,
  StrKey,
  type Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  checkSep45Footprint,
  MAX_SIGNATURE_LEDGERS,
  readSep45Challenge,
  type Sep45ChallengeExpectations,
} from '../../src/auth/sep45.js';
import { type EntrySigner, StellarKeyRecovery } from '../../src/index.js';
import {
  contractDataKey,
  type FakeServer,
  json,
  PASSPHRASE,
  RPC_URL,
  randomBytes,
} from './helpers/fake-server.js';
import { createTestClient } from './helpers/sdk.js';

const DOMAIN = 'wallet.example.com';

/** A contract account whose `__check_auth` accepts an Ed25519 signature from one key. */
function contractAccount(server: FakeServer): {
  address: string;
  signer: EntrySigner;
  signed: () => number;
} {
  const address = StrKey.encodeContract(randomBytes(32));
  const key = Keypair.random();
  server.contractSigners.set(address, key.publicKey());
  let signed = 0;
  return {
    address,
    signer: async (_preimage, payload) => {
      signed += 1;
      return { signature: key.sign(payload), publicKey: key.publicKey() };
    },
    signed: () => signed,
  };
}

/** A client domain's key, as an entry signer that counts what it signs. */
function domainSigner(): { key: Keypair; signer: EntrySigner; signed: () => number } {
  const key = Keypair.random();
  let signed = 0;
  return {
    key,
    signer: async (_preimage, payload) => {
      signed += 1;
      return { signature: key.sign(payload), publicKey: key.publicKey() };
    },
    signed: () => signed,
  };
}

/** The requests made, in order: RPC calls by method, others by method and path. */
function requestLog(server: FakeServer): string[] {
  return server.requests.map((r) =>
    r.url.startsWith(RPC_URL)
      ? (JSON.parse(r.body) as { method: string }).method
      : `${r.method} ${new URL(r.url).host}${new URL(r.url).pathname}`,
  );
}

/** The transaction the SDK asked the RPC server to simulate. */
function simulatedTransaction(server: FakeServer): Transaction {
  const request = server.requests.find(
    (r) =>
      r.url.startsWith(RPC_URL) &&
      (JSON.parse(r.body) as { method: string }).method === 'simulateTransaction',
  );
  const { params } = JSON.parse(request?.body ?? '{}') as { params: { transaction: string } };
  return TransactionBuilder.fromXdr(params.transaction, PASSPHRASE) as Transaction;
}

/** Calls a function expected to throw, and returns what it threw. */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('It did not throw');
}

const API = 'testnet-api.stellar-key-recovery.com';

describe('loginWithSep45', () => {
  it('logs in a contract account, signing only its own entry', async () => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    const session = await skr.auth.loginWithSep45({
      account: wallet.address,
      signer: wallet.signer,
    });
    expect(session).toMatchObject({ kind: 'sep45', subject: wallet.address });
    expect(wallet.signed()).toBe(1);

    const challenge = server.requestsTo('GET', '/v1/auth/sep45')[0];
    expect(new URL(challenge?.url ?? '').searchParams.get('home_domain')).toBe(
      'testnet.stellar-key-recovery.com',
    );
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).resolves.toEqual(session);
    expect(server.requests).toHaveLength(5);
  });

  it('checks the latest ledger before signing, and simulates the signed call before sending it', async () => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    await skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer });
    expect(requestLog(server)).toEqual([
      'GET testnet.stellar-key-recovery.com/.well-known/stellar.toml',
      `GET ${API}/v1/auth/sep45`,
      'getLatestLedger',
      'simulateTransaction',
      `POST ${API}/v1/auth/sep45`,
    ]);

    // The call simulated is web_auth_verify, authorized by the very entries sent.
    const tx = simulatedTransaction(server);
    expect(tx.operations).toHaveLength(1);
    const op = tx.operations[0];
    if (op?.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
      throw new Error('The simulated transaction is not a contract call');
    }
    const call = op.func.invokeContract;
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(server.webAuthContract);
    expect(String(call.functionName)).toBe('web_auth_verify');
    const sent = JSON.parse(server.requestsTo('POST', '/v1/auth/sep45')[0]?.body ?? '{}') as {
      authorization_entries: string;
    };
    expect(xdr.encodeArray(xdr.SorobanAuthorizationEntry, op.auth ?? [], 'base64')).toBe(
      sent.authorization_entries,
    );
  });

  it('sends nothing when the call fails in simulation, as when the contract refuses the signature', async () => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    // The contract's __check_auth accepts another key than the one that signs.
    server.contractSigners.set(wallet.address, Keypair.random().publicKey());
    const error = await skr.auth
      .loginWithSep45({ account: wallet.address, signer: wallet.signer })
      .catch((e) => e);
    expect(error).toMatchObject({
      name: 'StellarKeyRecoveryError',
      code: 'authorization_failed',
      message: expect.stringContaining('HostError: Error(Auth, InvalidSignature)'),
    });
    // The diagnostic events after the first line are left out, for a hint.
    expect(error.message).not.toContain('Event log');
    expect(error.message).toContain('does the contract account exist on this network');
    expect(server.requestsTo('POST', '/v1/auth/sep45')).toHaveLength(0);
  });

  it('sends nothing when the call would change more than the nonces', async () => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    const token = StrKey.encodeContract(randomBytes(32));
    server.simulation.extraWrites = [contractDataKey(token, xdr.ScVal.scvSymbol('Balance'))];
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).rejects.toMatchObject({
      name: 'SecurityError',
      code: 'unexpected_effects',
      message: expect.stringContaining(`data of ${token}`),
    });
    expect(server.requestsTo('POST', '/v1/auth/sep45')).toHaveLength(0);
  });

  it("accepts a call that restores the web auth contract's instance from the archive", async () => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    server.simulation.extraWrites = [
      contractDataKey(server.webAuthContract, xdr.ScVal.scvLedgerKeyContractInstance()),
    ];
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).resolves.toMatchObject({ kind: 'sep45' });
  });

  it.each([
    ['would stay valid too long', MAX_SIGNATURE_LEDGERS + 1, /at most 360/],
    ['have expired', 0, /has passed/],
  ])('refuses to sign entries that %s', async (_name, ledgers, message) => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    server.sep45ExpirationLedgers = ledgers;
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).rejects.toMatchObject({
      name: 'SecurityError',
      code: 'invalid_challenge',
      message: expect.stringMatching(message),
    });
    expect(wallet.signed()).toBe(0);
    expect(requestLog(server)).not.toContain('simulateTransaction');
  });

  it('signs entries that stay valid for as long as it allows', async () => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    server.sep45ExpirationLedgers = MAX_SIGNATURE_LEDGERS;
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).resolves.toMatchObject({ kind: 'sep45' });
  });

  it('needs a Stellar RPC server, which pubnet has no default for', async () => {
    const server = createTestClient().server;
    const skr = new StellarKeyRecovery({ network: 'pubnet', fetch: server.fetch });
    await expect(
      skr.auth.loginWithSep45({
        account: StrKey.encodeContract(randomBytes(32)),
        signer: Keypair.random(),
      }),
    ).rejects.toMatchObject({
      name: 'ConfigurationError',
      code: 'rpc_url_required',
      message: expect.stringContaining('rpcUrl'),
    });
    expect(server.requests).toHaveLength(0);
  });

  it('reports a Stellar RPC server that fails, before anything is signed', async () => {
    const { server, skr } = createTestClient();
    const wallet = contractAccount(server);
    server.overrides.set(`POST ${RPC_URL}/`, () => json(503, { message: 'unavailable' }));
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).rejects.toMatchObject({ name: 'RpcError', code: 'rpc_error', status: 503 });
    expect(wallet.signed()).toBe(0);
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
    server.overrides.set('GET /v1/auth/sep45', async (_request, url) => {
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

describe('loginWithSep45 with a client domain', () => {
  it("signs the client domain's entry when the server verifies the domain", async () => {
    const domain = domainSigner();
    const { server, skr } = createTestClient({
      clientDomain: { domain: DOMAIN, signAuthEntry: domain.signer },
    });
    server.verifiedClientDomains.set(DOMAIN, domain.key.publicKey());
    server.stellarTomls.set(DOMAIN, `SIGNING_KEY="${domain.key.publicKey()}"\n`);
    const wallet = contractAccount(server);

    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).resolves.toMatchObject({ kind: 'sep45' });
    expect(wallet.signed()).toBe(1);
    expect(domain.signed()).toBe(1);
    const challenge = server.requestsTo('GET', '/v1/auth/sep45')[0];
    expect(new URL(challenge?.url ?? '').searchParams.get('client_domain')).toBe(DOMAIN);

    // The domain's key is loaded once.
    await skr.auth.loginWithSep45({
      account: wallet.address,
      signer: wallet.signer,
      reuse: false,
    });
    expect(domain.signed()).toBe(2);
    expect(requestLog(server).filter((r) => r.startsWith(`GET ${DOMAIN}`))).toHaveLength(1);
  });

  it("uses a pinned key without loading the domain's stellar.toml", async () => {
    const domain = domainSigner();
    const { server, skr } = createTestClient({
      clientDomain: {
        domain: DOMAIN,
        signingKey: domain.key.publicKey(),
        signAuthEntry: domain.signer,
      },
    });
    server.verifiedClientDomains.set(DOMAIN, domain.key.publicKey());
    const wallet = contractAccount(server);
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).resolves.toMatchObject({ kind: 'sep45' });
    expect(domain.signed()).toBe(1);
    expect(requestLog(server).filter((r) => r.startsWith(`GET ${DOMAIN}`))).toHaveLength(0);
  });

  it('logs in without signing for the domain when the server ignores it', async () => {
    const domain = domainSigner();
    const { server, skr } = createTestClient({
      clientDomain: { domain: DOMAIN, signAuthEntry: domain.signer },
    });
    server.stellarTomls.set(DOMAIN, `SIGNING_KEY="${domain.key.publicKey()}"\n`);
    const wallet = contractAccount(server);
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).resolves.toMatchObject({ kind: 'sep45' });
    expect(domain.signed()).toBe(0);
  });

  it("refuses a challenge naming another account for the domain than its stellar.toml's", async () => {
    const domain = domainSigner();
    const { server, skr } = createTestClient({
      clientDomain: { domain: DOMAIN, signAuthEntry: domain.signer },
    });
    server.verifiedClientDomains.set(DOMAIN, Keypair.random().publicKey());
    server.stellarTomls.set(DOMAIN, `SIGNING_KEY="${domain.key.publicKey()}"\n`);
    const wallet = contractAccount(server);
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).rejects.toMatchObject({
      name: 'SecurityError',
      code: 'invalid_challenge',
      message: expect.stringContaining('client_domain_account'),
    });
    expect(wallet.signed()).toBe(0);
    expect(domain.signed()).toBe(0);
  });

  it('refuses a client domain whose stellar.toml has no signing key, before asking for a challenge', async () => {
    const domain = domainSigner();
    const { server, skr } = createTestClient({
      clientDomain: { domain: DOMAIN, signAuthEntry: domain.signer },
    });
    server.stellarTomls.set(DOMAIN, 'VERSION="2.0.0"\n');
    const wallet = contractAccount(server);
    await expect(
      skr.auth.loginWithSep45({ account: wallet.address, signer: wallet.signer }),
    ).rejects.toMatchObject({
      name: 'SecurityError',
      code: 'invalid_stellar_toml',
      message: expect.stringContaining('clientDomain.signingKey'),
    });
    expect(server.requestsTo('GET', '/v1/auth/sep45')).toHaveLength(0);
  });
});

describe('readSep45Challenge', () => {
  async function challenge(options: { clientDomainKey?: string } = {}) {
    const server = createTestClient().server;
    const account = StrKey.encodeContract(randomBytes(32));
    let query = `account=${account}&home_domain=testnet.stellar-key-recovery.com`;
    if (options.clientDomainKey !== undefined) {
      server.verifiedClientDomains.set(DOMAIN, options.clientDomainKey);
      query += `&client_domain=${DOMAIN}`;
    }
    const response = await server.fetch(`https://${API}/v1/auth/sep45?${query}`);
    const { authorization_entries } = (await response.json()) as { authorization_entries: string };
    const expected: Sep45ChallengeExpectations = {
      account,
      homeDomain: 'testnet.stellar-key-recovery.com',
      webAuthDomain: API,
      serverAccount: server.serverKey.publicKey(),
      webAuthContractId: server.webAuthContract,
      networkPassphrase: PASSPHRASE,
      latestLedger: server.ledgerSequence,
      ...(options.clientDomainKey !== undefined && {
        clientDomain: { domain: DOMAIN, account: options.clientDomainKey },
      }),
    };
    return { encoded: authorization_entries, expected, server };
  }

  it('accepts a valid challenge', async () => {
    const { encoded, expected } = await challenge();
    const checked = readSep45Challenge(encoded, expected);
    expect(checked.entries).toHaveLength(2);
    expect(checked.nonce).toMatch(/^[0-9a-f]{16}$/);
    expect(checked.clientDomainAccount).toBeUndefined();
    expect(checked.args.type).toBe('scvMap');
  });

  it.each([
    ['account', { account: StrKey.encodeContract(new Uint8Array(32)) }],
    ['home domain', { homeDomain: 'evil.example.com' }],
    ['web auth domain', { webAuthDomain: 'evil.example.com' }],
    ['server account', { serverAccount: Keypair.random().publicKey() }],
    ['contract', { webAuthContractId: StrKey.encodeContract(new Uint8Array(32)) }],
  ])('refuses a challenge with the wrong %s', async (_name, override) => {
    const { encoded, expected } = await challenge();
    expect(() => readSep45Challenge(encoded, { ...expected, ...override })).toThrow(
      /SEP-45 challenge failed/,
    );
  });

  it('accepts a challenge that verifies the client domain asked for', async () => {
    const key = Keypair.random().publicKey();
    const { encoded, expected } = await challenge({ clientDomainKey: key });
    const checked = readSep45Challenge(encoded, expected);
    expect(checked.entries).toHaveLength(3);
    expect(checked.clientDomainAccount).toBe(key);
  });

  it('accepts a challenge that leaves out the client domain asked for', async () => {
    const { encoded, expected } = await challenge();
    const checked = readSep45Challenge(encoded, {
      ...expected,
      clientDomain: { domain: DOMAIN, account: Keypair.random().publicKey() },
    });
    expect(checked.entries).toHaveLength(2);
    expect(checked.clientDomainAccount).toBeUndefined();
  });

  it('refuses a challenge that verifies another client domain than the one asked for', async () => {
    const key = Keypair.random().publicKey();
    const { encoded, expected } = await challenge({ clientDomainKey: key });
    expect(() =>
      readSep45Challenge(encoded, {
        ...expected,
        clientDomain: { domain: 'other.example.com', account: key },
      }),
    ).toThrow(/client_domain is "wallet.example.com", not "other.example.com"/);
    expect(() =>
      readSep45Challenge(encoded, {
        ...expected,
        clientDomain: { domain: DOMAIN, account: Keypair.random().publicKey() },
      }),
    ).toThrow(/client_domain_account/);
    expect(() => readSep45Challenge(encoded, { ...expected, clientDomain: undefined })).toThrow(
      /verifies a client domain, but none was asked for/,
    );
  });

  it("refuses client domain arguments without an entry for the domain's account", async () => {
    const { encoded, expected } = await challenge({
      clientDomainKey: Keypair.random().publicKey(),
    });
    const entries = xdr.decodeArray(xdr.SorobanAuthorizationEntry, encoded, 'base64');
    expect(() =>
      readSep45Challenge(
        xdr.encodeArray(xdr.SorobanAuthorizationEntry, entries.slice(0, 2), 'base64'),
        expected,
      ),
    ).toThrow(/not for the server, the contract account and the client domain only/);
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

  it('bounds how long the entries the client signs stay valid', async () => {
    const { encoded, expected, server } = await challenge();
    const expiration = expected.latestLedger + server.sep45ExpirationLedgers;
    const at = (latestLedger: number) => () =>
      readSep45Challenge(encoded, { ...expected, latestLedger });
    expect(at(expiration - MAX_SIGNATURE_LEDGERS)).not.toThrow();
    expect(at(expiration - MAX_SIGNATURE_LEDGERS - 1)).toThrow(
      /would stay valid until ledger \d+, 361 ledgers after the latest/,
    );
    expect(at(expiration - 1)).not.toThrow();
    expect(at(expiration)).toThrow(/has passed/);
  });

  it("bounds how long the client domain's entry stays valid too", async () => {
    const key = Keypair.random().publicKey();
    const { encoded, expected } = await challenge({ clientDomainKey: key });
    const entries = xdr.decodeArray(xdr.SorobanAuthorizationEntry, encoded, 'base64');
    const entry = entries[2] as xdr.SorobanAuthorizationEntry;
    if (entry.credentials.type !== 'sorobanCredentialsAddress') throw new Error('unexpected');
    const credentials = entry.credentials.address;
    entries[2] = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: credentials.address,
          nonce: credentials.nonce,
          signatureExpirationLedger: expected.latestLedger + MAX_SIGNATURE_LEDGERS + 1,
          signature: credentials.signature,
        }),
      ),
      rootInvocation: entry.rootInvocation,
    });
    expect(() =>
      readSep45Challenge(
        xdr.encodeArray(xdr.SorobanAuthorizationEntry, entries, 'base64'),
        expected,
      ),
    ).toThrow(new RegExp(`entry for ${key} would stay valid`));
  });
});

describe('checkSep45Footprint', () => {
  const webAuthContractId = StrKey.encodeContract(randomBytes(32));
  const account = StrKey.encodeContract(randomBytes(32));
  const server = Keypair.random().publicKey();
  const other = StrKey.encodeContract(randomBytes(32));
  const allowed = { nonces: [server, account], webAuthContractId };
  const nonceOf = (address: string) =>
    contractDataKey(
      address,
      xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: 7n })),
      xdr.ContractDataDurability.temporary,
    );
  const writing = (...readWrite: xdr.LedgerKey[]) =>
    new SorobanDataBuilder().setFootprint([], readWrite).build();

  it("accepts writes to the entries' nonces and the web auth contract's instance", () => {
    expect(() =>
      checkSep45Footprint(
        writing(
          nonceOf(server),
          nonceOf(account),
          contractDataKey(webAuthContractId, xdr.ScVal.scvLedgerKeyContractInstance()),
        ),
        allowed,
      ),
    ).not.toThrow();
  });

  it.each([
    ['a nonce of another address', nonceOf(other), `a nonce of ${other}`],
    [
      'the instance of another contract',
      contractDataKey(other, xdr.ScVal.scvLedgerKeyContractInstance()),
      `the instance of ${other}`,
    ],
    [
      "the web auth contract's data",
      contractDataKey(webAuthContractId, xdr.ScVal.scvSymbol('Admin')),
      `data of ${webAuthContractId}`,
    ],
    [
      "the account's data",
      contractDataKey(account, xdr.ScVal.scvSymbol('Signers')),
      `data of ${account}`,
    ],
    [
      'an account entry',
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: Keypair.random().xdrAccountId() }),
      ),
      'a ledger entry of type account',
    ],
  ])('refuses a write to %s', (_name, key, described) => {
    expect(
      thrown(() => checkSep45Footprint(writing(nonceOf(account), key), allowed)),
    ).toMatchObject({
      name: 'SecurityError',
      code: 'unexpected_effects',
      message: expect.stringContaining(described),
    });
  });
});
