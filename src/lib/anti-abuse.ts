import { CLIPBOARD_CONFIG } from "./config";

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Computes lowercase SHA-256 hex digest using Web Crypto (works in browser & Node.js 20+).
 */
export async function computeSha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(digest);
}

/**
 * Computes SHA-256 hex digest of raw binary bytes.
 */
export async function computeBytesSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return toHex(digest);
}

/**
 * Client-side clock skew offset relative to the server (`serverTime - clientTime`).
 * Lets browsers with wrong local clocks generate valid PoW/VDF timestamps.
 */
let serverClockOffsetMs = 0;
let clockSynced = false;
let lastSyncClientMs = 0;
let pendingSync: Promise<void> | null = null;
const CLOCK_SYNC_MAX_AGE_MS = 60_000;

export function setServerClockOffset(
  serverTimeMs: number,
  clientTimeMs = Date.now()
): void {
  if (!Number.isFinite(serverTimeMs) || !Number.isFinite(clientTimeMs)) {
    return;
  }
  serverClockOffsetMs = Math.trunc(serverTimeMs - clientTimeMs);
  clockSynced = true;
  lastSyncClientMs = Date.now();
}

export function getSyncedNow(): number {
  return Date.now() + serverClockOffsetMs;
}

export async function syncServerClock(force = false): Promise<void> {
  if (typeof window === "undefined") return;
  const stale = Date.now() - lastSyncClientMs > CLOCK_SYNC_MAX_AGE_MS;
  if (clockSynced && !force && !stale) return;
  if (pendingSync) {
    await pendingSync;
    return;
  }

  pendingSync = (async () => {
    try {
      const t0 = Date.now();
      const res = await fetch("/api/health", { cache: "no-store" });
      const t1 = Date.now();
      if (!res.ok) return;
      const data = (await res.json()) as { serverTime?: unknown };
      if (typeof data?.serverTime === "number") {
        setServerClockOffset(data.serverTime, Math.round((t0 + t1) / 2));
      }
    } catch {
      // Fall back to local Date.now() if offline or transient error
    } finally {
      pendingSync = null;
    }
  })();

  await pendingSync;
}

/**
 * Solves a lightweight SHA-256 Proof-of-Work challenge for clip creation.
 */
export async function solvePow(
  payloadHash: string,
  leadingZeros = CLIPBOARD_CONFIG.antiAbuse.powLeadingZeros
): Promise<{ nonce: string; timestamp: number; hash: string }> {
  if (typeof window !== "undefined") {
    await syncServerClock();
  }
  const prefix = "0".repeat(Math.max(0, leadingZeros));
  const timestamp = getSyncedNow();
  let counter = 0;

  while (true) {
    const nonce = `${counter.toString(36)}-${Math.floor(Math.random() * 1_000_000)}`;
    const hash = await computeSha256Hex(`${payloadHash}:${timestamp}:${nonce}`);
    if (hash.startsWith(prefix)) {
      return { nonce, timestamp, hash };
    }
    counter += 1;
  }
}

/**
 * Verifies the SHA-256 Proof-of-Work challenge and timestamp window on the server.
 */
export async function verifyPow(
  payloadHash: string,
  nonce: string,
  timestamp: number,
  hash: string,
  leadingZeros = CLIPBOARD_CONFIG.antiAbuse.powLeadingZeros,
  maxSkewMs = CLIPBOARD_CONFIG.antiAbuse.maxTimestampSkewMs
): Promise<boolean> {
  if (!nonce || !Number.isFinite(timestamp) || !hash) {
    return false;
  }
  if (Math.abs(Date.now() - timestamp) > maxSkewMs) {
    return false;
  }
  const prefix = "0".repeat(Math.max(0, leadingZeros));
  if (!hash.startsWith(prefix)) {
    return false;
  }
  const expected = await computeSha256Hex(`${payloadHash}:${timestamp}:${nonce}`);
  return expected === hash;
}

export function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  const zero = BigInt(0);
  const one = BigInt(1);
  let result = one;
  let b = ((base % modulus) + modulus) % modulus;
  let e = exponent;
  while (e > zero) {
    if ((e & one) === one) {
      result = (result * b) % modulus;
    }
    b = (b * b) % modulus;
    e >>= one;
  }
  return result;
}

/**
 * Computes Sloth VDF proof over a prime p ≡ 3 (mod 4).
 */
export function computeSlothVdf(
  seed: bigint,
  prime = BigInt(CLIPBOARD_CONFIG.antiAbuse.vdfPrime),
  iterations = CLIPBOARD_CONFIG.antiAbuse.vdfIterations
): bigint {
  const exp = (prime + BigInt(1)) / BigInt(4);
  let cur = ((seed % prime) + prime) % prime;
  for (let i = 0; i < iterations; i++) {
    cur = modPow(cur, exp, prime);
  }
  return cur;
}

/**
 * Fast Sloth VDF verification via repeated modular squaring: O(iterations) multiplications.
 */
export function verifySlothVdf(
  seed: bigint,
  proof: bigint,
  prime = BigInt(CLIPBOARD_CONFIG.antiAbuse.vdfPrime),
  iterations = CLIPBOARD_CONFIG.antiAbuse.vdfIterations
): boolean {
  if (proof < BigInt(0) || proof >= prime) {
    return false;
  }
  let cur = proof;
  for (let i = 0; i < iterations; i++) {
    cur = (cur * cur) % prime;
  }
  const target = ((seed % prime) + prime) % prime;
  const negTarget = (prime - target) % prime;
  return cur === target || cur === negTarget;
}

export function buildVdfSeed(code: string, timestamp: number): bigint {
  return BigInt(timestamp) * BigInt(code);
}
