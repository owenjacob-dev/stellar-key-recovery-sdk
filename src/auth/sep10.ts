import { type Transaction, WebAuth } from '@stellar/stellar-sdk';
import type { Context } from '../config.js';
import { ConfigurationError, SecurityError, ValidationError } from '../errors.js';
import { utf8ToString } from '../internal/encoding.js';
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
  /**
   * An ID memo, to log in as a sub-account of a `G...` account: a whole
   * number from 0 to 18446744073709551615, without leading zeros.
   */
  readonly memo?: string;
  /** Reuse a stored session that is still valid instead of signing a new challenge. Default: `true`. */
  readonly reuse?: boolean;
  readonly signal?: AbortSignal;
}

interface ChallengeResponse {
  transaction: string;
  network_passphrase: string;
}

/**
 * Logs in as a Stellar account with SEP-10.
 *
 * The challenge is checked as SEP-10 asks of clients before anything signs
 * it. With a `clientDomain` configured, the client domain's key signs it too
 * when it has a `client_domain` operation for that domain's account; a
 * server that does not verify the domain leaves the operation out, and its
 * token then has no `client_domain` claim.
 *
 * The SDK does not send the `Authorization` header that SEP-10 lets a server
 * require on challenge requests. That header is a JWT signed with the
 * account's or the client domain's raw key, which a SEP-43 `signTransaction`
 * cannot produce, and Stellar Key Recovery does not ask for one.
 */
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
  if (memo !== undefined && (!isIdMemo(memo) || isMuxedAddress(account))) {
    throw new ValidationError(
      `memo must be an ID memo, a whole number from 0 to ${MAX_ID_MEMO} without leading zeros, and only with a G... account`,
      {
        code: 'invalid_memo',
        field: 'memo',
      },
    );
  }

  const subject = memo === undefined ? account : `${account}:${memo}`;
  if (options.reuse !== false) {
    const stored = await getValidSession(ctx, 'sep10', subject);
    if (stored !== undefined) return { session: stored, reused: true };
  }

  const clientDomain = ctx.config.clientDomain;
  if (clientDomain !== undefined && clientDomain.signTransaction === undefined) {
    throw new ConfigurationError(
      'clientDomain.signTransaction is needed to sign SEP-10 challenges for the client domain',
      {
        code: 'invalid_config',
      },
    );
  }
  const server = await ctx.serverConfig(options.signal);
  const clientDomainAccount =
    clientDomain === undefined ? undefined : await ctx.clientDomainAccount(options.signal);
  const passphrase = ctx.config.networkPassphrase;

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
  const verifiesClientDomain = checkClientDomainOperation(
    read.tx,
    clientDomain?.domain,
    clientDomainAccount,
  );

  let signed: Transaction = await signTransactionWithAll(read.tx, options.signer, passphrase, {
    ...(isAccountAddress(account) && { address: account }),
  });
  if (verifiesClientDomain) {
    signed = await signTransactionWith(
      signed,
      clientDomain?.signTransaction as TransactionSigner,
      passphrase,
      clientDomainAccount,
    );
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

/** The largest ID memo: the largest unsigned 64-bit integer. */
const MAX_ID_MEMO = '18446744073709551615';

/**
 * Whether a memo is an ID memo written as a challenge carries it: an unsigned
 * 64-bit integer in decimal, without leading zeros (or the server's challenge
 * would carry another spelling of it, and fail the SDK's check).
 */
function isIdMemo(memo: string): boolean {
  return (
    /^(0|[1-9]\d{0,19})$/.test(memo) && (memo.length < MAX_ID_MEMO.length || memo <= MAX_ID_MEMO)
  );
}

/**
 * Checks a challenge's `client_domain` operation as SEP-10 asks of clients:
 * it must be for the client domain's account, and name the domain asked for.
 * Says whether there is one, for the client domain's key to sign: a server
 * that does not verify the domain asked for leaves it out.
 */
function checkClientDomainOperation(
  transaction: Transaction,
  domain: string | undefined,
  account: string | undefined,
): boolean {
  let found: { source: string | undefined; value: Uint8Array | undefined } | undefined;
  for (const operation of transaction.operations) {
    if (operation.type !== 'manageData' || operation.name !== 'client_domain') continue;
    if (found !== undefined) throw invalid('it has more than one client_domain operation');
    found = { source: operation.source, value: operation.value };
  }
  if (found === undefined) return false;
  if (domain === undefined || account === undefined) {
    throw invalid('it verifies a client domain, but none was asked for');
  }
  if (found.source !== account) {
    throw invalid(
      `its client_domain operation is for ${String(found.source)}, not the client domain's account ${account}`,
    );
  }
  const value = found.value === undefined ? undefined : utf8ToString(found.value);
  if (value !== domain) {
    throw invalid(
      `its client_domain operation names ${JSON.stringify(value)}, not ${JSON.stringify(domain)}`,
    );
  }
  return true;
}

function invalid(problem: string): SecurityError {
  return new SecurityError(`The SEP-10 challenge failed the SDK's checks: ${problem}`, {
    code: 'invalid_challenge',
  });
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
