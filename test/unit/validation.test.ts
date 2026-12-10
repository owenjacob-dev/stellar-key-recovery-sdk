import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  keypairSigner,
  normalizeCode,
  normalizeEmail,
  normalizePhoneNumber,
  ValidationError,
} from '../../src/index.js';
import { describeValue } from '../../src/validation.js';
import { createTestClient } from './helpers/sdk.js';

describe('normalizePhoneNumber', () => {
  it.each([
    ['+15555550100', '+15555550100'],
    ['+1 (555) 555-0100', '+15555550100'],
    [' +61 491 570 006 ', '+61491570006'],
    ['+44.7700.900123', '+447700900123'],
  ])('normalises %s', (input, expected) => {
    expect(normalizePhoneNumber(input)).toBe(expected);
  });

  it.each(['5555550100', '+0123456789', '+1', '+1234567890123456', '+1555abc0100', ''])(
    'refuses %s',
    (input) => {
      expect(() => normalizePhoneNumber(input)).toThrow(ValidationError);
    },
  );

  it('does not put the value in the error message', () => {
    try {
      normalizePhoneNumber('555 1234');
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('1234');
      expect((error as ValidationError).code).toBe('invalid_phone_number');
    }
  });
});

describe('normalizeEmail', () => {
  it('trims and lower-cases', () => {
    expect(normalizeEmail('  Person@Example.COM ')).toBe('person@example.com');
  });

  it.each(['person', 'person@', '@example.com', 'person@example', 'a b@example.com'])(
    'refuses %s',
    (input) => {
      expect(() => normalizeEmail(input)).toThrow(ValidationError);
    },
  );
});

describe('normalizeCode', () => {
  it.each([
    ['12345678', '12345678'],
    ['1234 5678', '12345678'],
    ['123-456-7890', '1234567890'],
  ])('normalises %s', (input, expected) => {
    expect(normalizeCode(input)).toBe(expected);
  });

  it.each(['12345', '1234abcd', ''])('refuses %s', (input) => {
    expect(() => normalizeCode(input)).toThrow(ValidationError);
  });
});

describe('values in error messages', () => {
  it('never repeats what looks like a secret key', async () => {
    const secret = Keypair.random().secret();
    const { skr } = createTestClient();
    const errors: unknown[] = [];
    try {
      skr.setup({ account: secret, signer: Keypair.random() });
    } catch (error) {
      errors.push(error);
    }
    errors.push(
      await skr.auth.loginWithSep10({ account: secret, signer: Keypair.random() }).catch((e) => e),
      await skr.codes
        .buy({
          type: 'email',
          value: 'person@example.com',
          payer: { ...keypairSigner(Keypair.random(), 'testnet'), address: secret },
        })
        .catch((e) => e),
    );
    expect(errors).toHaveLength(3);
    for (const error of errors) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).not.toContain(secret);
      expect((error as Error).message).toMatch(/secret key \(S\.\.\.\), not shown/);
    }
  });

  it('describes other values by their type, or their length and first character', () => {
    expect(describeValue(undefined)).toBe('undefined');
    expect(describeValue(null)).toBe('null');
    expect(describeValue(42)).toBe('number');
    expect(describeValue('')).toBe('an empty string');
    expect(describeValue('GABC')).toBe('a string of 4 characters starting with "G"');
  });
});
