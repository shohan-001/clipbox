import crypto from "node:crypto";
import { Redis } from "@upstash/redis";
import {
  BlobNotFoundError,
  del,
  getDownloadUrl,
  head,
  issueSignedToken,
  presignUrl,
  put,
} from "@vercel/blob";
import { CLIPBOARD_CONFIG } from "./config";
import { inferMimeType } from "./mime";
import { deleteR2Object, isR2Configured, sanitizeFileName } from "./r2";
import type { BlobAccessMode, FileBackend, StorageStatus, StoredClip } from "./types";

export { sanitizeFileName };

const globalForStore = globalThis as typeof globalThis & {
  __clipboardMemoryStore?: Map<string, StoredClip>;
};

function getMemoryStore(): Map<string, StoredClip> {
  if (!globalForStore.__clipboardMemoryStore) {
    globalForStore.__clipboardMemoryStore = new Map<string, StoredClip>();
  }
  return globalForStore.__clipboardMemoryStore;
}

function getRedisCredentials(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) {
    return { url, token };
  }
  return null;
}

let cachedRedisClient: Redis | null | undefined;

function getRedisClient(): Redis | null {
  if (cachedRedisClient !== undefined) {
    return cachedRedisClient;
  }
  const creds = getRedisCredentials();
  cachedRedisClient = creds ? new Redis({ url: creds.url, token: creds.token }) : null;
  return cachedRedisClient;
}

export function getSharedRedisClient(): Redis | null {
  return getRedisClient();
}

export function getBlobReadWriteToken(): string | undefined {
  const direct = process.env.BLOB_READ_WRITE_TOKEN?.trim();
  if (direct) return direct;
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.endsWith("_READ_WRITE_TOKEN") &&
      typeof value === "string" &&
      value.trim().startsWith("vercel_blob_rw_")
    ) {
      return value.trim();
    }
  }
  return undefined;
}

export function getBlobStoreId(): string | undefined {
  const direct = process.env.BLOB_STORE_ID?.trim();
  if (direct) return direct;
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.endsWith("_STORE_ID") &&
      typeof value === "string" &&
      value.trim().startsWith("store_")
    ) {
      return value.trim();
    }
  }
  return undefined;
}

export function isBlobConfigured(): boolean {
  return Boolean(getBlobStoreId() || getBlobReadWriteToken());
}

export function getBlobCommandOptions(): { token?: string; storeId?: string } {
  const storeId = getBlobStoreId();
  if (storeId) {
    return { storeId };
  }
  const token = getBlobReadWriteToken();
  if (token) {
    return { token };
  }
  return {};
}

export function getBlobAccess(): BlobAccessMode {
  const explicit = process.env.BLOB_ACCESS?.trim().toLowerCase();
  if (explicit === "public" || explicit === "private") {
    return explicit;
  }
  if (getBlobStoreId() && !getBlobReadWriteToken()) {
    return "private";
  }
  return "public";
}

export function extractPathnameFromBlobUrl(blobUrl: string): string | null {
  try {
    const parsed = new URL(blobUrl);
    const trimmed = parsed.pathname.replace(/^\/+/, "");
    return trimmed || null;
  } catch {
    return null;
  }
}

export async function createPresignedBlobGetUrl(
  pathname: string,
  options: { access: BlobAccessMode; validUntil: number; download?: boolean }
): Promise<string> {
  const validUntil = Math.trunc(options.validUntil);
  const signedToken = await issueSignedToken({
    ...getBlobCommandOptions(),
    pathname,
    operations: ["get"],
    validUntil,
  });
  const { presignedUrl } = await presignUrl(signedToken, {
    operation: "get",
    pathname,
    access: options.access,
    validUntil,
  });
  return options.download ? getDownloadUrl(presignedUrl) : presignedUrl;
}

export function getStorageStatus(): StorageStatus {
  const hasRedis = getRedisCredentials() !== null;
  const r2Enabled = isR2Configured();
  const blobEnabled = isBlobConfigured();

  let fileBackend: FileBackend = "inline";
  let maxImageBytes: number = CLIPBOARD_CONFIG.limits.maxInlineRedisBytes;
  let maxFileBytes: number = CLIPBOARD_CONFIG.limits.maxInlineRedisBytes;

  if (r2Enabled) {
    fileBackend = "r2";
    maxImageBytes = CLIPBOARD_CONFIG.limits.maxR2ImageBytes;
    maxFileBytes = CLIPBOARD_CONFIG.limits.maxR2FileBytes;
  } else if (blobEnabled) {
    fileBackend = "blob";
    maxImageBytes = CLIPBOARD_CONFIG.limits.maxImageBytes;
    maxFileBytes = CLIPBOARD_CONFIG.limits.maxFileBytes;
  }

  return {
    driver: hasRedis ? "upstash-redis" : "memory",
    fileBackend,
    blobEnabled,
    blobAccess: blobEnabled ? getBlobAccess() : undefined,
    r2Enabled,
    maxImageBytes,
    maxFileBytes,
  };
}

function clipRedisKey(code: string): string {
  return `clip:${code}`;
}

function pruneExpiredMemoryClips(store: Map<string, StoredClip>): void {
  const now = Date.now();
  for (const [key, item] of store.entries()) {
    if (item.expiresAt <= now) {
      store.delete(key);
    }
  }
}

async function clipExists(code: string): Promise<boolean> {
  const redis = getRedisClient();
  if (redis) {
    const existing = await redis.exists(clipRedisKey(code));
    return existing > 0;
  }
  const store = getMemoryStore();
  pruneExpiredMemoryClips(store);
  return store.has(code);
}

export async function generateUniqueCode(): Promise<string> {
  const min = 10 ** (CLIPBOARD_CONFIG.codeLength - 1);
  const max = 10 ** CLIPBOARD_CONFIG.codeLength;

  for (let attempt = 0; attempt < 10; attempt++) {
    const code = crypto.randomInt(min, max).toString();
    if (!(await clipExists(code))) {
      return code;
    }
  }
  throw new Error("Unable to allocate a unique 6-digit code. Please retry.");
}

export async function headBlobPayload(blobUrl: string) {
  const opts = getBlobCommandOptions();
  try {
    return await head(blobUrl, Object.keys(opts).length ? opts : undefined);
  } catch (err) {
    if (err instanceof BlobNotFoundError) {
      return null;
    }
    throw err;
  }
}

export async function deleteBlobPayload(blobUrl: string): Promise<void> {
  const opts = getBlobCommandOptions();
  await del(blobUrl, Object.keys(opts).length ? opts : undefined);
}

export async function uploadBlobPayload(
  code: string,
  fileName: string,
  mimeType: string,
  bytes: Uint8Array
): Promise<{
  url: string;
  downloadUrl: string;
  pathname: string;
  access: BlobAccessMode;
}> {
  const safeName = sanitizeFileName(fileName);
  const access = getBlobAccess();
  const resolvedMime = inferMimeType(fileName, mimeType);
  const blob = await put(
    `clips/${code}/${crypto.randomUUID()}/${safeName}`,
    Buffer.from(bytes),
    {
      access,
      contentType: resolvedMime,
      addRandomSuffix: false,
      ...getBlobCommandOptions(),
    }
  );
  return {
    url: blob.url,
    downloadUrl: blob.downloadUrl,
    pathname: blob.pathname,
    access,
  };
}

export async function saveClip(clip: StoredClip, ttlSeconds: number): Promise<void> {
  const redis = getRedisClient();
  if (redis) {
    await redis.set(clipRedisKey(clip.code), clip, { ex: ttlSeconds });
    return;
  }
  const store = getMemoryStore();
  pruneExpiredMemoryClips(store);
  store.set(clip.code, clip);
}

export async function getClip(code: string): Promise<StoredClip | null> {
  const redis = getRedisClient();
  if (redis) {
    const clip = await redis.get<StoredClip>(clipRedisKey(code));
    if (!clip) return null;
    if (clip.expiresAt <= Date.now()) {
      await redis.del(clipRedisKey(code));
      return null;
    }
    return clip;
  }

  const store = getMemoryStore();
  pruneExpiredMemoryClips(store);
  const clip = store.get(code) ?? null;
  if (!clip) return null;
  if (clip.expiresAt <= Date.now()) {
    store.delete(code);
    return null;
  }
  return clip;
}

export async function deleteClip(
  clip: StoredClip,
  options?: { preserveR2Object?: boolean; preserveBlobObject?: boolean }
): Promise<void> {
  const redis = getRedisClient();
  if (redis) {
    await redis.del(clipRedisKey(clip.code));
  } else {
    getMemoryStore().delete(clip.code);
  }

  if (
    clip.blobUrl &&
    !options?.preserveBlobObject &&
    isBlobConfigured()
  ) {
    try {
      await deleteBlobPayload(clip.blobUrl);
    } catch {
      // Best-effort cleanup for burned blobs
    }
  }

  if (clip.r2Key && !options?.preserveR2Object && isR2Configured()) {
    try {
      await deleteR2Object(clip.r2Key);
    } catch {
      // Best-effort cleanup; R2 lifecycle rule also purges expired objects
    }
  }
}
