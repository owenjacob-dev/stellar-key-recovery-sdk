// End-to-end tests against the real testnet deployment of Stellar Key
// Recovery, Horizon testnet, Soroban testnet RPC and friendbot.
//
//   SKR_INTEGRATION=1 npm run test:integration
//
// They create fresh accounts with friendbot, so they need no secrets, and
// they delete the registrations they make.

import { Account, Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keypairSigner, StellarKeyRecovery } from '../../src/index.js';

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

  it('leaves the account usable: the new key can remove the server signer', async () => {
    const account = await skr.stellar.loadAccount(owner.publicKey());
    const serverKeys = account.signers.filter(
      (s) => s.key !== newKey.publicKey() && s.key !== owner.publicKey(),
    );
    const builder = new TransactionBuilder(new Account(owner.publicKey(), account.sequence), {
      fee: '10000',
      networkPassphrase: skr.config.networkPassphrase,
    }).setTimeout(120);
    for (const signer of serverKeys) {
      builder.addOperation(
        Operation.setOptions({ signer: { ed25519PublicKey: signer.key, weight: 0 } }),
      );
    }
    const transaction = builder.build();
    transaction.sign(newKey);
    await expect(skr.stellar.submitTransaction(transaction)).resolves.toMatchObject({
      hash: expect.any(String),
    });
    expect(events.some((event) => event.includes('/v1/accounts'))).toBe(true);
  });
});
