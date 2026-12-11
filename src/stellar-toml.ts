import { StrKey } from '@stellar/stellar-sdk';
import { parse as parseToml } from 'smol-toml';
import { ConfigurationError, NetworkError, SecurityError } from './errors.js';
import type { HttpClient } from './http.js';
import { parseHttpUrl } from './internal/url.js';

/**
 * What the SDK trusts about the server, from the `stellar.toml` at its home
 * domain: the key that signs its challenges and receives payments for codes,
 * and its SEP-10 and SEP-45 endpoints.
 */
export interface ServerConfig {
  /** The network passphrase the server runs on. */
  readonly networkPassphrase: string;
  /** The server's `SIGNING_KEY`: it signs challenges and receives payments for codes. */
  readonly signingKey: string;
  /** The SEP-10 endpoint (`WEB_AUTH_ENDPOINT`). */
  readonly webAuthEndpoint: string;
  /** The SEP-45 endpoint (`WEB_AUTH_FOR_CONTRACTS_ENDPOINT`), if the server supports SEP-45. */
  readonly webAuthForContractsEndpoint: string | undefined;
  /** The SEP-45 web auth contract (`WEB_AUTH_CONTRACT_ID`), if the server supports SEP-45. */
  readonly webAuthContractId: string | undefined;
}

export interface ServerConfigOptions {
  readonly apiUrl: string;
  readonly homeDomain: string;
  readonly networkPassphrase: string;
  readonly allowHttp: boolean;
  readonly signingKey?: string | undefined;
  readonly webAuthContractId?: string | undefined;
}

/**
 * Loads and checks the server's `stellar.toml`. When both `signingKey` and
 * `webAuthContractId` are pinned, nothing is fetched: the endpoints are the
 * API's own. When either is pinned, the fetched value must match it.
 */
export async function loadServerConfig(
  http: HttpClient,
  options: ServerConfigOptions,
  signal?: AbortSignal,
): Promise<ServerConfig> {
  if (options.signingKey !== undefined && options.webAuthContractId !== undefined) {
    return {
      networkPassphrase: options.networkPassphrase,
      signingKey: options.signingKey,
      webAuthEndpoint: `${options.apiUrl}/v1/auth/sep10`,
      webAuthForContractsEndpoint: `${options.apiUrl}/v1/auth/sep45`,
      webAuthContractId: options.webAuthContractId,
    };
  }

  const { url, toml } = await fetchStellarToml(http, options.homeDomain, options.allowHttp, signal);

  const passphrase = toml.NETWORK_PASSPHRASE;
  if (passphrase !== options.networkPassphrase) {
    throw new SecurityError(
      `${url} is for the network "${String(passphrase)}", not "${options.networkPassphrase}"`,
      { code: 'network_mismatch' },
    );
  }

  const signingKey = toml.SIGNING_KEY;
  if (typeof signingKey !== 'string' || !StrKey.isValidEd25519PublicKey(signingKey)) {
    throw new SecurityError(`${url} has no valid SIGNING_KEY`, { code: 'invalid_stellar_toml' });
  }
  if (options.signingKey !== undefined && options.signingKey !== signingKey) {
    throw new SecurityError(
      `${url} lists the signing key ${signingKey}, not the pinned ${options.signingKey}`,
      { code: 'signing_key_mismatch' },
    );
  }

  const webAuthEndpoint = endpoint(toml.WEB_AUTH_ENDPOINT, 'WEB_AUTH_ENDPOINT', url, options);
  if (webAuthEndpoint === undefined) {
    throw new SecurityError(`${url} has no WEB_AUTH_ENDPOINT`, { code: 'invalid_stellar_toml' });
  }
  const webAuthForContractsEndpoint = endpoint(
    toml.WEB_AUTH_FOR_CONTRACTS_ENDPOINT,
    'WEB_AUTH_FOR_CONTRACTS_ENDPOINT',
    url,
    options,
  );

  const contractId = toml.WEB_AUTH_CONTRACT_ID;
  let webAuthContractId: string | undefined;
  if (contractId !== undefined) {
    if (typeof contractId !== 'string' || !StrKey.isValidContract(contractId)) {
      throw new SecurityError(`${url} has an invalid WEB_AUTH_CONTRACT_ID`, {
        code: 'invalid_stellar_toml',
      });
    }
    webAuthContractId = contractId;
  }
  if (options.webAuthContractId !== undefined && options.webAuthContractId !== webAuthContractId) {
    throw new SecurityError(
      `${url} lists the web auth contract ${String(webAuthContractId)}, not the pinned ${options.webAuthContractId}`,
      { code: 'web_auth_contract_mismatch' },
    );
  }

  return {
    networkPassphrase: passphrase,
    signingKey,
    webAuthEndpoint,
    webAuthForContractsEndpoint,
    webAuthContractId,
  };
}

/**
 * Loads the `SIGNING_KEY` of a client domain's `stellar.toml`: the client
 * domain's account, which SEP-10 and SEP-45 challenges must name for the
 * domain, and whose signature verifies it.
 */
export async function loadClientDomainAccount(
  http: HttpClient,
  domain: string,
  allowHttp: boolean,
  signal?: AbortSignal,
): Promise<string> {
  const { url, toml } = await fetchStellarToml(http, domain, allowHttp, signal);
  const signingKey = toml.SIGNING_KEY;
  if (typeof signingKey !== 'string' || !StrKey.isValidEd25519PublicKey(signingKey)) {
    throw new SecurityError(
      `${url} has no valid SIGNING_KEY, so the client domain cannot be verified (or pass clientDomain.signingKey)`,
      { code: 'invalid_stellar_toml' },
    );
  }
  return signingKey;
}

async function fetchStellarToml(
  http: HttpClient,
  domain: string,
  allowHttp: boolean,
  signal: AbortSignal | undefined,
): Promise<{ url: string; toml: Record<string, unknown> }> {
  const url = `${allowHttp && domain.startsWith('localhost') ? 'http' : 'https'}://${domain}/.well-known/stellar.toml`;
  const response = await http.send({ method: 'GET', url, accept: 'text/plain', signal });
  if (response.status !== 200) {
    throw new NetworkError(`Could not load ${url}: it answered ${response.status}`, {
      code: 'network_error',
    });
  }
  try {
    return { url, toml: parseToml(response.text) as Record<string, unknown> };
  } catch (cause) {
    throw new SecurityError(`${url} is not valid TOML`, { code: 'invalid_stellar_toml', cause });
  }
}

function endpoint(
  value: unknown,
  name: string,
  tomlUrl: string,
  options: ServerConfigOptions,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new SecurityError(`${tomlUrl} has an invalid ${name}`, { code: 'invalid_stellar_toml' });
  }
  const parsed = parseHttpUrl(value);
  if (parsed === undefined) {
    throw new SecurityError(`${tomlUrl} has an invalid ${name}: ${value}`, {
      code: 'invalid_stellar_toml',
    });
  }
  if (parsed.protocol !== 'https' && !options.allowHttp) {
    throw new SecurityError(`${tomlUrl} has a ${name} that is not HTTPS: ${value}`, {
      code: 'invalid_stellar_toml',
    });
  }
  return value.replace(/\/+$/, '');
}

/** Returns the host (with its port, if any) of an endpoint: the SEP-10/SEP-45 `web_auth_domain`. */
export function webAuthDomainOf(endpointUrl: string): string {
  const parsed = parseHttpUrl(endpointUrl);
  if (parsed === undefined) {
    throw new ConfigurationError(`Invalid endpoint URL: ${endpointUrl}`, {
      code: 'invalid_config',
    });
  }
  return parsed.host;
}
