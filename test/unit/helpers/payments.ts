// What @x402/stellar has a payer sign, for tests of what the SDK lets it sign.

import { Address, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { PaymentRequirements } from '@x402/fetch';
import type { PaymentSchemeFactory, PaymentSigner } from '../../../src/index.js';
import { PASSPHRASE } from './fake-server.js';

type Offer = Pick<PaymentRequirements, 'asset' | 'payTo' | 'amount'>;

/**
 * The preimage of the authorization entry for a payment, as base64 XDR: a
 * `transfer(from, payTo, amount)` on the asset's contract.
 */
export function transferPreimage(offer: Offer, from: string, passphrase = PASSPHRASE): string {
  return xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(passphrase),
      nonce: 7n,
      signatureExpirationLedger: 1000,
      invocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(offer.asset).toScAddress(),
            functionName: 'transfer',
            args: [
              Address.fromString(from).toScVal(),
              Address.fromString(offer.payTo).toScVal(),
              nativeToScVal(BigInt(offer.amount), { type: 'i128' }),
            ],
          }),
        ),
        subInvocations: [],
      }),
    }),
  ).toXdr('base64');
}

/** Has the payer sign an entry, as @x402/stellar's scheme does: the payment's own, unless told otherwise. */
export async function signPayment(
  payer: PaymentSigner,
  offer: Offer,
  entry: string = transferPreimage(offer, payer.address),
): Promise<string> {
  // Unbound, as @x402/stellar passes it on.
  const sign = payer.signAuthEntry;
  const { signedAuthEntry } = await sign(entry, {
    networkPassphrase: PASSPHRASE,
    address: payer.address,
  });
  return signedAuthEntry;
}

/** A scheme that has the payer sign `entryFor`'s entry before paying, without touching the network. */
export function signingScheme(
  entryFor?: (offer: Offer, payer: string) => string,
  before?: () => Promise<void>,
): PaymentSchemeFactory {
  return (payer) => ({
    scheme: 'exact',
    async createPaymentPayload(x402Version, requirements) {
      await before?.();
      const signed = await signPayment(
        payer,
        requirements,
        entryFor?.(requirements, payer.address),
      );
      return { x402Version, payload: { transaction: `signed:${signed}` } };
    },
  });
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A payer that records what it is asked to sign. `onSign` runs as it starts
 * signing, which then takes `delayMs`.
 */
export function recordingPayer(
  address: string,
  options: { readonly delayMs?: number; readonly onSign?: () => void } = {},
): PaymentSigner & { readonly entries: string[] } {
  const entries: string[] = [];
  return {
    address,
    entries,
    async signAuthEntry(entry) {
      entries.push(entry);
      options.onSign?.();
      if (options.delayMs) await sleep(options.delayMs);
      return { signedAuthEntry: `sig(${entry.length})`, signerAddress: address };
    },
  };
}
