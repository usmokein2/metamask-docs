import { createServer as createHttpServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export const DEFAULT_MINT = 'H4agcx96e4dNZqLq6i6LfCPyAfj8UG7UQzrZEswARNU6';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PRICE_DECIMALS = 5;
const MAX_BODY_BYTES = 16_384;
const MAX_TRANSACTION_BYTES = 1_232;
const RPC_TIMEOUT_MS = 10_000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function jsonResponse(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function formatUnits(rawAmount, decimals) {
  const amount = BigInt(rawAmount);
  const divisor = 10n ** BigInt(decimals);
  const whole = amount / divisor;
  const fraction = (amount % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function roundPrice(value) {
  const price = Number(value);
  if (!Number.isFinite(price) || price < 0) {
    throw new HttpError(502, 'Price provider returned an invalid price');
  }
  return price.toFixed(PRICE_DECIMALS);
}

async function readJsonBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body is too large');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON');
  }
}

function authorized(request, expectedKey) {
  const supplied = request.headers.authorization?.replace(/^Bearer /i, '');
  if (!expectedKey || !supplied) {
    return false;
  }
  const expectedBuffer = Buffer.from(expectedKey);
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length === suppliedBuffer.length &&
    timingSafeEqual(expectedBuffer, suppliedBuffer);
}

export function createServer({
  config = {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const settings = {
    mint: config.mint ?? process.env.KYE_COIN_MINT ?? DEFAULT_MINT,
    tokenName: config.tokenName ?? process.env.KYE_COIN_NAME ?? 'KYE Coin',
    tokenSymbol: config.tokenSymbol ?? process.env.KYE_COIN_SYMBOL ?? 'KYE',
    rpcUrl: config.rpcUrl ?? process.env.SOLANA_RPC_URL,
    priceUrl: config.priceUrl ?? process.env.JUPITER_PRICE_URL ?? 'https://api.jup.ag/price/v2',
    jupiterApiKey: config.jupiterApiKey ?? process.env.JUPITER_API_KEY,
    writeKey: config.writeKey ?? process.env.API_WRITE_KEY,
    allowedOrigin: config.allowedOrigin ?? process.env.ALLOWED_ORIGIN,
  };
  if (settings.writeKey && Buffer.byteLength(settings.writeKey) < 32) {
    throw new Error('API_WRITE_KEY must be at least 32 characters');
  }
  let rpcRequestId = 0;

  async function rpc(method, params) {
    if (!settings.rpcUrl) {
      throw new HttpError(503, 'Solana RPC is not configured');
    }
    let response;
    try {
      response = await fetchImpl(settings.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: ++rpcRequestId,
          method,
          params,
        }),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      });
    } catch {
      throw new HttpError(502, 'Solana RPC is unavailable');
    }
    if (!response.ok) {
      throw new HttpError(502, 'Solana RPC returned an unsuccessful response');
    }
    const result = await response.json();
    if (result.error) {
      throw new HttpError(502, 'Solana RPC rejected the request');
    }
    return result.result;
  }

  async function handle(request, response) {
    if (settings.allowedOrigin && request.headers.origin) {
      if (request.headers.origin === settings.allowedOrigin) {
        response.setHeader('access-control-allow-origin', settings.allowedOrigin);
        response.setHeader('vary', 'Origin');
      }
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type',
      });
      response.end();
      return;
    }

    const url = new URL(request.url, 'http://localhost');
    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        jsonResponse(response, 200, { status: 'ok' });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/v1/token') {
        const [supplyResult, accountResult] = await Promise.all([
          rpc('getTokenSupply', [settings.mint]),
          rpc('getAccountInfo', [settings.mint, { encoding: 'jsonParsed' }]),
        ]);
        if (!supplyResult?.value || !accountResult?.value) {
          throw new HttpError(502, 'KYE mint account was not found');
        }
        const { amount, decimals } = supplyResult.value;
        const mintInfo = accountResult.value.data?.parsed?.info;
        jsonResponse(response, 200, {
          mint: settings.mint,
          name: settings.tokenName,
          symbol: settings.tokenSymbol,
          decimals,
          supply: {
            raw: amount,
            amount: formatUnits(amount, decimals),
          },
          mintAuthority: mintInfo?.mintAuthority ?? null,
          freezeAuthority: mintInfo?.freezeAuthority ?? null,
        });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/v1/token/price') {
        const priceUrl = new URL(settings.priceUrl);
        priceUrl.searchParams.set('ids', settings.mint);
        priceUrl.searchParams.set('vsToken', USDC_MINT);
        const headers = settings.jupiterApiKey ? { 'x-api-key': settings.jupiterApiKey } : {};
        let priceResponse;
        try {
          priceResponse = await fetchImpl(priceUrl, {
            headers,
            signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
          });
        } catch {
          throw new HttpError(502, 'Price provider is unavailable');
        }
        if (!priceResponse.ok) {
          throw new HttpError(502, 'Price provider returned an unsuccessful response');
        }
        const priceResult = await priceResponse.json();
        const rawPrice = priceResult.data?.[settings.mint]?.price;
        if (rawPrice === undefined || rawPrice === null) {
          throw new HttpError(404, 'No KYE price quote is currently available');
        }
        const formattedPrice = roundPrice(rawPrice);
        jsonResponse(response, 200, {
          mint: settings.mint,
          price: Number(formattedPrice),
          priceFormatted: formattedPrice,
          quoteCurrency: 'USDC',
          decimals: PRICE_DECIMALS,
        });
        return;
      }

      const balanceMatch = request.method === 'GET' &&
        url.pathname.match(/^\/v1\/balances\/([^/]+)$/);
      if (balanceMatch) {
        const owner = decodeURIComponent(balanceMatch[1]);
        if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner)) {
          throw new HttpError(400, 'Owner must be a valid Solana address');
        }
        const [result, supplyResult] = await Promise.all([
          rpc('getTokenAccountsByOwner', [
            owner,
            { mint: settings.mint },
            { encoding: 'jsonParsed' },
          ]),
          rpc('getTokenSupply', [settings.mint]),
        ]);
        const balances = result?.value ?? [];
        const rawAmount = balances.reduce((sum, account) => {
          const amount = account.account?.data?.parsed?.info?.tokenAmount?.amount;
          return sum + BigInt(amount ?? 0);
        }, 0n);
        const decimals = supplyResult?.value?.decimals;
        if (!Number.isInteger(decimals) || decimals < 0) {
          throw new HttpError(502, 'Solana RPC returned invalid KYE mint decimals');
        }
        jsonResponse(response, 200, {
          owner,
          mint: settings.mint,
          raw: rawAmount.toString(),
          amount: formatUnits(rawAmount.toString(), decimals),
          decimals,
        });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/v1/multisig/transactions') {
        if (!settings.writeKey) {
          throw new HttpError(503, 'Transaction relay is not configured');
        }
        if (!authorized(request, settings.writeKey)) {
          throw new HttpError(401, 'A valid bearer token is required');
        }
        const body = await readJsonBody(request);
        if (!['create', 'approve', 'execute'].includes(body.action)) {
          throw new HttpError(400, 'Action must be create, approve, or execute');
        }
        if (typeof body.signedTransaction !== 'string' ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.signedTransaction)) {
          throw new HttpError(400, 'signedTransaction must be base64-encoded transaction bytes');
        }
        const transactionBytes = Buffer.from(body.signedTransaction, 'base64');
        if (transactionBytes.length === 0 || transactionBytes.length > MAX_TRANSACTION_BYTES) {
          throw new HttpError(400, 'Signed transaction must be between 1 and 1232 bytes');
        }
        const signature = await rpc('sendTransaction', [
          body.signedTransaction,
          {
            encoding: 'base64',
            preflightCommitment: 'confirmed',
            maxRetries: 3,
          },
        ]);
        jsonResponse(response, 200, {
          action: body.action,
          signature,
          status: 'submitted',
        });
        return;
      }

      jsonResponse(response, 404, { error: 'Not found' });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 502;
      const message = error instanceof HttpError ? error.message : 'Upstream service returned an invalid response';
      jsonResponse(response, status, { error: message });
    }
  }

  return createHttpServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) {
        jsonResponse(response, 500, { error: 'Unexpected server error' });
      } else {
        response.destroy();
      }
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 3000);
  createServer().listen(port, '0.0.0.0', () => {
    console.log(`KYE Coin API listening on port ${port}`);
  });
}
