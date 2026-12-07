import { NextResponse } from "next/server";
import {
  computeBytesSha256Hex,
  computeSha256Hex,
  verifyPow,
} from "@/lib/anti-abuse";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import {
  deleteR2Object,
  headR2Object,
  isR2Configured,
  isValidR2UploadKey,
} from "@/lib/r2";
import {
  deleteBlobPayload,
  generateUniqueCode,
  getBlobAccess,
  getStorageStatus,
  headBlobPayload,
  isBlobConfigured,
  sanitizeFileName,
  saveClip,
  uploadBlobPayload,
} from "@/lib/storage";
import type { BlobAccessMode, ClipKind, PowProof, StoredClip } from "@/lib/types";

function clampTtl(raw: unknown): number {
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed)) {
    return CLIPBOARD_CONFIG.defaultTtlSeconds;
  }
  return Math.min(
    CLIPBOARD_CONFIG.maxTtlSeconds,
    Math.max(CLIPBOARD_CONFIG.minTtlSeconds, Math.round(parsed))
  );
}

function parseBoolean(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") return raw === "true" || raw === "1";
  return false;
}

export async function POST(request: Request) {
  try {
    const contentType = request.headers.get("content-type") || "";
    const status = getStorageStatus();

    let kind: ClipKind = "text";
    let ttlSeconds: number = CLIPBOARD_CONFIG.defaultTtlSeconds;
    let burnAfterRead = false;
    let pow: PowProof | null = null;
    let textContent = "";
    let fileBytes: Uint8Array | null = null;
    let mimeType = "text/plain; charset=utf-8";
    let fileName: string | undefined;
    let r2Key: string | undefined;
    let r2SizeBytes: number | undefined;
    let blobUrl: string | undefined;
    let blobDownloadUrl: string | undefined;
    let blobPathname: string | undefined;
    let blobAccess: BlobAccessMode | undefined;
    let blobSizeBytes: number | undefined;

    if (contentType.includes("multipart/form-data")) {
      const formData = await request.formData();
      const rawKind = String(formData.get("kind") || "file");
      if (rawKind !== "image" && rawKind !== "file") {
        return NextResponse.json({ error: "Invalid upload kind." }, { status: 400 });
      }
      kind = rawKind;
      ttlSeconds = clampTtl(formData.get("ttlSeconds"));
      burnAfterRead = parseBoolean(formData.get("burnAfterRead"));

      const rawPow = formData.get("pow");
      if (typeof rawPow === "string" && rawPow.trim()) {
        try {
          pow = JSON.parse(rawPow) as PowProof;
        } catch {
          return NextResponse.json({ error: "Malformed PoW proof." }, { status: 400 });
        }
      }

      const uploaded = formData.get("file");
      if (!(uploaded instanceof File) || uploaded.size === 0) {
        return NextResponse.json({ error: "No file provided." }, { status: 400 });
      }

      const maxAllowed =
        kind === "image"
          ? CLIPBOARD_CONFIG.limits.maxImageBytes
          : CLIPBOARD_CONFIG.limits.maxFileBytes;

      if (uploaded.size > maxAllowed) {
        return NextResponse.json(
          {
            error: `Payload exceeds maximum limit of ${Math.round(maxAllowed / (1024 * 1024))} MB.`,
          },
          { status: 413 }
        );
      }

      if (kind === "image" && !uploaded.type.startsWith("image/")) {
        return NextResponse.json(
          { error: "Uploaded file is not a valid image." },
          { status: 400 }
        );
      }

      if (!status.blobEnabled && uploaded.size > CLIPBOARD_CONFIG.limits.maxInlineRedisBytes) {
        return NextResponse.json(
          {
            error: `Without R2 or Vercel Blob configured, binary uploads are limited to ${Math.round(
              CLIPBOARD_CONFIG.limits.maxInlineRedisBytes / (1024 * 1024)
            )} MB.`,
          },
          { status: 413 }
        );
      }

      fileName = sanitizeFileName(uploaded.name || (kind === "image" ? "image.png" : "file.bin"));
      mimeType = uploaded.type || "application/octet-stream";
      fileBytes = new Uint8Array(await uploaded.arrayBuffer());
    } else {
      const body = (await request.json().catch(() => null)) as {
        kind?: string;
        text?: string;
        clipKind?: string;
        r2Key?: string;
        blobUrl?: string;
        fileName?: string;
        mimeType?: string;
        sizeBytes?: number;
        ttlSeconds?: number;
        burnAfterRead?: boolean;
        pow?: PowProof;
      } | null;

      if (!body) {
        return NextResponse.json({ error: "Unsupported payload." }, { status: 400 });
      }

      if (body.kind === "r2-complete") {
        if (!isR2Configured()) {
          return NextResponse.json(
            { error: "Cloudflare R2 is not configured on this deployment." },
            { status: 501 }
          );
        }

        if (body.clipKind !== "image" && body.clipKind !== "file") {
          return NextResponse.json({ error: "Invalid R2 clip kind." }, { status: 400 });
        }

        if (typeof body.r2Key !== "string" || !isValidR2UploadKey(body.r2Key)) {
          return NextResponse.json({ error: "Invalid R2 object key." }, { status: 400 });
        }

        const reportedSize =
          typeof body.sizeBytes === "number" ? body.sizeBytes : Number(body.sizeBytes);
        if (!Number.isFinite(reportedSize) || reportedSize <= 0) {
          return NextResponse.json({ error: "Invalid file size." }, { status: 400 });
        }

        kind = body.clipKind;
        r2Key = body.r2Key;
        ttlSeconds = clampTtl(body.ttlSeconds);
        burnAfterRead = Boolean(body.burnAfterRead);
        pow = body.pow ?? null;
        fileName = sanitizeFileName(
          typeof body.fileName === "string" ? body.fileName : "file"
        );
        mimeType =
          typeof body.mimeType === "string" && body.mimeType.trim()
            ? body.mimeType.trim()
            : "application/octet-stream";

        if (kind === "image" && !mimeType.startsWith("image/")) {
          return NextResponse.json(
            { error: "Uploaded file is not a valid image." },
            { status: 400 }
          );
        }

        if (CLIPBOARD_CONFIG.antiAbuse.enablePow) {
          const payloadHash = await computeSha256Hex(`r2:${r2Key}:${reportedSize}`);
          if (
            !pow ||
            !(await verifyPow(payloadHash, pow.nonce, pow.timestamp, pow.hash))
          ) {
            return NextResponse.json(
              { error: "Invalid or expired proof-of-work token." },
              { status: 403 }
            );
          }
        }

        const head = await headR2Object(r2Key);
        if (!head) {
          return NextResponse.json(
            { error: "Uploaded file was not found in R2 storage." },
            { status: 400 }
          );
        }

        const maxAllowed =
          kind === "image"
            ? CLIPBOARD_CONFIG.limits.maxR2ImageBytes
            : CLIPBOARD_CONFIG.limits.maxR2FileBytes;
        if (head.contentLength <= 0 || head.contentLength > maxAllowed) {
          await deleteR2Object(r2Key).catch(() => {});
          return NextResponse.json(
            {
              error: `Uploaded file exceeds the ${Math.round(
                maxAllowed / (1024 * 1024)
              )} MB R2 limit.`,
            },
            { status: 413 }
          );
        }

        r2SizeBytes = head.contentLength;
      } else if (body.kind === "blob-complete") {
        if (!isBlobConfigured()) {
          return NextResponse.json(
            { error: "Vercel Blob is not configured on this deployment." },
            { status: 501 }
          );
        }

        if (body.clipKind !== "image" && body.clipKind !== "file") {
          return NextResponse.json({ error: "Invalid Blob clip kind." }, { status: 400 });
        }

        if (
          typeof body.blobUrl !== "string" ||
          !body.blobUrl.startsWith("https://")
        ) {
          return NextResponse.json({ error: "Invalid Blob URL." }, { status: 400 });
        }

        const reportedSize =
          typeof body.sizeBytes === "number" ? body.sizeBytes : Number(body.sizeBytes);
        if (!Number.isFinite(reportedSize) || reportedSize <= 0) {
          return NextResponse.json({ error: "Invalid file size." }, { status: 400 });
        }

        kind = body.clipKind;
        ttlSeconds = clampTtl(body.ttlSeconds);
        burnAfterRead = Boolean(body.burnAfterRead);
        pow = body.pow ?? null;
        fileName = sanitizeFileName(
          typeof body.fileName === "string" ? body.fileName : "file"
        );
        mimeType =
          typeof body.mimeType === "string" && body.mimeType.trim()
            ? body.mimeType.trim()
            : "application/octet-stream";

        if (kind === "image" && !mimeType.startsWith("image/")) {
          return NextResponse.json(
            { error: "Uploaded file is not a valid image." },
            { status: 400 }
          );
        }

        if (CLIPBOARD_CONFIG.antiAbuse.enablePow) {
          const payloadHash = await computeSha256Hex(
            `blob:${body.blobUrl}:${reportedSize}`
          );
          if (
            !pow ||
            !(await verifyPow(payloadHash, pow.nonce, pow.timestamp, pow.hash))
          ) {
            return NextResponse.json(
              { error: "Invalid or expired proof-of-work token." },
              { status: 403 }
            );
          }
        }

        const meta = await headBlobPayload(body.blobUrl);
        if (!meta || !meta.pathname.startsWith("clips/u/")) {
          return NextResponse.json(
            { error: "Uploaded file was not found in Vercel Blob." },
            { status: 400 }
          );
        }

        const maxAllowed =
          kind === "image"
            ? CLIPBOARD_CONFIG.limits.maxImageBytes
            : CLIPBOARD_CONFIG.limits.maxFileBytes;
        if (meta.size <= 0 || meta.size > maxAllowed) {
          await deleteBlobPayload(meta.url).catch(() => {});
          return NextResponse.json(
            {
              error: `Uploaded file exceeds the ${Math.round(
                maxAllowed / (1024 * 1024)
              )} MB Blob limit.`,
            },
            { status: 413 }
          );
        }

        blobUrl = meta.url;
        blobDownloadUrl = meta.downloadUrl;
        blobPathname = meta.pathname;
        blobAccess = getBlobAccess();
        blobSizeBytes = meta.size;
      } else if (body.kind === "text") {
        textContent = typeof body.text === "string" ? body.text : "";
        if (!textContent.trim()) {
          return NextResponse.json({ error: "Please enter some text first." }, { status: 400 });
        }

        const byteLen = new TextEncoder().encode(textContent).byteLength;
        if (byteLen > CLIPBOARD_CONFIG.limits.maxTextBytes) {
          return NextResponse.json(
            {
              error: `Text exceeds maximum limit of ${Math.round(
                CLIPBOARD_CONFIG.limits.maxTextBytes / 1024
              )} KB.`,
            },
            { status: 413 }
          );
        }

        kind = "text";
        ttlSeconds = clampTtl(body.ttlSeconds);
        burnAfterRead = Boolean(body.burnAfterRead);
        pow = body.pow ?? null;
      } else {
        return NextResponse.json({ error: "Unsupported payload." }, { status: 400 });
      }
    }

    if (!r2Key && !blobUrl) {
      const payloadHash =
        kind === "text"
          ? await computeSha256Hex(textContent)
          : await computeBytesSha256Hex(fileBytes!);

      if (CLIPBOARD_CONFIG.antiAbuse.enablePow) {
        if (
          !pow ||
          !(await verifyPow(payloadHash, pow.nonce, pow.timestamp, pow.hash))
        ) {
          return NextResponse.json(
            { error: "Invalid or expired proof-of-work token." },
            { status: 403 }
          );
        }
      }
    }

    const code = await generateUniqueCode();
    const now = Date.now();
    const expiresAt = now + ttlSeconds * 1000;

    let clip: StoredClip;
    if (kind === "text") {
      const sizeBytes = new TextEncoder().encode(textContent).byteLength;
      clip = {
        code,
        kind: "text",
        content: textContent,
        mimeType,
        sizeBytes,
        createdAt: now,
        expiresAt,
        burnAfterRead,
      };
    } else if (r2Key) {
      clip = {
        code,
        kind,
        r2Key,
        mimeType,
        fileName,
        sizeBytes: r2SizeBytes!,
        createdAt: now,
        expiresAt,
        burnAfterRead,
      };
    } else if (blobUrl) {
      clip = {
        code,
        kind,
        blobUrl,
        blobDownloadUrl,
        blobPathname,
        blobAccess,
        mimeType,
        fileName,
        sizeBytes: blobSizeBytes!,
        createdAt: now,
        expiresAt,
        burnAfterRead,
      };
    } else {
      const bytes = fileBytes!;
      if (status.blobEnabled) {
        const uploadedBlob = await uploadBlobPayload(code, fileName!, mimeType, bytes);
        clip = {
          code,
          kind,
          blobUrl: uploadedBlob.url,
          blobDownloadUrl: uploadedBlob.downloadUrl,
          blobPathname: uploadedBlob.pathname,
          blobAccess: uploadedBlob.access,
          mimeType,
          fileName,
          sizeBytes: bytes.byteLength,
          createdAt: now,
          expiresAt,
          burnAfterRead,
        };
      } else {
        const base64 = Buffer.from(bytes).toString("base64");
        clip = {
          code,
          kind,
          content: `data:${mimeType};base64,${base64}`,
          mimeType,
          fileName,
          sizeBytes: bytes.byteLength,
          createdAt: now,
          expiresAt,
          burnAfterRead,
        };
      }
    }

    await saveClip(clip, ttlSeconds);

    return NextResponse.json(
      {
        code,
        kind,
        expiresAt,
        ttlSeconds,
        burnAfterRead,
        fileName,
        sizeBytes: clip.sizeBytes,
        storageDriver: status.driver,
      },
      { status: 201 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to save clipboard item.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
