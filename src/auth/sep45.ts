import {
  Address,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  Keypair,
  StrKey,
  xdr,
} from '@stellar/stellar-sdk';
import type { Context } from '../config.js';
import { ConfigurationError, SecurityError, StellarKeyRecoveryError } from '../errors.js';
import { type Session, sessionFromToken } from '../session.js';
import type { EntrySigner } from '../signers.js';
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
 * Logs in as a contract account with SEP-45. The token authenticates the
 * contract account as a `stellar_address` identity of the accounts that list it.
 */
export async function loginWithSep45(ctx: Context, options: Sep45LoginOptions): Promise<Session> {
  const { account } = options;
  assertContractAddress(account, 'account');

  if (options.reuse !== false) {
    const stored = await getValidSession(ctx, 'sep45', account);
    if (stored !== undefined) return stored;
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
  const clientDomain = ctx.config.clientDomain;
  if (clientDomain !== undefined && clientDomain.signAuthEntry === undefined) {
    throw new ConfigurationError(
      'clientDomain.signAuthEntry is needed to sign SEP-45 challenges for the client domain',
      { code: 'invalid_config' },
    );
  }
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
    clientDomain: clientDomain?.domain,
    networkPassphrase: passphrase,
  });

  const signedEntries: xdr.SorobanAuthorizationEntry[] = [];
  for (const entry of checked.entries) {
    const credentials = addressCredentials(entry);
    const address = credentials ? Address.fromScAddress(credentials.address).toString() : undefined;
    if (address === account) {
      signedEntries.push(await signEntry(entry, options.signer, passphrase, 'contract account'));
    } else if (address !== undefined && address === checked.clientDomainAccount) {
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
  /** The client domain asked for, if any. */
  readonly clientDomain?: string | undefined;
  readonly networkPassphrase: string;
}

export interface CheckedSep45Challenge {
  readonly entries: readonly xdr.SorobanAuthorizationEntry[];
  /** The client domain's account, when a client domain was asked for. */
  readonly clientDomainAccount: string | undefined;
  readonly nonce: string;
}

/**
 * Checks a SEP-45 challenge as SEP-45 asks of clients: every entry calls only
 * `web_auth_verify` on the web auth contract, with the same arguments, for
 * the expected account, domains and server key; there is one entry for the
 * server, already validly signed, one for the contract account, and one for
 * the client domain's account if one was asked for, and no others.
 *
 * It does not simulate the call (SEP-45's optional last check): the entries
 * authorize nothing but `web_auth_verify`, with no sub-invocations.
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
  let args: Map<string, string> | undefined;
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
    const thisArgsXdr = (call.args[0] as xdr.ScVal).toXdr('base64');
    if (argsXdr === undefined) {
      argsXdr = thisArgsXdr;
      args = readArgs(call.args[0] as xdr.ScVal);
    } else if (thisArgsXdr !== argsXdr) {
      throw invalid('its entries do not all have the same arguments');
    }

    const credentials = addressCredentials(entry);
    if (credentials === undefined) throw invalid('an entry does not have address credentials');
    const address = Address.fromScAddress(credentials.address).toString();
    if (byAddress.has(address)) throw invalid(`it has two entries for ${address}`);
    byAddress.set(address, entry);
  }

  const values = args as Map<string, string>;
  const expectArg = (name: string, value: string): void => {
    if (values.get(name) !== value) {
      throw invalid(
        `its ${name} is ${JSON.stringify(values.get(name))}, not ${JSON.stringify(value)}`,
      );
    }
  };
  expectArg('account', expected.account);
  expectArg('home_domain', expected.homeDomain);
  expectArg('web_auth_domain', expected.webAuthDomain);
  expectArg('web_auth_domain_account', expected.serverAccount);
  const nonce = values.get('nonce');
  if (nonce === undefined || nonce === '') throw invalid('it has no nonce');

  let clientDomainAccount: string | undefined;
  const allowed = new Set([
    'account',
    'home_domain',
    'web_auth_domain',
    'web_auth_domain_account',
    'nonce',
  ]);
  if (expected.clientDomain !== undefined) {
    expectArg('client_domain', expected.clientDomain);
    clientDomainAccount = values.get('client_domain_account');
    if (clientDomainAccount === undefined || !StrKey.isValidEd25519PublicKey(clientDomainAccount)) {
      throw invalid('it has no valid client_domain_account');
    }
    allowed.add('client_domain').add('client_domain_account');
  }
  for (const name of values.keys()) {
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
    const credentials = addressCredentials(byAddress.get(address) as xdr.SorobanAuthorizationEntry);
    if (!credentials || credentials.signatureExpirationLedger === 0) {
      throw invalid(`the entry for ${address} has no signature expiration ledger`);
    }
  }

  return { entries, clientDomainAccount, nonce };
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
    // Signed until the expiration the server issued: the entry must come back
    // unchanged apart from its signature.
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
