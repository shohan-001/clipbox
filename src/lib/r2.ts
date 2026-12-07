import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { CLIPBOARD_CONFIG } from "./config";

const R2_UPLOAD_KEY_PATTERN = /^clips\/u\/[0-9a-f-]{36}\/[a-zA-Z0-9._-]+$/;

export function sanitizeFileName(name: string): string {
  const base = name.split(/[/\\]/).pop() || "file";
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  return cleaned || "file";
}

function getR2Config(): {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
} | null {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  const bucketName = process.env.R2_BUCKET_NAME?.trim();

  if (accountId && accessKeyId && secretAccessKey && bucketName) {
    return { accountId, accessKeyId, secretAccessKey, bucketName };
  }
  return null;
}

export function isR2Configured(): boolean {
  return getR2Config() !== null;
}

export function isValidR2UploadKey(key: string): boolean {
  return R2_UPLOAD_KEY_PATTERN.test(key);
}

let cachedClientKey = "";
let cachedR2Client: S3Client | null = null;

function requireR2(): { client: S3Client; bucketName: string } {
  const cfg = getR2Config();
  if (!cfg) {
    throw new Error("Cloudflare R2 is not configured.");
  }
  const clientKey = `${cfg.accountId}:${cfg.accessKeyId}:${cfg.bucketName}`;
  if (!cachedR2Client || cachedClientKey !== clientKey) {
    cachedR2Client = new S3Client({
      region: "auto",
      endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
    cachedClientKey = clientKey;
  }
  return { client: cachedR2Client, bucketName: cfg.bucketName };
}

export async function createPresignedUploadUrl(
  key: string,
  contentType: string
): Promise<string> {
  const { client, bucketName } = requireR2();
  const command = new PutObjectCommand({
    Bucket: bucketName,
    Key: key,
    ContentType: contentType || "application/octet-stream",
  });
  return getSignedUrl(client, command, {
    expiresIn: CLIPBOARD_CONFIG.r2.presignUploadTtlSeconds,
  });
}

export async function headR2Object(
  key: string
): Promise<{ contentLength: number; contentType?: string } | null> {
  const { client, bucketName } = requireR2();
  try {
    const res = await client.send(
      new HeadObjectCommand({
        Bucket: bucketName,
        Key: key,
      })
    );
    return {
      contentLength: typeof res.ContentLength === "number" ? res.ContentLength : 0,
      contentType: res.ContentType,
    };
  } catch (err: unknown) {
    const statusCode = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata
      ?.httpStatusCode;
    const name = (err as { name?: string })?.name;
    if (statusCode === 404 || name === "NotFound" || name === "NoSuchKey") {
      return null;
    }
    throw err;
  }
}

export async function createPresignedDownloadUrl(
  key: string,
  fileName: string,
  forceAttachment: boolean,
  expiresInSeconds: number
): Promise<string> {
  const { client, bucketName } = requireR2();
  const safeName = sanitizeFileName(fileName);
  const disposition = forceAttachment
    ? `attachment; filename="${safeName}"`
    : `inline; filename="${safeName}"`;

  const command = new GetObjectCommand({
    Bucket: bucketName,
    Key: key,
    ResponseContentDisposition: disposition,
  });

  return getSignedUrl(client, command, {
    expiresIn: Math.max(15, Math.min(3600, Math.round(expiresInSeconds))),
  });
}

export async function deleteR2Object(key: string): Promise<void> {
  const { client, bucketName } = requireR2();
  await client.send(
    new DeleteObjectCommand({
      Bucket: bucketName,
      Key: key,
    })
  );
}
