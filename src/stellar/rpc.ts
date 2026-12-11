import { type Transaction, xdr } from '@stellar/stellar-sdk';
import type { Context } from '../config.js';
import { ConfigurationError, RpcError } from '../errors.js';
import { parseJson } from '../http.js';

// Stellar RPC, called through the SDK's own HTTP client (not stellar-sdk's
// rpc.Server), so that the wallet's fetch, the timeout, cancellation and
// onEvent cover these requests as they do every other.

/** What simulating a transaction through Stellar RPC found. */
export interface Simulation {
  /** The latest ledger the RPC server knew of when it simulated. */
  readonly latestLedger: number;
  /** Why the call failed, when it did: the RPC server's message, such as a `HostError`. */
  readonly error: string | undefined;
  /** When the call succeeded: its resources, the ledger entries it reads and writes included. */
  readonly transactionData: xdr.SorobanTransactionData | undefined;
}

/**
 * Returns the configured Stellar RPC server, for something that needs one.
 *
 * @param purpose - what needs it, for the error message, such as `'Logging in with SEP-45'`
 * @throws {ConfigurationError} `rpc_url_required` if no RPC server is configured
 */
export function rpcUrlFor(ctx: Context, purpose: string): string {
  const url = ctx.config.rpcUrl;
  if (url === undefined) {
    throw new ConfigurationError(
      `${purpose} on ${ctx.config.network} needs a Stellar RPC server: pass rpcUrl (see https://developers.stellar.org/docs/data/apis/rpc/providers)`,
      { code: 'rpc_url_required' },
    );
  }
  return url;
}

/** Returns the sequence number of the latest ledger the RPC server knows of. */
export async function getLatestLedger(
  ctx: Context,
  rpcUrl: string,
  signal?: AbortSignal,
): Promise<number> {
  const { result, status } = await call(ctx, rpcUrl, 'getLatestLedger', undefined, signal);
  if (!isLedgerSequence(result.sequence)) {
    throw invalidResponse('getLatestLedger', 'it has no ledger sequence', status);
  }
  return result.sequence;
}

/** Simulates a transaction that calls a contract, without submitting it. */
export async function simulateTransaction(
  ctx: Context,
  rpcUrl: string,
  transaction: Transaction,
  signal?: AbortSignal,
): Promise<Simulation> {
  const { result, status } = await call(
    ctx,
    rpcUrl,
    'simulateTransaction',
    { transaction: transaction.toXdr() },
    signal,
  );
  const latestLedger = result.latestLedger;
  if (!isLedgerSequence(latestLedger)) {
    throw invalidResponse('simulateTransaction', 'it has no latest ledger', status);
  }
  if (typeof result.error === 'string') {
    return { latestLedger, error: result.error, transactionData: undefined };
  }
  if (typeof result.transactionData !== 'string') {
    throw invalidResponse(
      'simulateTransaction',
      'it has neither an error nor transaction data',
      status,
    );
  }
  let transactionData: xdr.SorobanTransactionData;
  try {
    transactionData = xdr.SorobanTransactionData.fromXdr(result.transactionData, 'base64');
  } catch (cause) {
    throw invalidResponse(
      'simulateTransaction',
      'its transaction data cannot be decoded',
      status,
      cause,
    );
  }
  return { latestLedger, error: undefined, transactionData };
}

/** Makes a JSON-RPC call and returns its result. */
async function call(
  ctx: Context,
  rpcUrl: string,
  method: string,
  params: Readonly<Record<string, unknown>> | undefined,
  signal: AbortSignal | undefined,
): Promise<{ result: Record<string, unknown>; status: number }> {
  const raw = await ctx.http.send({
    method: 'POST',
    url: rpcUrl,
    json: { jsonrpc: '2.0', id: 1, method, ...(params !== undefined && { params }) },
    signal,
  });
  const body = parseJson(raw.text);
  const error = isRecord(body) ? body.error : undefined;
  if (raw.status !== 200 || error !== undefined) {
    const message =
      isRecord(error) && typeof error.message === 'string' ? `: ${error.message}` : '';
    throw new RpcError(`Stellar RPC answered ${raw.status} to ${method}${message}`, {
      code: 'rpc_error',
      status: raw.status,
    });
  }
  const result = isRecord(body) ? body.result : undefined;
  if (!isRecord(result)) throw invalidResponse(method, 'it has no result', raw.status);
  return { result, status: raw.status };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLedgerSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function invalidResponse(
  method: string,
  problem: string,
  status: number,
  cause?: unknown,
): RpcError {
  return new RpcError(`Stellar RPC's answer to ${method} cannot be used: ${problem}`, {
    code: 'invalid_response',
    status,
    ...(cause !== undefined && { cause }),
  });
}
