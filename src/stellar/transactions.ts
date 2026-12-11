import {
  Account,
  Keypair,
  Operation,
  type Transaction,
  TransactionBuilder,
  type xdr,
} from '@stellar/stellar-sdk';
import { SecurityError, ValidationError } from '../errors.js';
import { base64ToBytes, bytesEqual } from '../internal/encoding.js';
import { verifySignature } from '../sep30/accounts.js';
import { signTransactionWithAll, type TransactionSigner } from '../signers.js';
import { assertAccountAddress, assertInteger } from '../validation.js';
import type { AccountState } from './horizon.js';

/** The base fee per operation, in stroops, unless one is given: 0.001 XLM, above the minimum to ride out surges. */
export const DEFAULT_BASE_FEE = '10000';
/** How long a built transaction stays valid, in seconds, unless a timeout is given. */
export const DEFAULT_TIMEOUT_SECONDS = 300;

export interface Thresholds {
  readonly low: number;
  readonly medium: number;
  readonly high: number;
}

/** Who can do what with an account's signers as they will be. */
export interface SignerAnalysis {
  readonly thresholds: Thresholds;
  /** The total weight of the account's own keys: every signer but the recovery servers'. */
  readonly ownerWeight: number;
  /** The total weight of the recovery servers' keys. */
  readonly recoveryWeight: number;
  /**
   * Whether the account's own keys reach its high threshold. They must, to
   * log in with SEP-10 and to change the registration later.
   */
  readonly ownerCanReachHigh: boolean;
  /** Whether the recovery servers' keys together reach the high threshold, as recovering the account needs. */
  readonly recoveryCanReachHigh: boolean;
  /**
   * Whether one recovery server's key reaches the high threshold alone. That
   * server can then recover the account by itself, so it is trusted with it.
   * SEP-30 recommends two servers whose keys reach it only together.
   */
  readonly singleServerCanRecover: boolean;
}

export interface TransactionOptions {
  /** The base fee per operation, in stroops. Default: 10000 (0.001 XLM). */
  readonly fee?: string;
  /** How long the transaction stays valid, in seconds. Default: 300. */
  readonly timeoutSeconds?: number;
}

export interface AddSignersOptions extends TransactionOptions {
  /** The account, as `loadAccount` returns it. */
  readonly account: AccountState;
  /** The recovery servers' keys to add, such as the signing key from the registration, with their weights (1 to 255). */
  readonly signers: readonly { readonly key: string; readonly weight: number }[];
  /** A new weight for the master key (0 to 255). Default: unchanged. */
  readonly masterWeight?: number;
  /** New thresholds (0 to 255 each). Default: unchanged. */
  readonly thresholds?: Partial<Thresholds>;
  /** Keys of other recovery servers already among the account's signers, counted with `signers` in the analysis. */
  readonly otherRecoverySigners?: readonly string[];
  /**
   * Build the transaction even when the analysis finds that the owner would
   * be locked out of the account, or that recovery could never succeed.
   * Default: `false`.
   */
  readonly allowUnsafe?: boolean;
}

export interface RemoveSignersOptions extends TransactionOptions {
  /** The account, as `loadAccount` returns it. */
  readonly account: AccountState;
  /** The signers to remove, such as the signing key of a deleted registration. */
  readonly keys: readonly string[];
  /**
   * Keys of other recovery servers that stay among the account's signers.
   * List them: any signer not listed counts as one of the account's own keys.
   */
  readonly otherRecoverySigners?: readonly string[];
  /**
   * Build the transaction even when the analysis finds that the account's
   * own keys would no longer reach its high threshold. Default: `false`.
   */
  readonly allowUnsafe?: boolean;
}

export interface RecoveryTransactionOptions extends TransactionOptions {
  /** The account, as `loadAccount` returns it. */
  readonly account: AccountState;
  /** The user's new key (`G...`). */
  readonly newSigner: string;
  /**
   * The new key's weight (1 to 255). Default: the account's high threshold
   * (at least 1), so that the new key controls the account on its own.
   */
  readonly weight?: number;
  /**
   * Signers to remove, such as the lost key. Naming the account itself
   * disables its master key (sets its weight to 0).
   */
  readonly removeSigners?: readonly string[];
}

/**
 * Builds a transaction that adds recovery servers' keys as signers of an
 * account, and analyses what the account's signers can do afterwards. The
 * account's own keys must sign it, reaching its high threshold.
 *
 * @throws {ValidationError} `owner_locked_out` if the account's own keys
 *   would no longer reach its high threshold, or `recovery_impossible` if the
 *   recovery servers' keys would not reach it either (unless `allowUnsafe`)
 */
export function buildAddSignersTransaction(
  options: AddSignersOptions,
  networkPassphrase: string,
): { transaction: Transaction; analysis: SignerAnalysis } {
  const { account } = options;
  if (!Array.isArray(options.signers) || options.signers.length === 0) {
    throw new ValidationError('signers must list at least one key to add', {
      code: 'invalid_signers',
      field: 'signers',
    });
  }
  const added = new Map<string, number>();
  for (const [i, signer] of options.signers.entries()) {
    assertAccountAddress(signer?.key, `signers[${i}].key`);
    assertInteger(signer.weight, `signers[${i}].weight`, 1, 255);
    if (signer.key === account.address) {
      throw new ValidationError("The account's own key cannot be added as a signer", {
        code: 'invalid_signers',
        field: `signers[${i}].key`,
      });
    }
    added.set(signer.key, signer.weight);
  }
  if (options.masterWeight !== undefined)
    assertInteger(options.masterWeight, 'masterWeight', 0, 255);
  const thresholds: Thresholds = {
    low: options.thresholds?.low ?? account.thresholds.low,
    medium: options.thresholds?.medium ?? account.thresholds.medium,
    high: options.thresholds?.high ?? account.thresholds.high,
  };
  assertInteger(thresholds.low, 'thresholds.low', 0, 255);
  assertInteger(thresholds.medium, 'thresholds.medium', 0, 255);
  assertInteger(thresholds.high, 'thresholds.high', 0, 255);

  // The signers as they will be after the transaction.
  const weights = new Map(account.signers.map((signer) => [signer.key, signer.weight]));
  if (!weights.has(account.address)) weights.set(account.address, 0);
  if (options.masterWeight !== undefined) weights.set(account.address, options.masterWeight);
  for (const [key, weight] of added) weights.set(key, weight);
  const recoveryKeys = new Set([...added.keys(), ...(options.otherRecoverySigners ?? [])]);
  const analysis = analyseSigners(weights, recoveryKeys, thresholds);

  if (!options.allowUnsafe) {
    if (!analysis.ownerCanReachHigh) {
      throw new ValidationError(
        `The account's own keys would weigh ${analysis.ownerWeight}, below its high threshold of ${thresholds.high}: it could no longer log in with SEP-10 or change its registration`,
        { code: 'owner_locked_out', field: 'signers' },
      );
    }
    if (!analysis.recoveryCanReachHigh) {
      throw new ValidationError(
        `The recovery servers' keys would weigh ${analysis.recoveryWeight}, below the account's high threshold of ${thresholds.high}: recovery could never succeed`,
        { code: 'recovery_impossible', field: 'signers' },
      );
    }
  }

  const builder = newBuilder(account, options, networkPassphrase);
  // Signers first and thresholds last, so that no operation weakens the keys signing the next.
  for (const [key, weight] of added) {
    builder.addOperation(Operation.setOptions({ signer: { ed25519PublicKey: key, weight } }));
  }
  const changesThresholds =
    options.thresholds !== undefined &&
    (thresholds.low !== account.thresholds.low ||
      thresholds.medium !== account.thresholds.medium ||
      thresholds.high !== account.thresholds.high);
  if (options.masterWeight !== undefined || changesThresholds) {
    builder.addOperation(
      Operation.setOptions({
        ...(options.masterWeight !== undefined && { masterWeight: options.masterWeight }),
        ...(changesThresholds && {
          lowThreshold: thresholds.low,
          medThreshold: thresholds.medium,
          highThreshold: thresholds.high,
        }),
      }),
    );
  }
  return { transaction: builder.build(), analysis };
}

/**
 * Builds a transaction that removes signers from an account, such as a
 * recovery server's key once its registration is deleted, and analyses what
 * the remaining signers can do. Signers that reach the account's high
 * threshold must sign it.
 *
 * @throws {ValidationError} `invalid_signers` for a key that is not a signer
 *   of the account, or is the account's own; `owner_locked_out` if the
 *   account's own keys would no longer reach its high threshold (unless
 *   `allowUnsafe`)
 */
export function buildRemoveSignersTransaction(
  options: RemoveSignersOptions,
  networkPassphrase: string,
): { transaction: Transaction; analysis: SignerAnalysis } {
  const { account } = options;
  if (!Array.isArray(options.keys) || options.keys.length === 0) {
    throw new ValidationError('keys must list at least one signer to remove', {
      code: 'invalid_signers',
      field: 'keys',
    });
  }
  const weights = new Map(account.signers.map((signer) => [signer.key, signer.weight]));
  if (!weights.has(account.address)) weights.set(account.address, 0);
  const removed = new Set<string>();
  for (const [i, key] of options.keys.entries()) {
    assertAccountAddress(key, `keys[${i}]`);
    if (key === account.address) {
      throw new ValidationError(
        "The account's own key is not removed as a signer: set its master weight to 0 instead",
        { code: 'invalid_signers', field: `keys[${i}]` },
      );
    }
    if (!weights.get(key)) {
      throw new ValidationError(`${key} is not a signer of the account`, {
        code: 'invalid_signers',
        field: `keys[${i}]`,
      });
    }
    removed.add(key);
  }
  for (const key of removed) weights.delete(key);
  const analysis = analyseSigners(
    weights,
    new Set(options.otherRecoverySigners ?? []),
    account.thresholds,
  );
  if (!options.allowUnsafe && !analysis.ownerCanReachHigh) {
    throw new ValidationError(
      `The account's own keys would weigh ${analysis.ownerWeight}, below its high threshold of ${account.thresholds.high}: it could no longer log in with SEP-10 or change its signers`,
      { code: 'owner_locked_out', field: 'keys' },
    );
  }
  const builder = newBuilder(account, options, networkPassphrase);
  for (const key of removed) {
    builder.addOperation(Operation.setOptions({ signer: { ed25519PublicKey: key, weight: 0 } }));
  }
  return { transaction: builder.build(), analysis };
}

/**
 * Builds the transaction that recovers an account: it adds the user's new
 * key as a signer, and removes the signers named, such as the lost key. The
 * recovery servers' signatures must reach the account's high threshold.
 */
export function buildRecoveryTransaction(
  options: RecoveryTransactionOptions,
  networkPassphrase: string,
): Transaction {
  const { account, newSigner } = options;
  assertAccountAddress(newSigner, 'newSigner');
  if (newSigner === account.address) {
    throw new ValidationError("newSigner must be a new key, not the account's own", {
      code: 'invalid_signers',
      field: 'newSigner',
    });
  }
  const weight = options.weight ?? Math.max(account.thresholds.high, 1);
  assertInteger(weight, 'weight', 1, 255);

  const builder = newBuilder(account, options, networkPassphrase);
  builder.addOperation(Operation.setOptions({ signer: { ed25519PublicKey: newSigner, weight } }));
  for (const [i, key] of (options.removeSigners ?? []).entries()) {
    assertAccountAddress(key, `removeSigners[${i}]`);
    if (key === newSigner) {
      throw new ValidationError('removeSigners names the new key', {
        code: 'invalid_signers',
        field: `removeSigners[${i}]`,
      });
    }
    if (key === account.address) {
      builder.addOperation(Operation.setOptions({ masterWeight: 0 }));
    } else if (account.signers.some((signer) => signer.key === key)) {
      builder.addOperation(Operation.setOptions({ signer: { ed25519PublicKey: key, weight: 0 } }));
    } else {
      throw new ValidationError(`removeSigners[${i}] is not a signer of the account`, {
        code: 'invalid_signers',
        field: `removeSigners[${i}]`,
      });
    }
  }
  return builder.build();
}

/**
 * Adds a recovery server's signature to a transaction, after checking that it
 * is the signing key's valid signature of the transaction's hash.
 *
 * @throws {SecurityError} `invalid_signature` if it is not
 */
export function attachServerSignature(
  transaction: Transaction,
  signature: { readonly signingAddress: string; readonly signature: string },
): Transaction {
  assertAccountAddress(signature.signingAddress, 'signingAddress');
  if (!verifySignature(signature.signingAddress, transaction.hash(), signature.signature)) {
    throw new SecurityError(
      `The signature is not ${signature.signingAddress}'s signature of the transaction`,
      {
        code: 'invalid_signature',
      },
    );
  }
  const hint = Keypair.fromPublicKey(signature.signingAddress).signatureHint();
  const sig = base64ToBytes(signature.signature);
  const present = transaction.signatures.some(
    (existing) =>
      bytesEqual(existing.hint.value, hint) && bytesEqual(existing.signature.value, sig),
  );
  if (!present) transaction.addSignature(signature.signingAddress, signature.signature);
  return transaction;
}

/**
 * Sums the weights of the account's signers that have validly signed a
 * transaction. Compare it with the account's thresholds: setting signers and
 * thresholds needs the high threshold.
 */
export function signedWeight(
  transaction: Transaction,
  account: AccountState,
): { weight: number; signers: string[] } {
  const hash = transaction.hash();
  const signers: string[] = [];
  let weight = 0;
  for (const signer of account.signers) {
    if (signer.weight <= 0 || signer.type !== 'ed25519_public_key') continue;
    let keypair: Keypair;
    try {
      keypair = Keypair.fromPublicKey(signer.key);
    } catch {
      continue;
    }
    const hint = keypair.signatureHint();
    const signed = transaction.signatures.some(
      (sig) => bytesEqual(sig.hint.value, hint) && keypair.verify(hash, sig.signature.value),
    );
    if (signed) {
      signers.push(signer.key);
      weight += signer.weight;
    }
  }
  return { weight, signers };
}

/**
 * The signature weight that a transaction changing an account's signers
 * needs: the account's high threshold, or its low threshold if that is higher
 * (the transaction itself needs that much), and at least 1.
 */
export function requiredWeight(account: AccountState): number {
  return Math.max(account.thresholds.high, account.thresholds.low, 1);
}

/**
 * Removes the signatures stellar-core would not use, as it rejects a
 * transaction that carries any (`tx_bad_auth_extra`). It counts signatures in
 * order, each signer once, and stops as soon as they reach the weight needed,
 * so a signature from a key that is not a signer, a second one from the same
 * key, and any after that weight is reached are left over.
 *
 * An account with other kinds of signer (hash(x), pre-authorized transaction
 * or signed payload) is counted in ways this does not model, so its
 * transactions keep every signature.
 *
 * @returns the weight of the signatures kept
 */
export function dropUnusedSignatures(
  transaction: Transaction,
  account: AccountState,
  needed: number = requiredWeight(account),
): number {
  if (account.signers.some((signer) => signer.weight > 0 && signer.type !== 'ed25519_public_key')) {
    return signedWeight(transaction, account).weight;
  }
  const hash = transaction.hash();
  const remaining = account.signers.flatMap((signer) => {
    if (signer.weight <= 0 || signer.type !== 'ed25519_public_key') return [];
    try {
      const keypair = Keypair.fromPublicKey(signer.key);
      return [{ keypair, hint: keypair.signatureHint(), weight: Math.min(signer.weight, 255) }];
    } catch {
      return [];
    }
  });
  const kept: xdr.DecoratedSignature[] = [];
  let weight = 0;
  for (const signature of transaction.signatures) {
    const index = remaining.findIndex(
      ({ keypair, hint }) =>
        bytesEqual(signature.hint.value, hint) && keypair.verify(hash, signature.signature.value),
    );
    const signer = remaining[index];
    if (signer === undefined) continue;
    remaining.splice(index, 1);
    kept.push(signature);
    weight += signer.weight;
    if (weight >= needed) break;
  }
  transaction.signatures.splice(0, transaction.signatures.length, ...kept);
  return weight;
}

/**
 * Signs a transaction bound for the network with each signer in turn, until
 * the signatures reach the weight it needs: no signer is asked for one that
 * stellar-core would refuse as extra. Then drops any signature it would not
 * use anyway, such as one from a key that is not a signer of the account.
 *
 * @param address - the account, passed to a lone signer that names no key of its own
 */
export async function signForNetwork(
  transaction: Transaction,
  signers: TransactionSigner | readonly TransactionSigner[],
  account: AccountState,
  networkPassphrase: string,
  address?: string,
): Promise<Transaction> {
  const needed = requiredWeight(account);
  const signed = await signTransactionWithAll(transaction, signers, networkPassphrase, {
    ...(address !== undefined && { address }),
    done: (current) => signedWeight(current, account).weight >= needed,
  });
  dropUnusedSignatures(signed, account, needed);
  return signed;
}

/** Analyses who can reach the high threshold, given every signer's weight. */
export function analyseSigners(
  weights: ReadonlyMap<string, number>,
  recoveryKeys: ReadonlySet<string>,
  thresholds: Thresholds,
): SignerAnalysis {
  let ownerWeight = 0;
  let recoveryWeight = 0;
  let maxRecoveryWeight = 0;
  for (const [key, weight] of weights) {
    if (recoveryKeys.has(key)) {
      recoveryWeight += weight;
      maxRecoveryWeight = Math.max(maxRecoveryWeight, weight);
    } else {
      ownerWeight += weight;
    }
  }
  // A signer of weight 0 cannot sign, so a threshold of 0 still needs a signer.
  const reaches = (weight: number): boolean => weight > 0 && weight >= thresholds.high;
  return {
    thresholds,
    ownerWeight,
    recoveryWeight,
    ownerCanReachHigh: reaches(ownerWeight),
    recoveryCanReachHigh: reaches(recoveryWeight),
    singleServerCanRecover: reaches(maxRecoveryWeight),
  };
}

function newBuilder(
  account: AccountState,
  options: TransactionOptions,
  networkPassphrase: string,
): TransactionBuilder {
  const fee = options.fee ?? DEFAULT_BASE_FEE;
  if (!/^[1-9]\d*$/.test(fee)) {
    throw new ValidationError('fee must be a whole number of stroops', {
      code: 'invalid_fee',
      field: 'fee',
    });
  }
  const timeout = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  assertInteger(timeout, 'timeoutSeconds', 1, 86_400);
  return new TransactionBuilder(new Account(account.address, account.sequence), {
    fee,
    networkPassphrase,
  }).setTimeout(timeout);
}
