import { StrKey } from '@stellar/stellar-sdk';
import { ValidationError } from './errors.js';

/** The kinds of auth method an identity can list. */
export type AuthMethodType = 'stellar_address' | 'phone_number' | 'email';

/** The kinds of identity proven with a one-time code. */
export type CodeIdentityType = 'phone_number' | 'email';

/**
 * Normalises a phone number to E.164 (`+15555550100`): removes spaces, dots,
 * dashes and parentheses, then checks it has a leading `+` and 7 to 15 digits.
 *
 * @throws {ValidationError} `invalid_phone_number`
 */
export function normalizePhoneNumber(input: string): string {
  const value = String(input)
    .trim()
    .replace(/[\s.\-()]/g, '');
  if (!/^\+[1-9]\d{6,14}$/.test(value)) {
    throw new ValidationError(
      `Invalid phone number: it must be in E.164 format, with a leading + and the country code (for example +15555550100)`,
      { code: 'invalid_phone_number', field: 'phone_number' },
    );
  }
  return value;
}

/**
 * Normalises an email address: trims it and puts it in lower case, as the
 * server stores and matches it.
 *
 * @throws {ValidationError} `invalid_email`
 */
export function normalizeEmail(input: string): string {
  const value = String(input).trim().toLowerCase();
  if (value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new ValidationError('Invalid email address', { code: 'invalid_email', field: 'email' });
  }
  return value;
}

/** Normalises a phone number or email address according to its type. */
export function normalizeIdentityValue(type: CodeIdentityType, value: string): string {
  return type === 'phone_number' ? normalizePhoneNumber(value) : normalizeEmail(value);
}

/**
 * Normalises a one-time code as a user typed it: removes spaces and dashes,
 * then checks it is all digits. The server sends codes of 8 to 10 digits.
 *
 * @throws {ValidationError} `invalid_code`
 */
export function normalizeCode(input: string): string {
  const value = String(input).replace(/[\s-]/g, '');
  if (!/^\d{6,12}$/.test(value)) {
    throw new ValidationError('Invalid code: a code is 8 to 10 digits', {
      code: 'invalid_code',
      field: 'code',
    });
  }
  return value;
}

/**
 * Describes a value for an error message without repeating it: a value
 * passed in the wrong place may be a secret key, and error messages end up
 * in logs and crash reports.
 */
export function describeValue(value: unknown): string {
  if (typeof value !== 'string') return value === null ? 'null' : typeof value;
  if (/^S[A-Z2-7]{55}$/.test(value.trim())) {
    return 'what looks like a secret key (S...), not shown: pass the public key';
  }
  if (value === '') return 'an empty string';
  return `a string of ${value.length} characters starting with ${JSON.stringify(value[0])}`;
}

/** Whether a value is a plain Stellar account (`G...`). */
export function isAccountAddress(value: unknown): value is string {
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
}

/** Whether a value is a contract account (`C...`). */
export function isContractAddress(value: unknown): value is string {
  return typeof value === 'string' && StrKey.isValidContract(value);
}

/** Whether a value is a muxed account (`M...`). */
export function isMuxedAddress(value: unknown): value is string {
  return typeof value === 'string' && StrKey.isValidMed25519PublicKey(value);
}

/** @throws {ValidationError} unless `value` is a plain account (`G...`). */
export function assertAccountAddress(value: unknown, field: string): asserts value is string {
  if (!isAccountAddress(value)) {
    throw new ValidationError(
      `${field} must be a Stellar account address (G...), got ${describeValue(value)}`,
      {
        code: 'invalid_address',
        field,
      },
    );
  }
}

/** @throws {ValidationError} unless `value` is a contract account (`C...`). */
export function assertContractAddress(value: unknown, field: string): asserts value is string {
  if (!isContractAddress(value)) {
    throw new ValidationError(
      `${field} must be a contract account address (C...), got ${describeValue(value)}`,
      {
        code: 'invalid_address',
        field,
      },
    );
  }
}

/** @throws {ValidationError} unless `value` is an integer within [min, max]. */
export function assertInteger(
  value: unknown,
  field: string,
  min: number,
  max: number,
): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ValidationError(
      `${field} must be an integer from ${min} to ${max}, got ${typeof value === 'number' ? value : describeValue(value)}`,
      {
        code: `invalid_${field}`,
        field,
      },
    );
  }
}
