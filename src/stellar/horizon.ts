import type { FeeBumpTransaction, Transaction } from '@stellar/stellar-sdk';
import type { Context } from '../config.js';
import { HorizonError } from '../errors.js';
import { parseJson } from '../http.js';
import { assertAccountAddress } from '../validation.js';

/** An account's signers and thresholds, as Horizon reports them. */
export interface AccountState {
  /** The account (`G...`). */
  readonly address: string;
  /** The account's current sequence number. */
  readonly sequence: string;
  readonly thresholds: { readonly low: number; readonly medium: number; readonly high: number };
  /**
   * The account's signers. The master key is the signer whose key is the
   * account itself; a weight of 0 means it is disabled.
   */
  readonly signers: readonly AccountSigner[];
}

export interface AccountSigner {
  readonly key: string;
  readonly weight: number;
  /** For example `ed25519_public_key`. */
  readonly type: string;
}

/** A transaction Horizon accepted. */
export interface SubmittedTransaction {
  readonly hash: string;
  readonly ledger: number | undefined;
}

/**
 * Loads an account's sequence number, thresholds and signers from Horizon.
 *
 * @throws {HorizonError} `account_not_found` if the account does not exist on the network
 */
export async function loadAccount(
  ctx: Context,
  address: string,
  signal?: AbortSignal,
): Promise<AccountState> {
  assertAccountAddress(address, 'address');
  const raw = await ctx.http.send({
    method: 'GET',
    url: `${ctx.config.horizonUrl}/accounts/${encodeURIComponent(address)}`,
    signal,
  });
  if (raw.status === 404) {
    throw new HorizonError(`The account ${address} does not exist on ${ctx.config.network}`, {
      code: 'account_not_found',
      status: 404,
    });
  }
  const body = parseJson(raw.text) as HorizonAccount | undefined;
  if (raw.status !== 200 || body === undefined) {
    throw new HorizonError(`Horizon answered ${raw.status} loading the account`, {
      code: raw.status === 200 ? 'invalid_response' : 'horizon_error',
      status: raw.status,
    });
  }
  const thresholds = body.thresholds;
  if (
    typeof body.sequence !== 'string' ||
    thresholds === undefined ||
    !Array.isArray(body.signers)
  ) {
    throw new HorizonError(
      "Horizon's account response is missing its sequence, thresholds or signers",
      {
        code: 'invalid_response',
        status: raw.status,
      },
    );
  }
  return {
    address,
    sequence: body.sequence,
    thresholds: {
      low: Number(thresholds.low_threshold ?? 0),
      medium: Number(thresholds.med_threshold ?? 0),
      high: Number(thresholds.high_threshold ?? 0),
    },
    signers: body.signers.map((signer) => ({
      key: String(signer.key),
      weight: Number(signer.weight ?? 0),
      type: String(signer.type ?? ''),
    })),
  };
}

/**
 * Submits a signed transaction to Horizon and waits for its result.
 *
 * @throws {HorizonError} `transaction_failed`, with Horizon's `resultCodes`,
 *   if the network refused it; `timeout` if Horizon gave up waiting (the
 *   transaction may still succeed: look it up by hash before building another)
 */
export async function submitTransaction(
  ctx: Context,
  transaction: Transaction | FeeBumpTransaction,
  signal?: AbortSignal,
): Promise<SubmittedTransaction> {
  const raw = await ctx.http.send({
    method: 'POST',
    url: `${ctx.config.horizonUrl}/transactions`,
    form: { tx: transaction.toXdr() },
    signal,
  });
  const body = parseJson(raw.text) as HorizonSubmitResponse | undefined;
  if (raw.status === 200 && typeof body?.hash === 'string') {
    return { hash: body.hash, ledger: typeof body.ledger === 'number' ? body.ledger : undefined };
  }
  if (raw.status === 504) {
    throw new HorizonError(
      'Horizon timed out waiting for the transaction: it may still succeed, so look it up by hash before building another',
      { code: 'timeout', status: 504 },
    );
  }
  const codes = body?.extras?.result_codes;
  if (codes !== undefined) {
    const resultCodes = {
      ...(typeof codes.transaction === 'string' && { transaction: codes.transaction }),
      ...(Array.isArray(codes.operations) && { operations: codes.operations.map(String) }),
    };
    const summary = [resultCodes.transaction, ...(resultCodes.operations ?? [])]
      .filter(Boolean)
      .join(', ');
    throw new HorizonError(`The network refused the transaction (${summary})`, {
      code: 'transaction_failed',
      status: raw.status,
      resultCodes,
    });
  }
  throw new HorizonError(
    `Horizon answered ${raw.status} submitting the transaction${body?.title ? `: ${body.title}` : ''}`,
    {
      code: 'horizon_error',
      status: raw.status,
    },
  );
}

interface HorizonAccount {
  sequence?: string;
  thresholds?: { low_threshold?: number; med_threshold?: number; high_threshold?: number };
  signers?: { key?: string; weight?: number; type?: string }[];
}

interface HorizonSubmitResponse {
  hash?: string;
  ledger?: number;
  title?: string;
  extras?: { result_codes?: { transaction?: string; operations?: unknown[] } };
}
