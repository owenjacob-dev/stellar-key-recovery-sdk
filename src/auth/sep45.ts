import {
  Account,
  Address,
  authorizeEntry,
  BASE_FEE,
  buildAuthorizationEntryPreimage,
  hash,
  Keypair,
  Operation,
  TimeoutInfinite,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import type { Context } from '../config.js';
import { ConfigurationError, SecurityError, StellarKeyRecoveryError } from '../errors.js';
import { type Session, sessionFromToken } from '../session.js';
import type { EntrySigner } from '../signers.js';
import { getLatestLedger, rpcUrlFor, simulateTransaction } from '../stellar/rpc.js';
import { webAuthDomainOf } from '../stellar-toml.js';
import { assertContractAddress } from '../validation.js';
import { getValidSession, storeSession } from './store.js';

export interface Sep45LoginOptions {
  /** The contract account (`C...`) to log in as. It must exist on the network. */
  readonly account: string;
  /**
   * Signs the contract account's authorization entry the way its
   * `__check_auth` expects. See {@link EntrySigner}.
   */
  readonly signer: EntrySigner;
  /** Reuse a stored session that is still valid instead of signing a new challenge. Default: `true`. */
  readonly reuse?: boolean;
  readonly signal?: AbortSignal;
}

interface ChallengeResponse {
  authorization_entries: string;
  network_passphrase?: string;
}

/** The name of the web auth contract's function every SEP-45 challenge calls. */
const WEB_AUTH_FUNCTION = 'web_auth_verify';

/**
 * The most ledgers after the latest that the SDK lets a SEP-45 signature stay
 * valid: about 30 minutes of today's 5-second ledgers. SEP-45 asks clients to
 * keep their signatures short-lived. The server sets the expiration of the
 * entries the client signs (about 5 minutes ahead) and must get them back
 * unchanged, so the SDK cannot shorten it: it refuses to sign for longer.
 */
export const MAX_SIGNATURE_LEDGERS = 360;

/**
 * A source account for simulations, which need one but never charge it: the
 * all-zero key, as stellar-sdk's contract client uses.
 */
const SIMULATION_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

/**
 * Logs in as a contract account with SEP-45. The token authenticates the
 * contract account as a `stellar_address` identity of the accounts that list it.
 *
 * Before the account's signer is called, the challenge is checked as SEP-45
 * asks of clients (see {@link readSep45Challenge}). Once the entries are signed,
 * the call they authorize is simulated through Stellar RPC: it must succeed,
 * and change nothing but the entries' nonces.
 *
 * @throws {SecurityError} `invalid_challenge` if the challenge fails a check,
 *   or `unexpected_effects` if its call would change more than the nonces
 * @throws {StellarKeyRecoveryError} `authorization_failed` if the call fails
 *   when simulated: the contract's `__check_auth` refused the signature, or the
 *   contract account does not exist on the network
 * @throws {ConfigurationError} `rpc_url_required` if no RPC server is
 *   configured (on pubnet, pass `rpcUrl`)
 */
export async function loginWithSep45(ctx: Context, options: Sep45LoginOptions): Promise<Session> {
  const { account } = options;
  assertContractAddress(account, 'account');

  if (options.reuse !== false) {
    const stored = await getValidSession(ctx, 'sep45', account);
    if (stored !== undefined) return stored;
  }

  const rpcUrl = rpcUrlFor(ctx, 'Logging in with SEP-45');
  const clientDomain = ctx.config.clientDomain;
  if (clientDomain !== undefined && clientDomain.signAuthEntry === undefined) {
    throw new ConfigurationError(
      'clientDomain.signAuthEntry is needed to sign SEP-45 challenges for the client domain',
      { code: 'invalid_config' },
    );
  }
  const server = await ctx.serverConfig(options.signal);
  if (server.webAuthForContractsEndpoint === undefined || server.webAuthContractId === undefined) {
    throw new ConfigurationError(
      "The server's stellar.toml lists no SEP-45 endpoint or web auth contract",
      {
        code: 'sep45_unsupported',
      },
    );
  }
  const clientDomainAccount =
    clientDomain === undefined ? undefined : await ctx.clientDomainAccount(options.signal);
  const passphrase = ctx.config.networkPassphrase;

  const challenge = await ctx.http.api<ChallengeResponse>({
    method: 'GET',
    url: server.webAuthForContractsEndpoint,
    query: {
      account,
      home_domain: ctx.config.homeDomain,
      client_domain: clientDomain?.domain,
    },
    signal: options.signal,
  });
  const { authorization_entries: encoded, network_passphrase: challengePassphrase } =
    challenge.data ?? {};
  if (typeof encoded !== 'string') {
    throw new SecurityError('The SEP-45 challenge response has no authorization entries', {
      code: 'invalid_challenge',
    });
  }
  if (challengePassphrase !== undefined && challengePassphrase !== passphrase) {
    throw new SecurityError(
      `The SEP-45 challenge is for the network "${challengePassphrase}", not "${passphrase}"`,
      {
        code: 'network_mismatch',
      },
    );
  }

  const checked = readSep45Challenge(encoded, {
    account,
    homeDomain: ctx.config.homeDomain,
    webAuthDomain: webAuthDomainOf(server.webAuthForContractsEndpoint),
    serverAccount: server.signingKey,
    webAuthContractId: server.webAuthContractId,
    clientDomain:
      clientDomain === undefined || clientDomainAccount === undefined
        ? undefined
        : { domain: clientDomain.domain, account: clientDomainAccount },
    networkPassphrase: passphrase,
    latestLedger: await getLatestLedger(ctx, rpcUrl, options.signal),
  });

  const signedEntries: xdr.SorobanAuthorizationEntry[] = [];
  for (const entry of checked.entries) {
    const address = addressOf(entry);
    if (address === account) {
      signedEntries.push(await signEntry(entry, options.signer, passphrase, 'contract account'));
    } else if (address === checked.clientDomainAccount) {
      signedEntries.push(
        await signEntry(
          entry,
          clientDomain?.signAuthEntry as EntrySigner,
          passphrase,
          'client domain',
        ),
      );
    } else {
      signedEntries.push(entry);
    }
  }

  await simulateCall(
    ctx,
    rpcUrl,
    {
      webAuthContractId: server.webAuthContractId,
      args: checked.args,
      entries: signedEntries,
      networkPassphrase: passphrase,
    },
    options.signal,
  );

  const verified = await ctx.http.api<{ token: string }>({
    method: 'POST',
    url: server.webAuthForContractsEndpoint,
    json: {
      authorization_entries: xdr.encodeArray(
        xdr.SorobanAuthorizationEntry,
        signedEntries,
        'base64',
      ),
    },
    signal: options.signal,
  });
  const token = verified.data?.token;
  if (typeof token !== 'string' || token === '') {
    throw new SecurityError('The SEP-45 verification response has no token', {
      code: 'invalid_response',
    });
  }
  const session = sessionFromToken(token, 'sep45', account);
  await storeSession(ctx, session);
  return session;
}

/** What a SEP-45 challenge must be for. */
export interface Sep45ChallengeExpectations {
  readonly account: string;
  readonly homeDomain: string;
  /** The host of the SEP-45 endpoint. */
  readonly webAuthDomain: string;
  /** The server's `SIGNING_KEY`. */
  readonly serverAccount: string;
  readonly webAuthContractId: string;
  /**
   * The client domain asked for, if any, and its account (the `SIGNING_KEY`
   * of its `stellar.toml`).
   */
  readonly clientDomain?: { readonly domain: string; readonly account: string } | undefined;
  readonly networkPassphrase: string;
  /** The latest ledger, to check how long the entries the client signs stay valid. */
  readonly latestLedger: number;
}

export interface CheckedSep45Challenge {
  readonly entries: readonly xdr.SorobanAuthorizationEntry[];
  /** The argument of `web_auth_verify`, the same in every entry. */
  readonly args: xdr.ScVal;
  /**
   * The client domain's account, when the challenge verifies the client
   * domain asked for: a server that does not verify it leaves it out.
   */
  readonly clientDomainAccount: string | undefined;
  readonly nonce: string;
}

/**
 * Checks a SEP-45 challenge as SEP-45 asks of clients before signing: every
 * entry calls only `web_auth_verify` on the web auth contract, with no
 * sub-invocations and the same arguments, for the expected account, domains
 * and server key; there is one entry for the server, already validly signed,
 * one for the contract account, and one for the client domain's account if
 * the server verifies the client domain asked for, and no others.
 *
 * The entries the client signs must stay valid for at most
 * {@link MAX_SIGNATURE_LEDGERS} ledgers after the latest.
 *
 * @throws {SecurityError} `invalid_challenge` if any check fails
 */
export function readSep45Challenge(
  encoded: string,
  expected: Sep45ChallengeExpectations,
): CheckedSep45Challenge {
  let entries: xdr.SorobanAuthorizationEntry[];
  try {
    entries = xdr.decodeArray(xdr.SorobanAuthorizationEntry, encoded, 'base64');
  } catch (cause) {
    throw invalid('its authorization entries cannot be decoded', cause);
  }
  if (entries.length < 2 || entries.length > 3) {
    throw invalid(`it has ${entries.length} authorization entries, not 2 or 3`);
  }

  let argsXdr: string | undefined;
  let args: xdr.ScVal | undefined;
  let values: Map<string, string> | undefined;
  const byAddress = new Map<string, xdr.SorobanAuthorizationEntry>();
  for (const entry of entries) {
    const invocation = entry.rootInvocation;
    if (invocation.subInvocations.length !== 0) throw invalid('an entry has sub-invocations');
    const fn = invocation.function;
    if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') {
      throw invalid('an entry authorizes something other than a contract call');
    }
    const call = fn.contractFn;
    if (Address.fromScAddress(call.contractAddress).toString() !== expected.webAuthContractId) {
      throw invalid('an entry calls a contract other than the web auth contract');
    }
    if (String(call.functionName) !== WEB_AUTH_FUNCTION) {
      throw invalid(`an entry calls ${String(call.functionName)}, not ${WEB_AUTH_FUNCTION}`);
    }
    if (call.args.length !== 1) throw invalid('an entry does not have exactly one argument');
    const thisArgs = call.args[0] as xdr.ScVal;
    const thisArgsXdr = thisArgs.toXdr('base64');
    if (argsXdr === undefined) {
      argsXdr = thisArgsXdr;
      args = thisArgs;
      values = readArgs(thisArgs);
    } else if (thisArgsXdr !== argsXdr) {
      throw invalid('its entries do not all have the same arguments');
    }

    const credentials = addressCredentials(entry);
    if (credentials === undefined) throw invalid('an entry does not have address credentials');
    const address = Address.fromScAddress(credentials.address).toString();
    if (byAddress.has(address)) throw invalid(`it has two entries for ${address}`);
    byAddress.set(address, entry);
  }

  const argValues = values as Map<string, string>;
  const expectArg = (name: string, value: string): void => {
    if (argValues.get(name) !== value) {
      throw invalid(
        `its ${name} is ${JSON.stringify(argValues.get(name))}, not ${JSON.stringify(value)}`,
      );
    }
  };
  expectArg('account', expected.account);
  expectArg('home_domain', expected.homeDomain);
  expectArg('web_auth_domain', expected.webAuthDomain);
  expectArg('web_auth_domain_account', expected.serverAccount);
  const nonce = argValues.get('nonce');
  if (nonce === undefined || nonce === '') throw invalid('it has no nonce');

  const allowed = new Set([
    'account',
    'home_domain',
    'web_auth_domain',
    'web_auth_domain_account',
    'nonce',
  ]);
  // SEP-45 lets a server ignore the client domain asked for, leaving both
  // arguments out. When it verifies it, they must name the domain asked for
  // and its account.
  let clientDomainAccount: string | undefined;
  if (argValues.has('client_domain') || argValues.has('client_domain_account')) {
    if (expected.clientDomain === undefined) {
      throw invalid('it verifies a client domain, but none was asked for');
    }
    expectArg('client_domain', expected.clientDomain.domain);
    expectArg('client_domain_account', expected.clientDomain.account);
    clientDomainAccount = expected.clientDomain.account;
    allowed.add('client_domain').add('client_domain_account');
  }
  for (const name of argValues.keys()) {
    if (!allowed.has(name)) throw invalid(`it has an unexpected argument, ${name}`);
  }

  const expectedAddresses = [expected.serverAccount, expected.account];
  if (clientDomainAccount !== undefined) expectedAddresses.push(clientDomainAccount);
  if (
    byAddress.size !== expectedAddresses.length ||
    !expectedAddresses.every((address) => byAddress.has(address))
  ) {
    throw invalid(
      'its entries are not for the server, the contract account and the client domain only',
    );
  }

  verifyServerSignature(
    byAddress.get(expected.serverAccount) as xdr.SorobanAuthorizationEntry,
    expected.serverAccount,
    expected.networkPassphrase,
  );
  for (const address of [expected.account, clientDomainAccount]) {
    if (address === undefined) continue;
    const credentials = addressCredentials(
      byAddress.get(address) as xdr.SorobanAuthorizationEntry,
    ) as xdr.SorobanAddressCredentials;
    const expiration = credentials.signatureExpirationLedger;
    if (expiration <= expected.latestLedger) {
      throw invalid(
        `the entry for ${address} expires at ledger ${expiration}, which has passed (the latest is ${expected.latestLedger})`,
      );
    }
    if (expiration > expected.latestLedger + MAX_SIGNATURE_LEDGERS) {
      throw invalid(
        `a signature of the entry for ${address} would stay valid until ledger ${expiration}, ${expiration - expected.latestLedger} ledgers after the latest: the SDK signs for at most ${MAX_SIGNATURE_LEDGERS}`,
      );
    }
  }

  return { entries, args: args as xdr.ScVal, clientDomainAccount, nonce };
}

/**
 * Checks what a simulated SEP-45 call would change, as SEP-45 asks of
 * clients: only the nonces of the entries' addresses, and the web auth
 * contract's instance, which a call restoring it from the archive writes.
 *
 * @param transactionData - the simulation's resources, with the call's footprint
 * @throws {SecurityError} `unexpected_effects` if it would change anything else
 */
export function checkSep45Footprint(
  transactionData: xdr.SorobanTransactionData,
  allowed: { readonly nonces: readonly string[]; readonly webAuthContractId: string },
): void {
  for (const key of transactionData.resources.footprint.readWrite) {
    if (key.type === 'contractData') {
      const contract = scAddressOf(key.contractData.contract);
      const kind = key.contractData.key.type;
      if (kind === 'scvLedgerKeyNonce' && contract !== undefined) {
        if (allowed.nonces.includes(contract)) continue;
      } else if (kind === 'scvLedgerKeyContractInstance') {
        if (contract === allowed.webAuthContractId) continue;
      }
    }
    throw new SecurityError(
      `The call the SEP-45 challenge authorizes would change ${describeLedgerKey(key)}, but SEP-45 lets it change only the entries' nonces`,
      { code: 'unexpected_effects' },
    );
  }
}

/**
 * Simulates the `web_auth_verify` call that signed entries authorize, and
 * checks that it succeeds and would change nothing but the entries' nonces.
 */
async function simulateCall(
  ctx: Context,
  rpcUrl: string,
  call: {
    readonly webAuthContractId: string;
    readonly args: xdr.ScVal;
    readonly entries: readonly xdr.SorobanAuthorizationEntry[];
    readonly networkPassphrase: string;
  },
  signal: AbortSignal | undefined,
): Promise<void> {
  const transaction = new TransactionBuilder(new Account(SIMULATION_SOURCE, '0'), {
    fee: BASE_FEE,
    networkPassphrase: call.networkPassphrase,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: call.webAuthContractId,
        function: WEB_AUTH_FUNCTION,
        args: [call.args],
        auth: [...call.entries],
      }),
    )
    .setTimeout(TimeoutInfinite)
    .build();
  const simulation = await simulateTransaction(ctx, rpcUrl, transaction, signal);
  if (simulation.error !== undefined) {
    // An Auth error is the usual failure, and RPC gives no more than its code.
    const hint = simulation.error.includes('Error(Auth,')
      ? ' (does the contract account exist on this network, and does its __check_auth accept the signature?)'
      : '';
    throw new StellarKeyRecoveryError(
      `The call the SEP-45 challenge authorizes fails when simulated, so the server would refuse it: ${firstLine(simulation.error)}${hint}`,
      { code: 'authorization_failed' },
    );
  }
  checkSep45Footprint(simulation.transactionData as xdr.SorobanTransactionData, {
    nonces: call.entries.map((entry) => addressOf(entry) as string),
    webAuthContractId: call.webAuthContractId,
  });
}

/** Returns an entry's address credentials, of either version. */
function addressCredentials(
  entry: xdr.SorobanAuthorizationEntry,
): xdr.SorobanAddressCredentials | undefined {
  const credentials = entry.credentials;
  if (credentials.type === 'sorobanCredentialsAddress') return credentials.address;
  if (credentials.type === 'sorobanCredentialsAddressV2') return credentials.addressV2;
  return undefined;
}

/** Returns the address an entry's credentials are for. */
function addressOf(entry: xdr.SorobanAuthorizationEntry): string | undefined {
  const credentials = addressCredentials(entry);
  return credentials === undefined ? undefined : scAddressOf(credentials.address);
}

function scAddressOf(address: xdr.ScAddress): string | undefined {
  try {
    return Address.fromScAddress(address).toString();
  } catch {
    return undefined;
  }
}

function describeLedgerKey(key: xdr.LedgerKey): string {
  if (key.type !== 'contractData') return `a ledger entry of type ${key.type}`;
  const contract = scAddressOf(key.contractData.contract) ?? 'an unknown address';
  switch (key.contractData.key.type) {
    case 'scvLedgerKeyNonce':
      return `a nonce of ${contract}`;
    case 'scvLedgerKeyContractInstance':
      return `the instance of ${contract}`;
    default:
      return `data of ${contract}`;
  }
}

/** The first line of an RPC error, which goes on to list diagnostic events. */
function firstLine(message: string): string {
  const line = message.split('\n', 1)[0]?.trim() ?? '';
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

function readArgs(value: xdr.ScVal): Map<string, string> {
  if (value.type !== 'scvMap' || value.map === null || value.map === undefined) {
    throw invalid('its argument is not a map');
  }
  const args = new Map<string, string>();
  for (const { key, val } of value.map) {
    if (key.type !== 'scvSymbol' || val.type !== 'scvString') {
      throw invalid('its argument map is not of symbols to strings');
    }
    const name = String(key.sym);
    if (args.has(name)) throw invalid(`its argument ${name} appears twice`);
    args.set(name, String(val.str));
  }
  return args;
}

/** Checks that the server's entry carries a valid Ed25519 signature from its signing key. */
function verifyServerSignature(
  entry: xdr.SorobanAuthorizationEntry,
  serverAccount: string,
  networkPassphrase: string,
): void {
  const credentials = addressCredentials(entry) as xdr.SorobanAddressCredentials;
  const payload = hash(
    buildAuthorizationEntryPreimage(
      entry,
      credentials.signatureExpirationLedger,
      networkPassphrase,
    ).toXdr(),
  );
  const server = Keypair.fromPublicKey(serverAccount);
  const serverKey = server.rawPublicKey();
  const signature = credentials.signature;
  if (signature.type === 'scvVec' && signature.vec) {
    for (const item of signature.vec) {
      if (item.type !== 'scvMap' || !item.map) continue;
      let publicKey: Uint8Array | undefined;
      let sig: Uint8Array | undefined;
      for (const { key, val } of item.map) {
        if (key.type !== 'scvSymbol' || val.type !== 'scvBytes') continue;
        if (String(key.sym) === 'public_key') publicKey = val.bytes.value;
        if (String(key.sym) === 'signature') sig = val.bytes.value;
      }
      if (
        publicKey !== undefined &&
        sig !== undefined &&
        publicKey.length === serverKey.length &&
        publicKey.every((byte, i) => byte === serverKey[i]) &&
        server.verify(payload, sig)
      ) {
        return;
      }
    }
  }
  throw invalid("the server's entry is not signed by the server's signing key");
}

async function signEntry(
  entry: xdr.SorobanAuthorizationEntry,
  signer: EntrySigner,
  networkPassphrase: string,
  who: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  const credentials = addressCredentials(entry) as xdr.SorobanAddressCredentials;
  try {
    // Signed until the expiration the server issued, which readSep45Challenge
    // bounded: the entry must come back unchanged apart from its signature.
    return await authorizeEntry(
      entry,
      signer,
      credentials.signatureExpirationLedger,
      networkPassphrase,
    );
  } catch (cause) {
    throw new StellarKeyRecoveryError(
      `Could not sign the ${who}'s SEP-45 authorization entry: ${cause instanceof Error ? cause.message : String(cause)}`,
      { code: 'signing_failed', cause },
    );
  }
}

function invalid(problem: string, cause?: unknown): SecurityError {
  return new SecurityError(`The SEP-45 challenge failed the SDK's checks: ${problem}`, {
    code: 'invalid_challenge',
    ...(cause !== undefined && { cause }),
  });
}
