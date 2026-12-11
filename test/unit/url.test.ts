import { describe, expect, it } from 'vitest';
import { encodeForm, parseHttpUrl } from '../../src/internal/url.js';

describe('parseHttpUrl', () => {
  it.each([
    ['https://api.example.com', { protocol: 'https', host: 'api.example.com' }],
    ['https://API.Example.com/v1/auth?x=1#y', { protocol: 'https', host: 'api.example.com' }],
    ['https://api.example.com:443/v1', { protocol: 'https', host: 'api.example.com' }],
    ['https://api.example.com:8443', { protocol: 'https', host: 'api.example.com:8443' }],
    ['http://localhost:8080/', { protocol: 'http', host: 'localhost:8080' }],
    ['http://localhost:80', { protocol: 'http', host: 'localhost' }],
  ])('parses %s like URL does', (input, expected) => {
    expect(parseHttpUrl(input)).toEqual(expected);
    expect(parseHttpUrl(input)?.host).toBe(new URL(input).host);
  });

  it.each([
    'ftp://example.com',
    'https://',
    'https://user@example.com',
    'example.com',
    'https://exa mple.com',
  ])('refuses %s', (input) => {
    expect(parseHttpUrl(input)).toBeUndefined();
  });
});

describe('encodeForm', () => {
  it('encodes like URLSearchParams, leaving out undefined values', () => {
    const values = { tx: 'AAAA+/b=', account: 'GABC', memo: undefined, home_domain: 'a b&c' };
    const decoded = Object.fromEntries(new URLSearchParams(encodeForm(values)));
    expect(decoded).toEqual({ tx: 'AAAA+/b=', account: 'GABC', home_domain: 'a b&c' });
  });
});
