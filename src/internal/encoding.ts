// Encoding helpers on atob, which browsers, Node and Hermes (React Native
// 0.74+) all provide, so the SDK needs neither Node's Buffer nor TextDecoder,
// which not every Hermes build has.

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Decodes UTF-8, throwing a URIError on malformed input: decodeURIComponent
 * refuses invalid sequences, overlong forms and surrogates.
 */
export function utf8ToString(bytes: Uint8Array): string {
  let percentEncoded = '';
  for (let i = 0; i < bytes.length; i++) {
    percentEncoded += `%${(bytes[i] as number).toString(16).padStart(2, '0')}`;
  }
  return decodeURIComponent(percentEncoded);
}

/** Decodes base64 to a UTF-8 string. */
export function base64ToString(base64: string): string {
  return utf8ToString(base64ToBytes(base64));
}

/** Decodes base64url (as in a JWT) to a UTF-8 string. */
export function base64UrlToString(base64url: string): string {
  const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  return base64ToString(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] as number) ^ (b[i] as number);
  }
  return diff === 0;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}
