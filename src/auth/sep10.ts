import { type Transaction, WebAuth } from '@stellar/stellar-sdk';
import type { Context } from '../config.js';
import { ConfigurationError, SecurityError, ValidationError } from '../errors.js';
import { type Session, sessionFromToken } from '../session.js';
import { signTransactionWith, signTransactionWithAll, type TransactionSigner } from '../signers.js';
import { webAuthDomainOf } from '../stellar-toml.js';
import { describeValue, isAccountAddress, isMuxedAddress } from '../validation.js';
import { getValidSession, storeSession } from './store.js';

export interface Sep10LoginOptions {
  /**
   * The account to log in as: a plain `G...` account. (`M...` accounts and
   * memos are accepted, but their tokens prove a sub-account only, which the
   * SEP-30 endpoints refuse.)
   */
  readonly account: string;
  /**
   * Signs the challenge for the account. The signatures' weights must reach
   * the account's **high** threshold; an account not yet on the network signs
   * with its own key. Pass several signers for a multisig account.
   */
  readonly signer: TransactionSigner | readonly TransactionSigner[];
  /** An ID memo, to log in as a sub-account of a `G...` account. */
  readonly memo?: string;
  /** Reuse a stored session that is still valid instead of signing a new challenge. Default: `true`. */
  readonly reuse?: boolean;
  readonly signal?: AbortSignal;
}

interface ChallengeResponse {
  transaction: string;
  network_passphrase: string;
}

/** Logs in as a Stellar account with SEP-10. */
export async function loginWithSep10(ctx: Context, options: Sep10LoginOptions): Promise<Session> {
  return (await sep10Login(ctx, options)).session;
}

/** {@link loginWithSep10}, saying whether the session is a stored one it reused. */
export async function sep10Login(
  ctx: Context,
  options: Sep10LoginOptions,
): Promise<{ session: Session; reused: boolean }> {
  const { account, memo } = options;
  if (!isAccountAddress(account) && !isMuxedAddress(account)) {
    throw new ValidationError(
      `account must be a Stellar account (G... or M...), got ${describeValue(account)}`,
      {
        code: 'invalid_address',
        field: 'account',
      },
    );
  }
  if (memo !== undefined && (!/^\d{1,20}$/.test(memo) || isMuxedAddress(account))) {
    throw new ValidationError('memo must be an ID memo (digits), and only with a G... account', {
      code: 'invalid_memo',
      field: 'memo',
    });
  }

  const subject = memo === undefined ? account : `${account}:${memo}`;
  if (options.reuse !== false) {
    const stored = await getValidSession(ctx, 'sep10', subject);
    if (stored !== undefined) return { session: stored, reused: true };
  }

  const server = await ctx.serverConfig(options.signal);
  const passphrase = ctx.config.networkPassphrase;
  const clientDomain = ctx.config.clientDomain;
  if (clientDomain !== undefined && clientDomain.signTransaction === undefined) {
    throw new ConfigurationError(
      'clientDomain.signTransaction is needed to sign SEP-10 challenges for the client domain',
      {
        code: 'invalid_config',
      },
    );
  }

  const challenge = await ctx.http.api<ChallengeResponse>({
    method: 'GET',
    url: server.webAuthEndpoint,
    query: {
      account,
      memo,
      home_domain: ctx.config.homeDomain,
      client_domain: clientDomain?.domain,
    },
    signal: options.signal,
  });
  const { transaction: challengeXdr, network_passphrase: challengePassphrase } =
    challenge.data ?? {};
  if (typeof challengeXdr !== 'string') {
    throw new SecurityError('The SEP-10 challenge response has no transaction', {
      code: 'invalid_challenge',
    });
  }
  if (challengePassphrase !== undefined && challengePassphrase !== passphrase) {
    throw new SecurityError(
      `The SEP-10 challenge is for the network "${challengePassphrase}", not "${passphrase}"`,
      {
        code: 'network_mismatch',
      },
    );
  }

  // Checks that the server's signing key signed it, its home domain, its web
  // auth domain, its time bounds, and that it can never be executed.
  let read: ReturnType<typeof WebAuth.readChallengeTx>;
  try {
    read = WebAuth.readChallengeTx(
      challengeXdr,
      server.signingKey,
      passphrase,
      ctx.config.homeDomain,
      webAuthDomainOf(server.webAuthEndpoint),
    );
  } catch (cause) {
    throw new SecurityError(`The SEP-10 challenge failed the SDK's checks: ${describe(cause)}`, {
      code: 'invalid_challenge',
      cause,
    });
  }
  if (read.clientAccountID !== account || (read.memo ?? undefined) !== memo) {
    throw new SecurityError('The SEP-10 challenge is for another account', {
      code: 'invalid_challenge',
    });
  }

  let signed: Transaction = await signTransactionWithAll(read.tx, options.signer, passphrase, {
    ...(isAccountAddress(account) && { address: account }),
  });
  if (clientDomain?.signTransaction !== undefined) {
    signed = await signTransactionWith(signed, clientDomain.signTransaction, passphrase);
  }

  const verified = await ctx.http.api<{ token: string }>({
    method: 'POST',
    url: server.webAuthEndpoint,
    json: { transaction: signed.toXdr() },
    signal: options.signal,
  });
  const token = verified.data?.token;
  if (typeof token !== 'string' || token === '') {
    throw new SecurityError('The SEP-10 verification response has no token', {
      code: 'invalid_response',
    });
  }
  const session = sessionFromToken(token, 'sep10', subject);
  await storeSession(ctx, session);
  return { session, reused: false };
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
