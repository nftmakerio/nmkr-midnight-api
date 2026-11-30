#!/usr/bin/env tsx
// =============================================================
// Midnight REST API with Swagger UI
// Supports: preview, preprod, mainnet
//
// Start: npx tsx src/api/server.ts
// Swagger: http://localhost:3000/api-docs
// =============================================================

import express from 'express';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';
import {
  createNewWallet,
  getWalletInfo,
  getBalanceBySeed,
  getBalanceByAddress,
  recoverFromMnemonic,
  resolveShieldedAddress,
  getVersionInfo,
  transferNight,
  queryNftContract,
  getUtxos,
  getAddressTransactions,
  getTransaction,
  getTransactionHistory,
  registerDust,
  createCollection,
  mintBatchNft,
  buildUnsealedMintTx,
  buildUnsealedNightTransfer,
  mintNft,
  deployAndMintMts,
  deployMtsCollection,
  transferMtsNft,
  transferNft,
  approveNft,
  setApprovalForAllNft,
  burnNft,
} from './midnight-service.js';
import { ACTIVE_NETWORK, PUBLIC_API_URL, PORT, checkIndexerAndFallback, USING_CUSTOM_INDEXER } from './networks.js';
import { initEventCache, eventCacheSubscriber } from './event-cache/index.js';
import { walletManager, addressWatcher } from './wallet-manager.js';
import { warmDustForkStart } from './dust-fork-start.js';
import { installConsoleCapture, requestLogMiddleware, sendError } from './request-log.js';
import { accessLogMiddleware, ACCESS_LOG_ENABLED } from './access-log.js';
import { createJob, getJob, runInJob, finishJob, jobView, jobStats } from './jobs.js';

// Ledger-8 era replay tools (dust/shielded bootstrap, MySQL fast-sync) are
// obsolete since the ledger-9 fork: wallet-sdk 2.x starts dust at the fork and
// replays across the boundary itself. Their endpoints answer 410 Gone.
const LEDGER8_TOOL_GONE = {
  error: 'Removed with the ledger-9 upgrade: wallets now start dust at the ledger-9 fork, so this ledger-8 replay tool is no longer needed.',
};

// Capture all console.* output per-request (incl. deep SDK errors) so it can
// be returned in the response `debug` field. Must run before anything logs.
installConsoleCapture();

// Prevent unhandled rejections from crashing the process
process.on('unhandledRejection', (reason: any) => {
  const msg = reason?.message || reason?.toString?.() || 'unknown';
  if (msg.includes('Could not deserialize') || msg.includes('Could not serialize')) return;
  console.error('[UnhandledRejection]', msg);
});


const app = express();
app.use(cors());

app.use(express.json());

// Catch JSON parse errors (including Unicode U+2028/U+2029 from Swagger UI)
app.use((err: any, req: any, res: any, next: any) => {
  if (err.type === 'entity.parse.failed') {
    // Try to fix Unicode line separators and re-parse
    const raw = err.body || '';
    try {
      req.body = JSON.parse(raw.replace(/[\u2028\u2029]/g, ''));
      return next();
    } catch {
      return res.status(400).json({ error: `Invalid JSON: ${err.message}` });
    }
  }
  next(err);
});

// ---- Access log (opt-in, testing) ----
// Writes EVERY call (IP, method/path/query, full request JSON, result) to a
// daily text file. Enabled via ACCESS_LOG=1. Registered BEFORE the debug
// middleware so it captures the final response body (incl. `debug`).
if (ACCESS_LOG_ENABLED) console.log('[AccessLog] ENABLED — writing every call to the daily log file (ACCESS_LOG_DIR)');
app.use(accessLogMiddleware);

// ---- Request-scoped log capture ----
// Ties all console.* output during a request to that request and attaches it
// as a `debug` field on the JSON response (always on errors; on success via
// ?debug=1 / X-Debug header / API_DEBUG=1). Must wrap routes → install early.
app.use(requestLogMiddleware);

// ---- Request Logger ----
// Logs all API calls with method, path, status, duration, and request body
// (secrets like seeds are masked).

function maskSecrets(obj: any): any {
  if (!obj || typeof obj !== 'object') return obj;
  const sensitiveKeys = ['seed', 'seedOrAddress', 'senderSeed', 'ownerSeed', 'dustSeed', 'mnemonic'];
  const clone: any = Array.isArray(obj) ? [...obj] : { ...obj };
  for (const key of Object.keys(clone)) {
    if (sensitiveKeys.includes(key) && typeof clone[key] === 'string') {
      clone[key] = clone[key].substring(0, 8) + '...';
    } else if (typeof clone[key] === 'object') {
      clone[key] = maskSecrets(clone[key]);
    }
  }
  return clone;
}

// Trust X-Forwarded-For headers from Nginx reverse proxy
app.set('trust proxy', true);

app.use((req, res, next) => {
  const start = Date.now();
  const bodyPreview = Object.keys(req.body || {}).length > 0
    ? ` body=${JSON.stringify(maskSecrets(req.body))}`
    : '';
  const queryPreview = Object.keys(req.query || {}).length > 0
    ? ` query=${JSON.stringify(req.query)}`
    : '';
  const ip = req.ip || req.socket.remoteAddress || '-';

  // Long-running write calls: log the start too, and log a call the client
  // abandoned (no 'finish' then), so a hang is visible while it happens.
  const tracked = req.method === 'POST' && /^\/api\/(nft|wallet\/(transfer|send|register))/.test(req.path);
  if (tracked) console.log(`[${new Date().toISOString()}] ${ip} ${req.method} ${req.path} START${bodyPreview}`);
  let finished = false;
  res.on('finish', () => {
    finished = true;
    const duration = Date.now() - start;
    const ts = new Date().toISOString();
    console.log(`[${ts}] ${ip} ${req.method} ${req.path} -> ${res.statusCode} (${duration}ms)${bodyPreview}${queryPreview}`);
  });
  res.on('close', () => {
    if (!finished) console.log(`[${new Date().toISOString()}] ${ip} ${req.method} ${req.path} CLIENT ABORTED after ${Date.now() - start}ms (call keeps running)${bodyPreview}`);
  });

  next();
});

// ---- Swagger ----

const swaggerSpec: any = swaggerJsdoc({
  definition: {
    openapi: '3.0.0',
    info: {
      title: `Midnight ${ACTIVE_NETWORK.networkId.toUpperCase()} API`,
      version: '1.2.0',
      description: `REST API for the Midnight Network.

**This instance runs on the \`${ACTIVE_NETWORK.networkId}\` network.**

For other networks, use the corresponding API instance.

**Seeds:** Use the full 128-char hex seed (from mnemonic recovery) for 1AM/Lace wallet compatibility. 64-char seeds also work but produce different addresses.`,
    },
    servers: [
      { url: PUBLIC_API_URL, description: `Production (${ACTIVE_NETWORK.networkId})` },
      { url: 'http://localhost:3000', description: 'Local' },
    ],
    tags: [
      { name: 'Wallet', description: 'Create, query wallets, register Dust' },
      { name: 'Transfer', description: 'NIGHT token transfers' },
      { name: 'NFT', description: 'NFT deploy, mint and query' },
      { name: 'Watch', description: 'Persistent wallet monitoring — watched wallets stay synced and respond instantly' },
      { name: 'System', description: 'API health and version info' },
    ],
  },
  apis: [],
});

swaggerSpec.components = {
  schemas: {
    Error: { type: 'object', properties: { error: { type: 'string' } } },
  },
};

swaggerSpec.paths = {
  '/api/version': {
    get: {
      tags: ['System'], summary: 'Get version info for all components',
      description: 'Returns versions of API, Node.js, Compact compiler, zkir, compiled contract, Midnight Node, Proof Server and SDK packages.',
      responses: { 200: { description: 'Version info' } },
    },
  },
  '/api/wallet/create': {
    post: {
      tags: ['Wallet'], summary: 'Create new wallet',
      description: 'Generates a new seed and derives all addresses. Optionally adds it to the watch list.',
      requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: {
        addToWatchlist: { type: 'boolean', description: 'Automatically add to watch list (default: false)' },
        label: { type: 'string', description: 'Optional label for the watch list entry' },
      } } } } },
      responses: { 200: { description: 'Wallet created', content: { 'application/json': { schema: { type: 'object', properties: {
        seed: { type: 'string', description: 'Hex seed (SECRET!)' },
        mnemonic: { type: 'string', description: '24-word recovery phrase (SECRET!)' },
        coinPublicKey: { type: 'string' },
        shieldedAddress: { type: 'string' },
        unshieldedAddress: { type: 'string' },
        network: { type: 'string' },
        watching: { type: 'boolean', description: 'Whether the wallet was added to the watch list' },
      } } } } } },
    },
  },
  '/api/wallet/info': {
    post: {
      tags: ['Wallet'], summary: 'Wallet info from seed',
      description: 'Derives CoinPublicKey and addresses from a seed.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['seed'], properties: {
        seed: { type: 'string', description: 'Hex seed (64 or 128 hex chars). Use 128 chars (full BIP39 seed) for 1AM/Lace compatibility.' },
      } } } } },
      responses: { 200: { description: 'Wallet info' }, 400: { description: 'Error' } },
    },
  },
  '/api/wallet/recover': {
    post: {
      tags: ['Wallet'], summary: 'Recover wallet from mnemonic',
      description: 'Derives the seed and all addresses from a 24-word BIP39 mnemonic phrase.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['mnemonic'], properties: {
        mnemonic: { type: 'string', description: '24-word recovery phrase', example: 'hockey spring pottery noble guess purchase inform improve walnut expand drink body notable opinion dish abuse ketchup file win animal embody ethics donor march' },
      } } } } },
      responses: { 200: { description: 'Recovered wallet info' }, 400: { description: 'Invalid mnemonic' } },
    },
  },
  '/api/wallet/resolve-shielded': {
    post: {
      tags: ['Wallet'], summary: 'Extract CoinPublicKey from shielded address',
      description: 'Extracts the CoinPublicKey from a mn_shield-addr_... address (e.g. from Lace Wallet). The network is detected automatically from the address.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['shieldedAddress'], properties: {
        shieldedAddress: { type: 'string', example: 'mn_shield-addr_preprod1jl7d4f6t6jd23a5vlenrkaugextfvm2s5w4lq8r2j9uzt24ccgvd403ttr3gyle60ah4gfdj30u0rp4c8pnpxkzmnv9rngvyddl8u6gxnnzv7' },
      } } } } },
      responses: { 200: { description: 'CoinPublicKey + EncryptionPublicKey' }, 400: { description: 'Invalid address' } },
    },
  },
  '/api/wallet/balance/{address}': {
    get: {
      tags: ['Wallet'], summary: 'Balance by address (no seed required)',
      description: 'Queries the unshielded NIGHT balance. The network is detected from the address (mn_addr_preview1... / mn_addr_preprod1... / mn_addr1...).',
      parameters: [
        { in: 'path', name: 'address', required: true, schema: { type: 'string' }, example: 'mn_addr_preview1c0g6vynydk8p6clmd548lhgw6pchd0hsuzqdyvj5zrptguul22mspy9xw6' },
      ],
      responses: { 200: { description: 'Balance' }, 500: { description: 'Error' } },
    },
  },
  '/api/wallet/balance': {
    post: {
      tags: ['Wallet'], summary: 'Balance by seed or address (incl. Dust)',
      description: 'Returns NIGHT + Dust balance. Accepts a seed OR an unshielded/shielded address. If the address is in the watch list, the stored seed is used automatically (instant response). Otherwise a full sync is performed.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['seedOrAddress'], properties: {
        seedOrAddress: { type: 'string', description: 'Seed (hex) OR unshielded address (mn_addr_...) OR shielded address (mn_shield-addr_...)', example: 'mn_addr_preprod19ws5fl2egqqtwx085626pwkcyygwsg3v8axd6t3yvtrufye8fghsvh3lq6' },
      } } } } },
      responses: { 200: { description: 'Balance with Dust info' }, 500: { description: 'Error' } },
    },
  },
  '/api/wallet/utxos': {
    post: {
      tags: ['Wallet'], summary: 'Query UTXOs of a wallet',
      description: 'Returns all unshielded UTXOs. Accepts seed or address (if watched, uses stored seed).',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['seedOrAddress'], properties: {
        seedOrAddress: { type: 'string', description: 'Seed (hex) OR address (mn_addr_... / mn_shield-addr_...)', example: 'mn_addr_preprod19ws5fl2egqqtwx085626pwkcyygwsg3v8axd6t3yvtrufye8fghsvh3lq6' },
      } } } } },
      responses: {
        200: { description: 'UTXO list', content: { 'application/json': { schema: { type: 'object', properties: {
          address: { type: 'string' },
          network: { type: 'string' },
          totalNight: { type: 'number' },
          totalRaw: { type: 'string' },
          utxoCount: { type: 'integer' },
          utxos: { type: 'array', items: { type: 'object', properties: {
            index: { type: 'integer' },
            value: { type: 'string', description: 'Raw value' },
            night: { type: 'number', description: 'NIGHT amount' },
            tokenType: { type: 'string' },
            intentHash: { type: 'string', description: 'Hash of the creating transaction' },
            outputNo: { type: 'integer' },
            ctime: { type: 'integer', description: 'Creation timestamp' },
            registeredForDustGeneration: { type: 'boolean' },
          } } },
        } } } } },
        500: { description: 'Error' },
      },
    },
  },
  '/api/wallet/register-dust': {
    post: {
      tags: ['Wallet'], summary: 'Register NIGHT UTXOs for Dust',
      description: 'Registers NIGHT UTXOs for automatic DUST generation. Accepts seed or address.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['seedOrAddress'], properties: {
        seedOrAddress: { type: 'string', description: 'Seed (hex) OR address' },
      } } } } },
      responses: { 200: { description: 'Registration' }, 500: { description: 'Error' } },
    },
  },
  '/api/transfer/night': {
    post: {
      tags: ['Transfer'], summary: 'Transfer NIGHT tokens (multi-recipient)',
      description: 'Sends NIGHT from a wallet to one or more unshielded addresses in a single transaction. Amounts are in raw units (1 NIGHT = 1,000,000 raw). Optional separate Dust provider for fees.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['senderSeed', 'recipients'], properties: {
        senderSeed: { type: 'string', description: 'Seed of the sender' },
        recipients: {
          type: 'array',
          description: 'List of recipients with amounts (in raw units, 1 NIGHT = 1_000_000)',
          minItems: 1,
          items: {
            type: 'object',
            required: ['toAddress', 'amount'],
            properties: {
              toAddress: { type: 'string', description: 'Recipient mn_addr_...', example: 'mn_addr_preprod1fx3m83tputlrjrl7j94h4mxmxpevg0542d98w4ssq4canfqrvt7swmc7a9' },
              amount: { type: 'string', description: 'Amount in raw units (bigint as string)', example: '5000000' },
            },
          },
          example: [
            { toAddress: 'mn_addr_preprod1fx3m83tputlrjrl7j94h4mxmxpevg0542d98w4ssq4canfqrvt7swmc7a9', amount: '5000000' },
          ],
        },
        dustSeed: { type: 'string', description: 'Optional: seed of the Dust provider (pays fees)' },
      } } } } },
      responses: {
        200: { description: 'Transfer successful', content: { 'application/json': { schema: { type: 'object', properties: {
          txHash: { type: 'string' },
          recipients: { type: 'array', items: { type: 'object', properties: {
            toAddress: { type: 'string' },
            amount: { type: 'string', description: 'Raw amount sent' },
            amountNight: { type: 'number', description: 'Amount in NIGHT' },
          } } },
          totalRaw: { type: 'string' },
          totalNight: { type: 'number' },
          network: { type: 'string' },
        } } } } },
        400: { description: 'Invalid request' },
        500: { description: 'Error' },
      },
    },
  },
  '/api/wallet/transactions': {
    post: {
      tags: ['Wallet'], summary: 'Transaction history of a wallet',
      description: 'Returns all unshielded transactions. Accepts seed or address (if watched, uses stored seed).',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['seedOrAddress'], properties: {
        seedOrAddress: { type: 'string', description: 'Seed (hex) OR address', example: 'mn_addr_preprod19ws5fl2egqqtwx085626pwkcyygwsg3v8axd6t3yvtrufye8fghsvh3lq6' },
      } } } } },
      responses: {
        200: { description: 'Transaction list', content: { 'application/json': { schema: { type: 'object', properties: {
          address: { type: 'string' },
          network: { type: 'string' },
          transactionCount: { type: 'integer' },
          transactions: { type: 'array', items: { type: 'object', properties: {
            txHash: { type: 'string' },
            type: { type: 'string', enum: ['sent', 'received', 'self', 'unknown'], description: 'sent=outgoing, received=incoming, self=internal' },
            netAmount: { type: 'number', description: 'Net amount in NIGHT (positive=received, negative=sent)' },
            netFormatted: { type: 'string', example: '+5.000000 NIGHT' },
            blockHeight: { type: 'integer' },
            timestamp: { type: 'string' },
            inputs: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, night: { type: 'number' } } } },
            outputs: { type: 'array', items: { type: 'object', properties: { to: { type: 'string' }, night: { type: 'number' } } } },
          } } },
        } } } } },
        500: { description: 'Error' },
      },
    },
  },
  '/api/transaction/{txHash}': {
    get: {
      tags: ['Transfer'], summary: 'Look up a transaction',
      description: 'Shows the details of an unshielded transaction: inputs (FROM), outputs (TO), amounts and block info. The txHash can be obtained e.g. from the intentHash of UTXOs or as the return value of a transfer.',
      parameters: [
        { in: 'path', name: 'txHash', required: true, schema: { type: 'string' }, description: 'Transaction hash (hex)', example: '0adf6a6556b08088fb040d19869474f9cba2c5b232e5f943e36c4678ceaef9aa' },
      ],
      responses: {
        200: { description: 'Transaction details', content: { 'application/json': { schema: { type: 'object', properties: {
          txHash: { type: 'string' },
          blockHeight: { type: 'integer' },
          timestamp: { type: 'string' },
          inputs: { type: 'array', items: { type: 'object', properties: {
            from: { type: 'string', description: 'Sender mn_addr_...' },
            value: { type: 'string' },
            night: { type: 'number' },
            tokenType: { type: 'string' },
          } } },
          outputs: { type: 'array', items: { type: 'object', properties: {
            to: { type: 'string', description: 'Recipient mn_addr_...' },
            value: { type: 'string' },
            night: { type: 'number' },
            tokenType: { type: 'string' },
            outputIndex: { type: 'integer' },
          } } },
          contractActions: { type: 'array', items: { type: 'string' }, description: 'Contract addresses if a smart contract is involved' },
          network: { type: 'string' },
        } } } } },
        404: { description: 'Transaction not found' },
      },
    },
  },
  '/api/watch/add': {
    post: {
      tags: ['Watch'], summary: 'Add wallet/address to watch list',
      description: 'Two modes:\n\n**With address only (lightweight):** Polls balance every 30s via CLI. No seed required. Returns balance + UTXO count.\n\n**With seed (full):** Persistent WebSocket sync. Returns balance, UTXOs, dust, transactions instantly.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
        address: { type: 'string', description: 'Unshielded address (mn_addr_...) — lightweight mode, no seed needed', example: 'mn_addr_preview1c0g6vynydk8p6clmd548lhgw6pchd0hsuzqdyvj5zrptguul22mspy9xw6' },
        seed: { type: 'string', description: 'Wallet seed — full mode with WebSocket sync' },
        label: { type: 'string', description: 'Optional label', example: 'Treasury Wallet' },
      } } } } },
      responses: { 200: { description: 'Wallet/address added' }, 400: { description: 'Either address or seed is required' }, 500: { description: 'Error' } },
    },
  },
  '/api/watch/remove': {
    post: {
      tags: ['Watch'], summary: 'Remove wallet/address from watch list',
      description: 'Stops monitoring. Provide the same field (address or seed) used when adding.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
        address: { type: 'string' },
        seed: { type: 'string' },
      } } } } },
      responses: { 200: { description: 'Removed' }, 404: { description: 'Not found in watch list' } },
    },
  },
  '/api/watch/list': {
    get: {
      tags: ['Watch'], summary: 'List all watched wallets and addresses',
      description: 'Returns all watched items with current balances and sync status.',
      responses: { 200: { description: 'Watched list' } },
    },
  },
  '/api/jobs/{id}': {
    get: {
      tags: ['NFT'], summary: 'Progress of a mint / create-collection call',
      description: 'Every POST /api/nft/mint and /api/nft/create-collection is a job (id in the X-Job-Id response header, or chosen by the caller via body.jobId, 8-64 chars [A-Za-z0-9_-]). With body.async=true (or ?async=1) the POST answers 202 {jobId,statusUrl} at once and the result appears here. state: running|done|failed; step: queued, preparing, deploying, proving, balancing, submitting, confirming, done, failed. Jobs are kept in memory for 2 h after they finish.',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      responses: { 200: { description: 'Job status' }, 404: { description: 'Unknown job' } },
    },
  },
  '/api/status': {
    get: {
      tags: ['Health'], summary: 'Service status for status displays',
      description: 'Proof server reachability/latency/version, wallet sync summary, running jobs and recent mint durations. status = ok | degraded | starting (wallets still loading after a restart).',
      responses: { 200: { description: 'Status' } },
    },
  },
  '/api/nft/create-collection': {
    post: {
      tags: ['NFT'], summary: 'Create new NFT collection',
      description: 'Deploys a new NFT contract. If no seed is provided, a new wallet is generated. Returns the ownerSeed — **keep this safe**, it is required for minting!',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['collection', 'symbol'], properties: {
        seed: { type: 'string', description: 'Optional: seed of the deployer. If empty, a new wallet is generated.' },
        collection: { type: 'string', description: 'Collection name (max 64 chars)', example: 'NMKRMidnightNFT' },
        symbol: { type: 'string', description: 'Collection symbol (max 32 chars)', example: 'NMKR' },
        dustSeed: { type: 'string', description: 'Optional: separate seed that pays DUST fees' },
        transferable: { type: 'boolean', default: true, description: 'true (default) = standard NFT (owners can transfer/approve). false = soulbound (only mint and burn).' },
        image: { type: 'string', description: 'Optional collection-level image URI (max 128 chars), e.g. ipfs://...' },
        mediaType: { type: 'string', description: 'Optional MIME type (max 64 chars), e.g. image/png' },
      } } } } },
      responses: {
        200: { description: 'Collection created', content: { 'application/json': { schema: { type: 'object', properties: {
          contractAddress: { type: 'string', description: 'Address of the NFT contract' },
          ownerSeed: { type: 'string', description: 'Seed of the owner — keep SECRET! Required for minting.' },
          ownerCoinPublicKey: { type: 'string' },
          unshieldedAddress: { type: 'string', description: 'Send NIGHT here for fees' },
          collection: { type: 'string' },
          symbol: { type: 'string' },
          transferable: { type: 'boolean' },
          image: { type: 'string' },
          mediaType: { type: 'string' },
          network: { type: 'string' },
        } } } } },
        400: { description: 'Validation error (e.g. field too long)' },
        500: { description: 'Error' },
      },
    },
  },
  '/api/nft/mint': {
    post: {
      tags: ['NFT'], summary: 'Mint NFT in existing collection',
      description: 'Mints a new NFT in an existing collection. Requires the ownerSeed (from create-collection). If contractAddress is missing, a new collection is created automatically and ownerSeed + contractAddress are returned for further mints.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['ownerSeed', 'uri', 'name'], properties: {
        ownerSeed: { type: 'string', description: 'Seed of the collection owner (from create-collection)' },
        contractAddress: { type: 'string', description: 'Contract address of the collection. If empty, a new collection is created.' },
        uri: { type: 'string', description: 'Metadata URI (max 128 chars)', example: 'ipfs://example/token-1.json' },
        name: { type: 'string', description: 'NFT name (required, max 64 chars)', example: 'My First NFT' },
        image: { type: 'string', description: 'Optional per-token image URI (max 128 chars). For native mints: ipfs://<hash>', example: 'ipfs://example/image.png' },
        mediaType: { type: 'string', description: 'Optional MIME type (max 64 chars)', example: 'image/png' },
        native: { type: 'boolean', default: false, description: 'true = MTS-format mint: mints a real NATIVE shielded token per NFT with on-chain metadata, rendered by 1AM-style wallets. Deploys its own collection and sends the token to toShieldedAddress. `uri` not needed; requires `toShieldedAddress`.' },
        description: { type: 'string', description: 'Only for native mints: on-chain description (max ~200 chars)' },
        toCoinPublicKey: { type: 'string', description: 'Optional: recipient CoinPublicKey (hex)' },
        toShieldedAddress: { type: 'string', description: 'Optional: shielded address (mn_shield-addr_...) — resolved automatically' },
        collection: { type: 'string', description: 'Only for new collection: name (max 64 chars)', example: 'MidnightNFT' },
        symbol: { type: 'string', description: 'Only for new collection: symbol (max 32 chars)', example: 'MNFT' },
        transferable: { type: 'boolean', default: true, description: 'Only for new collection: true (default) = standard NFT, false = soulbound' },
        collectionImage: { type: 'string', description: 'Only for new collection: collection-level image URI (max 128 chars)' },
        collectionMediaType: { type: 'string', description: 'Only for new collection: MIME type (max 64 chars)' },
        dustSeed: { type: 'string', description: 'Optional: separate seed that pays DUST fees' },
      } } } } },
      responses: {
        200: { description: 'NFT minted', content: { 'application/json': { schema: { type: 'object', properties: {
          contractAddress: { type: 'string' },
          tokenId: { type: 'string' },
          owner: { type: 'string' },
          uri: { type: 'string' },
          name: { type: 'string' },
          image: { type: 'string' },
          mediaType: { type: 'string' },
          collection: { type: 'string', description: 'Only present when newCollection=true' },
          symbol: { type: 'string', description: 'Only present when newCollection=true' },
          transferable: { type: 'boolean', description: 'Only present when newCollection=true' },
          collectionImage: { type: 'string', description: 'Only present when newCollection=true' },
          collectionMediaType: { type: 'string', description: 'Only present when newCollection=true' },
          ownerSeed: { type: 'string', description: 'Only present when newCollection=true — needed for further mints' },
          ownerCoinPublicKey: { type: 'string', description: 'Only present when newCollection=true' },
          network: { type: 'string' },
          newCollection: { type: 'boolean', description: 'true if a new collection was created' },
        } } } } },
        400: { description: 'Missing required fields or validation error' },
        500: { description: 'Error' },
      },
    },
  },
  '/api/nft/build-unsealed-mint': {
    post: {
      tags: ['NFT'], summary: 'Build an unsealed (un-balanced) mint transaction',
      description: 'Builds and proves a mint transaction signed by the contract owner but NOT balanced. The dApp-connector wallet completes the tx via balanceUnsealedTransaction() + submitTransaction(). Use case: atomic "user pays NIGHT + server mints NFT" flow — pass optional nightRecipients to append NIGHT outputs to the same intent.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['ownerSeed', 'contractAddress', 'name', 'uri'], properties: {
        ownerSeed: { type: 'string', description: 'Seed of the collection owner' },
        contractAddress: { type: 'string', description: 'Contract address of the collection' },
        name: { type: 'string', description: 'NFT name (max 64 chars)', example: 'My NFT' },
        uri: { type: 'string', description: 'Metadata URI (max 128 chars)', example: 'ipfs://example/token.json' },
        image: { type: 'string', description: 'Optional per-token image URI (max 128 chars)' },
        mediaType: { type: 'string', description: 'Optional MIME type (max 64 chars)', example: 'image/png' },
        toCoinPublicKey: { type: 'string', description: 'Recipient CoinPublicKey (hex). Either this or toShieldedAddress is required.' },
        toShieldedAddress: { type: 'string', description: 'Recipient shielded address (mn_shield-addr_...). Either this or toCoinPublicKey is required.' },
        nightRecipients: {
          type: 'array',
          description: 'Optional NIGHT outputs added to the same atomic tx — the wallet provides matching inputs via balanceUnsealedTransaction.',
          items: { type: 'object', required: ['address', 'amountRaw'], properties: {
            address:   { type: 'string', description: 'Bech32m unshielded address (mn_addr_...)' },
            amountRaw: { type: 'string', description: 'Amount in atomic NIGHT units (1 NIGHT = 1_000_000), as a BigInt-safe string' },
          } },
        },
      } } } } },
      responses: {
        200: { description: 'Built unsealed transaction', content: { 'application/json': { schema: { type: 'object', properties: {
          contractAddress: { type: 'string' },
          unsealedTxHex:   { type: 'string', description: 'Hex of the proven, owner-signed, un-balanced tx — pass into wallet.balanceUnsealedTransaction()' },
          bytes:           { type: 'integer', description: 'Length in bytes of the serialized tx' },
          tokenId:         { type: 'string', description: 'Token id the recipient will get on submit' },
          mintTo:          { type: 'string', description: 'Hex CoinPublicKey of the recipient' },
        } } } } },
        400: { description: 'Missing required fields or validation error' },
        500: { description: 'Error (e.g. wallet restore failed, proof-server unreachable)' },
      },
    },
  },
  '/api/nft/transfer': {
    post: {
      tags: ['NFT'], summary: 'Transfer an NFT to another address',
      description: 'Transfers an NFT. The caller (ownerSeed) must be one of: current owner, single-token approved spender (via /api/nft/approve), or operator (via /api/nft/approve-for-all). Fails for soulbound collections.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['ownerSeed', 'contractAddress', 'tokenId'], properties: {
        ownerSeed: { type: 'string', description: 'Seed of the caller (owner, approved spender, or operator)' },
        contractAddress: { type: 'string', description: 'Contract address of the NFT collection' },
        tokenId: { type: 'string', description: 'Token ID to transfer (e.g. "0", "1")', example: '0' },
        toCoinPublicKey: { type: 'string', description: 'Recipient CoinPublicKey (hex)' },
        toShieldedAddress: { type: 'string', description: 'Recipient shielded address (mn_shield-addr_...) — resolved automatically' },
        dustSeed: { type: 'string', description: 'Optional: separate seed that pays DUST fees' },
      } } } } },
      responses: {
        200: { description: 'NFT transferred', content: { 'application/json': { schema: { type: 'object', properties: {
          contractAddress: { type: 'string' },
          tokenId: { type: 'string' },
          from: { type: 'string', description: 'CoinPublicKey of caller' },
          to: { type: 'string', description: 'CoinPublicKey of new owner' },
          network: { type: 'string' },
        } } } } },
        500: { description: 'Error' },
      },
    },
  },
  '/api/nft/approve': {
    post: {
      tags: ['NFT'], summary: 'Approve a single spender for ONE token',
      description: 'Authorizes another address to transfer this specific token. The current owner can revoke or change the approval at any time. The approval is automatically cleared after a successful transfer. Fails on soulbound collections.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['ownerSeed', 'contractAddress', 'tokenId'], properties: {
        ownerSeed: { type: 'string', description: 'Seed of the current NFT owner' },
        contractAddress: { type: 'string' },
        tokenId: { type: 'string', example: '0' },
        toCoinPublicKey: { type: 'string', description: 'Approved spender (hex CoinPublicKey)' },
        toShieldedAddress: { type: 'string', description: 'Approved spender shielded address — resolved automatically' },
        dustSeed: { type: 'string', description: 'Optional: separate seed that pays DUST fees' },
      } } } } },
      responses: {
        200: { description: 'Approval set' },
        500: { description: 'Error' },
      },
    },
  },
  '/api/nft/approve-for-all': {
    post: {
      tags: ['NFT'], summary: 'Approve / revoke an operator for ALL tokens',
      description: 'Allows an operator to transfer ANY token in this collection that the caller currently owns or will own in the future. Pass approved=false to revoke. Common pattern for marketplace integrations. Fails on soulbound collections.',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['ownerSeed', 'contractAddress', 'approved'], properties: {
        ownerSeed: { type: 'string', description: 'Seed of the wallet granting/revoking the approval' },
        contractAddress: { type: 'string' },
        operatorCoinPublicKey: { type: 'string', description: 'Operator CoinPublicKey (hex)' },
        operatorShieldedAddress: { type: 'string', description: 'Operator shielded address — resolved automatically' },
        approved: { type: 'boolean', description: 'true to grant, false to revoke', example: true },
        dustSeed: { type: 'string', description: 'Optional: separate seed that pays DUST fees' },
      } } } } },
      responses: {
        200: { description: 'Operator approval updated' },
        500: { description: 'Error' },
      },
    },
  },
  '/api/nft/burn': {
    post: {
      tags: ['NFT'], summary: 'Burn (destroy) an NFT',
      description: 'Permanently destroys a token. Only the current owner may call this. Works on both standard and soulbound collections (so users can dispose of unwanted tokens).',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['ownerSeed', 'contractAddress', 'tokenId'], properties: {
        ownerSeed: { type: 'string', description: 'Seed of the current NFT owner' },
        contractAddress: { type: 'string' },
        tokenId: { type: 'string', example: '0' },
        dustSeed: { type: 'string', description: 'Optional: separate seed that pays DUST fees' },
      } } } } },
      responses: {
        200: { description: 'NFT burned' },
        500: { description: 'Error' },
      },
    },
  },
  '/api/nft/query/{contractAddress}': {
    get: {
      tags: ['NFT'], summary: 'Query NFT contract state',
      description: 'Reads collection info and all tokens with owner and URI.',
      parameters: [
        { in: 'path', name: 'contractAddress', required: true, schema: { type: 'string' }, example: '5d7824b0a708cc12669896513a18841fc2407e0314f125568e16931b8252797d' },
      ],
      responses: { 200: { description: 'Contract state' }, 404: { description: 'Not found' } },
    },
  },
};

// Swagger "Try it out" must call the server the page was opened on (midnight-api2…,
// a failover host, localhost), not a fixed URL: the first server entry is built from
// the request's host; the configured public URL follows as an alternative.
function swaggerSpecFor(req: express.Request) {
  const host = req.get('host') || '';
  const proto = req.protocol === 'http' ? 'http' : 'https';
  const servers: any[] = [];
  if (/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) servers.push({ url: `${proto}://${host}`, description: `This server (${ACTIVE_NETWORK.networkId})` });
  if (!servers.some((x) => x.url === PUBLIC_API_URL)) servers.push({ url: PUBLIC_API_URL, description: `Production (${ACTIVE_NETWORK.networkId})` });
  return { ...swaggerSpec, servers };
}
app.use('/api-docs', (req: any, _res: express.Response, next: express.NextFunction) => { req.swaggerDoc = swaggerSpecFor(req); next(); },
  swaggerUi.serveFiles(undefined, {}), swaggerUi.setup(undefined, {
    customCss: '.swagger-ui .topbar { display: none }',
    customSiteTitle: 'Midnight API',
  }));
app.get('/api-docs.json', (req, res) => res.json(swaggerSpecFor(req)));

// ---- Routes ----

app.post('/api/wallet/create', async (req, res) => {
  try {
    const wallet = await createNewWallet();
    const addToWatchlist = req.body?.addToWatchlist === true;
    if (addToWatchlist) {
      const label = req.body?.label || undefined;
      await walletManager.add(wallet.seed, label);
    }
    res.json({ ...wallet, watching: addToWatchlist });
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/wallet/info', (req, res) => {
  try {
    const { seed } = req.body;
    if (!seed) return res.status(400).json({ error: 'seed is required' });
    res.json(getWalletInfo(seed));
  } catch (err: any) { sendError(res, err, 400); }
});

app.post('/api/wallet/recover', (req, res) => {
  try {
    const { mnemonic } = req.body;
    if (!mnemonic) return res.status(400).json({ error: 'mnemonic is required' });
    res.json(recoverFromMnemonic(mnemonic));
  } catch (err: any) { sendError(res, err, 400); }
});

app.post('/api/wallet/resolve-shielded', (req, res) => {
  try {
    const { shieldedAddress } = req.body;
    if (!shieldedAddress) return res.status(400).json({ error: 'shieldedAddress is required' });
    res.json(resolveShieldedAddress(shieldedAddress));
  } catch (err: any) { sendError(res, err, 400); }
});

app.get('/api/wallet/balance/:address', async (req, res) => {
  try {
    res.json(await getBalanceByAddress(req.params.address));
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/wallet/balance', async (req, res) => {
  try {
    const seedOrAddress = req.body.seedOrAddress || req.body.seed;
    if (!seedOrAddress) return res.status(400).json({ error: 'seedOrAddress is required' });

    // If watched: instant response from live state (same format as watch/list entries)
    const watchStatus = walletManager.getStatus(seedOrAddress);
    if (watchStatus) return res.json(watchStatus);

    // Not watched: full sync required (slow)
    res.json(await getBalanceBySeed(seedOrAddress));
  } catch (err: any) { sendError(res, err, 500); }
});

// Bootstrap a facade-restorable DUST cache via a robust, strict-order replay
// (bypasses the facade's fragile cold-sync that breaks on large ledgers like
// preprod). LONG-RUNNING (minutes) — streams the whole dust ledger once and
// writes wallet-state-cache-<net>/<seed16>.json. Afterwards a normal wallet
// context restore()s the dust instead of cold-syncing. Seed required.
app.post('/api/wallet/bootstrap-dust', async (req, res) => {
  try {
    const seed = req.body?.seed;
    const seedErr = validateSeed(seed, 'seed');
    if (seedErr) return res.status(400).json({ error: seedErr });
    res.status(410).json(LEDGER8_TOOL_GONE);
  } catch (err: any) { sendError(res, err, 500); }
});

// Same robust bootstrap for the SHIELDED (zswap) sub-wallet. LONG-RUNNING.
// Needed for a full mint on large ledgers (preprod) where the facade's zswap
// cold-sync also does not scale. Writes the shielded field of the cache file.
app.post('/api/wallet/bootstrap-shielded', async (req, res) => {
  try {
    const seed = req.body?.seed;
    const seedErr = validateSeed(seed, 'seed');
    if (seedErr) return res.status(400).json({ error: seedErr });
    res.status(410).json(LEDGER8_TOOL_GONE);
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/wallet/utxos', async (req, res) => {
  try {
    const seedOrAddress = req.body.seedOrAddress || req.body.seed;
    if (!seedOrAddress) return res.status(400).json({ error: 'seedOrAddress is required' });
    res.json(await getUtxos(seedOrAddress));
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/wallet/register-dust', async (req, res) => {
  try {
    const seedOrAddress = req.body.seedOrAddress || req.body.seed;
    if (!seedOrAddress) return res.status(400).json({ error: 'seedOrAddress is required' });
    res.json(await registerDust(seedOrAddress));
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/transfer/night', async (req, res) => {
  try {
    const { senderSeed, recipients, dustSeed } = req.body;
    if (!senderSeed) return res.status(400).json({ error: 'senderSeed is required' });
    if (!Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ error: 'recipients must be a non-empty array of { toAddress, amount }' });
    }
    for (const r of recipients) {
      if (!r.toAddress || r.amount === undefined || r.amount === null) {
        return res.status(400).json({ error: 'each recipient requires toAddress and amount' });
      }
    }
    res.json(await transferNight({ senderSeed, recipients, dustSeed }));
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/wallet/transactions', async (req, res) => {
  try {
    const seedOrAddress = req.body.seedOrAddress || req.body.seed;
    if (!seedOrAddress) return res.status(400).json({ error: 'seedOrAddress is required' });
    res.json(await getTransactionHistory(seedOrAddress));
  } catch (err: any) { sendError(res, err, 500); }
});

app.get('/api/address/:address/transactions', async (req, res) => {
  try {
    res.json(await getAddressTransactions(req.params.address));
  } catch (err: any) { sendError(res, err, 500); }
});

app.get('/api/transaction/:txHash', async (req, res) => {
  try {
    res.json(await getTransaction(req.params.txHash));
  } catch (err: any) {
    if (err.message === 'Transaction not found') return res.status(404).json({ error: 'Transaction not found' });
    sendError(res, err, 500);
  }
});

function validateSeed(seed: string, fieldName = 'seed'): string | null {
  if (!seed) return `${fieldName} is required`;
  if (!/^[0-9a-fA-F]+$/.test(seed)) return `${fieldName} must be a hex string`;
  if (seed.length < 64) return `${fieldName} is too short (${seed.length} hex chars, minimum 64)`;
  if (seed.length > 128) return `${fieldName} is too long (${seed.length} hex chars, maximum 128)`;
  return null;
}


// ---- Progress tracking (see jobs.ts) ---------------------------------------
// Wraps a write handler. Every call becomes a job; GET /api/jobs/<id> shows its step.
//  - body.jobId (optional, 8-64 [A-Za-z0-9_-]): caller-chosen id, so a UI can poll
//    while another component waits for the normal synchronous response.
//  - body.async === true or ?async=1: answer 202 { jobId, statusUrl } immediately;
//    the result is then in GET /api/jobs/<id>.
// Without either, the call behaves exactly as before (plus an X-Job-Id header).
function tracked(type: string, core: (req: express.Request, res: any) => Promise<any>) {
  return async (req: express.Request, res: express.Response) => {
    const wantAsync = req.body?.async === true || req.query.async === '1' || req.query.async === 'true';
    const reqId = req.body?.jobId;
    const existing = typeof reqId === 'string' ? getJob(reqId) : undefined;
    if (existing && existing.state === 'running') {
      if (wantAsync) return res.status(202).json({ jobId: existing.id, statusUrl: `/api/jobs/${existing.id}`, state: existing.state });
      res.setHeader('X-Job-Id', existing.id);
      return core(req, res);   // the dedupe in the handler joins the running call
    }
    const job = createJob(type, reqId);
    if ('error' in job) return res.status(400).json({ error: job.error });
    const outcome = new Promise<{ status: number; body: any }>((resolve) => {
      const cap: any = {
        code: 200,
        status(c: number) { this.code = c; return this; },
        json(b: any) { resolve({ status: this.code, body: b }); return this; },
        setHeader() { return this; },
      };
      runInJob(job, () => core(req, cap)).catch((err) => resolve({ status: 500, body: { error: err?.message ?? String(err) } }));
    }).then((r) => { finishJob(job, r.status, r.body); return r; });
    if (wantAsync) {
      outcome.catch(() => {});
      return res.status(202).json({ jobId: job.id, statusUrl: `/api/jobs/${job.id}`, state: job.state });
    }
    res.setHeader('X-Job-Id', job.id);
    const r = await outcome;
    res.status(r.status).json(r.body);
  };
}

app.get('/api/jobs/:id', (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'unknown job (jobs are kept 2 h after they finish, in memory of this server only)' });
  res.json(jobView(job));
});

// Overall health for a status display. Never contains keys or URLs.
app.get('/api/status', async (_req, res) => {
  const t0 = Date.now();
  let proofServer: any;
  try {
    const r = await fetch(`${ACTIVE_NETWORK.proofServer}/health`, { signal: AbortSignal.timeout(5000) });
    proofServer = { ok: r.ok, latencyMs: Date.now() - t0 };
    try {
      const v = await fetch(`${ACTIVE_NETWORK.proofServer}/version`, { signal: AbortSignal.timeout(3000) });
      if (v.ok) proofServer.version = (await v.text()).trim().slice(0, 32);
    } catch {}
  } catch (e: any) {
    proofServer = { ok: false, latencyMs: Date.now() - t0, error: String(e?.name === 'TimeoutError' ? 'timeout' : e?.message || e).slice(0, 120) };
  }
  let wallets: any;
  try {
    const list = walletManager.list();
    const active = list.filter((w: any) => w.status === 'active');
    const notSynced = active.filter((w: any) => (w.syncProgress?.percent ?? 0) < 100);   // percent, not the SDK's isSynced flag (lags after a restore)
    wallets = {
      loading: walletManager.initializing,   // true while the saved wallets are still being loaded after a start
      total: list.length, active: active.length, synced: active.length - notSynced.length,
      minSyncPercent: active.length ? Math.min(...active.map((w: any) => w.syncProgress?.percent ?? 0)) : null,
      notSynced: notSynced.map((w: any) => ({ label: w.label, percent: w.syncProgress?.percent ?? 0 })),
    };
  } catch (e: any) { wallets = { error: String(e?.message || e).slice(0, 120) }; }
  const ok = proofServer.ok && !wallets.error && wallets.synced === wallets.active;
  res.json({
    status: wallets.loading ? 'starting' : ok ? 'ok' : 'degraded',
    network: ACTIVE_NETWORK.networkId,
    time: new Date().toISOString(),
    uptimeSec: Math.round(process.uptime()),
    proofServer,
    wallets,
    jobs: jobStats(),
  });
});

const COLLECTION_DONE_FILE = path.resolve(process.cwd(), `collections-done.${ACTIVE_NETWORK.networkId}.json`);
const COLLECTION_DEDUPE_MS = 30 * 60_000;
const collectionDedupe = new Map<string, Promise<any>>();
app.post('/api/nft/create-collection', tracked('create-collection', async (req, res: any) => {
  try {
    const { seed, collection, symbol, transferable, image, mediaType, dustSeed } = req.body;
    const seedErr = validateSeed(seed, 'seed');
    if (seedErr) return res.status(400).json({ error: seedErr });
    if (dustSeed) { const dErr = validateSeed(dustSeed, 'dustSeed'); if (dErr) return res.status(400).json({ error: dErr }); }
    if (!collection || !symbol) return res.status(400).json({ error: 'collection and symbol are required' });
    // Deploys an MTS collection contract (native-token NFTs rendered by 1AM-style wallets).
    // Returns contractAddress + ownerSeed for subsequent /api/nft/mint calls.
    // Idempotency: a caller that retries (timeout, parallel resend) must not deploy
    // a second collection. Identical requests (same owner seed + name + symbol +
    // image) join the deploy in flight; within 30 min after a successful deploy
    // they get the same result back (deduplicated: true) instead of a new contract.
    const key = createHash('sha256').update(JSON.stringify([seed, collection, symbol, image || null])).digest('hex');
    let done: any = {};
    try { done = JSON.parse(fs.readFileSync(COLLECTION_DONE_FILE, 'utf-8')); } catch {}
    const prevDone = done[key];
    if (prevDone && Date.now() - Date.parse(prevDone.at) < COLLECTION_DEDUPE_MS) {
      console.log(`[CollectionDedupe] ${collection}: already deployed at ${prevDone.at} -> returning ${prevDone.result?.contractAddress}`);
      return res.json({ ...prevDone.result, ownerSeed: seed, deduplicated: true });
    }
    const prev = collectionDedupe.get(key);
    if (prev) {
      console.log(`[CollectionDedupe] identical create-collection (${collection}) -> joining previous call`);
      return res.json({ ...(await prev), deduplicated: true });
    }
    const promise = deployMtsCollection({ seed, collection, symbol, dustSeed });
    collectionDedupe.set(key, promise);
    promise.finally(() => collectionDedupe.delete(key)).catch(() => {});
    const result = await promise;
    try {
      done = {};
      try { done = JSON.parse(fs.readFileSync(COLLECTION_DONE_FILE, 'utf-8')); } catch {}
      for (const k of Object.keys(done)) if (Date.now() - Date.parse(done[k].at) > COLLECTION_DEDUPE_MS) delete done[k];
      const { ownerSeed: _omit, ...stored } = result;   // never persist seeds
      done[key] = { at: new Date().toISOString(), result: stored };
      fs.writeFileSync(COLLECTION_DONE_FILE, JSON.stringify(done, null, 1));
    } catch {}
    res.json(result);
  } catch (err: any) {
    const status = err.message?.includes('exceeds maximum length') ? 400 : 500;
    sendError(res, err, status);
  }
}));

const MINT_DONE_FILE = path.resolve(process.cwd(), `mints-done.${ACTIVE_NETWORK.networkId}.json`);
const mintDedupe = new Map<string, { promise: Promise<any>; at: number }>();
app.post('/api/nft/mint', tracked('mint', async (req, res: any) => {
  try {
    const {
      ownerSeed, contractAddress, name, image, mediaType,
      toShieldedAddress, collection, symbol, description, dustSeed,
    } = req.body;
    const seedErr = validateSeed(ownerSeed, 'ownerSeed');
    if (seedErr) return res.status(400).json({ error: seedErr });
    if (dustSeed) { const dErr = validateSeed(dustSeed, 'dustSeed'); if (dErr) return res.status(400).json({ error: dErr }); }
    if (!name) return res.status(400).json({ error: 'name is required' });

    // Mints a native shielded token per NFT with on-chain metadata (name/symbol/
    // description/image), rendered by 1AM-style wallets. Without contractAddress a new
    // collection is deployed (returns contractAddress + ownerSeed); with it, the NFT is
    // minted into that existing collection. Recipient = toShieldedAddress (a
    // mn_shield-addr_...; its encryption key is needed). No recipient => mint to owner.
    // Idempotency: a caller that times out and resends the SAME mint must not
    // mint a second token. Identical requests join the call in flight, or get
    // its result if it succeeded within the last 30 minutes.
    // One NFT = collection + name + metadata uri (+ image).
    const key = createHash('sha256').update(JSON.stringify([contractAddress || `new:${collection || ''}`,
      name, req.body.uri || null, image || null])).digest('hex');
    // Mints already submitted (survives restarts): refuse to mint them again.
    try {
      const done = JSON.parse(fs.readFileSync(MINT_DONE_FILE, 'utf-8'));
      if (done[key]) {
        console.log(`[MintDedupe] ${name}: already submitted at ${done[key].at} -> refusing duplicate`);
        return res.status(409).json({ error: `This exact mint was already submitted (${done[key].at}); not minting a duplicate.`, alreadyMinted: true, ...done[key] });
      }
    } catch {}
    const prev = mintDedupe.get(key);
    if (prev && Date.now() - prev.at < 30 * 60_000) {
      console.log(`[MintDedupe] identical mint request (${name}) -> joining previous call`);
      return res.json(await prev.promise);
    }
    const promise = deployAndMintMts({
      seed: ownerSeed, dustSeed,
      collection, name, symbol, description, image, mediaType,
      toShieldedAddress,
      contractAddress,  // if given -> mint into this existing collection
    });
    mintDedupe.set(key, { promise, at: Date.now() });
    promise.catch(() => mintDedupe.delete(key));   // a failed mint may be retried
    for (const [k, v] of mintDedupe) if (Date.now() - v.at > 30 * 60_000) mintDedupe.delete(k);
    const result = await promise;
    try {
      let done: any = {};
      try { done = JSON.parse(fs.readFileSync(MINT_DONE_FILE, 'utf-8')); } catch {}
      done[key] = { at: new Date().toISOString(), txHash: result?.txHash, tokenId: result?.tokenId, contractAddress: result?.contractAddress, name };
      fs.writeFileSync(MINT_DONE_FILE, JSON.stringify(done, null, 1));
    } catch {}
    res.json(result);
  } catch (err: any) {
    const status = err.message?.includes('exceeds maximum length') || err.message?.includes('required') ? 400 : 500;
    sendError(res, err, status);
  }
}));

// Build an UNSEALED mint tx — proven + signed by owner, NOT balanced.
// Use case: dApp passes the hex to a wallet's balanceUnsealedTransaction()
// so the user's wallet adds inputs/dust/signatures, producing an atomic tx.
app.post('/api/nft/build-unsealed-mint', async (req, res) => {
  try {
    const { ownerSeed, contractAddress, name, uri, image, mediaType,
            toCoinPublicKey, toShieldedAddress, nightRecipients,
            nightAsSeparateIntent } = req.body ?? {};
    const seedErr = validateSeed(ownerSeed, 'ownerSeed');
    if (seedErr) return res.status(400).json({ error: seedErr });
    if (!contractAddress) return res.status(400).json({ error: 'contractAddress is required' });
    if (!name || !uri) return res.status(400).json({ error: 'name and uri are required' });
    if (!toCoinPublicKey && !toShieldedAddress) {
      return res.status(400).json({ error: 'toCoinPublicKey or toShieldedAddress required' });
    }
    if (nightRecipients && !Array.isArray(nightRecipients)) {
      return res.status(400).json({ error: 'nightRecipients must be an array' });
    }
    res.json(await buildUnsealedMintTx({
      ownerSeed, contractAddress, name, uri, image, mediaType,
      toCoinPublicKey, toShieldedAddress, nightRecipients,
      nightAsSeparateIntent: Boolean(nightAsSeparateIntent),
    }));
  } catch (err: any) {
    console.error('[POST /api/nft/build-unsealed-mint] failed', {
      contractAddress: req.body?.contractAddress,
      name: req.body?.name,
      toShieldedAddress: req.body?.toShieldedAddress?.slice?.(0, 35) + '…',
      message: err.message,
      stack: err.stack,
    });
    res.status(500).json({
      error: err.message,
      stack: err.stack?.split('\n').slice(0, 30),
    });
  }
});

// Build a pure NIGHT-transfer transaction (no mint, no contract call).
// Server constructs the Intent with the transfer outputs only — buyer's
// wallet must add inputs + dust + signatures via balanceUnsealedTransaction
// and then submit. Experiment: see if 1AM signs an intent that does not
// have an associated contract call.
app.post('/api/transfer/build-unsealed-night', async (req, res) => {
  try {
    const { recipients } = req.body ?? {};
    if (!Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ error: 'recipients must be a non-empty array' });
    }
    for (const [i, r] of recipients.entries()) {
      if (!r?.address || !r?.amountRaw) {
        return res.status(400).json({ error: `recipients[${i}] requires address and amountRaw` });
      }
    }
    res.json(await buildUnsealedNightTransfer({ recipients }));
  } catch (err: any) {
    console.error('[POST /api/transfer/build-unsealed-night] failed', {
      recipients: req.body?.recipients?.length,
      message: err.message,
      stack: err.stack,
    });
    res.status(500).json({
      error: err.message,
      stack: err.stack?.split('\n').slice(0, 30),
    });
  }
});

app.post('/api/nft/mint-batch', async (req, res) => {
  try {
    const { ownerSeed, contractAddress, items, dustSeed } = req.body;
    const seedErr = validateSeed(ownerSeed, 'ownerSeed');
    if (seedErr) return res.status(400).json({ error: seedErr });
    if (dustSeed) { const dErr = validateSeed(dustSeed, 'dustSeed'); if (dErr) return res.status(400).json({ error: dErr }); }
    if (!contractAddress) return res.status(400).json({ error: 'contractAddress is required' });
    if (!Array.isArray(items) || items.length === 0)
      return res.status(400).json({ error: 'items must be a non-empty array' });
    if (items.length > 50)
      return res.status(400).json({ error: 'items max 50 per batch (proof generation queue)' });
    res.json(await mintBatchNft({ ownerSeed, contractAddress, items, dustSeed }));
  } catch (err: any) {
    const status = err.message?.includes('exceeds maximum length') || err.message?.includes('required') ? 400 : 500;
    sendError(res, err, status);
  }
});

app.post('/api/nft/approve', async (req, res) => {
  try {
    const { ownerSeed, contractAddress, tokenId, toCoinPublicKey, toShieldedAddress, dustSeed } = req.body;
    if (!ownerSeed || !contractAddress || tokenId === undefined) return res.status(400).json({ error: 'ownerSeed, contractAddress and tokenId are required' });
    if (!toCoinPublicKey && !toShieldedAddress) return res.status(400).json({ error: 'Either toCoinPublicKey or toShieldedAddress is required' });
    res.json(await approveNft({ ownerSeed, contractAddress, tokenId: String(tokenId), toCoinPublicKey, toShieldedAddress, dustSeed }));
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/nft/approve-for-all', async (req, res) => {
  try {
    const { ownerSeed, contractAddress, operatorCoinPublicKey, operatorShieldedAddress, approved, dustSeed } = req.body;
    if (!ownerSeed || !contractAddress || approved === undefined) return res.status(400).json({ error: 'ownerSeed, contractAddress and approved are required' });
    if (!operatorCoinPublicKey && !operatorShieldedAddress) return res.status(400).json({ error: 'Either operatorCoinPublicKey or operatorShieldedAddress is required' });
    res.json(await setApprovalForAllNft({ ownerSeed, contractAddress, operatorCoinPublicKey, operatorShieldedAddress, approved: Boolean(approved), dustSeed }));
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/nft/burn', async (req, res) => {
  try {
    const { ownerSeed, contractAddress, tokenId, dustSeed } = req.body;
    if (!ownerSeed || !contractAddress || tokenId === undefined) return res.status(400).json({ error: 'ownerSeed, contractAddress and tokenId are required' });
    res.json(await burnNft({ ownerSeed, contractAddress, tokenId: String(tokenId), dustSeed }));
  } catch (err: any) { sendError(res, err, 500); }
});

// ---- Watch Routes ----

app.post('/api/watch/add', async (req, res) => {
  try {
    const { seed, address, label } = req.body;

    if (seed) {
      const managed = await walletManager.add(seed, label);
      res.json({
        mode: 'full',
        status: 'watching',
        synced: managed.synced,
        label: managed.info.label,
        ...managed.addresses,
      });
    } else if (address) {
      const entry = addressWatcher.add(address, label);
      res.json({
        mode: 'lightweight',
        status: 'watching',
        address: entry.address,
        label: entry.label,
        pollInterval: '30s',
        lastBalance: entry.lastBalance,
        lastChecked: entry.lastChecked,
      });
    } else {
      return res.status(400).json({ error: 'Either address or seed is required' });
    }
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/watch/remove', async (req, res) => {
  try {
    const { seed, address } = req.body;
    if (seed) {
      const removed = await walletManager.remove(seed);
      if (!removed) return res.status(404).json({ error: 'Wallet not found in watch list' });
      return res.json({ status: 'removed', mode: 'full' });
    }
    if (address) {
      // Try lightweight watch first, then seed-based watch by address
      if (addressWatcher.remove(address)) {
        return res.json({ status: 'removed', mode: 'lightweight' });
      }
      if (await walletManager.removeByAddress(address)) {
        return res.json({ status: 'removed', mode: 'full' });
      }
      return res.status(404).json({ error: 'Address not found in watch list' });
    }
    return res.status(400).json({ error: 'Either address or seed is required' });
  } catch (err: any) { sendError(res, err, 500); }
});

app.get('/api/watch/list', (_req, res) => {
  try {
    res.json({
      fullWallets: walletManager.list(),
      addressWatches: addressWatcher.list(),
    });
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/nft/transfer', async (req, res) => {
  try {
    // Native (MTS) transfer: send the NFT (a native shielded token) to another wallet.
    // tokenId is the 64-hex token colour returned by /api/nft/mint; toShieldedAddress
    // is the recipient. contractAddress is not needed (tokens move at the wallet level).
    const { ownerSeed, tokenId, tokenType, toShieldedAddress, amount, dustSeed } = req.body;
    const seedErr = validateSeed(ownerSeed, 'ownerSeed');
    if (seedErr) return res.status(400).json({ error: seedErr });
    if (dustSeed) { const dErr = validateSeed(dustSeed, 'dustSeed'); if (dErr) return res.status(400).json({ error: dErr }); }
    const colour = (tokenType || tokenId || '').toString();
    if (!/^[0-9a-fA-F]{64}$/.test(colour)) return res.status(400).json({ error: 'tokenId (the 64-hex token colour from mint) is required' });
    if (!toShieldedAddress) return res.status(400).json({ error: 'toShieldedAddress is required' });
    res.json(await transferMtsNft({ senderSeed: ownerSeed, tokenType: colour, toShieldedAddress, amount, dustSeed }));
  } catch (err: any) {
    const status = err.message?.includes('required') || err.message?.includes('must be') ? 400 : 500;
    sendError(res, err, status);
  }
});

// Send a NATIVE (MTS) NFT: the holder transfers the native shielded token to
// another wallet. tokenType = the 64-char hex token colour the wallet holds.
app.post('/api/nft/send-native', async (req, res) => {
  try {
    const { ownerSeed, tokenType, toShieldedAddress, amount, dustSeed } = req.body;
    const seedErr = validateSeed(ownerSeed, 'ownerSeed');
    if (seedErr) return res.status(400).json({ error: seedErr });
    if (dustSeed) { const dErr = validateSeed(dustSeed, 'dustSeed'); if (dErr) return res.status(400).json({ error: dErr }); }
    if (!tokenType || !/^[0-9a-fA-F]{64}$/.test(tokenType)) return res.status(400).json({ error: 'tokenType (64-char hex token colour) is required' });
    if (!toShieldedAddress) return res.status(400).json({ error: 'toShieldedAddress is required' });
    res.json(await transferMtsNft({ senderSeed: ownerSeed, tokenType, toShieldedAddress, amount, dustSeed }));
  } catch (err: any) {
    const status = err.message?.includes('required') || err.message?.includes('must be') ? 400 : 500;
    sendError(res, err, status);
  }
});

app.get('/api/nft/query/:contractAddress', async (req, res) => {
  try {
    const result = await queryNftContract(req.params.contractAddress);
    res.json(result);
  } catch (err: any) {
    if (err.message === 'Contract not found') return res.status(404).json({ error: 'Contract not found' });
    sendError(res, err, 500);
  }
});

app.get('/api/version', async (_req, res) => {
  try {
    res.json(await getVersionInfo());
  } catch (err: any) { sendError(res, err, 500); }
});

// Just delete cache files on disk. Does NOT touch running wallets.
// They keep working until the next restart. Use this for cleanup.
app.post('/api/watch/clear-cache', async (_req, res) => {
  try {
    const result = walletManager.clearAllCacheFiles();
    res.json({
      status: 'ok',
      deletedFiles: result.deleted,
      message: `Cleared ${result.deleted} cache file(s). Running wallets keep working; next restart will full-sync.`,
    });
  } catch (err: any) { sendError(res, err, 500); }
});

// Delete cache files AND force every watched wallet to disconnect,
// drop its state, and re-sync fresh from the chain. Use when caches
// are stale/corrupted and you want a working state immediately.
app.post('/api/watch/rebuild-cache', async (_req, res) => {
  try {
    const r = await walletManager.rebuildCache();
    res.json({
      status: 'ok',
      rebuilt: r.rebuilt,
      failed: r.failed,
      message: `Re-syncing ${r.rebuilt} wallet(s) from the chain. Caches will be rewritten as they come back online.`,
    });
  } catch (err: any) { sendError(res, err, 500); }
});

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    network: ACTIVE_NETWORK.networkId,
    indexerHttp: ACTIVE_NETWORK.indexerHttp,
    indexerWs:   ACTIVE_NETWORK.indexerWs,
    nodeRpc:     ACTIVE_NETWORK.nodeRpc,
    proofServer: ACTIVE_NETWORK.proofServer,
    usingCustomIndexer: USING_CUSTOM_INDEXER,
  });
});

app.get('/api/event-cache/status', (_req, res) => {
  res.json(eventCacheSubscriber.getStatus());
});

app.post('/api/sync-fast', async (req, res) => {
  try {
    const { seed, fromIndex, includeState } = req.body;
    const seedErr = validateSeed(seed, 'seed');
    if (seedErr) return res.status(400).json({ error: seedErr });
    void fromIndex; void includeState;
    res.status(410).json(LEDGER8_TOOL_GONE);
  } catch (err: any) { sendError(res, err, 500); }
});

app.post('/api/sync-fast/dust', async (req, res) => {
  try {
    const { seed, fromIndex } = req.body;
    const seedErr = validateSeed(seed, 'seed');
    if (seedErr) return res.status(400).json({ error: seedErr });
    void fromIndex;
    res.status(410).json(LEDGER8_TOOL_GONE);
  } catch (err: any) { sendError(res, err, 500); }
});

// ---- Start ----

// PORT is imported from networks.ts (reads config file + env)

// Initialize wallet manager (reconnect watched wallets), then start server
addressWatcher.initialize();
initEventCache().catch(err => console.warn(`[EventCache] init error: ${err.message}`));
// Start listening as soon as the indexer check is done; watched wallets sync in
// the background. Previously the server only listened after ALL watched wallets
// had synced sequentially (~1 min each) -> every restart meant minutes of 502s.
// Watched wallets are registered as placeholders first, so requests for them
// resume on demand (no duplicate contexts) while initialize() is still running.
checkIndexerAndFallback().then(async () => {
  // Fill the ledger-9 dust fork-point cache before any wallet starts fresh
  // (see dust-fork-start.ts). Cached after the first run; best-effort.
  await warmDustForkStart().catch(() => null);
  walletManager.initialize().catch((err: any) =>
    console.error('[WalletManager] background initialize failed:', err?.message || err));
}).then(() => {
  app.listen(PORT, () => {
    console.log('');
    console.log('=== Midnight API Server ===');
    console.log('');
    console.log(`  Swagger:  http://localhost:${PORT}/api-docs`);
    console.log(`  Health:   http://localhost:${PORT}/api/health`);
    console.log('');
    console.log(`  Network:  ${ACTIVE_NETWORK.networkId}`);
    console.log(`  Public:   ${PUBLIC_API_URL}`);
    console.log(`  Watched:  ${walletManager.list().length} wallet(s)`);
    console.log('');
  });
}).catch((err) => {
  console.error('Failed to initialize wallet manager:', err.message);
  // Start server anyway — watch feature just won't have persisted wallets
  app.listen(PORT, () => {
    console.log(`  Swagger: http://localhost:${PORT}/api-docs`);
  });
});
