// End-to-end tests against the real testnet deployment of Stellar Key
// Recovery, Horizon testnet, Soroban testnet RPC and friendbot.
//
//   SKR_INTEGRATION=1 npm run test:integration
//
// They create fresh accounts with friendbot, so they need no secrets, and
// they delete the registrations they make.

import {
  Account,
  Address,
  authorizeEntry,
  BASE_FEE,
  Keypair,
  Networks,
  nativeToScVal,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkSep45Footprint } from '../../src/auth/sep45.js';
import { createContext } from '../../src/config.js';
import { keypairSigner, StellarKeyRecovery } from '../../src/index.js';
import { getLatestLedger, simulateTransaction } from '../../src/stellar/rpc.js';

const RPC_URL = 'https://soroban-testnet.stellar.org';

const enabled = process.env.SKR_INTEGRATION === '1';

async function fund(address: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`https://friendbot.stellar.org/?addr=${address}`);
    if (response.ok) return;
    if (attempt === 3)
      throw new Error(`friendbot answered ${response.status}: ${await response.text()}`);
    await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
  }
}

describe.skipIf(!enabled)('testnet', () => {
  const owner = Keypair.random();
  const friend = Keypair.random();
  const payer = Keypair.random();
  const newKey = Keypair.random();
  const events: string[] = [];
  let skr: StellarKeyRecovery;
  let registered = false;

  beforeAll(async () => {
    await Promise.all([fund(owner.publicKey()), fund(friend.publicKey()), fund(payer.publicKey())]);
    skr = new StellarKeyRecovery({
      network: 'testnet',
      onEvent: (event) => {
        if (event.type === 'response') events.push(`${event.method} ${event.url} ${event.status}`);
      },
    });
  });

  afterAll(async () => {
    if (!registered) return;
    // The new key controls the account after recovery; before it, the owner does.
    const device = new StellarKeyRecovery({ network: 'testnet' });
    for (const signer of [newKey, owner]) {
      try {
        await device.auth.loginWithSep10({ account: owner.publicKey(), signer, reuse: false });
        await device.accounts.delete({ address: owner.publicKey() });
        return;
      } catch {
        // Try the next key.
      }
    }
  });

  it('checks the published stellar.toml', async () => {
    const server = await skr.serverConfig();
    expect(server.signingKey).toBe('GDG3TLBP4NJBLITC45NZTLFLKTAS5ON3PMROA2AKJFNF2OB7B7QFKZ5Y');
    expect(server.webAuthContractId).toBe(
      'CCA6SGZCJ3KHGTI6WEDRXWXN5DMFGDXWSSJUMDVY53G4WDR7D37PRPAH',
    );
  });

  it('checks a real SEP-45 challenge, and sends nothing whose call fails in simulation', async () => {
    // A full SEP-45 login needs a deployed account contract whose __check_auth
    // accepts the signature. Without one, the SDK checks the real challenge
    // and the server's signature and signs, then stops at the simulation:
    // the call would fail, so the entries are never sent.
    const account = StrKey.encodeContract(crypto.getRandomValues(new Uint8Array(32)));
    const before = events.length;
    await expect(
      skr.auth.loginWithSep45({ account, signer: Keypair.random(), reuse: false }),
    ).rejects.toMatchObject({
      name: 'StellarKeyRecoveryError',
      code: 'authorization_failed',
      message: expect.stringContaining('fails when simulated'),
    });
    const made = events.slice(before);
    expect(made).toContain('GET https://testnet-api.stellar-key-recovery.com/v1/auth/sep45 200');
    expect(made.filter((event) => event.startsWith(`POST ${RPC_URL}`))).toHaveLength(2);
    expect(made.filter((event) => event.startsWith('POST https://testnet-api'))).toEqual([]);
  });

  it("accepts the footprint of a real web_auth_verify call, which writes only the entries' nonces", async () => {
    // The web auth contract authorizes Stellar accounts as it does contract
    // accounts, so two funded accounts, signing as the client and the server,
    // show what a real call writes.
    const { webAuthContractId } = await skr.serverConfig();
    const ctx = createContext({ network: 'testnet' });
    const expiration = (await getLatestLedger(ctx, RPC_URL)) + 60;
    const values: Record<string, string> = {
      account: owner.publicKey(),
      home_domain: 'testnet.stellar-key-recovery.com',
      nonce: Keypair.random().publicKey().slice(1, 17),
      web_auth_domain: 'testnet-api.stellar-key-recovery.com',
      web_auth_domain_account: friend.publicKey(),
    };
    const args = nativeToScVal(values, {
      type: Object.fromEntries(Object.keys(values).map((name) => [name, ['symbol', 'string']])),
    });
    const entries = await Promise.all(
      [owner, friend].map((key, i) =>
        authorizeEntry(
          new xdr.SorobanAuthorizationEntry({
            credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
              new xdr.SorobanAddressCredentials({
                address: Address.fromString(key.publicKey()).toScAddress(),
                nonce: BigInt(Date.now()) * 10n + BigInt(i),
                signatureExpirationLedger: expiration,
                signature: xdr.ScVal.scvVoid(),
              }),
            ),
            rootInvocation: new xdr.SorobanAuthorizedInvocation({
              function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
                new xdr.InvokeContractArgs({
                  contractAddress: Address.fromString(webAuthContractId as string).toScAddress(),
                  functionName: 'web_auth_verify',
                  args: [args],
                }),
              ),
              subInvocations: [],
            }),
          }),
          key,
          expiration,
          Networks.TESTNET,
        ),
      ),
    );
    const transaction = new TransactionBuilder(
      new Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0'),
      { fee: BASE_FEE, networkPassphrase: Networks.TESTNET },
    )
      .addOperation(
        Operation.invokeContractFunction({
          contract: webAuthContractId as string,
          function: 'web_auth_verify',
          args: [args],
          auth: entries,
        }),
      )
      .setTimeout(0)
      .build();

    const simulation = await simulateTransaction(ctx, RPC_URL, transaction);
    expect(simulation.error).toBeUndefined();
    const transactionData = simulation.transactionData as xdr.SorobanTransactionData;
    const nonces = [owner.publicKey(), friend.publicKey()];
    expect(() =>
      checkSep45Footprint(transactionData, {
        nonces,
        webAuthContractId: webAuthContractId as string,
      }),
    ).not.toThrow();
    const written = transactionData.resources.footprint.readWrite.map((key) =>
      key.type === 'contractData' && key.contractData.key.type === 'scvLedgerKeyNonce'
        ? Address.fromScAddress(key.contractData.contract).toString()
        : key.type,
    );
    expect(written.sort()).toEqual([...nonces].sort());
    // And the same call, checked as if only one of them signed, is refused.
    expect(() =>
      checkSep45Footprint(transactionData, {
        nonces: [owner.publicKey()],
        webAuthContractId: webAuthContractId as string,
      }),
    ).toThrow(expect.objectContaining({ code: 'unexpected_effects' }));
  });

  it('sets up recovery: registers the account and adds the server key as a signer', async () => {
    const setup = skr.setup({
      account: owner.publicKey(),
      signer: keypairSigner(owner, 'testnet'),
    });
    const registration = await setup.register({
      identities: [
        { role: 'friend', authMethods: [{ type: 'stellar_address', value: friend.publicKey() }] },
      ],
    });
    registered = true;
    expect(registration.address).toBe(owner.publicKey());
    expect(registration.signers).toHaveLength(1);

    const added = await setup.addServerSigner();
    expect(added.submitted?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(added.analysis).toMatchObject({ ownerCanReachHigh: true, singleServerCanRecover: true });

    const account = await skr.stellar.loadAccount(owner.publicKey());
    expect(account.signers).toContainEqual(
      expect.objectContaining({ key: added.signingKey, weight: 1 }),
    );
  });

  it('recovers the account on a new device, through a SEP-10 identity', async () => {
    const device = new StellarKeyRecovery({ network: 'testnet' });
    const recovery = device.recovery();
    await recovery.loginWithSep10({ account: friend.publicKey(), signer: friend });
    const found = await recovery.findAccounts();
    expect(found.map(({ account }) => account.address)).toContain(owner.publicKey());

    const result = await recovery.recover({
      account: owner.publicKey(),
      newSigner: newKey.publicKey(),
      removeSigners: [owner.publicKey()],
    });
    expect(result.status).toBe('submitted');
    expect(result.ledger).toBeGreaterThan(0);

    const account = await device.stellar.loadAccount(owner.publicKey());
    expect(account.signers).toContainEqual(
      expect.objectContaining({ key: newKey.publicKey(), weight: 1 }),
    );
    expect(account.signers.find((signer) => signer.key === owner.publicKey())?.weight ?? 0).toBe(0);

    // The new key now controls the account.
    await expect(
      device.auth.loginWithSep10({ account: owner.publicKey(), signer: newKey }),
    ).resolves.toMatchObject({ kind: 'sep10' });
  });

  it('quotes and buys an email code with testnet XLM through x402', async () => {
    const email = `sdk-integration-${Keypair.random().publicKey().slice(1, 11).toLowerCase()}@example.com`;
    const quote = await skr.codes.quote({ type: 'email', value: email });
    expect(quote.options.map((option) => option.asset)).toEqual(['XLM', 'USDC']);

    const purchase = await skr.codes.buy({
      type: 'email',
      value: email,
      quantity: 1,
      payer: keypairSigner(payer, 'testnet'),
      confirm: ({ option }) => option.asset === 'XLM' && Number(option.amount) < 10,
    });
    expect(purchase).toMatchObject({
      quantity: 1,
      payment: { asset: 'XLM', network: 'stellar:testnet' },
    });
    expect(purchase.payment.transaction).toMatch(/^[0-9a-f]{64}$/);
  });

  it('turns recovery off with the new key: removes the server key, then deletes the registration', async () => {
    const device = new StellarKeyRecovery({ network: 'testnet' });
    const { deleted, submitted } = await device
      .setup({ account: owner.publicKey(), signer: newKey })
      .unregister();
    registered = false;
    expect(deleted.address).toBe(owner.publicKey());
    expect(submitted?.hash).toMatch(/^[0-9a-f]{64}$/);

    const account = await device.stellar.loadAccount(owner.publicKey());
    expect(account.signers.map((signer) => signer.key)).not.toContain(deleted.signers[0]?.key);
    expect(events.some((event) => event.includes('/v1/accounts'))).toBe(true);
  });
});
