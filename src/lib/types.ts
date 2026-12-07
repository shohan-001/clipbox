export type ClipKind = "text" | "image" | "file";

export type StorageDriver = "upstash-redis" | "memory";

export type FileBackend = "r2" | "blob" | "inline";

export type BlobAccessMode = "public" | "private";

export interface StorageStatus {
  driver: StorageDriver;
  fileBackend: FileBackend;
  blobEnabled: boolean;
  blobAccess?: BlobAccessMode;
  r2Enabled: boolean;
  maxImageBytes: number;
  maxFileBytes: number;
}

export interface PowProof {
  nonce: string;
  timestamp: number;
  hash: string;
}

export interface StoredClip {
  code: string;
  kind: ClipKind;
  /** UTF-8 plain text (for text clips) or data URI (for inline image/file fallback without R2/Blob). */
  content?: string;
  /** Public or private Vercel Blob URL when Blob is configured for image/file clips. */
  blobUrl?: string;
  /** Vercel Blob forced-attachment download URL. */
  blobDownloadUrl?: string;
  /** Vercel Blob pathname within store (used for private presigned GET URLs). */
  blobPathname?: string;
  /** Access mode used when uploading to Vercel Blob. */
  blobAccess?: BlobAccessMode;
  /** Object key in Cloudflare R2 when R2_* env vars are configured. */
  r2Key?: string;
  mimeType: string;
  fileName?: string;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
  burnAfterRead: boolean;
}

export interface CreateClipResponse {
  code: string;
  kind: ClipKind;
  expiresAt: number;
  ttlSeconds: number;
  burnAfterRead: boolean;
  fileName?: string;
  sizeBytes: number;
  storageDriver: StorageDriver;
}

export interface RetrieveClipResponse {
  code: string;
  kind: ClipKind;
  content?: string;
  blobUrl?: string;
  downloadUrl?: string;
  mimeType: string;
  fileName?: string;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
  remainingSeconds: number;
  burnAfterRead: boolean;
}
