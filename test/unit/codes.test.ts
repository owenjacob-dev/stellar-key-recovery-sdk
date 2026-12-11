import { describe, expect, it } from 'vitest';
import { ApiError, ValidationError } from '../../src/index.js';
import { json } from './helpers/fake-server.js';
import { createTestClient } from './helpers/sdk.js';

describe('one-time codes', () => {
  it('requests and verifies a code for a normalised phone number, and stores the session', async () => {
    const { server, skr } = createTestClient();
    server.paidCodes.set('+15555550100', 1);
    const value = await skr.auth.requestCode({ type: 'phone_number', value: '+1 (555) 555-0100' });
    expect(value).toBe('+15555550100');
    expect(JSON.parse(server.requestsTo('POST', '/v1/auth/phone')[0]?.body ?? '')).toEqual({
      phone_number: '+15555550100',
    });

    const code = server.sentCodes.get('+15555550100') as string;
    const spaced = `${code.slice(0, 4)} ${code.slice(4)}`;
    const session = await skr.auth.verifyCode({
      type: 'phone_number',
      value: '+15555550100',
      code: spaced,
    });
    expect(session).toMatchObject({ kind: 'phone_number', subject: '+15555550100' });
    expect(await skr.auth.getSession('phone_number', '+1 555 555 0100')).toEqual(session);

    await skr.auth.logout('phone_number', '+15555550100');
    expect(await skr.auth.getSession('phone_number', '+15555550100')).toBeUndefined();
  });

  it('lower-cases email addresses', async () => {
    const { server, skr } = createTestClient();
    await skr.auth.requestCode({ type: 'email', value: ' Person@Example.com ' });
    expect(JSON.parse(server.requestsTo('POST', '/v1/auth/email')[0]?.body ?? '')).toEqual({
      email: 'person@example.com',
    });
  });

  it('reports a wrong code as unauthorized', async () => {
    const { skr } = createTestClient();
    const error = await skr.auth
      .verifyCode({ type: 'email', value: 'person@example.com', code: '12345678' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('unauthorized');
  });

  it('reports unavailable phone and email authentication', async () => {
    const { server, skr } = createTestClient();
    server.overrides.set('POST /v1/auth/email', () => json(503, { error: 'not available' }));
    await expect(
      skr.auth.requestCode({ type: 'email', value: 'person@example.com' }),
    ).rejects.toMatchObject({
      code: 'unavailable',
    });
  });

  it('refuses malformed input before sending anything', async () => {
    const { server, skr } = createTestClient();
    await expect(
      skr.auth.requestCode({ type: 'phone_number', value: '555-0100' }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      skr.auth.verifyCode({ type: 'email', value: 'person@example.com', code: 'abc' }),
    ).rejects.toMatchObject({ code: 'invalid_code' });
    expect(server.requests).toHaveLength(0);
  });
});
