import { Keypair, type Operation } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import type { AccountState } from '../../src/index.js';
import {
  attachServerSignature,
  buildAddSignersTransaction,
  buildRecoveryTransaction,
  buildRemoveSignersTransaction,
  dropUnusedSignatures,
  requiredWeight,
  signedWeight,
} from '../../src/stellar/transactions.js';
import { PASSPHRASE } from './helpers/fake-server.js';

function account(overrides: Partial<AccountState> = {}): AccountState & { keypair: Keypair } {
  const keypair = Keypair.random();
  return {
    keypair,
    address: keypair.publicKey(),
    sequence: '100',
    thresholds: { low: 0, medium: 0, high: 0 },
    signers: [{ key: keypair.publicKey(), weight: 1, type: 'ed25519_public_key' }],
    ...overrides,
  };
}

const setOptions = (op: Operation) => op as Operation.SetOptions;

describe('buildAddSignersTransaction', () => {
  it('adds a server key to a default account: the single-server setup', () => {
    const state = account();
    const server = Keypair.random().publicKey();
    const { transaction, analysis } = buildAddSignersTransaction(
      { account: state, signers: [{ key: server, weight: 1 }] },
      PASSPHRASE,
    );
    expect(transaction.source).toBe(state.address);
    expect(transaction.sequence).toBe('101');
    expect(transaction.fee).toBe('10000');
    expect(transaction.timeBounds?.maxTime).not.toBe('0');
    expect(transaction.operations).toHaveLength(1);
    expect(setOptions(transaction.operations[0] as Operation).signer).toEqual({
      ed25519PublicKey: server,
      weight: 1,
    });
    expect(analysis).toMatchObject({
      ownerWeight: 1,
      recoveryWeight: 1,
      ownerCanReachHigh: true,
      recoveryCanReachHigh: true,
      singleServerCanRecover: true,
    });
  });

  it('sets thresholds and the master weight after the signers', () => {
    const state = account();
    const [a, b] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
    const { transaction, analysis } = buildAddSignersTransaction(
      {
        account: state,
        signers: [
          { key: a, weight: 5 },
          { key: b, weight: 5 },
        ],
        masterWeight: 10,
        thresholds: { low: 10, medium: 10, high: 10 },
      },
      PASSPHRASE,
    );
    expect(
      transaction.operations.map((op) => setOptions(op).signer?.weight ?? 'thresholds'),
    ).toEqual([5, 5, 'thresholds']);
    expect(setOptions(transaction.operations[2] as Operation)).toMatchObject({
      masterWeight: 10,
      lowThreshold: 10,
      medThreshold: 10,
      highThreshold: 10,
    });
    expect(analysis).toMatchObject({
      ownerCanReachHigh: true,
      recoveryCanReachHigh: true,
      singleServerCanRecover: false,
    });
  });

  it('refuses to lock the owner out', () => {
    const state = account();
    expect(() =>
      buildAddSignersTransaction(
        {
          account: state,
          signers: [{ key: Keypair.random().publicKey(), weight: 10 }],
          thresholds: { high: 10 },
        },
        PASSPHRASE,
      ),
    ).toThrow(expect.objectContaining({ code: 'owner_locked_out' }));
    expect(() =>
      buildAddSignersTransaction(
        {
          account: state,
          signers: [{ key: Keypair.random().publicKey(), weight: 10 }],
          thresholds: { high: 10 },
          allowUnsafe: true,
        },
        PASSPHRASE,
      ),
    ).not.toThrow();
  });

  it('refuses a setup that could never recover the account', () => {
    const state = account({ thresholds: { low: 2, medium: 2, high: 2 } });
    const withMaster = {
      ...state,
      signers: [{ key: state.address, weight: 2, type: 'ed25519_public_key' }],
    };
    expect(() =>
      buildAddSignersTransaction(
        { account: withMaster, signers: [{ key: Keypair.random().publicKey(), weight: 1 }] },
        PASSPHRASE,
      ),
    ).toThrow(expect.objectContaining({ code: 'recovery_impossible' }));
    const other = Keypair.random().publicKey();
    const twoServers = {
      ...withMaster,
      signers: [...withMaster.signers, { key: other, weight: 1, type: 'ed25519_public_key' }],
    };
    const { analysis } = buildAddSignersTransaction(
      {
        account: twoServers,
        signers: [{ key: Keypair.random().publicKey(), weight: 1 }],
        otherRecoverySigners: [other],
      },
      PASSPHRASE,
    );
    expect(analysis).toMatchObject({
      recoveryWeight: 2,
      recoveryCanReachHigh: true,
      singleServerCanRecover: false,
    });
  });

  it('validates its input', () => {
    const state = account();
    expect(() => buildAddSignersTransaction({ account: state, signers: [] }, PASSPHRASE)).toThrow(
      /at least one/,
    );
    expect(() =>
      buildAddSignersTransaction(
        { account: state, signers: [{ key: state.address, weight: 1 }] },
        PASSPHRASE,
      ),
    ).toThrow(/own key/);
    expect(() =>
      buildAddSignersTransaction(
        { account: state, signers: [{ key: Keypair.random().publicKey(), weight: 256 }] },
        PASSPHRASE,
      ),
    ).toThrow(/weight/);
    expect(() =>
      buildAddSignersTransaction(
        { account: state, signers: [{ key: Keypair.random().publicKey(), weight: 1 }], fee: '1.5' },
        PASSPHRASE,
      ),
    ).toThrow(/fee/);
  });
});

describe('buildRecoveryTransaction', () => {
  it('adds the new key at the high threshold and disables a lost master key', () => {
    const state = account({ thresholds: { low: 10, medium: 10, high: 10 } });
    const newKey = Keypair.random().publicKey();
    const tx = buildRecoveryTransaction(
      { account: state, newSigner: newKey, removeSigners: [state.address] },
      PASSPHRASE,
    );
    expect(tx.operations.map((op) => setOptions(op))).toEqual([
      expect.objectContaining({ signer: { ed25519PublicKey: newKey, weight: 10 } }),
      expect.objectContaining({ masterWeight: 0 }),
    ]);
  });

  it('removes a lost signer', () => {
    const lost = Keypair.random().publicKey();
    const state = account();
    const withLost = {
      ...state,
      signers: [...state.signers, { key: lost, weight: 1, type: 'ed25519_public_key' }],
    };
    const tx = buildRecoveryTransaction(
      { account: withLost, newSigner: Keypair.random().publicKey(), removeSigners: [lost] },
      PASSPHRASE,
    );
    expect(setOptions(tx.operations[1] as Operation).signer).toEqual({
      ed25519PublicKey: lost,
      weight: 0,
    });
    expect(() =>
      buildRecoveryTransaction(
        { account: state, newSigner: Keypair.random().publicKey(), removeSigners: [lost] },
        PASSPHRASE,
      ),
    ).toThrow(/not a signer/);
    expect(() =>
      buildRecoveryTransaction({ account: state, newSigner: state.address }, PASSPHRASE),
    ).toThrow(/new key/);
  });
});

describe('buildRemoveSignersTransaction', () => {
  it("removes a server's key, and says the account can no longer be recovered", () => {
    const server = Keypair.random().publicKey();
    const base = account();
    const state = account({
      ...base,
      signers: [...base.signers, { key: server, weight: 1, type: 'ed25519_public_key' }],
    });
    const { transaction, analysis } = buildRemoveSignersTransaction(
      { account: state, keys: [server, server] },
      PASSPHRASE,
    );
    expect(transaction.source).toBe(state.address);
    expect(transaction.operations).toHaveLength(1);
    expect(setOptions(transaction.operations[0] as Operation).signer).toEqual({
      ed25519PublicKey: server,
      weight: 0,
    });
    expect(analysis).toMatchObject({
      ownerWeight: 1,
      recoveryWeight: 0,
      ownerCanReachHigh: true,
      recoveryCanReachHigh: false,
    });
  });

  it("refuses to remove the last of the account's own keys that reach its high threshold", () => {
    const device = Keypair.random().publicKey();
    const server = Keypair.random().publicKey();
    const base = account();
    const state = account({
      ...base,
      thresholds: { low: 10, medium: 10, high: 10 },
      signers: [
        { key: base.address, weight: 0, type: 'ed25519_public_key' },
        { key: device, weight: 10, type: 'ed25519_public_key' },
        { key: server, weight: 10, type: 'ed25519_public_key' },
      ],
    });
    // The server's key is a recovery server's, so it is not one of the account's own.
    expect(() =>
      buildRemoveSignersTransaction(
        { account: state, keys: [device], otherRecoverySigners: [server] },
        PASSPHRASE,
      ),
    ).toThrow(expect.objectContaining({ name: 'ValidationError', code: 'owner_locked_out' }));
    // Nothing left that reaches the threshold, whoever's keys they are.
    expect(() =>
      buildRemoveSignersTransaction({ account: state, keys: [device, server] }, PASSPHRASE),
    ).toThrow(expect.objectContaining({ code: 'owner_locked_out' }));
    expect(
      buildRemoveSignersTransaction(
        { account: state, keys: [device], allowUnsafe: true },
        PASSPHRASE,
      ).transaction.operations,
    ).toHaveLength(1);
  });

  it('validates its input', () => {
    const state = account();
    const stranger = Keypair.random().publicKey();
    for (const keys of [[], [stranger], [state.address], ['GABC']]) {
      expect(() => buildRemoveSignersTransaction({ account: state, keys }, PASSPHRASE)).toThrow(
        expect.objectContaining({ name: 'ValidationError' }),
      );
    }
  });
});

describe('signatures', () => {
  it('attaches a valid server signature once, and refuses an invalid one', () => {
    const state = account();
    const server = Keypair.random();
    const tx = buildRecoveryTransaction(
      { account: state, newSigner: Keypair.random().publicKey() },
      PASSPHRASE,
    );
    const signature = btoa(String.fromCharCode(...server.sign(tx.hash())));
    attachServerSignature(tx, { signingAddress: server.publicKey(), signature });
    attachServerSignature(tx, { signingAddress: server.publicKey(), signature });
    expect(tx.signatures).toHaveLength(1);
    expect(() =>
      attachServerSignature(tx, { signingAddress: Keypair.random().publicKey(), signature }),
    ).toThrow(expect.objectContaining({ name: 'SecurityError', code: 'invalid_signature' }));
  });

  it('sums the weights of the signers that signed', () => {
    const state = account();
    const cosigner = Keypair.random();
    const withCosigner = {
      ...state,
      signers: [
        ...state.signers,
        { key: cosigner.publicKey(), weight: 3, type: 'ed25519_public_key' },
      ],
    };
    const tx = buildRecoveryTransaction(
      { account: withCosigner, newSigner: Keypair.random().publicKey() },
      PASSPHRASE,
    );
    tx.sign(cosigner);
    tx.sign(Keypair.random());
    expect(signedWeight(tx, withCosigner)).toEqual({ weight: 3, signers: [cosigner.publicKey()] });
    tx.sign(state.keypair);
    expect(signedWeight(tx, withCosigner).weight).toBe(4);
  });
});

describe('dropUnusedSignatures', () => {
  // A recovery transaction for an account with two recovery servers' keys and a friend's.
  function recovering(thresholds = { low: 0, medium: 0, high: 2 }) {
    const [serverA, serverB, friend, stranger] = [1, 2, 3, 4].map(() => Keypair.random());
    const state = account({ thresholds });
    const withSigners: AccountState = {
      ...state,
      signers: [
        { key: state.address, weight: 0, type: 'ed25519_public_key' },
        { key: (serverA as Keypair).publicKey(), weight: 1, type: 'ed25519_public_key' },
        { key: (serverB as Keypair).publicKey(), weight: 1, type: 'ed25519_public_key' },
        { key: (friend as Keypair).publicKey(), weight: 2, type: 'ed25519_public_key' },
      ],
    };
    const transaction = buildRecoveryTransaction(
      { account: withSigners, newSigner: Keypair.random().publicKey(), weight: 2 },
      PASSPHRASE,
    );
    return {
      account: withSigners,
      transaction,
      keys: { serverA, serverB, friend, stranger } as Record<string, Keypair>,
    };
  }
  const signers = (transaction: { signatures: { hint: { value: Uint8Array } }[] }) =>
    transaction.signatures.map(({ hint }) => Array.from(hint.value).join(','));
  const hintOf = (keypair: Keypair) => Array.from(keypair.signatureHint()).join(',');

  it('needs the high threshold, the low one if higher, and at least 1', () => {
    expect(requiredWeight(account())).toBe(1);
    expect(requiredWeight(account({ thresholds: { low: 1, medium: 2, high: 3 } }))).toBe(3);
    expect(requiredWeight(account({ thresholds: { low: 4, medium: 2, high: 3 } }))).toBe(4);
  });

  it('drops the signatures after the threshold is reached, as stellar-core leaves them unused', () => {
    const { account: state, transaction, keys } = recovering();
    for (const key of [keys.friend, keys.serverA, keys.serverB]) transaction.sign(key as Keypair);
    expect(dropUnusedSignatures(transaction, state)).toBe(2);
    expect(signers(transaction)).toEqual([hintOf(keys.friend as Keypair)]);
  });

  it('keeps every signature the threshold needs, in order', () => {
    const { account: state, transaction, keys } = recovering();
    for (const key of [keys.serverA, keys.serverB, keys.friend]) transaction.sign(key as Keypair);
    expect(dropUnusedSignatures(transaction, state)).toBe(2);
    expect(signers(transaction)).toEqual([
      hintOf(keys.serverA as Keypair),
      hintOf(keys.serverB as Keypair),
    ]);
  });

  it('leaves alone an account with signers it cannot count, such as a hash(x)', () => {
    const { account: state, transaction, keys } = recovering();
    const withHashSigner: AccountState = {
      ...state,
      signers: [...state.signers, { key: 'XHASH', weight: 1, type: 'sha256_hash' }],
    };
    for (const key of [keys.friend, keys.serverA, keys.stranger]) transaction.sign(key as Keypair);
    expect(dropUnusedSignatures(transaction, withHashSigner)).toBe(3);
    expect(transaction.signatures).toHaveLength(3);
  });

  it('drops signatures from keys that are not signers, and repeated ones', () => {
    const { account: state, transaction, keys } = recovering();
    transaction.sign(keys.stranger as Keypair);
    transaction.sign(keys.serverA as Keypair);
    transaction.sign(keys.serverA as Keypair);
    // Not enough to reach the threshold: every useful signature stays, for more to be added.
    expect(dropUnusedSignatures(transaction, state)).toBe(1);
    expect(signers(transaction)).toEqual([hintOf(keys.serverA as Keypair)]);
  });
});
