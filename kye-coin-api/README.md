# KYE Coin API

A Node.js 20 REST API for KYE Coin on Solana. It reads mint and holder data from
Solana JSON-RPC, fetches a USDC-quoted price from Jupiter, and relays
already-signed Squads multisig transactions. The service never stores or
handles wallet private keys.

## Run

```sh
cp .env.example .env
# Set SOLANA_RPC_URL and, if required by your Jupiter plan, JUPITER_API_KEY.
node --env-file=.env server.mjs
```

`API_WRITE_KEY` must be configured before the transaction relay endpoint is
available. Keep it server-side; never expose it in browser code. Set
`ALLOWED_ORIGIN` to the exact browser origin that may read the API. The service
listens on `PORT` (default `3000`). Use a random `API_WRITE_KEY` with at least
32 characters.

## Endpoints

### `GET /health`

Returns `{"status":"ok"}` without contacting upstream services.

### `GET /v1/token`

Returns configured token name/symbol and live mint supply and mint authorities.
Token decimals are read from the mint on chain.

### `GET /v1/token/price`

Returns the current Jupiter price quoted in USDC, rounded to five decimal
places. This is a market quote, not a guaranteed USD redemption value. If
Jupiter has no quote for the mint, the endpoint responds with an upstream error
instead of inventing a price.

### `GET /v1/balances/:owner`

Returns the total KYE balance held by the specified Solana owner. Raw units and
the decimal-formatted amount are returned as strings to avoid precision loss.

### `POST /v1/multisig/transactions`

Requires `Authorization: Bearer <API_WRITE_KEY>` and a JSON body:

```json
{
  "action": "create",
  "signedTransaction": "<base64-encoded Solana transaction>"
}
```

`action` must be `create`, `approve`, or `execute`. The client builds the
appropriate transaction with `@sqds/multisig` and obtains all required wallet
signatures before sending it here. The API only relays the signed bytes to
Solana; it cannot sign, approve, or execute on anyone's behalf. Solana validates
the transaction and signatures. Keep transaction construction and signing in
the trusted client, and use an RPC provider appropriate for production traffic.

## Configuration

See `.env.example`. `SOLANA_RPC_URL` is required. `JUPITER_PRICE_URL` defaults
to Jupiter's Price API v2; set `JUPITER_API_KEY` when required by the provider.
`KYE_COIN_MINT` defaults to the mint supplied for this service.

## Deployment

Deploy this directory as the service root on the chosen Node.js host, set the
environment variables above, run `npm start`, and use `/health` as the
health-check path. A Railway configuration is included. This repository does
not include deployment credentials; publishing the service requires access to
the hosting project.
