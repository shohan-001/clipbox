export interface TtlOption {
  label: string;
  seconds: number;
}

/**
 * Central configuration for ClipBoard.
 * Edit values here to customize branding, limits, TTL options, and anti-abuse rules.
 */
export const CLIPBOARD_CONFIG = {
  appName: process.env.NEXT_PUBLIC_APP_NAME?.trim() || "ClipBoard",
  tagline: "Copy & paste text, images, or files between devices with a 6-digit code.",
  codeLength: 6,
  defaultTtlSeconds: 1000, // ~17 minutes (matches online-clipboard.online)
  minTtlSeconds: 60,
  maxTtlSeconds: 86400,
  ttlOptions: [
    { label: "5 min", seconds: 300 },
    { label: "17 min", seconds: 1000 },
    { label: "1 hour", seconds: 3600 },
    { label: "24 hours", seconds: 86400 },
  ] satisfies TtlOption[],
  limits: {
    maxTextBytes: 512 * 1024, // 512 KB
    maxImageBytes: 3 * 1024 * 1024, // 3 MB (Vercel Blob / server-proxied limit)
    maxFileBytes: 4 * 1024 * 1024, // 4 MB (within Vercel 4.5 MB serverless request limit)
    maxInlineRedisBytes: 2 * 1024 * 1024, // Max raw binary size stored inline when Blob & R2 are disabled
    maxR2ImageBytes: 25 * 1024 * 1024, // 25 MB (direct presigned upload to Cloudflare R2)
    maxR2FileBytes: 100 * 1024 * 1024, // 100 MB (direct presigned upload to Cloudflare R2)
  },
  r2: {
    presignUploadTtlSeconds: 300,
    presignDownloadTtlSeconds: 300,
    burnDownloadTtlSeconds: 60,
  },
  antiAbuse: {
    enablePow: true,
    powLeadingZeros: 2, // Hex leading zeros required on create ("00" ~= 256 hashes avg)
    enableVdf: true,
    // Prime p ≡ 3 (mod 4) for Sloth VDF
    vdfPrime: "432211379112113246928842014508850435796007",
    vdfIterations: 300, // Fast (~10-30ms) in client BigInt, verified in <1ms on server
    maxTimestampSkewMs: 120_000,
  },
} as const;
