import { describe, expect, it } from 'vitest';
import {
  base64ToBytes,
  base64UrlToString,
  bytesEqual,
  utf8ToString,
} from '../../src/internal/encoding.js';

describe('utf8ToString', () => {
  it.each(['', 'plain ascii', 'café', '日本語', 'emoji 🔑 and \u0000 nul'])(
    'decodes %j like TextDecoder',
    (text) => {
      const bytes = new TextEncoder().encode(text);
      expect(utf8ToString(bytes)).toBe(new TextDecoder().decode(bytes));
    },
  );

  it.each([
    ['a truncated sequence', [0xe6, 0x97]],
    ['a stray continuation byte', [0x80]],
    ['an overlong form', [0xc0, 0xaf]],
    ['a surrogate', [0xed, 0xa0, 0x80]],
    ['a code point past U+10FFFF', [0xf4, 0x90, 0x80, 0x80]],
  ])('refuses %s', (_, bytes) => {
    expect(() => utf8ToString(Uint8Array.from(bytes))).toThrow(URIError);
  });
});

describe('base64', () => {
  it('decodes base64 and base64url', () => {
    expect(Array.from(base64ToBytes('AP8Q'))).toEqual([0, 255, 16]);
    const claims = JSON.stringify({ sub: 'GABC', name: 'Zoë' });
    const base64url = btoa(String.fromCharCode(...new TextEncoder().encode(claims)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(base64UrlToString(base64url)).toBe(claims);
  });

  it('compares bytes', () => {
    expect(bytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2))).toBe(true);
    expect(bytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 3))).toBe(false);
    expect(bytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1))).toBe(false);
  });
});
