import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createServer, DEFAULT_MINT } from '../server.mjs';

const servers = [];
const owner = '11111111111111111111111111111111';

async function startServer(options) {
  const server = createServer(options);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) =>
    new Promise((resolve) => server.close(resolve))));
});

test('health endpoint does not require upstream configuration', async () => {
  const baseUrl = await startServer();
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
});

test('token endpoint returns live supply and token decimals', async () => {
  const fetchImpl = async (_url, options) => {
    const { method } = JSON.parse(options.body);
    const result = method === 'getTokenSupply'
      ? { value: { amount: '12345678', decimals: 5 } }
      : {
          value: {
            data: {
              parsed: {
                info: { mintAuthority: null, freezeAuthority: 'authority' },
              },
            },
          },
        };
    return Response.json({ result });
  };
  const baseUrl = await startServer({ config: { rpcUrl: 'https://rpc.invalid' }, fetchImpl });
  const response = await fetch(`${baseUrl}/v1/token`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    mint: DEFAULT_MINT,
    name: 'KYE Coin',
    symbol: 'KYE',
    decimals: 5,
    supply: { raw: '12345678', amount: '123.45678' },
    mintAuthority: null,
    freezeAuthority: 'authority',
  });
});

test('balance endpoint sums token accounts without losing integer precision', async () => {
  const fetchImpl = async (_url, options) => {
    const { method } = JSON.parse(options.body);
    const result = method === 'getTokenSupply'
      ? { value: { amount: '1', decimals: 5 } }
      : {
          value: [
            { account: { data: { parsed: { info: { tokenAmount: { amount: '9007199254740993', decimals: 5 } } } } } },
            { account: { data: { parsed: { info: { tokenAmount: { amount: '7', decimals: 5 } } } } } },
          ],
        };
    return Response.json({ result });
  };
  const baseUrl = await startServer({ config: { rpcUrl: 'https://rpc.invalid' }, fetchImpl });
  const response = await fetch(`${baseUrl}/v1/balances/${owner}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    owner,
    mint: DEFAULT_MINT,
    raw: '9007199254741000',
    amount: '90071992547.41',
    decimals: 5,
  });
});

test('empty balance still uses the on-chain mint decimals', async () => {
  const fetchImpl = async (_url, options) => {
    const { method } = JSON.parse(options.body);
    const result = method === 'getTokenSupply'
      ? { value: { amount: '1', decimals: 5 } }
      : { value: [] };
    return Response.json({ result });
  };
  const baseUrl = await startServer({ config: { rpcUrl: 'https://rpc.invalid' }, fetchImpl });
  const response = await fetch(`${baseUrl}/v1/balances/${owner}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    owner,
    mint: DEFAULT_MINT,
    raw: '0',
    amount: '0',
    decimals: 5,
  });
});

test('price endpoint formats the provider quote to five decimal places', async () => {
  let requestedUrl;
  const fetchImpl = async (url) => {
    requestedUrl = new URL(url);
    return Response.json({ data: { [DEFAULT_MINT]: { price: '1.23456789' } } });
  };
  const baseUrl = await startServer({ config: { priceUrl: 'https://price.invalid/v2' }, fetchImpl });
  const response = await fetch(`${baseUrl}/v1/token/price`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    mint: DEFAULT_MINT,
    price: 1.23457,
    priceFormatted: '1.23457',
    quoteCurrency: 'USDC',
    decimals: 5,
  });
  assert.equal(requestedUrl.searchParams.get('ids'), DEFAULT_MINT);
});

test('multisig relay requires API auth and forwards signed transactions only', async () => {
  let forwarded;
  const writeKey = 'w'.repeat(32);
  const fetchImpl = async (_url, options) => {
    const request = JSON.parse(options.body);
    forwarded = request;
    return Response.json({ result: 'transaction-signature' });
  };
  const baseUrl = await startServer({
    config: { rpcUrl: 'https://rpc.invalid', writeKey },
    fetchImpl,
  });
  const payload = {
    action: 'approve',
    signedTransaction: Buffer.from('signed-by-wallet').toString('base64'),
  };
  const unauthorized = await fetch(`${baseUrl}/v1/multisig/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(unauthorized.status, 401);

  const response = await fetch(`${baseUrl}/v1/multisig/transactions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${writeKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    action: 'approve',
    signature: 'transaction-signature',
    status: 'submitted',
  });
  assert.equal(forwarded.method, 'sendTransaction');
});
