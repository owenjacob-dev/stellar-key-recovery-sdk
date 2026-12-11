// An in-memory Stellar Key Recovery deployment, with real keys and real
// SEP-10 and SEP-45 challenges, a SEP-30 registry, x402 402 responses, and a
// tiny Horizon that applies set_options operations. It serves a `fetch`, so
// the SDK is tested through its real HTTP layer.

import {
  Address,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  FeeBumpTransaction,
  hash,
  Keypair,
  Networks,
  nativeToScVal,
  StrKey,
  type Transaction,
  TransactionBuilder,
  WebAuth,
  xdr,
} from '@stellar/stellar-sdk';

export const API_URL = 'https://testnet-api.stellar-key-recovery.com';
export const HOME_DOMAIN = 'testnet.stellar-key-recovery.com';
export const HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const PASSPHRASE = Networks.TESTNET;
export const XLM = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const API_HOST = new URL(API_URL).host;

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Headers;
  body: string;
}

export interface LedgerAccount {
  sequence: bigint;
  thresholds: { low: number; medium: number; high: number };
  /** Signer weights by key, the master key included. */
  signers: Map<string, number>;
}

interface Registration {
  identities: { role?: string; auth_methods: { type: string; value: string }[] }[];
  signingKey: Keypair;
  /** Keys the server signed with before, still listed during a rotation. */
  previousKeys?: Keypair[];
}

type Handler = (request: RecordedRequest, url: URL) => Response | Promise<Response>;

export interface PaymentBehaviour {
  /** What the next paid request gets. */
  outcome: 'success' | 'refused' | 'settle_failed' | 'unavailable';
  refusal?: string;
  settleError?: string;
}

export class FakeServer {
  readonly serverKey = Keypair.random();
  readonly webAuthContract = StrKey.encodeContract(randomBytes(32));
  readonly requests: RecordedRequest[] = [];
  readonly registrations = new Map<string, Registration>();
  readonly ledger = new Map<string, LedgerAccount>();
  /** Codes "sent", by phone number or email, as the user would read them. */
  readonly sentCodes = new Map<string, string>();
  readonly paidCodes = new Map<string, number>();
  /** Overrides by "METHOD path", to simulate misbehaving servers. */
  readonly overrides = new Map<string, Handler>();
  /** Prices offered for one code, in stroops. */
  prices: { asset: string; amount: string; payTo?: string; network?: string }[] = [
    { asset: XLM, amount: '4881527' },
    { asset: USDC, amount: '600000' },
  ];
  payment: PaymentBehaviour = { outcome: 'success' };
  /** Contract accounts' signers for SEP-45: the key whose Ed25519 signature `__check_auth` accepts. */
  readonly contractSigners = new Map<string, string>();
  tomlOverride: string | undefined;
  private readonly challenges = new Map<string, string>();
  private readonly sep45Challenges = new Map<string, string[]>();
  private ledgerSequence = 1000;

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    if (request.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const recorded: RecordedRequest = {
      method: request.method,
      url: request.url,
      headers: new Headers(request.headers),
      body: request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text(),
    };
    this.requests.push(recorded);
    const url = new URL(request.url);
    const key = `${request.method} ${url.origin}${url.pathname}`;
    const override =
      this.overrides.get(key) ?? this.overrides.get(`${request.method} ${url.pathname}`);
    if (override) return override(recorded, url);
    return this.route(recorded, url);
  };

  /** Creates an account on the fake ledger, with its master key at weight 1 and thresholds 0. */
  createAccount(
    address: string,
    options: Partial<Omit<LedgerAccount, 'signers'>> & { signers?: Record<string, number> } = {},
  ): void {
    const signers = new Map<string, number>([[address, 1]]);
    for (const [key, weight] of Object.entries(options.signers ?? {})) signers.set(key, weight);
    this.ledger.set(address, {
      sequence: options.sequence ?? 100n,
      thresholds: options.thresholds ?? { low: 0, medium: 0, high: 0 },
      signers,
    });
  }

  requestsTo(method: string, path: string): RecordedRequest[] {
    return this.requests.filter((r) => r.method === method && new URL(r.url).pathname === path);
  }

  private async route(request: RecordedRequest, url: URL): Promise<Response> {
    if (url.origin === `https://${HOME_DOMAIN}` && url.pathname === '/.well-known/stellar.toml') {
      return new Response(this.tomlOverride ?? this.toml(), {
        headers: { 'Content-Type': 'text/plain' },
      });
    }
    if (url.origin === HORIZON_URL) return this.horizon(request, url);
    if (url.origin !== API_URL) return json(404, { error: 'not found' });

    const path = url.pathname;
    if (path === '/v1/auth/sep10')
      return request.method === 'GET' ? this.sep10Challenge(url) : this.sep10Verify(request);
    if (path === '/v1/auth/sep45')
      return request.method === 'GET' ? this.sep45Challenge(url) : this.sep45Verify(request);
    if (path === '/v1/auth/phone' || path === '/v1/auth/email')
      return this.startCode(request, path);
    if (path === '/v1/auth/phone/verify' || path === '/v1/auth/email/verify')
      return this.verifyCode(request, path);
    if (path === '/v1/auth/phone/codes' || path === '/v1/auth/email/codes')
      return this.buyCodes(request, path);
    if (path === '/v1/accounts' && request.method === 'GET') return this.listAccounts(request);
    const sign = path.match(/^\/v1\/accounts\/([A-Z0-9]+)\/sign\/([A-Z0-9]+)$/);
    if (sign && request.method === 'POST')
      return this.sign(request, sign[1] as string, sign[2] as string);
    const account = path.match(/^\/v1\/accounts\/([A-Z0-9]+)$/);
    if (account) return this.account(request, account[1] as string);
    return json(404, { error: 'not found' });
  }

  toml(): string {
    return [
      `NETWORK_PASSPHRASE="${PASSPHRASE}"`,
      `SIGNING_KEY="${this.serverKey.publicKey()}"`,
      `WEB_AUTH_ENDPOINT="${API_URL}/v1/auth/sep10"`,
      `WEB_AUTH_FOR_CONTRACTS_ENDPOINT="${API_URL}/v1/auth/sep45"`,
      `WEB_AUTH_CONTRACT_ID="${this.webAuthContract}"`,
    ].join('\n');
  }

  // --- SEP-10 ---

  private sep10Challenge(url: URL): Response {
    const account = url.searchParams.get('account') ?? '';
    const memo = url.searchParams.get('memo');
    const challenge = WebAuth.buildChallengeTx(
      this.serverKey,
      account,
      HOME_DOMAIN,
      300,
      PASSPHRASE,
      API_HOST,
      memo,
    );
    const tx = TransactionBuilder.fromXdr(challenge, PASSPHRASE) as Transaction;
    this.challenges.set(hex(tx.hash()), account);
    return json(200, { transaction: challenge, network_passphrase: PASSPHRASE });
  }

  private sep10Verify(request: RecordedRequest): Response {
    const { transaction } = JSON.parse(request.body) as { transaction: string };
    const tx = TransactionBuilder.fromXdr(transaction, PASSPHRASE) as Transaction;
    const account = this.challenges.get(hex(tx.hash()));
    if (account === undefined)
      return json(400, { error: 'challenge not found', reason: 'challenge_not_found' });
    this.challenges.delete(hex(tx.hash()));
    const state = this.ledger.get(account);
    const signers = state
      ? [...state.signers.entries()].filter(([, w]) => w > 0).map(([k]) => k)
      : [account];
    let found: string[];
    try {
      found = WebAuth.verifyChallengeTxSigners(
        transaction,
        this.serverKey.publicKey(),
        PASSPHRASE,
        signers,
        HOME_DOMAIN,
        API_HOST,
      );
    } catch {
      return json(400, { error: 'invalid signatures', reason: 'invalid_signatures' });
    }
    const weight = state
      ? found.reduce((sum, key) => sum + (state.signers.get(key) ?? 0), 0)
      : found.length;
    if (state && (weight === 0 || weight < state.thresholds.high)) {
      return json(400, { error: 'threshold not met', reason: 'threshold_not_met' });
    }
    return json(200, { token: makeToken(account) });
  }

  // --- SEP-45 ---

  private async sep45Challenge(url: URL): Promise<Response> {
    const account = url.searchParams.get('account') ?? '';
    const homeDomain = url.searchParams.get('home_domain') ?? '';
    const args = nativeToScVal(
      {
        account,
        home_domain: homeDomain,
        nonce: hex(randomBytes(8)),
        web_auth_domain: API_HOST,
        web_auth_domain_account: this.serverKey.publicKey(),
      },
      {
        type: {
          account: ['symbol', 'string'],
          home_domain: ['symbol', 'string'],
          nonce: ['symbol', 'string'],
          web_auth_domain: ['symbol', 'string'],
          web_auth_domain_account: ['symbol', 'string'],
        },
      },
    );
    const expiration = this.ledgerSequence + 60;
    const server = await authorizeEntry(
      authEntry(this.webAuthContract, args, this.serverKey.publicKey(), 1n, expiration),
      this.serverKey,
      expiration,
      PASSPHRASE,
    );
    const client = authEntry(this.webAuthContract, args, account, 2n, expiration);
    const entries = [server, client];
    this.sep45Challenges.set(
      account,
      entries.map((e) => e.toXdr('base64')),
    );
    return json(200, {
      authorization_entries: xdr.encodeArray(xdr.SorobanAuthorizationEntry, entries, 'base64'),
      network_passphrase: PASSPHRASE,
    });
  }

  private sep45Verify(request: RecordedRequest): Response {
    const { authorization_entries } = JSON.parse(request.body) as { authorization_entries: string };
    const entries = xdr.decodeArray(xdr.SorobanAuthorizationEntry, authorization_entries, 'base64');
    for (const entry of entries) {
      if (entry.credentials.type !== 'sorobanCredentialsAddress')
        return json(400, { error: 'bad entry', reason: 'invalid_challenge' });
      const credentials = entry.credentials.address;
      const address = Address.fromScAddress(credentials.address).toString();
      if (address === this.serverKey.publicKey()) continue;
      const issued = this.sep45Challenges.get(address);
      if (issued === undefined)
        return json(400, { error: 'challenge not found', reason: 'challenge_not_found' });
      // The entry must be unchanged apart from its signature.
      const unsigned = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: credentials.address,
            nonce: credentials.nonce,
            signatureExpirationLedger: credentials.signatureExpirationLedger,
            signature: xdr.ScVal.scvVoid(),
          }),
        ),
        rootInvocation: entry.rootInvocation,
      });
      if (!issued.includes(unsigned.toXdr('base64')))
        return json(400, { error: 'changed', reason: 'challenge_mismatch' });
      const signerKey = this.contractSigners.get(address);
      const payload = hash(
        buildAuthorizationEntryPreimage(
          entry,
          credentials.signatureExpirationLedger,
          PASSPHRASE,
        ).toXdr(),
      );
      const signature = credentials.signature;
      const item = signature.type === 'scvVec' ? signature.vec?.[0] : undefined;
      const sig =
        item?.type === 'scvMap'
          ? item.map?.find((e) => e.key.type === 'scvSymbol' && String(e.key.sym) === 'signature')
              ?.val
          : undefined;
      if (
        !signerKey ||
        sig?.type !== 'scvBytes' ||
        !Keypair.fromPublicKey(signerKey).verify(payload, sig.bytes.value)
      ) {
        return json(400, { error: 'authorization failed', reason: 'authorization_failed' });
      }
      this.sep45Challenges.delete(address);
      return json(200, { token: makeToken(address) });
    }
    return json(400, { error: 'no client entry', reason: 'invalid_challenge' });
  }

  // --- Codes ---

  private startCode(request: RecordedRequest, path: string): Response {
    const body = JSON.parse(request.body) as Record<string, string>;
    const value = (path.endsWith('phone') ? body.phone_number : body.email) ?? '';
    const paid = this.paidCodes.get(value) ?? 0;
    if (paid > 0) {
      this.paidCodes.set(value, paid - 1);
      this.sentCodes.set(value, String(10_000_000 + Math.floor(Math.random() * 89_999_999)));
    }
    return new Response(null, { status: 202 });
  }

  private verifyCode(request: RecordedRequest, path: string): Response {
    const body = JSON.parse(request.body) as Record<string, string>;
    const value = (path.includes('phone') ? body.phone_number : body.email) ?? '';
    if (this.sentCodes.get(value) !== body.code) return json(401, { error: 'invalid code' });
    this.sentCodes.delete(value);
    return json(200, { token: makeToken(value, 3600) });
  }

  private buyCodes(request: RecordedRequest, path: string): Response {
    const body = JSON.parse(request.body) as Record<string, unknown>;
    const value = String(path.includes('phone') ? body.phone_number : body.email);
    const quantity = Number(body.quantity);
    const accepts = this.prices.map((price) => ({
      scheme: 'exact',
      network: price.network ?? 'stellar:testnet',
      amount: String(BigInt(price.amount) * BigInt(quantity)),
      asset: price.asset,
      payTo: price.payTo ?? this.serverKey.publicKey(),
      maxTimeoutSeconds: 60,
      extra: { areFeesSponsored: true },
    }));
    const paymentRequired = (error: string) =>
      b64json({
        x402Version: 2,
        error,
        resource: { url: request.url, description: 'codes', mimeType: 'application/json' },
        accepts,
      });
    const signature = request.headers.get('PAYMENT-SIGNATURE');
    if (!signature) {
      return json(
        402,
        { error: 'payment required' },
        { 'PAYMENT-REQUIRED': paymentRequired('PAYMENT-SIGNATURE header is required') },
      );
    }
    const payload = JSON.parse(atob(signature)) as {
      accepted: { asset: string; amount: string };
      payload: unknown;
    };
    switch (this.payment.outcome) {
      case 'unavailable':
        return json(503, { error: 'codes cannot be bought now' });
      case 'refused':
        return json(
          402,
          { error: 'payment required' },
          { 'PAYMENT-REQUIRED': paymentRequired(this.payment.refusal ?? 'payment_used') },
        );
      case 'settle_failed':
        return json(
          402,
          { error: 'payment failed' },
          {
            'PAYMENT-RESPONSE': b64json({
              success: false,
              errorReason: this.payment.settleError ?? 'transaction_failed',
              transaction: '',
              network: 'stellar:testnet',
            }),
          },
        );
      default:
        this.paidCodes.set(value, (this.paidCodes.get(value) ?? 0) + quantity);
        return json(
          200,
          { quantity },
          {
            'PAYMENT-RESPONSE': b64json({
              success: true,
              transaction: 'a'.repeat(64),
              network: 'stellar:testnet',
              payer: 'GPAYER',
            }),
            'X-Paid-Asset': payload.accepted.asset,
          },
        );
    }
  }

  // --- SEP-30 ---

  private bearer(request: RecordedRequest): string | undefined {
    const header = request.headers.get('Authorization') ?? '';
    if (!header.startsWith('Bearer ')) return undefined;
    try {
      const claims = JSON.parse(
        atob((header.slice(7).split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/')),
      ) as {
        sub: string;
        exp: number;
      };
      return claims.exp * 1000 > Date.now() ? claims.sub : undefined;
    } catch {
      return undefined;
    }
  }

  private account(request: RecordedRequest, address: string): Response {
    const subject = this.bearer(request);
    if (subject === undefined) return json(401, { error: 'unauthorized' });
    const registration = this.registrations.get(address);
    if (request.method === 'POST') {
      if (subject !== address) return json(401, { error: 'unauthorized' });
      if (registration) return json(409, { error: 'already registered' });
      const { identities } = JSON.parse(request.body) as { identities: Registration['identities'] };
      for (const identity of identities) {
        for (const method of identity.auth_methods as {
          type: string;
          value: string;
          token?: string;
        }[]) {
          if (
            method.type !== 'stellar_address' &&
            this.tokenSubject(method.token) !== method.value
          ) {
            return json(400, { error: 'auth method needs a verification token' });
          }
        }
      }
      const created = { identities: identities.map(stripTokens), signingKey: Keypair.random() };
      this.registrations.set(address, created);
      return json(200, this.view(address, created, subject));
    }
    if (registration === undefined || subject !== address) return json(404, { error: 'not found' });
    if (request.method === 'GET') return json(200, this.view(address, registration, subject));
    if (request.method === 'PUT') {
      const { identities } = JSON.parse(request.body) as { identities: Registration['identities'] };
      registration.identities = identities.map(stripTokens);
      return json(200, this.view(address, registration, subject));
    }
    if (request.method === 'DELETE') {
      this.registrations.delete(address);
      return json(200, this.view(address, registration, subject));
    }
    return json(404, { error: 'not found' });
  }

  private tokenSubject(token: string | undefined): string | undefined {
    if (!token) return undefined;
    return this.bearer({
      method: 'GET',
      url: '',
      body: '',
      headers: new Headers({ Authorization: `Bearer ${token}` }),
    });
  }

  private listAccounts(request: RecordedRequest): Response {
    const subject = this.bearer(request);
    if (subject === undefined) return json(401, { error: 'unauthorized' });
    const accounts = [...this.registrations.entries()]
      .filter(
        ([address, registration]) => address === subject || listsSubject(registration, subject),
      )
      .map(([address, registration]) => this.view(address, registration, subject));
    return json(200, { accounts });
  }

  private sign(request: RecordedRequest, address: string, signingAddress: string): Response {
    const subject = this.bearer(request);
    if (subject === undefined) return json(401, { error: 'unauthorized' });
    const registration = this.registrations.get(address);
    if (!registration || (subject !== address && !listsSubject(registration, subject)))
      return json(404, { error: 'not found' });
    const signingKey = [registration.signingKey, ...(registration.previousKeys ?? [])].find(
      (key) => key.publicKey() === signingAddress,
    );
    if (signingKey === undefined) return json(404, { error: 'not found' });
    const { transaction } = JSON.parse(request.body) as { transaction: string };
    const tx = TransactionBuilder.fromXdr(transaction, PASSPHRASE);
    if (tx instanceof FeeBumpTransaction)
      return json(400, { error: 'fee bump transactions are not signed' });
    if (
      tx.source !== address ||
      tx.operations.some((op) => op.source !== undefined && op.source !== address)
    ) {
      return json(400, { error: 'transaction is not for the account' });
    }
    const signature = signingKey.sign(tx.hash());
    return json(200, {
      signature: btoa(String.fromCharCode(...signature)),
      network_passphrase: PASSPHRASE,
    });
  }

  private view(address: string, registration: Registration, subject: string) {
    return {
      address,
      identities: registration.identities.map((identity) => ({
        ...(identity.role !== undefined && { role: identity.role }),
        ...(identity.auth_methods.some((m) => m.value === subject) && { authenticated: true }),
      })),
      signers: [registration.signingKey, ...(registration.previousKeys ?? [])].map((key) => ({
        key: key.publicKey(),
      })),
    };
  }

  // --- Horizon ---

  private horizon(request: RecordedRequest, url: URL): Response {
    const account = url.pathname.match(/^\/accounts\/([A-Z0-9]+)$/);
    if (account && request.method === 'GET') {
      const state = this.ledger.get(account[1] as string);
      if (!state) return json(404, { title: 'Resource Missing', status: 404 });
      return json(200, {
        id: account[1],
        sequence: state.sequence.toString(),
        thresholds: {
          low_threshold: state.thresholds.low,
          med_threshold: state.thresholds.medium,
          high_threshold: state.thresholds.high,
        },
        signers: [...state.signers.entries()]
          .filter(([, weight]) => weight > 0)
          .map(([key, weight]) => ({ key, weight, type: 'ed25519_public_key' })),
      });
    }
    if (url.pathname === '/transactions' && request.method === 'POST') {
      const tx = TransactionBuilder.fromXdr(
        new URLSearchParams(request.body).get('tx') ?? '',
        PASSPHRASE,
      ) as Transaction;
      const state = this.ledger.get(tx.source);
      if (!state) return txFailure('tx_no_source_account');
      if (BigInt(tx.sequence) !== state.sequence + 1n) return txFailure('tx_bad_seq');
      const auth = checkSignatures(tx, state);
      if (auth !== 'ok') return txFailure(auth);
      state.sequence += 1n;
      for (const op of tx.operations) {
        if (op.type !== 'setOptions') return txFailure('tx_failed', ['op_not_supported']);
        if (op.masterWeight !== undefined) state.signers.set(tx.source, Number(op.masterWeight));
        if (op.lowThreshold !== undefined) state.thresholds.low = Number(op.lowThreshold);
        if (op.medThreshold !== undefined) state.thresholds.medium = Number(op.medThreshold);
        if (op.highThreshold !== undefined) state.thresholds.high = Number(op.highThreshold);
        const signer = op.signer as { ed25519PublicKey?: string; weight?: number } | undefined;
        if (signer?.ed25519PublicKey) {
          if (Number(signer.weight) === 0) state.signers.delete(signer.ed25519PublicKey);
          else state.signers.set(signer.ed25519PublicKey, Number(signer.weight));
        }
      }
      this.ledgerSequence += 1;
      return json(200, { hash: hex(tx.hash()), ledger: this.ledgerSequence, successful: true });
    }
    return json(404, { title: 'Resource Missing', status: 404 });
  }
}

/**
 * Checks a transaction's signatures as stellar-core does: for the source
 * account at its low threshold, then for its operations at the high threshold
 * (every set_options here changes signers or thresholds). Each check counts
 * signatures in order, each signer once, and stops as soon as they reach the
 * threshold; a signature that no check used fails the transaction.
 */
function checkSignatures(
  tx: Transaction,
  state: LedgerAccount,
): 'ok' | 'tx_bad_auth' | 'tx_bad_auth_extra' {
  const used = new Set<number>();
  const check = (needed: number): boolean => {
    const remaining = new Map([...state.signers].filter(([, weight]) => weight > 0));
    let weight = 0;
    for (const [index, signature] of tx.signatures.entries()) {
      for (const [key, signerWeight] of remaining) {
        if (!Keypair.fromPublicKey(key).verify(tx.hash(), signature.signature.value)) continue;
        used.add(index);
        remaining.delete(key);
        weight += signerWeight;
        if (weight >= needed) return true;
        break;
      }
    }
    return false;
  };
  if (!check(state.thresholds.low) || !check(state.thresholds.high)) return 'tx_bad_auth';
  return used.size === tx.signatures.length ? 'ok' : 'tx_bad_auth_extra';
}

function authEntry(
  contract: string,
  args: xdr.ScVal,
  address: string,
  nonce: bigint,
  expiration: number,
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(address).toScAddress(),
        nonce,
        signatureExpirationLedger: expiration,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(contract).toScAddress(),
          functionName: 'web_auth_verify',
          args: [args],
        }),
      ),
      subInvocations: [],
    }),
  });
}

function listsSubject(registration: Registration, subject: string): boolean {
  return registration.identities.some((identity) =>
    identity.auth_methods.some((m) => m.value === subject),
  );
}

function stripTokens(
  identity: Registration['identities'][number],
): Registration['identities'][number] {
  return {
    ...(identity.role !== undefined && { role: identity.role }),
    auth_methods: identity.auth_methods.map(({ type, value }) => ({ type, value })),
  };
}

export function makeToken(sub: string, lifetimeSeconds = 43_200): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const now = Math.floor(Date.now() / 1000);
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub, iat: now, exp: now + lifetimeSeconds })}.sig`;
}

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Trace-Id': hex(randomBytes(16)), ...headers },
  });
}

function txFailure(transaction: string, operations?: string[]): Response {
  return json(400, {
    title: 'Transaction Failed',
    extras: { result_codes: { transaction, ...(operations && { operations }) } },
  });
}

export function b64json(value: unknown): string {
  return btoa(JSON.stringify(value));
}

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
