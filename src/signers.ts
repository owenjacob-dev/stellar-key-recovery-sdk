import {
  contract,
  FeeBumpTransaction,
  Keypair,
  type SigningCallback,
  type Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import type { ClientStellarSigner } from '@x402/stellar';
import { SecurityError, StellarKeyRecoveryError, ValidationError } from './errors.js';
import { bytesEqual } from './internal/encoding.js';
import { NETWORKS, type NetworkName } from './networks.js';

/**
 * A SEP-43 `signTransaction`: takes a transaction envelope (base64 XDR) and
 * returns it signed. Stellar Wallets Kit, Freighter and most wallet libraries
 * provide one. Returning the signed XDR as a plain string works too.
 */
export type SignTransactionFunction = (
  xdr: string,
  opts?: { networkPassphrase?: string; address?: string },
) => Promise<{ signedTxXdr: string; signerAddress?: string; error?: unknown } | string>;

/**
 * Something that signs Stellar transactions: a `Keypair`, a SEP-43
 * `signTransaction` function, or an object with one (a wallet kit, or
 * {@link keypairSigner}).
 *
 * The SDK passes SEP-43's `address`, the key to sign with, to an object's
 * `signTransaction` when the object names it: give the object an `address`
 * when its key is not the account's own, such as a co-signer's or the new key
 * after a recovery. A signer that names no key gets the account's address
 * when it signs alone, and none in a group.
 */
export type TransactionSigner =
  | Keypair
  | SignTransactionFunction
  | { readonly signTransaction: SignTransactionFunction; readonly address?: string };

/**
 * What pays for codes: an account and a SEP-43 `signAuthEntry` that signs
 * the Soroban authorization entry of the payment. This is
 * `ClientStellarSigner` from `@x402/stellar`; wallet kits provide one, and so
 * does {@link keypairSigner}. The built-in payment scheme pays from `G...`
 * accounts; a contract account (`C...`) needs a `paymentScheme` that signs for it.
 */
export type PaymentSigner = ClientStellarSigner;

/**
 * Signs a SEP-45 challenge's authorization entry for a contract account, the
 * way the account's `__check_auth` expects. It is the `SigningCallback` of
 * `authorizeEntry` in `@stellar/stellar-sdk`: given the entry's preimage and
 * its hash, return an Ed25519 signature (with its `publicKey`), or a whole
 * `signatureScVal` for contracts with their own signature format, such as
 * passkey wallets. A `Keypair` works for `G...` signers, such as a client
 * domain's key.
 */
export type EntrySigner = Keypair | SigningCallback;

/** A signer for a keypair the app holds: signs transactions, authorization entries and payments. */
export interface KeypairSigner {
  /** The keypair's account (`G...`). */
  readonly address: string;
  readonly signTransaction: (
    xdr: string,
    opts?: { networkPassphrase?: string; address?: string },
  ) => Promise<{ signedTxXdr: string; signerAddress?: string }>;
  readonly signAuthEntry: (
    authEntry: string,
    opts?: { networkPassphrase?: string; address?: string },
  ) => Promise<{ signedAuthEntry: string; signerAddress?: string }>;
}

/**
 * Wraps a secret key or `Keypair` the app holds as a signer that works
 * everywhere the SDK takes one: SEP-10 logins, adding signers, and paying for
 * codes. For keys a wallet extension or hardware device holds, pass the
 * wallet's own SEP-43 functions instead.
 *
 * @param key - a secret key (`S...`) or `Keypair`
 * @param network - `'testnet'`, `'pubnet'`, or a network passphrase
 */
export function keypairSigner(key: string | Keypair, network: NetworkName | string): KeypairSigner {
  const keypair = typeof key === 'string' ? Keypair.fromSecret(key) : key;
  const passphrase =
    network === 'testnet' || network === 'pubnet' ? NETWORKS[network].networkPassphrase : network;
  const signer = new contract.KeypairSigner(keypair, passphrase);
  return {
    address: signer.address,
    signTransaction: signer.signTransaction,
    signAuthEntry: signer.signAuthEntry,
  };
}

/** Whether a value is a `Keypair` (checked by shape, so another copy of the Stellar SDK works too). */
export function isKeypair(value: unknown): value is Keypair {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Keypair).publicKey === 'function' &&
    typeof (value as Keypair).sign === 'function' &&
    typeof (value as Keypair).canSign === 'function'
  );
}

/**
 * Signs a transaction with a {@link TransactionSigner} and returns the signed
 * transaction. A wallet must not change what it signs: if the transaction it
 * returns differs from the one given, this throws {@link SecurityError}.
 */
export async function signTransactionWith(
  transaction: Transaction,
  signer: TransactionSigner,
  networkPassphrase: string,
  address?: string,
): Promise<Transaction> {
  if (isKeypair(signer)) {
    transaction.sign(signer);
    return transaction;
  }
  const sign =
    typeof signer === 'function'
      ? signer
      : typeof signer?.signTransaction === 'function'
        ? signer.signTransaction.bind(signer)
        : undefined;
  if (sign === undefined) {
    throw new ValidationError(
      'A signer must be a Keypair, a signTransaction function, or an object with one',
      {
        code: 'invalid_signer',
        field: 'signer',
      },
    );
  }

  let result: Awaited<ReturnType<SignTransactionFunction>>;
  try {
    result = await sign(transaction.toXdr(), {
      networkPassphrase,
      ...(address !== undefined && { address }),
    });
  } catch (cause) {
    throw new StellarKeyRecoveryError(
      `The wallet did not sign the transaction: ${describe(cause)}`,
      {
        code: 'signing_failed',
        cause,
      },
    );
  }
  if (typeof result === 'object' && result !== null && result.error) {
    throw new StellarKeyRecoveryError(
      `The wallet did not sign the transaction: ${describe(result.error)}`,
      {
        code: 'signing_failed',
        cause: result.error,
      },
    );
  }
  const signedXdr = typeof result === 'string' ? result : result?.signedTxXdr;
  if (typeof signedXdr !== 'string' || signedXdr === '') {
    throw new StellarKeyRecoveryError('The wallet returned no signed transaction', {
      code: 'signing_failed',
    });
  }

  let signed: Transaction | FeeBumpTransaction;
  try {
    signed = TransactionBuilder.fromXdr(signedXdr, networkPassphrase);
  } catch (cause) {
    throw new SecurityError('The wallet returned a transaction that cannot be read', {
      code: 'signer_modified_transaction',
      cause,
    });
  }
  if (signed instanceof FeeBumpTransaction || !bytesEqual(signed.hash(), transaction.hash())) {
    throw new SecurityError(
      'The wallet returned a different transaction from the one it was asked to sign',
      {
        code: 'signer_modified_transaction',
      },
    );
  }
  return signed;
}

export interface SignWithAllOptions {
  /** The account the transaction is for: SEP-43's `address` for a lone signer that names no key. */
  readonly address?: string;
  /** Stops before the next signer once this returns true, such as when the threshold is reached. */
  readonly done?: (transaction: Transaction) => boolean;
}

/** Signs a transaction with several signers in turn. */
export async function signTransactionWithAll(
  transaction: Transaction,
  signers: TransactionSigner | readonly TransactionSigner[],
  networkPassphrase: string,
  options: SignWithAllOptions = {},
): Promise<Transaction> {
  const list: readonly TransactionSigner[] = Array.isArray(signers) ? signers : [signers];
  let signed = transaction;
  for (const signer of list) {
    if (options.done?.(signed)) break;
    const address = keyOf(signer) ?? (list.length === 1 ? options.address : undefined);
    signed = await signTransactionWith(signed, signer, networkPassphrase, address);
  }
  return signed;
}

/** The key a signer object says it signs with, if it names one. */
function keyOf(signer: TransactionSigner): string | undefined {
  if (typeof signer !== 'object' || signer === null || isKeypair(signer)) return undefined;
  const address: unknown = (signer as { address?: unknown }).address;
  return typeof address === 'string' && address !== '' ? address : undefined;
}

function describe(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'object' && cause !== null && 'message' in cause) {
    return String((cause as { message: unknown }).message);
  }
  return String(cause);
}
