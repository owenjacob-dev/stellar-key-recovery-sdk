import { Account, BASE_FEE, Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { createContext } from '../../src/config.js';
import type { SdkEvent } from '../../src/index.js';
import { getLatestLedger, rpcUrlFor, simulateTransaction } from '../../src/stellar/rpc.js';
import { FakeServer, json, PASSPHRASE, RPC_URL } from './helpers/fake-server.js';

function setup() {
  const server = new FakeServer();
  const events: SdkEvent[] = [];
  const ctx = createContext({
    network: 'testnet',
    fetch: server.fetch,
    onEvent: (event) => events.push(event),
  });
  return { server, ctx, events };
}

/** A transaction calling the fake server's web auth contract, with no authorization. */
function contractCall(server: FakeServer) {
  return new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), {
    fee: BASE_FEE,
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: server.webAuthContract,
        function: 'web_auth_verify',
        args: [],
      }),
    )
    .setTimeout(0)
    .build();
}

describe('rpcUrlFor', () => {
  it("uses the configured RPC server, or the preset's", () => {
    const fetch = new FakeServer().fetch;
    expect(rpcUrlFor(createContext({ network: 'testnet', fetch }), 'Testing')).toBe(RPC_URL);
    expect(
      rpcUrlFor(
        createContext({ network: 'pubnet', fetch, rpcUrl: 'https://rpc.example.com' }),
        'Testing',
      ),
    ).toBe('https://rpc.example.com');
  });

  it('says what needs one when pubnet has none', () => {
    const ctx = createContext({ network: 'pubnet', fetch: new FakeServer().fetch });
    expect(() => rpcUrlFor(ctx, 'Logging in with SEP-45')).toThrow(
      expect.objectContaining({
        name: 'ConfigurationError',
        code: 'rpc_url_required',
        message: expect.stringMatching(/^Logging in with SEP-45 on pubnet needs .* rpcUrl/),
      }),
    );
  });
});

describe('getLatestLedger', () => {
  it("reads the latest ledger through the SDK's HTTP client", async () => {
    const { server, ctx, events } = setup();
    server.ledgerSequence = 4242;
    await expect(getLatestLedger(ctx, RPC_URL)).resolves.toBe(4242);
    const [request] = server.requests;
    expect(JSON.parse(request?.body ?? '')).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'getLatestLedger',
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'response', method: 'POST', status: 200 }),
    );
  });

  it.each([
    ['an HTTP error', json(503, { message: 'unavailable' }), 'rpc_error', /answered 503/],
    [
      'a JSON-RPC error',
      json(200, { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal error' } }),
      'rpc_error',
      /answered 200 to getLatestLedger: internal error/,
    ],
    ['no JSON', new Response('<html>', { status: 200 }), 'invalid_response', /no result/],
    [
      'no sequence',
      json(200, { jsonrpc: '2.0', id: 1, result: { sequence: 'x' } }),
      'invalid_response',
      /no ledger sequence/,
    ],
    [
      'sequence 0',
      json(200, { jsonrpc: '2.0', id: 1, result: { sequence: 0 } }),
      'invalid_response',
      /no ledger sequence/,
    ],
  ])('reports %s', async (_name, response, code, message) => {
    const { server, ctx } = setup();
    server.overrides.set(`POST ${RPC_URL}/`, () => response);
    await expect(getLatestLedger(ctx, RPC_URL)).rejects.toMatchObject({
      name: 'RpcError',
      code,
      status: response.status,
      message: expect.stringMatching(message),
    });
  });
});

describe('simulateTransaction', () => {
  it('returns the resources of a call that succeeds', async () => {
    const { server, ctx } = setup();
    const transaction = contractCall(server);
    const simulation = await simulateTransaction(ctx, RPC_URL, transaction);
    expect(simulation.latestLedger).toBe(1000);
    expect(simulation.error).toBeUndefined();
    expect(simulation.transactionData?.resources.footprint.readWrite).toEqual([]);
    const body = JSON.parse(server.requests[0]?.body ?? '') as {
      method: string;
      params: { transaction: string };
    };
    expect(body.method).toBe('simulateTransaction');
    expect(body.params.transaction).toBe(transaction.toXdr());
  });

  it('returns the error of a call that fails', async () => {
    const { server, ctx } = setup();
    server.simulation.error = 'HostError: Error(Contract, #1)';
    await expect(simulateTransaction(ctx, RPC_URL, contractCall(server))).resolves.toEqual({
      latestLedger: 1000,
      error: 'HostError: Error(Contract, #1)',
      transactionData: undefined,
    });
  });

  it.each([
    ['no latest ledger', { transactionData: 'AAAA' }, /no latest ledger/],
    [
      'neither an error nor resources',
      { latestLedger: 5 },
      /neither an error nor transaction data/,
    ],
    [
      'resources that cannot be decoded',
      { latestLedger: 5, transactionData: 'not xdr' },
      /cannot be decoded/,
    ],
  ])('reports an answer with %s', async (_name, result, message) => {
    const { server, ctx } = setup();
    server.overrides.set(`POST ${RPC_URL}/`, () => json(200, { jsonrpc: '2.0', id: 1, result }));
    await expect(simulateTransaction(ctx, RPC_URL, contractCall(server))).rejects.toMatchObject({
      name: 'RpcError',
      code: 'invalid_response',
      message: expect.stringMatching(message),
    });
  });
});
