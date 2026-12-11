// URL helpers that need no `URL` or `URLSearchParams`: React Native's
// built-in `URL` throws "not implemented" from most of its getters, and its
// `URLSearchParams` is partial.

const HTTP_URL = /^(https?):\/\/([^/?#@\s]+)([/?#]\S*)?$/i;

/** Parses an http(s) URL into its scheme and host (with port), or returns undefined. */
export function parseHttpUrl(
  value: string,
): { protocol: 'http' | 'https'; host: string } | undefined {
  const match = HTTP_URL.exec(value);
  if (match === null) return undefined;
  const protocol = (match[1] as string).toLowerCase() as 'http' | 'https';
  const host = (match[2] as string).toLowerCase();
  // As URL.host does, leave out the scheme's default port.
  const defaultPort = protocol === 'https' ? ':443' : ':80';
  return { protocol, host: host.endsWith(defaultPort) ? host.slice(0, -defaultPort.length) : host };
}

/** Encodes key/value pairs as `application/x-www-form-urlencoded`, leaving out undefined values. */
export function encodeForm(values: Readonly<Record<string, string | undefined>>): string {
  return Object.entries(values)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}
