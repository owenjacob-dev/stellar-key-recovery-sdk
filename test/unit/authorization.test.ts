import { Address, hash, Keypair, Networks, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { SecurityError } from '../../src/index.js';
import {
  type ApprovedTransfer,
  checkPaymentAuthorization,
} from '../../src/payments/authorization.js';
import { PASSPHRASE, USDC, XLM } from './helpers/fake-server.js';

const payer = Keypair.random().publicKey();
const server = Keypair.random().publicKey();
const approved: ApprovedTransfer = {
  contractId: XLM,
  from: payer,
  to: server,
  amount: 14_644_581n,
  networkPassphrase: PASSPHRASE,
};

const address = (value: string) => Address.fromString(value).toScVal();

function call(
  options: {
    contract?: string;
    fn?: string;
    args?: xdr.ScVal[];
    sub?: xdr.SorobanAuthorizedInvocation[];
  } = {},
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(options.contract ?? XLM).toScAddress(),
        functionName: options.fn ?? 'transfer',
        args: options.args ?? [
          address(payer),
          address(server),
          nativeToScVal(14_644_581n, { type: 'i128' }),
        ],
      }),
    ),
    subInvocations: options.sub ?? [],
  });
}

/** What `signAuthEntry` is given: the preimage of an entry's signature, as base64 XDR. */
function preimage(invocation = call(), passphrase = PASSPHRASE): string {
  return xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(passphrase),
      nonce: 1n,
      signatureExpirationLedger: 1000,
      invocation,
    }),
  ).toXdr('base64');
}

function boundPreimage(signer: string, invocation = call()): string {
  return xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
    new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
      networkId: hash(PASSPHRASE),
      nonce: 1n,
      signatureExpirationLedger: 1000,
      address: Address.fromString(signer).toScAddress(),
      invocation,
    }),
  ).toXdr('base64');
}

function refusal(entry: string): string {
  try {
    checkPaymentAuthorization(entry, approved);
  } catch (error) {
    expect(error).toBeInstanceOf(SecurityError);
    expect(error).toMatchObject({ code: 'unexpected_authorization' });
    return (error as Error).message;
  }
  throw new Error('the authorization was accepted');
}

describe('checkPaymentAuthorization', () => {
  it('accepts the transfer approved, and nothing else', () => {
    expect(() => checkPaymentAuthorization(preimage(), approved)).not.toThrow();
    expect(() => checkPaymentAuthorization(boundPreimage(payer), approved)).not.toThrow();
  });

  it('refuses a payment to anyone but the server signing key', () => {
    const attacker = Keypair.random().publicKey();
    const args = [address(payer), address(attacker), nativeToScVal(14_644_581n, { type: 'i128' })];
    expect(refusal(preimage(call({ args })))).toMatch(/it pays another account/);
  });

  it('refuses another amount, payer, asset or function', () => {
    const amount = (value: bigint, type: 'i128' | 'u128' = 'i128') =>
      nativeToScVal(value, { type });
    expect(
      refusal(preimage(call({ args: [address(payer), address(server), amount(14_644_582n)] }))),
    ).toMatch(/another amount/);
    expect(
      refusal(
        preimage(call({ args: [address(payer), address(server), amount(14_644_581n, 'u128')] })),
      ),
    ).toMatch(/another amount/);
    const other = Keypair.random().publicKey();
    expect(
      refusal(preimage(call({ args: [address(other), address(server), amount(14_644_581n)] }))),
    ).toMatch(/from another account/);
    expect(refusal(preimage(call({ contract: USDC })))).toMatch(/contract other than the asset/);
    expect(refusal(preimage(call({ fn: 'approve' })))).toMatch(/calls approve, not transfer/);
    expect(refusal(preimage(call({ args: [address(payer), address(server)] })))).toMatch(
      /three arguments/,
    );
  });

  it('refuses calls beneath the transfer', () => {
    expect(refusal(preimage(call({ sub: [call({ contract: USDC })] })))).toMatch(
      /more calls beneath/,
    );
  });

  it('refuses an authorization for another network', () => {
    expect(refusal(preimage(call(), Networks.PUBLIC))).toMatch(/another network/);
  });

  it('refuses an authorization bound to another account', () => {
    expect(refusal(boundPreimage(Keypair.random().publicKey()))).toMatch(/another account to sign/);
  });

  it('refuses what it cannot decode', () => {
    expect(refusal('not xdr')).toMatch(/cannot be decoded/);
  });
});
