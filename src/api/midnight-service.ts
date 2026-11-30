// =============================================================
// Midnight Service Layer — all blockchain operations
// Supports preview, preprod and mainnet
// =============================================================

import { WebSocket } from 'ws';
import * as ledger from '@midnightntwrk/ledger-v9';
import { unshieldedToken } from '@midnightntwrk/ledger-v9';
import { WalletFacade } from '@midnight-ntwrk/wallet-sdk-facade';
import { DustWallet } from '@midnight-ntwrk/wallet-sdk-dust-wallet';
import { HDWallet, Roles } from '@midnight-ntwrk/wallet-sdk-hd';
import { ShieldedWallet } from '@midnight-ntwrk/wallet-sdk-shielded';
import {
  createKeystore,
  PublicKey,
  UnshieldedWallet,
  type UnshieldedKeystore,
} from '@midnight-ntwrk/wallet-sdk-unshielded-wallet';
import {
  ShieldedAddress, ShieldedCoinPublicKey, ShieldedEncryptionPublicKey,
  MidnightBech32m, UnshieldedAddress,
} from '@midnight-ntwrk/wallet-sdk-address-format';
import { setNetworkId, getNetworkId } from './network-id.js';
import { WalletTransaction, ProtocolVersion } from '@midnight-ntwrk/wallet-sdk-abstractions';
import { DefaultForkSchedule } from '@midnight-ntwrk/wallet-sdk-facade';
import { createLedger9WalletProvider, createLedger9MidnightProvider } from '@midnight-ntwrk/midnight-js-types';
import { deployContract, createCallTxOptions, submitCallTx, findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { levelPrivateStateProvider } from '@midnight-ntwrk/midnight-js-level-private-state-provider';
import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { ContractState as RuntimeContractState } from '@midnight-ntwrk/compact-runtime';
import * as Rx from 'rxjs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as bip39 from 'bip39';
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { type NetworkConfig, ACTIVE_NETWORK } from './networks.js';
import { walletManager, type WalletContext } from './wallet-manager.js';
import { reportTrace } from './jobs.js';

// @ts-expect-error: Needed for GraphQL subscriptions
globalThis.WebSocket = WebSocket;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTRACT_PATH = path.resolve(__dirname, '../../contracts/managed/nmkr-nft');

// ---- Network ----
// Single fixed network per instance (set via MIDNIGHT_NETWORK env var)

function activeNetwork(): NetworkConfig {
  // Always re-assert this instance's fixed network id. Some SDK paths (shielded
  // address parsing) clobber the SDK-global network id with a Symbol(Mainnet);
  // if that leaks, a later ZswapSecretKeys.fromSeed traps "unreachable". Setting
  // it on every call (idempotent; instance is single-network) defends all callers.
  setNetworkId(ACTIVE_NETWORK.networkId as any);
  return ACTIVE_NETWORK;
}

// ---- Key Derivation ----

function deriveKeysFromSeed(seed: string) {
  const hdWallet = HDWallet.fromSeed(Buffer.from(seed, 'hex'));
  if (hdWallet.type !== 'seedOk') throw new Error('Invalid seed');
  const result = hdWallet.hdWallet.selectAccount(0).selectRoles([Roles.Zswap, Roles.NightExternal, Roles.Dust]).deriveKeysAt(0);
  if (result.type !== 'keysDerived') throw new Error('Key derivation failed');
  hdWallet.hdWallet.clear();
  return result.keys;
}

// ---- Wallet helpers ----
// Uses WalletManager cache if available, otherwise creates temporary wallet.
// "Fast" = only wait for unshielded + dust (seconds). Use for reads.
// "Full" = wait for complete sync incl. shielded (can take minutes). Use for writes.

async function getWalletCtxFast(seedOrAddress: string): Promise<{ ctx: WalletContext; cached: boolean }> {
  return walletManager.getOrCreateContextFast(seedOrAddress);
}

async function getWalletCtx(seed: string): Promise<{ ctx: WalletContext; cached: boolean }> {
  return walletManager.getOrCreateContext(seed);
}

async function withWalletFast<T>(seedOrAddress: string, fn: (ctx: WalletContext, state: any) => Promise<T>): Promise<T> {
  const { ctx, cached } = await getWalletCtxFast(seedOrAddress);
  try {
    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    return await fn(ctx, state);
  } finally {
    if (!cached) await ctx.facade.stop();
  }
}

// Retryable errors: STALE_UTXO, submission errors, balance failures
// These happen when the wallet state is slightly behind the chain.
// Waiting for a fresh state update and retrying usually fixes them.
const RETRYABLE_PATTERNS = [
  'STALE_UTXO',
  'stale',
  'Transaction submission error',
  'could not balance',
  'Insufficient',
  'consumed by another',
];

const MAX_TX_RETRIES = 2;
const TX_TTL_SECONDS = 30 * 60;   // lifetime of built transactions (Midnight.js 5 config)
const RETRY_WAIT_MS = 6_000; // wait 6s for new block/state update

function isRetryableError(err: any): boolean {
  const msg = err?.message || err?.toString?.() || '';
  return RETRYABLE_PATTERNS.some(p => msg.includes(p));
}

// Generic retry wrapper for any async operation that might fail with STALE_UTXO etc.
// Waits for a fresh wallet state between retries (6s = ~1 block time).
async function withRetry<T>(ctx: WalletContext, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt <= MAX_TX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      if (attempt < MAX_TX_RETRIES && isRetryableError(err)) {
        console.log(`[Retry] Attempt ${attempt + 1}/${MAX_TX_RETRIES} failed: ${err.message?.substring(0, 80)}. Waiting ${RETRY_WAIT_MS / 1000}s...`);
        await Rx.firstValueFrom(
          ctx.facade.state().pipe(Rx.skip(1), Rx.take(1), Rx.timeout(RETRY_WAIT_MS)),
        ).catch(() => {});
        continue;
      }
      throw err;
    }
  }
  throw new Error('Max retries exceeded');
}

async function withWallet<T>(seed: string, cfg: NetworkConfig, fn: (ctx: WalletContext, state: any) => Promise<T>): Promise<T> {
  const { ctx, cached } = await getWalletCtx(seed);
  try {
    return await withRetry(ctx, async () => {
      const state: any = await Rx.firstValueFrom(ctx.facade.state());
      return fn(ctx, state);
    });
  } finally {
    if (!cached) await ctx.facade.stop();
  }
}

// ================================================================
// Public API
// ================================================================

// Derive the Cardano mainnet base address that belongs to the SAME mnemonic
// as the Midnight wallet — this is the address 1AM shows and the one that can
// hold cNIGHT to generate DUST on mainnet. Uses standard CIP-1852 (Icarus):
// the root key comes from the BIP39 *entropy* (not the 64-byte seed, which is
// a one-way PBKDF2 hash and cannot reproduce it), with empty passphrase.
// Verified byte-exact against a real 1AM-generated wallet.
export function deriveCardanoMainnetAddress(mnemonic: string): string {
  const entropy = bip39.mnemonicToEntropy(mnemonic); // hex
  const root = CSL.Bip32PrivateKey.from_bip39_entropy(Buffer.from(entropy, 'hex'), Buffer.from(''));
  const harden = (n: number) => n + 0x80000000;
  // m/1852'/1815'/0'
  const account = root.derive(harden(1852)).derive(harden(1815)).derive(harden(0));
  const paymentKey = account.derive(0).derive(0).to_public(); // .../0/0
  const stakeKey = account.derive(2).derive(0).to_public();   // .../2/0
  const addr = CSL.BaseAddress.new(
    CSL.NetworkInfo.mainnet().network_id(),
    CSL.Credential.from_keyhash(paymentKey.to_raw_key().hash()),
    CSL.Credential.from_keyhash(stakeKey.to_raw_key().hash()),
  );
  return addr.to_address().to_bech32();
}

export function createNewWallet() {
  const cfg = activeNetwork();
  // Generate 24-word mnemonic (256 bits of entropy)
  const mnemonic = bip39.generateMnemonic(256);
  // Derive full 64-byte seed from mnemonic (compatible with 1AM/Lace wallets)
  const seed = bip39.mnemonicToSeedSync(mnemonic).toString('hex');
  return { ...getWalletInfo(seed), mnemonic, cardanoAddress: deriveCardanoMainnetAddress(mnemonic) };
}

export function getWalletInfo(seed: string) {
  const cfg = activeNetwork();
  const keys = deriveKeysFromSeed(seed);
  const zswapKeys = ledger.ZswapSecretKeys.fromSeed(keys[Roles.Zswap]);
  const coinPublicKey = zswapKeys.coinPublicKey as string;
  const encPublicKey = zswapKeys.encryptionPublicKey as string;
  const unshieldedKeystore = createKeystore({ kind: 'schnorr', secret: keys[Roles.NightExternal] }, getNetworkId());

  const shieldedCpk = ShieldedCoinPublicKey.fromHexString(coinPublicKey);
  const shieldedEpk = ShieldedEncryptionPublicKey.fromHexString(encPublicKey);
  const shieldedAddr = MidnightBech32m.encode(getNetworkId(), new ShieldedAddress(shieldedCpk, shieldedEpk));

  return {
    seed,
    coinPublicKey,
    shieldedAddress: shieldedAddr.asString(),
    unshieldedAddress: unshieldedKeystore.getBech32Address().asString(),
  };
}

export function recoverFromMnemonic(mnemonic: string) {
  const cfg = activeNetwork();
  if (!bip39.validateMnemonic(mnemonic)) {
    throw new Error('Invalid mnemonic phrase');
  }
  // Use full 64-byte seed (compatible with 1AM/Lace wallets)
  const seed = bip39.mnemonicToSeedSync(mnemonic).toString('hex');
  return { ...getWalletInfo(seed), cardanoAddress: deriveCardanoMainnetAddress(mnemonic) };
}

export async function getVersionInfo() {
  const cfg = activeNetwork();

  // API version from package.json
  const fs = await import('node:fs');
  let apiVersion = 'unknown';
  let dependencies: Record<string, string> = {};
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf-8'));
    apiVersion = pkg.version;
    dependencies = Object.fromEntries(
      Object.entries(pkg.dependencies as Record<string, string>)
        .filter(([k]) => k.startsWith('@midnight-ntwrk/'))
    );
  } catch {}

  // Node.js version
  const nodeVersion = process.version;

  // Compact compiler + zkir versions (if available locally)
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const tryExec = async (cmd: string, args: string[]): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync(cmd, args, { timeout: 5000 });
      return stdout.trim();
    } catch { return null; }
  };
  // Compiled contract version info (local file, fast)
  let contractInfo: any = null;
  try {
    const info = JSON.parse(fs.readFileSync(path.join(CONTRACT_PATH, 'compiler/contract-info.json'), 'utf-8'));
    contractInfo = {
      compilerVersion: info['compiler-version'],
      languageVersion: info['language-version'],
      runtimeVersion: info['runtime-version'],
    };
  } catch {}

  // All live probes run CONCURRENTLY with a short timeout, so /api/version stays
  // fast even when an endpoint is unreachable (was ~40s: several 5s probes in series).
  const PROBE_MS = 2000;
  const nodeHttpUrl = cfg.nodeRpc.replace(/^wss?:/, 'https:');
  const jsonRpc = (method: string) =>
    fetch(nodeHttpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }),
      signal: AbortSignal.timeout(PROBE_MS),
    }).then(r => r.json());

  const [compactc, zkir, proofServerVersion, nodeRpcVersion, nodeRpcChain, indexerReachable] = await Promise.all([
    tryExec('compactc', ['--version']),
    tryExec('zkir', ['--version']),
    fetch(`${cfg.proofServer}/version`, { signal: AbortSignal.timeout(PROBE_MS) }).then(r => r.text()).then(t => t.trim()).catch(() => null),
    jsonRpc('system_version').then(r => r.result || null).catch(() => null),
    jsonRpc('system_chain').then(r => r.result || null).catch(() => null),
    fetch(cfg.indexerHttp, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '{ __typename }' }),
      signal: AbortSignal.timeout(PROBE_MS),
    }).then(r => r.ok).catch(() => false),
  ]);

  // Never expose secrets (Blockfrost project_id / API keys) in returned URLs — strip the query string.
  const redactUrl = (u: string): string => {
    try { const url = new URL(u); return url.origin + url.pathname; }
    catch { return String(u).replace(/[?&](project_id|api_key|apiKey|key|token)=[^&]+/gi, ''); }
  };

  // CPU features of this host. The proof server runs on the same host (docker);
  // its ZK code needs ADX — without it, it only runs emulated (qemu, ~10x slower).
  let cpu: any = null;
  try {
    const os = await import('node:os');
    const flags = new Set<string>();
    let model: string | null = null;
    try {
      const txt = fs.readFileSync('/proc/cpuinfo', 'utf-8');
      model = /^model name\s*:\s*(.+)$/m.exec(txt)?.[1]?.trim() ?? null;
      const line = /^flags\s*:\s*(.+)$/m.exec(txt)?.[1] ?? '';
      for (const f of line.split(/\s+/)) if (f) flags.add(f);
    } catch {}
    const has = (f: string) => (flags.size ? flags.has(f) : null);
    cpu = {
      model: model ?? os.cpus()[0]?.model ?? null,
      cores: os.cpus().length,
      arch: process.arch,
      avx2: has('avx2'),
      adx: has('adx'),
      avx512: has('avx512f'),
      avx512Extensions: flags.size ? [...flags].filter(f => f.startsWith('avx512')).sort() : null,
      proofServerNative: has('adx'),
    };
  } catch {}

  return {
    api: {
      version: apiVersion,
      nodeJs: nodeVersion,
    },
    cpu,
    network: {
      name: cfg.networkId,
      nodeRpc: redactUrl(cfg.nodeRpc),
      nodeRpcVersion,
      nodeRpcChain,
      indexer: redactUrl(cfg.indexerHttp),
      indexerReachable,
      proofServer: redactUrl(cfg.proofServer),
      proofServerVersion,
    },
    tooling: {
      compactc,
      zkir,
    },
    contract: contractInfo,
    dependencies,
  };
}

export function resolveShieldedAddress(shieldedAddr: string) {
  const parsed = MidnightBech32m.parse(shieldedAddr);
  const network = parsed.network;
  // decode() takes the network explicitly. Do NOT let parsed.network leak into
  // the SDK-global network id: for some HRPs (notably mainnet) parsed.network is
  // a non-string (Symbol), and clobbering the configured id with it later crashes
  // tx construction — getNetworkId() feeds passStringToWasm0, which needs a
  // string (a Symbol yields a NaN length -> "memory access out of bounds").
  // Snapshot the configured id and restore it after decoding.
  let prevNetworkId: any;
  try { prevNetworkId = getNetworkId(); } catch { prevNetworkId = undefined; }
  setNetworkId(network as any);
  try {
    const shielded = parsed.decode(ShieldedAddress, network);
    return {
      coinPublicKey: shielded.coinPublicKey.toHexString(),
      encryptionPublicKey: shielded.encryptionPublicKey.toHexString(),
      network,
      shieldedAddress: shieldedAddr,
    };
  } finally {
    if (prevNetworkId !== undefined) setNetworkId(prevNetworkId as any);
  }
}

export async function getBalanceByAddress(address: string) {
  const cfg = activeNetwork();
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);

  const args = ['balance', address, '--json', '--network', cfg.networkId];

  const { stdout } = await execFileAsync('midnight', args, { timeout: 30_000 });
  const result = JSON.parse(stdout.trim());
  return {
    address: result.address,
    network: result.network || cfg.networkId,
    balances: result.balances,
    utxoCount: result.utxoCount,
    txCount: result.txCount,
  };
}

function getDustBalance(dustState: any): { dustRaw: string; dustFormatted: string; dustCoins: number } {
  let dustRaw = '0';
  try { dustRaw = dustState.balance(new Date()).toString(); } catch {}
  const dustNum = Number(dustRaw) / 1_000_000_000_000_000; // 1 DUST = 10^15 specks
  return {
    dustRaw,
    dustFormatted: `${dustNum.toFixed(4)} DUST`,
    dustCoins: dustState.availableCoins?.length ?? 0,
  };
}

// Accepts a seed OR an address (if the address is in the watch list,
// the stored seed is used automatically).
export async function getBalanceBySeed(seedOrAddress: string) {
  const cfg = activeNetwork();
  const resolvedSeed = walletManager.getSeedForAddress(seedOrAddress) || seedOrAddress;
  return withWalletFast(resolvedSeed, async (_ctx, state) => {
    const nightBalance = state.unshielded.balances[unshieldedToken().raw] ?? 0n;
    const dust = getDustBalance(state.dust);
    const info = getWalletInfo(resolvedSeed);
    return {
      ...info,
      balances: {
        night: nightBalance.toString(),
        nightFormatted: `${Number(nightBalance) / 1_000_000} NIGHT`,
        ...dust,
      },
    };
  });
}

export interface NightRecipient {
  toAddress: string;
  amount: string | number | bigint;  // raw units (1 NIGHT = 1_000_000 raw)
}

// Build, pay, sign, prove and submit a wallet-level transfer (facade 5). With a
// separate dust payer the sender builds without fees and the payer adds the
// dust spend; the payer's booking is reverted when the tx does not make it.
async function submitTransfer(sender: WalletContext, dustCtx: WalletContext | null, outputs: any[]): Promise<string> {
  const ttl = new Date(Date.now() + TX_TTL_SECONDS * 1000);
  let recipe: any = await (sender.facade as any).transferTransaction(outputs, { ttl, payFees: !dustCtx });
  let dustTx: any = null;
  try {
    if (dustCtx) {
      ({ transaction: dustTx } = await (dustCtx.facade as any).dust.balanceTransactions([recipe.transaction], ttl));
      recipe = { ...recipe, transaction: await (sender.facade as any).mergeUnprovenTransactions(recipe.transaction, dustTx) };
    }
    const signed = await (sender.facade as any).signRecipe(recipe, (d: Uint8Array) => sender.unshieldedKeystore.signDataAsync(d));
    const finalized = await (sender.facade as any).finalizeRecipe(signed);
    return await sender.facade.submitTransaction(finalized) as any;
  } catch (err: any) {
    try { await (sender.facade as any).revert(recipe, 'transfer failed'); } catch {}
    if (dustCtx && dustTx) { try { await (dustCtx.facade as any).revertTransaction(dustTx, 'transfer failed'); } catch {} }
    throw err;
  }
}

export async function transferNight(params: {
  senderSeed: string;
  recipients: NightRecipient[];
  dustSeed?: string;
}) {
  const cfg = activeNetwork();

  if (!Array.isArray(params.recipients) || params.recipients.length === 0) {
    throw new Error('At least one recipient is required');
  }

  const { ctx: sender, cached: senderCached } = await getWalletCtx(params.senderSeed);
  let dustSecretKey = sender.dustSecretKey;
  let dustCtx: WalletContext | null = null;
  let dustCached = false;

  try {
    if (params.dustSeed && params.dustSeed !== params.senderSeed) {
      const dust = await getWalletCtx(params.dustSeed);
      dustSecretKey = dust.ctx.dustSecretKey;
      dustCtx = dust.ctx;
      dustCached = dust.cached;
    }

    const outputs = params.recipients.map(r => {
      const parsedAddr = MidnightBech32m.parse(r.toAddress);
      const receiverAddress = parsedAddr.decode(UnshieldedAddress, getNetworkId());
      const amountRaw = BigInt(r.amount);
      if (amountRaw <= 0n) throw new Error(`Invalid amount for ${r.toAddress}: must be > 0`);
      return { type: unshieldedToken().raw, amount: amountRaw, receiverAddress };
    });

    const tokenTransfer = [{
      type: 'unshielded' as const,
      outputs,
    }];

    const txHash = await withRetry(sender, () => submitTransfer(sender, dustCtx, tokenTransfer));

    const recipientsOut = params.recipients.map(r => ({
      toAddress: r.toAddress,
      amount: BigInt(r.amount).toString(),
      amountNight: Number(BigInt(r.amount)) / 1_000_000,
    }));
    const totalRaw = recipientsOut.reduce((s, r) => s + BigInt(r.amount), 0n);

    return {
      txHash,
      recipients: recipientsOut,
      totalRaw: totalRaw.toString(),
      totalNight: Number(totalRaw) / 1_000_000,
    };
  } finally {
    if (!senderCached) await sender.facade.stop();
    if (dustCtx && !dustCached) await dustCtx.facade.stop();
  }
}

export async function registerDust(seedOrAddress: string) {
  const cfg = activeNetwork();
  const resolvedSeed = walletManager.getSeedForAddress(seedOrAddress) || seedOrAddress;
  const { ctx, cached } = await getWalletCtxFast(resolvedSeed);
  try {
    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    const nightBalance = state.unshielded.balances[unshieldedToken().raw] ?? 0n;
    const dustCoins = state.dust.availableCoins?.length ?? 0;

    const unregistered = state.unshielded.availableCoins.filter(
      (coin: any) => coin.meta?.registeredForDustGeneration !== true,
    );

    if (unregistered.length === 0 && dustCoins > 0) {
      return {
        status: 'already_registered',
        message: 'All NIGHT UTXOs are already registered for Dust.',
        nightFormatted: `${Number(nightBalance) / 1_000_000} NIGHT`,
        dustCoins,
        registeredUtxos: state.unshielded.availableCoins.length,
        unregisteredUtxos: 0,
      };
    }

    if (unregistered.length === 0 && dustCoins === 0) {
      const totalUtxos = state.unshielded.availableCoins?.length ?? 0;
      if (totalUtxos > 0) {
        return {
          status: 'waiting_for_dust',
          message: 'All NIGHT UTXOs are registered. Dust is generating — this can take several minutes.',
          nightFormatted: `${Number(nightBalance) / 1_000_000} NIGHT`,
          dustCoins: 0,
          registeredUtxos: totalUtxos,
          unregisteredUtxos: 0,
        };
      }
      return {
        status: 'no_utxos',
        message: 'No NIGHT UTXOs available. Please receive NIGHT first.',
        nightFormatted: `${Number(nightBalance) / 1_000_000} NIGHT`,
        dustCoins: 0,
        registeredUtxos: 0,
        unregisteredUtxos: 0,
      };
    }

    const txHash = await withRetry(ctx, async () => {
      const register = () => (ctx.facade as any).registerNightUtxosForDustGeneration(
        unregistered,
        ctx.unshieldedKeystore.getPublicKey(),
        (payload: Uint8Array) => ctx.unshieldedKeystore.signDataAsync(payload),
      );
      // A first registration pays its fee from the dust its NIGHT has generated
      // so far; when that is still short but reachable, wait for it and retry.
      const recipe = await register().catch(async (error: any) => {
        if (error?._tag !== 'Wallet.InsufficientDustForFee' || error?.estimate?._tag !== 'Reachable') throw error;
        const timeoutMs = Math.min(Number(error.estimate.seconds) * 1000 + 60_000, 10 * 60_000);
        await (ctx.facade as any).waitForGeneratedDust(unregistered, error.fee, { timeoutMs });
        return register();
      });
      const finalized = await (ctx.facade as any).finalizeRecipe(recipe);
      return ctx.facade.submitTransaction(finalized);
    });

    return {
      status: 'registered',
      message: `${unregistered.length} NIGHT UTXO(s) registered for Dust generation.`,
      txHash,
      nightFormatted: `${Number(nightBalance) / 1_000_000} NIGHT`,
      registeredUtxos: unregistered.length,
    };
  } finally {
    if (!cached) await ctx.facade.stop();
  }
}

// String length limits (validated in the API, not enforced on-chain)
export const FIELD_LIMITS = {
  collection: 64,
  symbol: 32,
  name: 64,
  uri: 128,
  image: 128,
  mediaType: 64,
};

function checkLen(field: keyof typeof FIELD_LIMITS, value: string): void {
  const limit = FIELD_LIMITS[field];
  if (value.length > limit) {
    throw new Error(`${field} exceeds maximum length of ${limit} characters (got ${value.length})`);
  }
}

// Helper function: resolve CoinPublicKey from various formats
function resolveToCoinPublicKey(toCoinPublicKey?: string, toShieldedAddress?: string): string | undefined {
  if (toCoinPublicKey) return toCoinPublicKey;
  if (toShieldedAddress) {
    const resolved = resolveShieldedAddress(toShieldedAddress);
    return resolved.coinPublicKey;
  }
  return undefined;
}

export async function deployAndMintNft(params: {
  seed: string;
  toCoinPublicKey?: string;
  toShieldedAddress?: string;
  uri: string;
  name: string;
  image?: string;          // optional per-token image URI
  mediaType?: string;      // optional MIME type
  collection?: string;
  symbol?: string;
  transferable?: boolean;  // default: true
  collectionImage?: string;     // collection-level image (only on new collection)
  collectionMediaType?: string; // collection-level MIME (only on new collection)
  dustSeed?: string;
}) {
  const cfg = activeNetwork();
  const resolvedTo = resolveToCoinPublicKey(params.toCoinPublicKey, params.toShieldedAddress);
  const transferable = params.transferable !== false;
  const collectionName = params.collection || 'MidnightNFT';
  const symbolStr = params.symbol || 'MNFT';
  const tokenImage = params.image || '';
  const tokenMediaType = params.mediaType || '';
  const collImage = params.collectionImage || '';
  const collMedia = params.collectionMediaType || '';

  checkLen('collection', collectionName);
  checkLen('symbol', symbolStr);
  checkLen('name', params.name);
  checkLen('uri', params.uri);
  checkLen('image', tokenImage);
  checkLen('mediaType', tokenMediaType);
  checkLen('image', collImage);
  checkLen('mediaType', collMedia);

  const contractModule = await import(pathToFileURL(path.join(CONTRACT_PATH, 'contract', 'index.js')).href);
  const compiledContract = CompiledContract.make('nmkr-nft', contractModule.Contract).pipe(
    CompiledContract.withVacantWitnesses,
    CompiledContract.withCompiledFileAssets(path.join(CONTRACT_PATH, 'keys')),
  );

  // Owner only supplies its coinPublicKey (identity); fees come from dustSeed.
  // Fast context is enough — avoids hanging on a full shielded sync.
  const { ctx, cached } = await getWalletCtxFast(params.seed);
  const { dustCtx, dustCached } = await resolveDustCtx(params.dustSeed, params.seed);
  try {

    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    const coinPublicKey = state.shielded.coinPublicKey.toHexString();
    const ownerPubKey = { bytes: Buffer.from(coinPublicKey, 'hex') };
    const mintTo = resolvedTo
      ? { bytes: Buffer.from(resolvedTo, 'hex') }
      : ownerPubKey;

    const bridge = await createProviderBridge(ctx, dustCtx);
    const zkConfigProvider = new NodeZkConfigProvider(CONTRACT_PATH);
    const providers = {
      privateStateProvider: levelPrivateStateProvider({
        privateStateStoreName: `nft-state-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`,
        privateStoragePasswordProvider: () => Promise.resolve(process.env.PRIVATE_STATE_PASSWORD || 'Midnight-NFT-Local-Dev-2026!'),
        accountId: coinPublicKey.substring(0, 32),
      }),
      publicDataProvider: indexerPublicDataProvider(cfg.indexerHttp, cfg.indexerWs),
      zkConfigProvider,
      proofProvider: httpClientProofProvider(cfg.proofServer, zkConfigProvider),
      walletProvider: bridge.walletProvider,
      midnightProvider: bridge.midnightProvider,
      config: { networkId: ACTIVE_NETWORK.networkId, ttlSeconds: TX_TTL_SECONDS },
    };

    const deployed = await deployContract(providers, {
      compiledContract,
      privateStateId: 'nftPrivateState',
      initialPrivateState: {},
      args: [collectionName, symbolStr, ownerPubKey, transferable, collImage, collMedia],
    });

    const contractAddress = deployed.deployTxData.public.contractAddress;
    const mintResult = await withRetry(ctx, () =>
      deployed.callTx.mint(mintTo, params.uri, params.name, tokenImage, tokenMediaType),
    );

    return {
      contractAddress,
      tokenId: mintResult.private?.result?.toString() ?? '0',
      txHash: (mintResult as any).public?.txHash,
      txId: (mintResult as any).public?.txId,
      blockHeight: (mintResult as any).public?.blockHeight,
      deployTxHash: (deployed as any).deployTxData?.public?.txHash,
      owner: resolvedTo || coinPublicKey,
      uri: params.uri,
      name: params.name,
      image: tokenImage,
      mediaType: tokenMediaType,
      collection: collectionName,
      symbol: symbolStr,
      transferable,
      collectionImage: collImage,
      collectionMediaType: collMedia,
      ownerSeed: params.seed,
      ownerCoinPublicKey: coinPublicKey,
    };
  } finally {
    if (!cached) await ctx.facade.stop();
    if (dustCtx && !dustCached) await dustCtx.facade.stop();
  }
}

// Midnight.js 5 returns contract state as era-tagged bytes. Decode it with the
// runtime the contract module was compiled against (0.21 = ledger 9) so the
// module's ledger() accepts it. A state the v8 ledger wrote (a collection not
// touched since the fork) is refused here with a clear message.
function contractStateData(read: any): any {
  const serialized = read?.contractState;
  if (!serialized) throw new Error('Contract not found');
  if (serialized.era !== 'v9') {
    throw new Error(`Contract state was written by the ledger-${serialized.era} era (deployed before the Ledger 9 fork); not supported yet`);
  }
  return serialized.deserialize({ v9: RuntimeContractState }).data;
}

export async function queryNftContract(contractAddress: string) {
  const cfg = activeNetwork();

  const contractModule = await import(pathToFileURL(path.join(CONTRACT_PATH, 'contract', 'index.js')).href);
  const ledgerParser = contractModule.ledger;

  const provider = indexerPublicDataProvider(cfg.indexerHttp, cfg.indexerWs);
  const contractState = await provider.queryContractState(contractAddress);
  if (!contractState) throw new Error('Contract not found');

  const state = ledgerParser(contractStateData(contractState));
  const tokens: any[] = [];
  for (const [tokenId, owner] of state.owners) {
    let uri = '';
    let name = '';
    let image = '';
    let mediaType = '';
    try { if (state.tokenURIs.member(tokenId)) uri = state.tokenURIs.lookup(tokenId); } catch {}
    try { if (state.tokenNames?.member(tokenId)) name = state.tokenNames.lookup(tokenId); } catch {}
    try { if (state.tokenImages?.member(tokenId)) image = state.tokenImages.lookup(tokenId); } catch {}
    try { if (state.tokenMediaTypes?.member(tokenId)) mediaType = state.tokenMediaTypes.lookup(tokenId); } catch {}
    tokens.push({
      tokenId: tokenId.toString(),
      owner: Buffer.from(owner.bytes).toString('hex'),
      name,
      uri,
      image,
      mediaType,
    });
  }

  return {
    contractAddress,
    collectionName: state.collectionName,
    collectionSymbol: state.collectionSymbol,
    collectionImage: state.collectionImage ?? '',
    collectionMediaType: state.collectionMediaType ?? '',
    contractOwner: Buffer.from(state.contractOwner.bytes).toString('hex'),
    transferable: state.transferable === true,
    totalSupply: Number(state.nextTokenId),
    tokens,
  };
}

export async function getUtxos(seedOrAddress: string) {
  const cfg = activeNetwork();
  const resolvedSeed = walletManager.getSeedForAddress(seedOrAddress) || seedOrAddress;
  return withWalletFast(resolvedSeed, async (_ctx, state) => {
    const info = getWalletInfo(resolvedSeed);
    const utxos = state.unshielded.availableCoins.map((coin: any, i: number) => ({
      index: i,
      value: coin.utxo.value?.toString(),
      night: Number(coin.utxo.value) / 1_000_000,
      tokenType: coin.utxo.type,
      intentHash: coin.utxo.intentHash,
      outputNo: coin.utxo.outputNo,
      ctime: coin.meta?.ctime,
      registeredForDustGeneration: coin.meta?.registeredForDustGeneration ?? false,
    }));
    const totalRaw = state.unshielded.balances[unshieldedToken().raw] ?? 0n;
    return {
      address: info.unshieldedAddress,
      totalNight: Number(totalRaw) / 1_000_000,
      totalRaw: totalRaw.toString(),
      utxoCount: utxos.length,
      utxos,
    };
  });
}

/**
 * Get full unshielded transaction history for an address — directly from
 * the indexer's GraphQL subscription, without any wallet sync or seed.
 *
 * Returns all transactions where the address appears as input (sent) or
 * output (received), including spent UTXOs (full history, not just current).
 */
export async function getAddressTransactions(address: string) {
  const cfg = activeNetwork();
  const wsUrl = cfg.indexerWs;

  return new Promise<any>((resolve, reject) => {
    const ws = new WebSocket(wsUrl, ['graphql-transport-ws']);
    const hardTimeout = setTimeout(() => { try { ws.close(); } catch {} ; reject(new Error('Indexer query timeout')); }, 120_000);
    const transactions: any[] = [];
    let progressSeen = false;
    let idleTimer: NodeJS.Timeout | null = null;

    const finish = async () => {
      clearTimeout(hardTimeout);
      if (idleTimer) clearTimeout(idleTimer);
      try { ws.close(); } catch {}
      transactions.sort((a, b) => (b.txId ?? 0) - (a.txId ?? 0));

      // Enrich each tx with full inputs/outputs (the subscription filters them
      // to our own address, so we lose the counterparty info).
      // Important: enrich 'self' too — a multi-recipient transfer where the
      // sender also gets change comes back as type='self' but does have
      // external recipients that we'd otherwise miss.
      const enrichTasks = transactions
        .filter(t => t.txHash)
        .map(async t => {
          try {
            const full = await getTransaction(t.txHash);
            const myAddr = address;
            t.allInputs = full.inputs;
            t.allOutputs = full.outputs;
            t.counterparties = {
              senders: [...new Set(full.inputs.filter((i: any) => i.from !== myAddr).map((i: any) => i.from))],
              receivers: [...new Set(full.outputs.filter((o: any) => o.to !== myAddr).map((o: any) => o.to))],
            };
          } catch {}
        });
      await Promise.allSettled(enrichTasks);

      resolve({
        address,
        network: cfg.networkId,
        transactionCount: transactions.length,
        transactions,
      });
    };

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      // After progress is seen, close once there's been 2s of silence
      // (subscription may still emit historical txs after the progress signal).
      idleTimer = setTimeout(() => {
        if (progressSeen) finish();
      }, 2000);
    };

    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'connection_init' }));
    });
    ws.on('message', (raw: any) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'connection_ack') {
        ws.send(JSON.stringify({
          id: '1', type: 'subscribe',
          payload: {
            query: `subscription S($address: UnshieldedAddress!) { unshieldedTransactions(address: $address, transactionId: null) {
              ... on UnshieldedTransaction {
                type: __typename
                transaction { id hash protocolVersion block { timestamp } ... on RegularTransaction { transactionResult { status } } }
                createdUtxos { owner tokenType value outputIndex intentHash ctime registeredForDustGeneration }
                spentUtxos { owner tokenType value outputIndex intentHash ctime registeredForDustGeneration }
              }
              ... on UnshieldedTransactionsProgress { type: __typename highestTransactionId }
            } }`,
            variables: { address },
          }
        }));
      } else if (msg.type === 'next' && msg.id === '1') {
        const evt = msg.payload?.data?.unshieldedTransactions;
        if (!evt) return;
        if (evt.type === 'UnshieldedTransaction') {
          const isReceiver = (evt.createdUtxos || []).some((u: any) => u.owner === address);
          const isSender   = (evt.spentUtxos   || []).some((u: any) => u.owner === address);
          const inFromMe   = (evt.spentUtxos   || []).filter((u: any) => u.owner === address);
          const outToMe    = (evt.createdUtxos || []).filter((u: any) => u.owner === address);
          const otherIn    = (evt.spentUtxos   || []).filter((u: any) => u.owner !== address);
          const otherOut   = (evt.createdUtxos || []).filter((u: any) => u.owner !== address);

          const totalIn  = inFromMe.reduce((s: number, u: any) => s + Number(u.value), 0);
          const totalOut = outToMe.reduce((s: number, u: any) => s + Number(u.value), 0);
          const netRaw   = totalOut - totalIn;

          transactions.push({
            txId: evt.transaction?.id,
            txHash: evt.transaction?.hash,
            timestamp: evt.transaction?.block?.timestamp ? new Date(parseInt(evt.transaction.block.timestamp)).toISOString() : null,
            status: evt.transaction?.transactionResult?.status,
            type: isSender && isReceiver ? 'self' : isSender ? 'sent' : 'received',
            netAmountRaw: netRaw.toString(),
            netAmount: netRaw / 1_000_000,
            netFormatted: `${netRaw >= 0 ? '+' : ''}${(netRaw / 1_000_000).toFixed(6)} NIGHT`,
            counterparties: {
              senders:   [...new Set(otherIn.map((u: any) => u.owner))],
              receivers: [...new Set(otherOut.map((u: any) => u.owner))],
            },
            myInputs:  inFromMe.map((u: any) => ({ value: u.value, night: Number(u.value) / 1_000_000, intentHash: u.intentHash, outputIndex: u.outputIndex })),
            myOutputs: outToMe.map((u: any)  => ({ value: u.value, night: Number(u.value) / 1_000_000, intentHash: u.intentHash, outputIndex: u.outputIndex, registeredForDust: u.registeredForDustGeneration })),
            allInputs:  (evt.spentUtxos   || []).map((u: any) => ({ from: u.owner, value: u.value, night: Number(u.value) / 1_000_000, tokenType: u.tokenType })),
            allOutputs: (evt.createdUtxos || []).map((u: any) => ({ to: u.owner,   value: u.value, night: Number(u.value) / 1_000_000, tokenType: u.tokenType, outputIndex: u.outputIndex })),
          });
          resetIdle();
        } else if (evt.type === 'UnshieldedTransactionsProgress') {
          progressSeen = true;
          resetIdle();
        }
      } else if (msg.type === 'error') {
        clearTimeout(hardTimeout);
        if (idleTimer) clearTimeout(idleTimer);
        try { ws.close(); } catch {}
        reject(new Error(`Indexer error: ${JSON.stringify(msg.payload)}`));
      } else if (msg.type === 'complete') {
        finish();
      }
    });
    ws.on('error', (err: any) => { clearTimeout(hardTimeout); if (idleTimer) clearTimeout(idleTimer); reject(err); });
  });
}

export async function getTransaction(txHash: string) {
  const cfg = activeNetwork();

  // Try with hash and identifier
  for (const field of ['hash', 'identifier']) {
    const query = `{ transactions(offset: {${field}:"${txHash}"}) { hash block { height timestamp } unshieldedCreatedOutputs { owner value tokenType outputIndex } unshieldedSpentOutputs { owner value tokenType } contractActions { address } } }`;
    const result: any = await fetch(cfg.indexerHttp, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    }).then(r => r.json());

    if (result.data?.transactions?.length > 0) {
      const tx = result.data.transactions[0];
      return {
        txHash: tx.hash,
        blockHeight: tx.block?.height,
        timestamp: tx.block?.timestamp ? new Date(parseInt(tx.block.timestamp)).toISOString() : null,
        inputs: (tx.unshieldedSpentOutputs || []).map((o: any) => ({
          from: o.owner,
          value: o.value,
          night: Number(o.value) / 1_000_000,
          tokenType: o.tokenType,
        })),
        outputs: (tx.unshieldedCreatedOutputs || []).map((o: any) => ({
          to: o.owner,
          value: o.value,
          night: Number(o.value) / 1_000_000,
          tokenType: o.tokenType,
          outputIndex: o.outputIndex,
        })),
        contractActions: (tx.contractActions || []).map((a: any) => a.address),
      };
    }
  }

  throw new Error('Transaction not found');
}

export async function getTransactionHistory(seedOrAddress: string) {
  // Always resolve to an unshielded address and fetch the full history from
  // the indexer. No wallet sync needed, full history (sent + received).
  let unshieldedAddress: string;
  if (/^mn_addr_/.test(seedOrAddress)) {
    unshieldedAddress = seedOrAddress;
  } else if (/^mn_shield-addr_/.test(seedOrAddress)) {
    // Shielded address alone doesn't reveal the unshielded one — needs the seed.
    const knownSeed = walletManager.getSeedForAddress(seedOrAddress);
    if (!knownSeed) throw new Error('shielded address is not in watch list; pass a seed or unshielded address');
    unshieldedAddress = getWalletInfo(knownSeed).unshieldedAddress;
  } else {
    // Treat as a seed
    unshieldedAddress = getWalletInfo(seedOrAddress).unshieldedAddress;
  }
  return getAddressTransactions(unshieldedAddress);
}

// ---- Legacy wallet-centric history (only currently-owned UTXOs grouped by intentHash) ----
// Kept for backward compatibility but no longer used by /api/wallet/transactions.
export async function getWalletScopedTransactionHistory(seedOrAddress: string) {
  const cfg = activeNetwork();
  const resolvedSeed = walletManager.getSeedForAddress(seedOrAddress) || seedOrAddress;
  const { ctx, cached } = await getWalletCtxFast(resolvedSeed);
  try {
    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    const info = getWalletInfo(resolvedSeed);
    const myAddress = info.unshieldedAddress;

    // Group UTXOs by intentHash (= transactions affecting this wallet)
    const txMap = new Map<string, { utxos: any[], ctime: string | null }>();
    for (const coin of state.unshielded.availableCoins) {
      const hash = coin.utxo.intentHash;
      if (!hash) continue;
      if (!txMap.has(hash)) txMap.set(hash, { utxos: [], ctime: null });
      const entry = txMap.get(hash)!;
      entry.utxos.push(coin);
      if (coin.meta?.ctime) entry.ctime = coin.meta.ctime;
    }

    // For each transaction: try indexer lookup, otherwise fall back to UTXO-based
    const transactions: any[] = [];
    for (const [hash, data] of txMap) {
      // Try indexer lookup for full FROM/TO details
      let indexerTx: any = null;
      try { indexerTx = await getTransaction(hash); } catch {}

      if (indexerTx) {
        const isSender = indexerTx.inputs.some((o: any) => o.from === myAddress);
        const isReceiver = indexerTx.outputs.some((o: any) => o.to === myAddress);
        const totalIn = indexerTx.inputs.filter((o: any) => o.from === myAddress).reduce((s: number, o: any) => s + o.night, 0);
        const totalOut = indexerTx.outputs.filter((o: any) => o.to === myAddress).reduce((s: number, o: any) => s + o.night, 0);
        const netAmount = totalOut - totalIn;

        transactions.push({
          intentHash: hash,
          txHash: indexerTx.txHash,
          type: isSender && isReceiver ? 'self' : isSender ? 'sent' : 'received',
          netAmount,
          netFormatted: `${netAmount >= 0 ? '+' : ''}${netAmount.toFixed(6)} NIGHT`,
          timestamp: indexerTx.timestamp || data.ctime,
          blockHeight: indexerTx.blockHeight,
          inputs: indexerTx.inputs,
          outputs: indexerTx.outputs,
        });
      } else {
        // Fallback: UTXO data only (no indexer match)
        const totalReceived = data.utxos.reduce((s: number, c: any) => s + Number(c.utxo.value) / 1_000_000, 0);
        transactions.push({
          intentHash: hash,
          type: 'received',
          netAmount: totalReceived,
          netFormatted: `+${totalReceived.toFixed(6)} NIGHT`,
          timestamp: data.ctime,
          utxos: data.utxos.map((c: any) => ({
            value: c.utxo.value?.toString(),
            night: Number(c.utxo.value) / 1_000_000,
            outputNo: c.utxo.outputNo,
          })),
          note: 'Details limited — transaction not found in indexer (e.g. airdrop/genesis)',
        });
      }
    }

    // Most recent first
    transactions.sort((a, b) => {
      const ta = a.timestamp ? new Date(a.timestamp).getTime() : 0;
      const tb = b.timestamp ? new Date(b.timestamp).getTime() : 0;
      return tb - ta;
    });

    return {
      address: myAddress,
      transactionCount: transactions.length,
      transactions,
    };
  } finally {
    if (!cached) await ctx.facade.stop();
  }
}

// ================================================================
// Collection + Mint (separate operations)
// ================================================================

export async function createCollection(params: {
  seed?: string;       // Optional: if null, a new wallet is generated
  collection: string;
  symbol: string;
  transferable?: boolean;  // default: true
  image?: string;          // optional collection-level image URI
  mediaType?: string;      // optional MIME type for the collection image
  dustSeed?: string;
}) {
  const cfg = activeNetwork();
  const transferable = params.transferable !== false;
  const image = params.image || '';
  const mediaType = params.mediaType || '';

  checkLen('collection', params.collection);
  checkLen('symbol', params.symbol);
  checkLen('image', image);
  checkLen('mediaType', mediaType);

  // Generate seed or use existing one
  const seed = params.seed || (await import('node:crypto')).randomBytes(64).toString('hex');
  const walletInfo = getWalletInfo(seed);

  const contractModule = await import(pathToFileURL(path.join(CONTRACT_PATH, 'contract', 'index.js')).href);
  const compiledContract = CompiledContract.make('nmkr-nft', contractModule.Contract).pipe(
    CompiledContract.withVacantWitnesses,
    CompiledContract.withCompiledFileAssets(path.join(CONTRACT_PATH, 'keys')),
  );

  // Owner only supplies its coinPublicKey (identity); fees come from dustSeed.
  // Fast context is enough — avoids hanging on a full shielded sync.
  const { ctx, cached } = await getWalletCtxFast(seed);
  const { dustCtx, dustCached } = await resolveDustCtx(params.dustSeed, seed);
  try {
    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    const coinPublicKey = state.shielded.coinPublicKey.toHexString();
    const ownerPubKey = { bytes: Buffer.from(coinPublicKey, 'hex') };

    const bridge = await createProviderBridge(ctx, dustCtx);
    const zkConfigProvider = new NodeZkConfigProvider(CONTRACT_PATH);
    const providers = {
      privateStateProvider: levelPrivateStateProvider({
        privateStateStoreName: `nft-collection-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`,
        privateStoragePasswordProvider: () => Promise.resolve(process.env.PRIVATE_STATE_PASSWORD || 'Midnight-NFT-Local-Dev-2026!'),
        accountId: coinPublicKey.substring(0, 32),
      }),
      publicDataProvider: indexerPublicDataProvider(cfg.indexerHttp, cfg.indexerWs),
      zkConfigProvider,
      proofProvider: httpClientProofProvider(cfg.proofServer, zkConfigProvider),
      walletProvider: bridge.walletProvider,
      midnightProvider: bridge.midnightProvider,
      config: { networkId: ACTIVE_NETWORK.networkId, ttlSeconds: TX_TTL_SECONDS },
    };

    const deployed = await deployContract(providers, {
      compiledContract,
      privateStateId: 'nftPrivateState',
      initialPrivateState: {},
      args: [params.collection, params.symbol, ownerPubKey, transferable, image, mediaType],
    });

    return {
      contractAddress: deployed.deployTxData.public.contractAddress,
      txHash: (deployed as any).deployTxData?.public?.txHash,
      txId: (deployed as any).deployTxData?.public?.txId,
      blockHeight: (deployed as any).deployTxData?.public?.blockHeight,
      ownerSeed: seed,
      ownerCoinPublicKey: coinPublicKey,
      unshieldedAddress: walletInfo.unshieldedAddress,
      collection: params.collection,
      image,
      mediaType,
      symbol: params.symbol,
    };
  } finally {
    if (!cached) await ctx.facade.stop();
    if (dustCtx && !dustCached) await dustCtx.facade.stop();
  }
}

export async function mintNft(params: {
  ownerSeed: string;
  contractAddress?: string;  // if null -> create new collection
  uri: string;
  name: string;
  image?: string;            // optional per-token image URI
  mediaType?: string;        // optional MIME type
  toCoinPublicKey?: string;
  toShieldedAddress?: string;
  collection?: string;       // only when creating a new collection
  symbol?: string;           // only when creating a new collection
  transferable?: boolean;    // only when creating a new collection (default true)
  collectionImage?: string;     // only when creating a new collection
  collectionMediaType?: string; // only when creating a new collection
  dustSeed?: string;
}) {
  if (!params.name) throw new Error('name is required');
  const cfg = activeNetwork();

  checkLen('name', params.name);
  checkLen('uri', params.uri);
  checkLen('image', params.image || '');
  checkLen('mediaType', params.mediaType || '');

  // If no contractAddress -> automatically create a new collection
  if (!params.contractAddress) {
    const result = await deployAndMintNft({
      seed: params.ownerSeed,
      toCoinPublicKey: params.toCoinPublicKey,
      toShieldedAddress: params.toShieldedAddress,
      uri: params.uri,
      name: params.name,
      image: params.image,
      mediaType: params.mediaType,
      collection: params.collection || 'MidnightNFT',
      symbol: params.symbol || 'MNFT',
      transferable: params.transferable,
      collectionImage: params.collectionImage,
      collectionMediaType: params.collectionMediaType,
      dustSeed: params.dustSeed,
    });
    return { ...result, newCollection: true };
  }

  // Mint on existing contract
  const resolvedTo = resolveToCoinPublicKey(params.toCoinPublicKey, params.toShieldedAddress);

  const contractModule = await import(pathToFileURL(path.join(CONTRACT_PATH, 'contract', 'index.js')).href);
  const compiledContract = CompiledContract.make('nmkr-nft', contractModule.Contract).pipe(
    CompiledContract.withVacantWitnesses,
    CompiledContract.withCompiledFileAssets(path.join(CONTRACT_PATH, 'keys')),
  );

  // Owner only supplies its coinPublicKey (identity); fees come from dustSeed.
  // Fast context (unshielded-ready) is enough — no full shielded sync needed,
  // so this doesn't hang when the owner wallet isn't fully synced.
  const { ctx, cached } = await getWalletCtxFast(params.ownerSeed);
  const { dustCtx, dustCached } = await resolveDustCtx(params.dustSeed, params.ownerSeed);
  try {
    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    const coinPublicKey = state.shielded.coinPublicKey.toHexString();
    const ownerPubKey = { bytes: Buffer.from(coinPublicKey, 'hex') };
    const mintTo = resolvedTo
      ? { bytes: Buffer.from(resolvedTo, 'hex') }
      : ownerPubKey;

    const bridge = await createProviderBridge(ctx, dustCtx);
    const zkConfigProvider = new NodeZkConfigProvider(CONTRACT_PATH);

    const { findDeployedContract } = await import('@midnight-ntwrk/midnight-js-contracts');
    const providers = {
      privateStateProvider: levelPrivateStateProvider({
        privateStateStoreName: `nft-mint-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`,
        privateStoragePasswordProvider: () => Promise.resolve(process.env.PRIVATE_STATE_PASSWORD || 'Midnight-NFT-Local-Dev-2026!'),
        accountId: coinPublicKey.substring(0, 32),
      }),
      publicDataProvider: indexerPublicDataProvider(cfg.indexerHttp, cfg.indexerWs),
      zkConfigProvider,
      proofProvider: httpClientProofProvider(cfg.proofServer, zkConfigProvider),
      walletProvider: bridge.walletProvider,
      midnightProvider: bridge.midnightProvider,
      config: { networkId: ACTIVE_NETWORK.networkId, ttlSeconds: TX_TTL_SECONDS },
    };

    const contract = await findDeployedContract(providers, {
      compiledContract,
      contractAddress: params.contractAddress,
      privateStateId: 'nftPrivateState',
      initialPrivateState: {},
    });

    const tokenImage = params.image || '';
    const tokenMediaType = params.mediaType || '';
    const mintResult = await withRetry(ctx, () =>
      contract.callTx.mint(mintTo, params.uri, params.name, tokenImage, tokenMediaType),
    );

    return {
      contractAddress: params.contractAddress,
      tokenId: mintResult.private?.result?.toString() ?? '?',
      txHash: (mintResult as any).public?.txHash,
      txId: (mintResult as any).public?.txId,
      blockHeight: (mintResult as any).public?.blockHeight,
      owner: resolvedTo || coinPublicKey,
      uri: params.uri,
      name: params.name,
      image: tokenImage,
      mediaType: tokenMediaType,
      newCollection: false,
    };
  } finally {
    if (!cached) await ctx.facade.stop();
    if (dustCtx && !dustCached) await dustCtx.facade.stop();
  }
}

export async function mintBatchNft(params: {
  ownerSeed: string;
  contractAddress: string;
  items: Array<{
    name: string;
    uri: string;
    image?: string;
    mediaType?: string;
    toCoinPublicKey?: string;
    toShieldedAddress?: string;
  }>;
  dustSeed?: string;
}) {
  if (!params.contractAddress) throw new Error('contractAddress is required for mintBatch');
  if (!params.items || params.items.length === 0) throw new Error('items must contain at least one entry');
  const cfg = activeNetwork();

  // Validate all items up front
  for (const item of params.items) {
    if (!item.name) throw new Error('each item.name is required');
    if (!item.uri) throw new Error('each item.uri is required');
    checkLen('name', item.name);
    checkLen('uri', item.uri);
    checkLen('image', item.image || '');
    checkLen('mediaType', item.mediaType || '');
  }

  const contractModule = await import(pathToFileURL(path.join(CONTRACT_PATH, 'contract', 'index.js')).href);
  const compiledContract = CompiledContract.make('nmkr-nft', contractModule.Contract).pipe(
    CompiledContract.withVacantWitnesses,
    CompiledContract.withCompiledFileAssets(path.join(CONTRACT_PATH, 'keys')),
  );

  // Owner only supplies its coinPublicKey (identity); fees come from dustSeed.
  // Fast context (unshielded-ready) is enough — no full shielded sync needed,
  // so this doesn't hang when the owner wallet isn't fully synced.
  const { ctx, cached } = await getWalletCtxFast(params.ownerSeed);
  const { dustCtx, dustCached } = await resolveDustCtx(params.dustSeed, params.ownerSeed);
  try {
    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    const coinPublicKey = state.shielded.coinPublicKey.toHexString();
    const ownerPubKey = { bytes: Buffer.from(coinPublicKey, 'hex') };

    const bridge = await createProviderBridge(ctx, dustCtx);
    const zkConfigProvider = new NodeZkConfigProvider(CONTRACT_PATH);

    const { findDeployedContract, withContractScopedTransaction } =
      await import('@midnight-ntwrk/midnight-js-contracts');
    const providers = {
      privateStateProvider: levelPrivateStateProvider({
        privateStateStoreName: `nft-batch-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`,
        privateStoragePasswordProvider: () => Promise.resolve(process.env.PRIVATE_STATE_PASSWORD || 'Midnight-NFT-Local-Dev-2026!'),
        accountId: coinPublicKey.substring(0, 32),
      }),
      publicDataProvider: indexerPublicDataProvider(cfg.indexerHttp, cfg.indexerWs),
      zkConfigProvider,
      proofProvider: httpClientProofProvider(cfg.proofServer, zkConfigProvider),
      walletProvider: bridge.walletProvider,
      midnightProvider: bridge.midnightProvider,
      config: { networkId: ACTIVE_NETWORK.networkId, ttlSeconds: TX_TTL_SECONDS },
    };

    const contract = await findDeployedContract(providers, {
      compiledContract,
      contractAddress: params.contractAddress,
      privateStateId: 'nftPrivateState',
      initialPrivateState: {},
    });

    // Resolve all recipients up front
    const resolved = params.items.map((item) => {
      const r = resolveToCoinPublicKey(item.toCoinPublicKey, item.toShieldedAddress);
      return r ? { bytes: Buffer.from(r, 'hex') } : ownerPubKey;
    });

    // Per-call results captured inside the scope
    const callResults: Array<{ tokenId: string; result: any }> = [];

    const finalized = await (withContractScopedTransaction as any)(
      providers,
      async (txCtx: any) => {
        for (let i = 0; i < params.items.length; i++) {
          const item = params.items[i];
          // First argument must be the txCtx — that's how callTx routes the
          // call through the scoped transaction instead of submitting directly.
          const r = await (contract.callTx as any).mint(
            txCtx,
            resolved[i],
            item.uri,
            item.name,
            item.image || '',
            item.mediaType || '',
          );
          callResults.push({
            tokenId: r.private?.result?.toString() ?? '?',
            result: r,
          });
        }
      },
      { scopeName: `mintBatch-${params.items.length}` },
    );

    return {
      contractAddress: params.contractAddress,
      txHash: (finalized as any)?.public?.txHash ?? null,
      mintedCount: callResults.length,
      tokens: callResults.map((c, i) => ({
        tokenId: c.tokenId,
        name: params.items[i].name,
        uri: params.items[i].uri,
        image: params.items[i].image || '',
        mediaType: params.items[i].mediaType || '',
        owner: params.items[i].toCoinPublicKey
          ?? (params.items[i].toShieldedAddress ? resolveToCoinPublicKey(undefined, params.items[i].toShieldedAddress) : null)
          ?? coinPublicKey,
      })),
    };
  } finally {
    if (!cached) await ctx.facade.stop();
    if (dustCtx && !dustCached) await dustCtx.facade.stop();
  }
}

export async function transferNft(params: {
  ownerSeed: string;
  contractAddress: string;
  tokenId: string;
  toCoinPublicKey?: string;
  toShieldedAddress?: string;
  dustSeed?: string;
}) {
  const cfg = activeNetwork();
  const resolvedTo = resolveToCoinPublicKey(params.toCoinPublicKey, params.toShieldedAddress);
  if (!resolvedTo) throw new Error('Either toCoinPublicKey or toShieldedAddress is required');

  const contractModule = await import(pathToFileURL(path.join(CONTRACT_PATH, 'contract', 'index.js')).href);
  const compiledContract = CompiledContract.make('nmkr-nft', contractModule.Contract).pipe(
    CompiledContract.withVacantWitnesses,
    CompiledContract.withCompiledFileAssets(path.join(CONTRACT_PATH, 'keys')),
  );

  // Owner only supplies its coinPublicKey (identity); fees come from dustSeed.
  // Fast context (unshielded-ready) is enough — no full shielded sync needed,
  // so this doesn't hang when the owner wallet isn't fully synced.
  const { ctx, cached } = await getWalletCtxFast(params.ownerSeed);
  const { dustCtx, dustCached } = await resolveDustCtx(params.dustSeed, params.ownerSeed);
  try {
    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    const coinPublicKey = state.shielded.coinPublicKey.toHexString();

    const bridge = await createProviderBridge(ctx, dustCtx);
    const zkConfigProvider = new NodeZkConfigProvider(CONTRACT_PATH);

    const { findDeployedContract } = await import('@midnight-ntwrk/midnight-js-contracts');
    const providers = {
      privateStateProvider: levelPrivateStateProvider({
        privateStateStoreName: `nft-transfer-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`,
        privateStoragePasswordProvider: () => Promise.resolve(process.env.PRIVATE_STATE_PASSWORD || 'Midnight-NFT-Local-Dev-2026!'),
        accountId: coinPublicKey.substring(0, 32),
      }),
      publicDataProvider: indexerPublicDataProvider(cfg.indexerHttp, cfg.indexerWs),
      zkConfigProvider,
      proofProvider: httpClientProofProvider(cfg.proofServer, zkConfigProvider),
      walletProvider: bridge.walletProvider,
      midnightProvider: bridge.midnightProvider,
      config: { networkId: ACTIVE_NETWORK.networkId, ttlSeconds: TX_TTL_SECONDS },
    };

    const contract = await findDeployedContract(providers, {
      compiledContract,
      contractAddress: params.contractAddress,
      privateStateId: 'nftPrivateState',
      initialPrivateState: {},
    });

    const transferTo = { bytes: Buffer.from(resolvedTo, 'hex') };
    const tokenIdBigInt = BigInt(params.tokenId);

    await contract.callTx.transfer(transferTo, tokenIdBigInt);

    return {
      contractAddress: params.contractAddress,
      tokenId: params.tokenId,
      from: coinPublicKey,
      to: resolvedTo,
    };
  } finally {
    if (!cached) await ctx.facade.stop();
    if (dustCtx && !dustCached) await dustCtx.facade.stop();
  }
}

// ================================================================
// Approve / Burn helpers
// ================================================================

// Internal helper: connect to a deployed contract, then call a circuit on it.
// Returns whatever the circuit returned via mintResult.public.result.
async function callContract<T>(
  ownerSeed: string,
  contractAddress: string,
  fn: (contract: any) => Promise<T>,
  dustSeed?: string,
): Promise<{ result: T; coinPublicKey: string }> {
  const cfg = activeNetwork();
  const contractModule = await import(pathToFileURL(path.join(CONTRACT_PATH, 'contract', 'index.js')).href);
  const compiledContract = CompiledContract.make('nmkr-nft', contractModule.Contract).pipe(
    CompiledContract.withVacantWitnesses,
    CompiledContract.withCompiledFileAssets(path.join(CONTRACT_PATH, 'keys')),
  );

  const { ctx, cached } = await getWalletCtx(ownerSeed);
  const { dustCtx, dustCached } = await resolveDustCtx(dustSeed, ownerSeed);
  try {
    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    const coinPublicKey = state.shielded.coinPublicKey.toHexString();

    const bridge = await createProviderBridge(ctx, dustCtx);
    const zkConfigProvider = new NodeZkConfigProvider(CONTRACT_PATH);
    const { findDeployedContract } = await import('@midnight-ntwrk/midnight-js-contracts');
    const providers = {
      privateStateProvider: levelPrivateStateProvider({
        privateStateStoreName: `nft-call-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`,
        privateStoragePasswordProvider: () => Promise.resolve(process.env.PRIVATE_STATE_PASSWORD || 'Midnight-NFT-Local-Dev-2026!'),
        accountId: coinPublicKey.substring(0, 32),
      }),
      publicDataProvider: indexerPublicDataProvider(cfg.indexerHttp, cfg.indexerWs),
      zkConfigProvider,
      proofProvider: httpClientProofProvider(cfg.proofServer, zkConfigProvider),
      walletProvider: bridge.walletProvider,
      midnightProvider: bridge.midnightProvider,
      config: { networkId: ACTIVE_NETWORK.networkId, ttlSeconds: TX_TTL_SECONDS },
    };

    const contract = await findDeployedContract(providers, {
      compiledContract,
      contractAddress,
      privateStateId: 'nftPrivateState',
      initialPrivateState: {},
    });

    const result = await withRetry(ctx, () => fn(contract));
    return { result, coinPublicKey };
  } finally {
    if (!cached) await ctx.facade.stop();
    if (dustCtx && !dustCached) await dustCtx.facade.stop();
  }
}

// Approve a single spender for ONE specific token. Subsequent transfer() by
// the approved spender is allowed even though they don't own the token.
export async function approveNft(params: {
  ownerSeed: string;
  contractAddress: string;
  tokenId: string;
  toCoinPublicKey?: string;
  toShieldedAddress?: string;
  dustSeed?: string;
}) {
  const cfg = activeNetwork();
  const resolvedTo = resolveToCoinPublicKey(params.toCoinPublicKey, params.toShieldedAddress);
  if (!resolvedTo) throw new Error('Either toCoinPublicKey or toShieldedAddress is required');

  const { coinPublicKey } = await callContract(params.ownerSeed, params.contractAddress, async (contract) => {
    const approveTo = { bytes: Buffer.from(resolvedTo, 'hex') };
    return contract.callTx.approve(approveTo, BigInt(params.tokenId));
  }, params.dustSeed);

  return {
    contractAddress: params.contractAddress,
    tokenId: params.tokenId,
    owner: coinPublicKey,
    approved: resolvedTo,
  };
}

// Approve / revoke an operator for ALL tokens of the caller in this collection.
export async function setApprovalForAllNft(params: {
  ownerSeed: string;
  contractAddress: string;
  operatorCoinPublicKey?: string;
  operatorShieldedAddress?: string;
  approved: boolean;
  dustSeed?: string;
}) {
  const cfg = activeNetwork();
  const resolvedOperator = resolveToCoinPublicKey(params.operatorCoinPublicKey, params.operatorShieldedAddress);
  if (!resolvedOperator) throw new Error('Either operatorCoinPublicKey or operatorShieldedAddress is required');

  const { coinPublicKey } = await callContract(params.ownerSeed, params.contractAddress, async (contract) => {
    const operator = { bytes: Buffer.from(resolvedOperator, 'hex') };
    return contract.callTx.setApprovalForAll(operator, params.approved);
  }, params.dustSeed);

  return {
    contractAddress: params.contractAddress,
    owner: coinPublicKey,
    operator: resolvedOperator,
    approved: params.approved,
  };
}

/**
 * Build an UNSEALED mint transaction — proven and signed by the contract
 * owner, but NOT balanced and NOT submitted. Returns hex of a
 * Transaction<SignatureEnabled, Proof, PreBinding> that a dApp-connector
 * wallet can balance via `balanceUnsealedTransaction()` and then submit.
 *
 * Use case: atomic "user pays + server mints" flow. The server prepares
 * this tx, the user's wallet adds NIGHT inputs / dust / signatures and
 * submits — both succeed or both fail.
 */
export async function buildUnsealedMintTx(params: {
  ownerSeed: string;
  contractAddress: string;
  name: string;
  uri: string;
  image?: string;
  mediaType?: string;
  toCoinPublicKey?: string;
  toShieldedAddress?: string;
  /**
   * Optional: NIGHT outputs to be added to the same atomic transaction.
   * The user's wallet will add inputs covering these via
   * balanceUnsealedTransaction. Address must be a bech32m unshielded
   * address (`mn_addr_<network>1...`).
   */
  nightRecipients?: Array<{ address: string; amountRaw: string }>;
  /**
   * Experimental: instead of placing the NIGHT outputs inside the mint
   * intent's guaranteedUnshieldedOffer (where they are silently dropped
   * because the mint circuit does not declare unshieldedOutputs), build
   * a SECOND Intent that carries only the NIGHT transfer and attach it
   * to the same unproven transaction under a different segment id.
   */
  nightAsSeparateIntent?: boolean;
}) {
  if (!params.contractAddress) throw new Error('contractAddress is required');
  if (!params.name) throw new Error('name is required');
  if (!params.uri) throw new Error('uri is required');
  checkLen('name', params.name);
  checkLen('uri', params.uri);
  checkLen('image', params.image || '');
  checkLen('mediaType', params.mediaType || '');

  // Auto-retry: if the first attempt fails with an SDK error that *might*
  // be caused by a stale wallet-state cache (Left, getOrThrow, ctor,
  // restore), wipe the on-disk cache file for this owner seed and the
  // RAM-cached managed wallet, then retry once with a fresh full sync.
  // The retry adds minutes (cold sync) so we only run it for these
  // specific error patterns.
  try {
    return await runBuildUnsealedMintTx(params);
  } catch (err: any) {
    const looksCacheRelated = /getOrThrow|Left|ctor|restore|fromString|decode/i.test(err?.message ?? '');
    if (!looksCacheRelated) throw err;
    console.warn(`[buildUnsealedMintTx] first attempt failed (${err.message}). Clearing cache and retrying once …`);
    try {
      const cacheFile = path.join(STATE_CACHE_DIR, `${params.ownerSeed.substring(0, 16)}.json`);
      if (fs.existsSync(cacheFile)) {
        fs.unlinkSync(cacheFile);
        console.warn(`[buildUnsealedMintTx] deleted disk cache: ${cacheFile}`);
      } else {
        console.warn(`[buildUnsealedMintTx] no disk cache file at ${cacheFile} — retrying anyway`);
      }
    } catch (e: any) {
      console.warn(`[buildUnsealedMintTx] cache delete failed: ${e.message}`);
    }
    return await runBuildUnsealedMintTx(params);
  }
}

async function runBuildUnsealedMintTx(params: {
  ownerSeed: string;
  contractAddress: string;
  name: string;
  uri: string;
  image?: string;
  mediaType?: string;
  toCoinPublicKey?: string;
  toShieldedAddress?: string;
  nightRecipients?: Array<{ address: string; amountRaw: string }>;
  nightAsSeparateIntent?: boolean;
}) {
  // Ensure the SDK's global network ID is set even if no wallet sync has
  // run yet (fresh server start without watched-wallets path).
  const cfg0 = activeNetwork();
  try { setNetworkId(cfg0.networkId as any); } catch {}
  const activeNetId = getNetworkId();
  console.log('[buildUnsealedMintTx] start', {
    network: activeNetId,
    contractAddress: params.contractAddress,
    contractAddrLen: params.contractAddress.length,
    name: params.name,
    toShieldedAddress: params.toShieldedAddress?.slice(0, 35) + '…',
    nightRecipients: params.nightRecipients?.map(r => ({ addr: r.address.slice(0, 35) + '…', amountRaw: r.amountRaw })),
  });

  // Resolve the buyer address — wrap so we can surface bech32m errors clearly.
  let resolvedTo: string | undefined;
  try {
    resolvedTo = resolveToCoinPublicKey(params.toCoinPublicKey, params.toShieldedAddress);
  } catch (err: any) {
    console.error('[buildUnsealedMintTx] failed to resolve buyer address', {
      network: activeNetId,
      toShieldedAddress: params.toShieldedAddress,
      toCoinPublicKey: params.toCoinPublicKey,
      err: err.message,
    });
    throw new Error(`buyer address decode failed (network=${activeNetId}): ${err.message}`);
  }

  // Wrap each SDK step so the user-facing error names the failing stage
  // instead of just "getOrThrow called on a Left".
  async function step<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    console.log(`[buildUnsealedMintTx] step START ${name}`);
    try {
      const out = await fn();
      console.log(`[buildUnsealedMintTx] step OK    ${name}`);
      return out;
    } catch (err: any) {
      console.error(`[buildUnsealedMintTx] step FAIL  ${name}: ${err.message}`);
      throw new Error(`[${name}] ${err.message}`, { cause: err });
    }
  }

  const cfg = activeNetwork();

  const contractModule = await step('import contract module', () =>
    import(pathToFileURL(path.join(CONTRACT_PATH, 'contract', 'index.js')).href));
  const compiledContract = await step('compile contract', () =>
    CompiledContract.make('nmkr-nft', contractModule.Contract).pipe(
      CompiledContract.withVacantWitnesses,
      CompiledContract.withCompiledFileAssets(path.join(CONTRACT_PATH, 'keys')),
    )) as any;

  const { ctx, cached } = await step('getWalletCtx (restore owner wallet)',
    () => getWalletCtx(params.ownerSeed));
  try {
    const state: any = await step('read wallet state',
      () => Rx.firstValueFrom(ctx.facade.state()));
    const coinPublicKey = state.shielded.coinPublicKey.toHexString();
    const ownerPubKey = { bytes: Buffer.from(coinPublicKey, 'hex') };
    const mintTo = resolvedTo ? { bytes: Buffer.from(resolvedTo, 'hex') } : ownerPubKey;

    const bridge = await step('createProviderBridge', () => createProviderBridge(ctx));
    const zkConfigProvider = new NodeZkConfigProvider(CONTRACT_PATH);
    const proofProvider = httpClientProofProvider(cfg.proofServer, zkConfigProvider);

    const { createUnprovenCallTx, createCallTxOptions } = await step(
      'import @midnight-ntwrk/midnight-js-contracts',
      () => import('@midnight-ntwrk/midnight-js-contracts'));

    const privateStateProvider = levelPrivateStateProvider({
      privateStateStoreName: `nft-unsealed-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`,
      privateStoragePasswordProvider: () => Promise.resolve(process.env.PRIVATE_STATE_PASSWORD || 'Midnight-NFT-Local-Dev-2026!'),
      accountId: coinPublicKey.substring(0, 32),
    });
    (privateStateProvider as any).setContractAddress?.(params.contractAddress);
    // Our nmkr-nft contract has vacant witnesses → empty private state.
    // Seed the provider so createUnprovenCallTx finds something at that id.
    try { await (privateStateProvider as any).set?.('nftPrivateState', {}); } catch {}

    const providers = {
      privateStateProvider,
      publicDataProvider: indexerPublicDataProvider(cfg.indexerHttp, cfg.indexerWs),
      zkConfigProvider,
      proofProvider,
      walletProvider: bridge.walletProvider,
      midnightProvider: bridge.midnightProvider,
      config: { networkId: ACTIVE_NETWORK.networkId, ttlSeconds: TX_TTL_SECONDS },
    } as any;

    const callOptions = await step('createCallTxOptions', () => createCallTxOptions(
      compiledContract as any,
      'mint' as any,
      params.contractAddress,
      'nftPrivateState',
      undefined,
      [mintTo, params.uri, params.name, params.image || '', params.mediaType || ''] as any,
    ));

    // Deep diagnostic dump before the SDK call that has been blowing up
    // with "Cannot read properties of undefined (reading 'ctor')" — so we
    // see exactly what's missing on the failing host.
    try {
      const cc = compiledContract as any;
      const co = callOptions as any;
      console.log('[buildUnsealedMintTx] pre-createUnprovenCallTx state:', JSON.stringify({
        contractAddress: params.contractAddress,
        callOptions_keys: Object.keys(co || {}),
        callOptions_circuitName: co?.circuitId ?? co?.circuit ?? co?.name ?? co?.method ?? '(unknown)',
        compiledContract_keys: Object.keys(cc || {}),
        compiledContract_tag: cc?.tag ?? cc?.['Symbol(tag)'] ?? '(unknown)',
        compiledContract_hasCtor: typeof cc?.ctor !== 'undefined',
        compiledContract_circuits: cc?.circuits ? Object.keys(cc.circuits) : (cc?.contract?.impureCircuits ? Object.keys(cc.contract.impureCircuits) : '(none-visible)'),
        contractModule_keys: Object.keys((contractModule as any) || {}),
        contractModule_Contract_keys: contractModule?.Contract ? Object.keys(contractModule.Contract) : '(no Contract export)',
        contractModule_Contract_impure: contractModule?.Contract?.impureCircuits ? Object.keys(contractModule.Contract.impureCircuits) : '(no impureCircuits)',
      }, null, 2));
    } catch (dbgErr: any) {
      console.warn('[buildUnsealedMintTx] pre-call diagnostic failed:', dbgErr.message);
    }

    const unproven = await step('createUnprovenCallTx',
      () => createUnprovenCallTx(providers, callOptions as any));

    // Optionally add NIGHT outputs to the same intent — the user wallet
    // will balance these by adding inputs via balanceUnsealedTransaction.
    if (params.nightRecipients?.length) {
      const unprovenTx = unproven.private.unprovenTx as any;
      const intents = unprovenTx.intents as Map<number, any>;
      if (!intents || intents.size === 0) {
        throw new Error('unprovenTx has no intents — cannot add NIGHT outputs');
      }
      const [mintSegmentId, intent] = [...intents][0];
      const nightTokenType = (ledger as any).unshieldedToken().raw as string;
      const networkId = getNetworkId();
      console.log('[buildUnsealedMintTx] decoding nightRecipients', {
        networkId,
        count: params.nightRecipients.length,
        mintSegmentId,
        mode: params.nightAsSeparateIntent ? 'separate-intent' : 'mint-intent',
      });

      const newOutputs = params.nightRecipients.map((r, idx) => {
        let parsed;
        try {
          parsed = MidnightBech32m.parse(r.address);
        } catch (err: any) {
          throw new Error(`nightRecipients[${idx}] bech32m parse failed for "${r.address}": ${err.message}`);
        }
        let addr;
        try {
          addr = parsed.decode(UnshieldedAddress, networkId);
        } catch (err: any) {
          throw new Error(
            `nightRecipients[${idx}] address decode failed (network=${networkId}, addr-network=${parsed.network}): ${err.message}. ` +
            `The recipient address "${r.address}" is on the "${parsed.network}" Midnight network, ` +
            `but the API is running on "${networkId}". Set MIDNIGHT_NETWORK=${parsed.network} on the nmkr-midnight-api service.`,
          );
        }
        return {
          value: BigInt(r.amountRaw),
          owner: addr.hexString,
          type: nightTokenType,
        };
      });

      if (params.nightAsSeparateIntent) {
        // Build a SECOND Intent that only carries the NIGHT transfer —
        // no contract call. Goes on a different segmentId so it's a
        // distinct execution slot. Theory: an intent without a contract
        // call doesn't have an unshieldedOutputs-authorization check to
        // pass, so the outputs should survive prove + balance.
        const ttl = new Date(Date.now() + 30 * 60 * 1000); // 30 min TTL
        const transferIntent = (ledger as any).Intent.new(ttl);
        transferIntent.guaranteedUnshieldedOffer = (ledger as any).UnshieldedOffer.new(
          [], newOutputs, [],
        );
        // Pick a segmentId that's not already used by the mint intent.
        let newSegmentId = (typeof mintSegmentId === 'number' ? mintSegmentId : 0) + 1;
        while (intents.has(newSegmentId)) newSegmentId++;
        intents.set(newSegmentId, transferIntent);
        console.log('[buildUnsealedMintTx] separate transfer-only intent attached:', {
          mintSegmentId,
          transferSegmentId: newSegmentId,
          outputs: newOutputs.length,
          intentsAfter: [...intents.keys()],
        });
      } else {
        // Default: mutate the mint intent's guaranteedUnshieldedOffer.
        // Note: as discovered with tx af894bc9d5b5… these outputs are
        // dropped by prove/chain because the mint circuit does not
        // declare unshieldedOutputs in its ContractCallPrototype.
        const existing = intent.guaranteedUnshieldedOffer;
        const mergedInputs  = existing?.inputs    ?? [];
        const mergedOutputs = [...(existing?.outputs ?? []), ...newOutputs];
        const mergedSigs    = existing?.signatures ?? [];
        console.log('[buildUnsealedMintTx] intent.guaranteedUnshieldedOffer BEFORE mutate:', {
          existingOutputs: existing?.outputs?.length ?? 0,
          existingInputs:  existing?.inputs?.length ?? 0,
          newOutputsCount: newOutputs.length,
        });
        intent.guaranteedUnshieldedOffer = (ledger as any).UnshieldedOffer.new(
          mergedInputs, mergedOutputs, mergedSigs,
        );
        const after = intent.guaranteedUnshieldedOffer;
        console.log('[buildUnsealedMintTx] intent.guaranteedUnshieldedOffer AFTER mutate:', {
          outputs: after?.outputs?.length ?? 0,
          stuck: after?.outputs?.length === mergedOutputs.length,
        });
      }
    }

    // Prove (sends to proof-server)
    const provenTx = await step('proveTx (proof-server)',
      () => (proofProvider as any).proveTx(unproven.private.unprovenTx));

    // Serialize the proven (but unbalanced, unsigned-by-wallet) tx as hex
    const bytes: Uint8Array = provenTx.serialize();
    const hex = Buffer.from(bytes).toString('hex');

    return {
      contractAddress: params.contractAddress,
      unsealedTxHex: hex,
      bytes: bytes.length,
      // expose the tokenId the wallet WILL get when it submits, so the
      // client can show it preemptively
      tokenId: unproven.private.result?.toString() ?? null,
      mintTo: resolvedTo || coinPublicKey,
    };
  } finally {
    if (!cached) await ctx.facade.stop();
  }
}

/**
 * Build an unsealed pure NIGHT-transfer transaction (no contract call).
 * Server constructs a Transaction with a single Intent carrying only an
 * UnshieldedOffer of outputs (no inputs, no signatures). The buyer's
 * wallet is expected to add the input UTXOs, sign them, balance and
 * submit — same dance as buildUnsealedMintTx, just without the mint.
 *
 * Experiment: if 1AM's balanceUnsealedTransaction() does sign the
 * inputs it adds for a transfer-only intent, this gives us a NIGHT
 * payment as a single DAPP_SUBMIT_TRANSACTION (no MAKE_TRANSFER
 * pending artefact). If 1AM refuses to sign (because no contract call
 * is present), the outputs will be dropped on-chain and we know the
 * limitation is wallet-side.
 */
export async function buildUnsealedNightTransfer(params: {
  recipients: Array<{ address: string; amountRaw: string }>;
}) {
  if (!Array.isArray(params.recipients) || params.recipients.length === 0) {
    throw new Error('At least one recipient is required');
  }
  const cfg = activeNetwork();
  try { setNetworkId(cfg.networkId as any); } catch {}
  const networkId = getNetworkId();

  const nightTokenType = (ledger as any).unshieldedToken().raw as string;
  const newOutputs = params.recipients.map((r, idx) => {
    let parsed;
    try { parsed = MidnightBech32m.parse(r.address); }
    catch (err: any) { throw new Error(`recipients[${idx}] bech32m parse failed for "${r.address}": ${err.message}`); }
    let addr;
    try { addr = parsed.decode(UnshieldedAddress, networkId); }
    catch (err: any) {
      throw new Error(
        `recipients[${idx}] address decode failed (network=${networkId}, addr-network=${parsed.network}): ${err.message}.`,
      );
    }
    return {
      value: BigInt(r.amountRaw),
      owner: addr.hexString,
      type: nightTokenType,
    };
  });

  const ttl = new Date(Date.now() + 30 * 60 * 1000);
  const intent = (ledger as any).Intent.new(ttl);
  intent.guaranteedUnshieldedOffer = (ledger as any).UnshieldedOffer.new(
    [], newOutputs, [],
  );

  // Transaction.fromParts(networkId, guaranteed, fallible, intents-or-intent)
  // — see midnight-wallet/dust-wallet/src/Transacting.ts: passes single
  // Intent here (not a Map), which Ledger accepts.
  const unprovenTx = (ledger as any).Transaction.fromParts(networkId, undefined, undefined, intent);

  console.log('[buildUnsealedNightTransfer] built unproven tx', {
    networkId,
    recipients: params.recipients.length,
    totalRaw: newOutputs.reduce((s, o) => s + o.value, 0n).toString(),
    ttl: ttl.toISOString(),
  });

  // Ask the proof-server to lift the tx from proof-preimage to proof form.
  // For a pure transfer (no circuit) this is a deterministic transformation
  // — no ZK proving work. But the header format differs (`proof-preimage`
  // vs `proof`), and 1AM's balanceUnsealedTransaction rejects preimage.
  const zkConfigProvider = new NodeZkConfigProvider(CONTRACT_PATH);
  const proofProvider = httpClientProofProvider(cfg.proofServer, zkConfigProvider);
  const provenTx = await (proofProvider as any).proveTx(unprovenTx);

  console.log('[buildUnsealedNightTransfer] proven tx ready', {
    bytes: (provenTx.serialize?.() ?? new Uint8Array()).length,
  });

  const bytes: Uint8Array = provenTx.serialize();
  const hex = Buffer.from(bytes).toString('hex');

  return {
    unsealedTxHex: hex,
    bytes: bytes.length,
    recipients: params.recipients.map(r => ({
      address: r.address,
      amountRaw: String(r.amountRaw),
      amountNight: Number(BigInt(r.amountRaw)) / 1_000_000,
    })),
    totalRaw: newOutputs.reduce((s, o) => s + o.value, 0n).toString(),
  };
}

// Destroy a token. Only the current owner may call this.
export async function burnNft(params: {
  ownerSeed: string;
  contractAddress: string;
  tokenId: string;
  dustSeed?: string;
}) {
  const cfg = activeNetwork();
  const { coinPublicKey } = await callContract(params.ownerSeed, params.contractAddress, async (contract) => {
    return contract.callTx.burn(BigInt(params.tokenId));
  }, params.dustSeed);

  return {
    contractAddress: params.contractAddress,
    tokenId: params.tokenId,
    burnedBy: coinPublicKey,
  };
}

// ---- Provider Bridge (internal) ----

// Creates the provider bridge that midnight-js uses for balancing, signing and submitting.
// If a separate dustCtx is provided, its dust keys are used for fee payment instead of the
// main wallet's keys. This lets one wallet own/authorize the contract while another pays fees.
// The facade's acting protocol version (ledger 9 on a chain past the fork).
async function activeProtocolVersion(ctx: WalletContext) {
  const s: any = await Rx.firstValueFrom(ctx.facade.state());
  return s.activeProtocolVersion;
}

// Unwrap a FinalizedTx handle into the ledger-9 transaction Midnight.js wants back.
function unwrapFinalizedV9(finalized: any, active: any): ledger.FinalizedTransaction {
  const accepted = ProtocolVersion.epochOf(active, DefaultForkSchedule.v9);
  const unwrapped: any = (WalletTransaction as any).unwrapWithin(finalized, accepted);
  if (unwrapped._tag === 'Left') throw unwrapped.left;
  return unwrapped.right;
}

// Balance → sign → prove an UnboundTx handle. With a separate dust payer the
// owner balances shielded + unshielded only and the payer adds the dust fee
// (its spends are reverted if the tx is never submitted, see below).
async function balanceSignFinalize(
  ctx: WalletContext,
  dustCtx: WalletContext | undefined,
  unbound: any,
  ttl: Date,
  onDustTx: (tx: any) => void,
): Promise<any> {
  const signFn = (payload: Uint8Array) => ctx.unshieldedKeystore.signDataAsync(payload);
  if (!dustCtx) {
    const recipe = await (ctx.facade as any).balanceUnboundTransaction(unbound, { ttl });
    const signed = await (ctx.facade as any).signRecipe(recipe, signFn);
    return (ctx.facade as any).finalizeRecipe(signed);
  }
  const ownerRecipe = await (ctx.facade as any).balanceUnboundTransaction(unbound, {
    ttl, tokenKindsToBalance: ['shielded', 'unshielded'],
  });
  const toPay = [ownerRecipe.baseTransaction, ownerRecipe.balancingTransaction].filter(Boolean);
  const { transaction: dustTx } = await (dustCtx.facade as any).dust.balanceTransactions(toPay, ttl);
  onDustTx(dustTx);
  const merged = ownerRecipe.balancingTransaction
    ? await (ctx.facade as any).mergeUnprovenTransactions(ownerRecipe.balancingTransaction, dustTx)
    : dustTx;
  const recipe = { ...ownerRecipe, balancingTransaction: merged };
  const signed = await (ctx.facade as any).signRecipe(recipe, signFn);
  return (ctx.facade as any).finalizeRecipe(signed);
}

async function createProviderBridge(ctx: WalletContext, dustCtx?: WalletContext, trace: (s: string) => void = () => {}) {
  // We only need the owner's identity keys (coinPublicKey / encryptionPublicKey)
  // here — those are available immediately. Do NOT wait for a full `isSynced`
  // state: that hangs when the owner wallet isn't fully synced, and balancing
  // uses the live facade state at tx time anyway. Bounded by a timeout so we
  // never wait forever.
  const state: any = await Rx.firstValueFrom(
    ctx.facade.state().pipe(
      Rx.filter((s: any) => s?.shielded?.coinPublicKey),
      Rx.timeout(60_000),
    ),
  );
  // The dust payer books its dust while balancing, but the tx is submitted
  // through the OWNER facade, so the payer never learns when the node rejects
  // it. Remember the payer's dust tx and revert it when it does not make it on
  // chain, or the coins stay booked and every following mint fails with
  // "could not balance dust".
  let pendingDustTx: any = null;
  const revertPendingDust = async (why: string) => {
    if (!pendingDustTx || !dustCtx) return;
    const tx = pendingDustTx;
    pendingDustTx = null;
    try {
      await (dustCtx.facade as any).revertTransaction(tx, why);
      console.log(`[DustRevert] released dust of unsubmitted balancing tx (${why})`);
    } catch (e: any) {
      console.error(`[DustRevert] revert failed (${why}): ${e?.message || e}`);
    }
  };

  const walletProvider = createLedger9WalletProvider({
    getCoinPublicKey: () => state.shielded.coinPublicKey.toHexString(),
    getEncryptionPublicKey: () => state.shielded.encryptionPublicKey.toHexString(),
    async balanceTx(tx: any, ttl?: Date) {
      trace('contract proof done; balancing + fee proofs...');
      await revertPendingDust('re-balance');
      const active = await activeProtocolVersion(ctx);
      const unbound = WalletTransaction.adopt('Unbound', tx.deserialize({ v9: ledger.Transaction }), active);
      const expiry = ttl ?? new Date(Date.now() + 30 * 60 * 1000);
      try {
        const finalized = await balanceSignFinalize(ctx, dustCtx, unbound, expiry, (d) => { pendingDustTx = d; });
        trace('balanced + proved');
        return unwrapFinalizedV9(finalized, active);
      } catch (err: any) {
        await revertPendingDust(`balance/prove failed: ${String(err?.message || err).slice(0, 80)}`);
        throw err;
      }
    },
  } as any);

  const midnightProvider = createLedger9MidnightProvider(async (tx: any) => {
    const active = await activeProtocolVersion(ctx);
    const finalized = WalletTransaction.adopt('Finalized', tx.deserialize({ v9: ledger.Transaction }), active);
    try {
      trace('submitting...');
      const res = await ctx.facade.submitTransaction(finalized as any);
      trace('submitted');
      pendingDustTx = null;   // accepted — the dust is really spent
      return res as any;
    } catch (err: any) {
      await revertPendingDust(`submit failed: ${String(err?.message || err).slice(0, 80)}`);
      throw err;
    }
  });

  return {
    getCoinPublicKey: () => state.shielded.coinPublicKey.toHexString(),
    getEncryptionPublicKey: () => state.shielded.encryptionPublicKey.toHexString(),
    walletProvider,
    midnightProvider,
  };
}

// Step timing for the long write flows, so a hang shows where it sits.
function tracer(name: string) {
  const id = Math.random().toString(36).slice(2, 7);
  const t0 = Date.now();
  return (step: string) => {
    console.log(`[trace ${name} ${id}] +${((Date.now() - t0) / 1000).toFixed(1)}s ${step}`);
    reportTrace(name, step);
  };
}

// Helper: resolve optional dustSeed to a WalletContext
async function resolveDustCtx(dustSeed?: string, ownerSeed?: string): Promise<{ dustCtx: WalletContext | undefined; dustCached: boolean }> {
  if (dustSeed && dustSeed !== ownerSeed) {
    const { ctx, cached } = await getWalletCtx(dustSeed);
    return { dustCtx: ctx, dustCached: cached };
  }
  return { dustCtx: undefined, dustCached: true };
}

// ===================================================================
// MTS-format prototype (native shielded token + on-chain metadata map)
// Additive & isolated: deploys the nmkr-mts contract and mints one
// native-token NFT. Does NOT touch the existing nmkr-nft flow.
// ===================================================================
// The nmkr-mts contract as the ledger-8 toolchain built it (compact-runtime 0.16,
// imported as 'compact-runtime-ledger8'), with providers serving its artifacts.
async function legacyMtsContract(providers: any, cfg: NetworkConfig) {
  const dir = path.resolve(CONTRACT_PATH, '../../managed-ledger8/nmkr-mts');
  const mod = await import(pathToFileURL(path.join(dir, 'contract', 'index.js')).href);
  // The ledger-8 toolchain emitted no integrity manifest; these artifacts ship in this repo.
  const zk = new NodeZkConfigProvider(dir, { verify: 'require-if-present' } as any);
  return {
    contract: new mod.Contract({}),
    providers: { ...providers, zkConfigProvider: zk, proofProvider: httpClientProofProvider(cfg.proofServer, zk as any) },
  };
}

export async function deployAndMintMts(params: {
  seed: string;
  dustSeed?: string;
  collection?: string;
  name?: string;
  symbol?: string;
  description?: string;
  image?: string;
  mediaType?: string;
  toCoinPublicKey?: string;
  toShieldedAddress?: string;
  contractAddress?: string;   // if set -> mint into this existing MTS collection
}) {
  const cfg = activeNetwork();
  const MTS_PATH = path.join(path.dirname(CONTRACT_PATH), 'nmkr-mts');
  const resolvedTo = resolveToCoinPublicKey(params.toCoinPublicKey, params.toShieldedAddress);
  const collectionName = params.collection || 'NMKR MTS Test';
  const nftName = params.name || 'MTS Test NFT';
  const symbol = params.symbol || 'MTS';
  const description = params.description || '';
  const image = params.image || '';
  const mediaType = params.mediaType || '';

  const contractModule = await import(pathToFileURL(path.join(MTS_PATH, 'contract', 'index.js')).href);
  const compiledContract = CompiledContract.make('nmkr-mts', contractModule.Contract).pipe(
    CompiledContract.withVacantWitnesses,
    CompiledContract.withCompiledFileAssets(path.join(MTS_PATH, 'keys')),
  );

  const trace = tracer('mint');
  trace('owner wallet...');
  const { ctx, cached } = await getWalletCtxFast(params.seed);
  trace(`owner wallet ready (cached=${cached}); dust wallet...`);
  const { dustCtx, dustCached } = await resolveDustCtx(params.dustSeed, params.seed);
  trace(`dust wallet ready (${dustCtx ? `separate, cached=${dustCached}` : 'owner pays'})`);
  try {
    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    const coinPublicKey = state.shielded.coinPublicKey.toHexString();
    const ownerPubKey = { bytes: Buffer.from(coinPublicKey, 'hex') };
    const mintTo = resolvedTo ? { bytes: Buffer.from(resolvedTo, 'hex') } : ownerPubKey;

    // Native shielded token minting to an EXTERNAL recipient needs that recipient's
    // encryption public key. Extract it from the target shielded address and pass it
    // via additionalCoinEncPublicKeyMappings. Self-mint needs no mapping (the resolver
    // knows the wallet's own key).
    let encMappings: Map<string, string> | undefined = undefined;
    if (params.toShieldedAddress) {
      const r = resolveShieldedAddress(params.toShieldedAddress);
      encMappings = new Map([[r.coinPublicKey, r.encryptionPublicKey]]);
    }

    const bridge = await createProviderBridge(ctx, dustCtx, trace);
    trace('provider bridge ready');
    const zkConfigProvider = new NodeZkConfigProvider(MTS_PATH);
    const providers = {
      privateStateProvider: levelPrivateStateProvider({
        privateStateStoreName: `mts-state-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`,
        privateStoragePasswordProvider: () => Promise.resolve(process.env.PRIVATE_STATE_PASSWORD || 'Midnight-NFT-Local-Dev-2026!'),
        accountId: coinPublicKey.substring(0, 32),
      }),
      publicDataProvider: indexerPublicDataProvider(cfg.indexerHttp, cfg.indexerWs),
      zkConfigProvider,
      proofProvider: httpClientProofProvider(cfg.proofServer, zkConfigProvider),
      walletProvider: bridge.walletProvider,
      midnightProvider: bridge.midnightProvider,
      config: { networkId: ACTIVE_NETWORK.networkId, ttlSeconds: TX_TTL_SECONDS },
    };

    // Re-assert the configured network id right before tx construction: address
    // parsing above (resolveShieldedAddress) touches the SDK-global network id,
    // and the ledger tx builders read getNetworkId(). Must be the configured
    // string (e.g. 'mainnet'), never a parsed-address Symbol.
    setNetworkId(cfg.networkId as any);

    // Deploy a NEW collection, or mint into an EXISTING one (contractAddress given).
    let contractAddress: string;
    let deployTxHash: string | undefined = undefined;
    const newCollection = !params.contractAddress;
    // A collection deployed before the Ledger 9 fork keeps the verifier keys of
    // the old toolchain: call it through Midnight.js' retained-era (keep-state)
    // pipeline with the original ledger-8 artifacts instead.
    let legacy: { contract: any; providers: any } | null = null;
    if (params.contractAddress) {
      try {
        await findDeployedContract(providers as any, {
          compiledContract,
          contractAddress: params.contractAddress,
          privateStateId: 'mtsPrivateState',
          initialPrivateState: {},
        } as any);
      } catch (err: any) {
        if (!/verifier key differs/i.test(String(err?.message))) throw err;
        legacy = await legacyMtsContract(providers, cfg);
        console.log(`[MTS] ${params.contractAddress.substring(0, 12)}... is a pre-fork collection -> retained-era call`);
      }
      contractAddress = params.contractAddress;
    } else {
      trace('deploying collection (proving)...');
      const deployed = await deployContract(providers, {
        compiledContract,
        privateStateId: 'mtsPrivateState',
        initialPrivateState: {},
        args: [collectionName, ownerPubKey],
      });
      contractAddress = deployed.deployTxData.public.contractAddress;
      deployTxHash = (deployed as any).deployTxData?.public?.txHash;
    }

    const nodeCrypto = await import('node:crypto');
    const tokenId = new Uint8Array(nodeCrypto.randomBytes(32));
    const nonce = new Uint8Array(nodeCrypto.randomBytes(32));

    // Metadata struct uses fixed Bytes<N> fields (to match the 1AM/MTS reference
    // byte alignment). Pad/truncate each string to its exact byte width.
    const padBytes = (s: string, n: number): Uint8Array => {
      const b = new Uint8Array(n);
      const src = Buffer.from(s, 'utf8');
      b.set(src.subarray(0, n));
      return b;
    };
    const nameB = padBytes(nftName, 32);
    const symbolB = padBytes(symbol, 10);
    const descB = padBytes(description, 256);
    const imageB = padBytes(image, 256);
    const mediaB = padBytes(mediaType, 32);

    // Use the low-level call path so we can pass additionalCoinEncPublicKeyMappings
    // (the deployed.callTx.* convenience hardcodes it to undefined).
    const mintArgs = [tokenId, mintTo, nonce, nameB, symbolB, descB, imageB, mediaB];
    trace(`minting (${legacy ? 'pre-fork collection' : 'collection'} ${contractAddress.substring(0, 12)}..., proving)...`);
    const mintResult = await withRetry(ctx, () => {
      if (legacy) {
        const legacyOptions = (createCallTxOptions as any)(
          legacy.contract, 'mint', contractAddress, undefined, encMappings, mintArgs);
        return (submitCallTx as any)(legacy.providers, legacyOptions);
      }
      const callOptions = createCallTxOptions(
        compiledContract,
        'mint' as any,
        contractAddress,
        'mtsPrivateState',
        encMappings as any,
        mintArgs as any,
      );
      return submitCallTx(providers as any, callOptions as any);
    });

    // The mint circuit returns the token COLOUR (32 bytes) — the token's identity,
    // used to transfer it later. Fall back to the domain if unavailable.
    const colourBytes = (mintResult as any).private?.result;
    const colour = colourBytes ? Buffer.from(colourBytes).toString('hex') : Buffer.from(tokenId).toString('hex');

    // For an existing-collection mint, report the REAL on-chain collection name
    // (the caller may not pass `collection`); read it via the MTS ledger parser.
    let collectionOut = collectionName;
    if (params.contractAddress) {
      try {
        const cs = await providers.publicDataProvider.queryContractState(params.contractAddress);
        if (cs) collectionOut = (contractModule.ledger(contractStateData(cs)).collectionName as string) || collectionName;
      } catch { /* keep passed/default name */ }
    }

    return {
      contractAddress,
      tokenId: colour,          // MTS token identity = the token colour (use for transfer)
      tokenType: colour,        // explicit alias
      domain: Buffer.from(tokenId).toString('hex'),
      nonce: Buffer.from(nonce).toString('hex'),
      txHash: (mintResult as any).public?.txHash,
      deployTxHash,
      newCollection,
      owner: resolvedTo || coinPublicKey,
      ownerSeed: newCollection ? params.seed : undefined,
      collection: collectionOut, name: nftName, symbol, description, image, mediaType,
    };
  } finally {
    if (!cached) await ctx.facade.stop();
    if (dustCtx && !dustCached) await dustCtx.facade.stop();
  }
}

// ===================================================================
// MTS NFT transfer — send a native shielded token (an MTS NFT) from the
// holder wallet to another wallet. No contract circuit needed: native
// tokens move at the wallet level. `tokenType` is the token colour (hex)
// the wallet holds (as shown by 1AM-style wallets).
// ===================================================================
export async function transferMtsNft(params: {
  senderSeed: string;
  tokenType: string;          // 64-char hex token colour
  toShieldedAddress: string;  // recipient mn_shield-addr_...
  amount?: string;            // default '1' (NFT)
  dustSeed?: string;
}) {
  if (!/^[0-9a-fA-F]{64}$/.test(params.tokenType || '')) {
    throw new Error('tokenType must be a 64-char hex token colour');
  }
  const { ctx: sender, cached: senderCached } = await getWalletCtx(params.senderSeed);
  let dustSecretKey = sender.dustSecretKey;
  let dustCtx: WalletContext | null = null;
  let dustCached = false;
  try {
    if (params.dustSeed && params.dustSeed !== params.senderSeed) {
      const dust = await getWalletCtx(params.dustSeed);
      dustSecretKey = dust.ctx.dustSecretKey;
      dustCtx = dust.ctx;
      dustCached = dust.cached;
    }

    const parsed = MidnightBech32m.parse(params.toShieldedAddress);
    const receiverAddress = parsed.decode(ShieldedAddress, getNetworkId());
    const amount = BigInt(params.amount || '1');
    if (amount <= 0n) throw new Error('amount must be > 0');

    const tokenTransfer = [{
      type: 'shielded' as const,
      outputs: [{ type: params.tokenType.toLowerCase(), amount, receiverAddress }],
    }];

    const txHash = await withRetry(sender, () => submitTransfer(sender, dustCtx, tokenTransfer));

    return {
      txHash,
      tokenType: params.tokenType.toLowerCase(),
      amount: amount.toString(),
      to: params.toShieldedAddress,
    };
  } finally {
    if (!senderCached) await sender.facade.stop();
    if (dustCtx && !dustCached) await dustCtx.facade.stop();
  }
}

// ===================================================================
// Deploy an MTS collection contract WITHOUT minting (for create-collection).
// Returns the contractAddress + ownerSeed for subsequent mints.
// ===================================================================
export async function deployMtsCollection(params: {
  seed: string;
  dustSeed?: string;
  collection?: string;
  symbol?: string;
}) {
  const cfg = activeNetwork();
  const MTS_PATH = path.join(path.dirname(CONTRACT_PATH), 'nmkr-mts');
  const collectionName = params.collection || 'NMKR Collection';

  const contractModule = await import(pathToFileURL(path.join(MTS_PATH, 'contract', 'index.js')).href);
  const compiledContract = CompiledContract.make('nmkr-mts', contractModule.Contract).pipe(
    CompiledContract.withVacantWitnesses,
    CompiledContract.withCompiledFileAssets(path.join(MTS_PATH, 'keys')),
  );

  const trace = tracer('collection');
  trace('owner wallet...');
  const { ctx, cached } = await getWalletCtxFast(params.seed);
  trace(`owner wallet ready (cached=${cached}); dust wallet...`);
  const { dustCtx, dustCached } = await resolveDustCtx(params.dustSeed, params.seed);
  trace(`dust wallet ready (${dustCtx ? `separate, cached=${dustCached}` : 'owner pays'})`);
  try {
    const state: any = await Rx.firstValueFrom(ctx.facade.state());
    const coinPublicKey = state.shielded.coinPublicKey.toHexString();
    const ownerPubKey = { bytes: Buffer.from(coinPublicKey, 'hex') };

    const bridge = await createProviderBridge(ctx, dustCtx, trace);
    trace('provider bridge ready');
    const zkConfigProvider = new NodeZkConfigProvider(MTS_PATH);
    const providers = {
      privateStateProvider: levelPrivateStateProvider({
        privateStateStoreName: `mts-deploy-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`,
        privateStoragePasswordProvider: () => Promise.resolve(process.env.PRIVATE_STATE_PASSWORD || 'Midnight-NFT-Local-Dev-2026!'),
        accountId: coinPublicKey.substring(0, 32),
      }),
      publicDataProvider: indexerPublicDataProvider(cfg.indexerHttp, cfg.indexerWs),
      zkConfigProvider,
      proofProvider: httpClientProofProvider(cfg.proofServer, zkConfigProvider),
      walletProvider: bridge.walletProvider,
      midnightProvider: bridge.midnightProvider,
      config: { networkId: ACTIVE_NETWORK.networkId, ttlSeconds: TX_TTL_SECONDS },
    };

    trace('deploying collection (proving)...');
    const deployed = await withRetry(ctx, () => deployContract(providers, {
      compiledContract,
      privateStateId: 'mtsPrivateState',
      initialPrivateState: {},
      args: [collectionName, ownerPubKey],
    }));

    return {
      contractAddress: deployed.deployTxData.public.contractAddress,
      deployTxHash: (deployed as any).deployTxData?.public?.txHash,
      collection: collectionName,
      symbol: params.symbol || '',
      ownerSeed: params.seed,
      ownerCoinPublicKey: coinPublicKey,
    };
  } finally {
    if (!cached) await ctx.facade.stop();
    if (dustCtx && !dustCached) await dustCtx.facade.stop();
  }
}
