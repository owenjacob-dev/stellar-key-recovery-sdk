import { Address, hash, scValToBigInt, xdr } from '@stellar/stellar-sdk';
import { SecurityError } from '../errors.js';
import { bytesEqual } from '../internal/encoding.js';

/** The one transfer a payer may authorize: what the SDK checked, and the wallet approved. */
export interface ApprovedTransfer {
  /** The asset's contract (`C...`). */
  readonly contractId: string;
  /** The account that pays. */
  readonly from: string;
  /** The account paid: the server's signing key. */
  readonly to: string;
  /** In the asset's smallest unit. */
  readonly amount: bigint;
  readonly networkPassphrase: string;
}

/**
 * Checks what a payer is about to sign: the authorization of exactly one
 * `transfer`, of the approved amount, on the approved asset's contract, from
 * the payer to the server's signing key, on the configured network, with no
 * call beneath it. The x402 scheme has the payer sign the entry that the RPC
 * server's simulation returns, and this check is what keeps that server from
 * slipping in anything else.
 *
 * @param preimage - the `HashIdPreimage` given to `signAuthEntry`, as base64 XDR
 * @throws {SecurityError} `unexpected_authorization` if it is anything else
 */
export function checkPaymentAuthorization(preimage: string, approved: ApprovedTransfer): void {
  let decoded: xdr.HashIdPreimage;
  try {
    decoded = xdr.HashIdPreimage.fromXdr(preimage, 'base64');
  } catch (cause) {
    throw unexpected('it cannot be decoded', cause);
  }
  let authorization: {
    readonly networkId: xdr.Hash;
    readonly invocation: xdr.SorobanAuthorizedInvocation;
  };
  if (decoded.type === 'envelopeTypeSorobanAuthorization') {
    authorization = decoded.sorobanAuthorization;
  } else if (decoded.type === 'envelopeTypeSorobanAuthorizationWithAddress') {
    // The form that names the account signing (CAP-71): it must be the payer.
    authorization = decoded.sorobanAuthorizationWithAddress;
    if (scAddressOf(decoded.sorobanAuthorizationWithAddress.address) !== approved.from) {
      throw unexpected('it is for another account to sign');
    }
  } else {
    throw unexpected('it is not a Soroban authorization');
  }
  const { networkId, invocation } = authorization;
  if (!bytesEqual(networkId.value, hash(approved.networkPassphrase))) {
    throw unexpected('it is for another network');
  }
  if (invocation.subInvocations.length !== 0) {
    throw unexpected('it authorizes more calls beneath the transfer');
  }
  const fn = invocation.function;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') {
    throw unexpected('it authorizes something other than a contract call');
  }
  const call = fn.contractFn;
  if (scAddressOf(call.contractAddress) !== approved.contractId) {
    throw unexpected("it calls a contract other than the asset's");
  }
  if (String(call.functionName) !== 'transfer') {
    throw unexpected(`it calls ${String(call.functionName)}, not transfer`);
  }
  const [from, to, amount, ...rest] = call.args;
  if (from === undefined || to === undefined || amount === undefined || rest.length > 0) {
    throw unexpected('its transfer does not have three arguments');
  }
  if (addressOf(from) !== approved.from) throw unexpected('it pays from another account');
  if (addressOf(to) !== approved.to) throw unexpected('it pays another account');
  if (amount.type !== 'scvI128' || scValToBigInt(amount) !== approved.amount) {
    throw unexpected('it pays another amount');
  }
}

function addressOf(value: xdr.ScVal): string | undefined {
  try {
    return Address.fromScVal(value).toString();
  } catch {
    return undefined;
  }
}

function scAddressOf(value: xdr.ScAddress): string | undefined {
  try {
    return Address.fromScAddress(value).toString();
  } catch {
    return undefined;
  }
}

function unexpected(why: string, cause?: unknown): SecurityError {
  return new SecurityError(
    `The payer was asked to sign something other than the payment approved: ${why}. Nothing was signed`,
    { code: 'unexpected_authorization', ...(cause !== undefined && { cause }) },
  );
}
