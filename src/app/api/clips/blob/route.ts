import { issueSignedToken } from "@vercel/blob";
import {
  handleUploadPresigned,
  type HandleUploadPresignedBody,
} from "@vercel/blob/client";
import { NextResponse } from "next/server";
import { computeSha256Hex, verifyPow } from "@/lib/anti-abuse";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import { getBlobCommandOptions, isBlobConfigured } from "@/lib/storage";
import type { PowProof } from "@/lib/types";

export async function POST(request: Request) {
  if (!isBlobConfigured()) {
    return NextResponse.json(
      { error: "Vercel Blob is not configured on this deployment." },
      { status: 501 }
    );
  }

  const body = (await request.json().catch(() => null)) as HandleUploadPresignedBody | null;
  if (!body || !("type" in body)) {
    return NextResponse.json({ error: "Invalid upload payload." }, { status: 400 });
  }

  if (body.type !== "blob.generate-presigned-url") {
    return NextResponse.json(
      { error: "Unsupported Blob upload event type." },
      { status: 400 }
    );
  }

  try {
    const jsonResponse = await handleUploadPresigned({
      webhookPublicKey:
        process.env.BLOB_WEBHOOK_PUBLIC_KEY || "unused-client-presign-only",
      body,
      request,
      getSignedToken: async (pathname, clientPayload) => {
        if (!pathname.startsWith("clips/u/") || pathname.includes("..")) {
          throw new Error("Invalid upload path.");
        }
        const hasUniqueFolder = /^clips\/u\/[a-zA-Z0-9_-]{8,64}\/[^/]+$/.test(
          pathname
        );

        let parsed: {
          kind?: string;
          fileName?: string;
          mimeType?: string;
          sizeBytes?: number;
          pow?: PowProof;
        } | null = null;

        if (clientPayload) {
          try {
            parsed = JSON.parse(clientPayload);
          } catch {
            throw new Error("Malformed upload metadata.");
          }
        }

        if (!parsed || (parsed.kind !== "image" && parsed.kind !== "file")) {
          throw new Error("Invalid upload kind.");
        }

        const fileName = typeof parsed.fileName === "string" ? parsed.fileName : "file";
        const mimeType =
          typeof parsed.mimeType === "string" && parsed.mimeType.trim()
            ? parsed.mimeType.trim()
            : "application/octet-stream";
        const sizeBytes =
          typeof parsed.sizeBytes === "number"
            ? parsed.sizeBytes
            : Number(parsed.sizeBytes);

        if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
          throw new Error("Invalid file size.");
        }

        const maxAllowed =
          parsed.kind === "image"
            ? CLIPBOARD_CONFIG.limits.maxImageBytes
            : CLIPBOARD_CONFIG.limits.maxFileBytes;

        if (sizeBytes > maxAllowed) {
          throw new Error(
            `File exceeds the ${Math.round(maxAllowed / (1024 * 1024))} MB limit.`
          );
        }

        if (parsed.kind === "image" && !mimeType.startsWith("image/")) {
          throw new Error("Uploaded file is not a valid image.");
        }

        if (CLIPBOARD_CONFIG.antiAbuse.enablePow) {
          const payloadHash = await computeSha256Hex(
            `${parsed.kind}:${fileName}:${sizeBytes}:${mimeType}`
          );
          if (
            !parsed.pow ||
            !(await verifyPow(
              payloadHash,
              parsed.pow.nonce,
              parsed.pow.timestamp,
              parsed.pow.hash
            ))
          ) {
            throw new Error("Invalid or expired proof-of-work token.");
          }
        }

        const validUntil = Math.trunc(
          Date.now() + CLIPBOARD_CONFIG.blob.clientTokenTtlMs
        );
        const allowedContentTypes =
          parsed.kind === "image" ? ["image/*"] : undefined;

        const token = await issueSignedToken({
          ...getBlobCommandOptions(),
          pathname,
          operations: ["put"],
          validUntil,
          maximumSizeInBytes: maxAllowed,
          ...(allowedContentTypes ? { allowedContentTypes } : {}),
        });

        return {
          token,
          urlOptions: {
            addRandomSuffix: !hasUniqueFolder,
            maximumSizeInBytes: maxAllowed,
            ...(allowedContentTypes ? { allowedContentTypes } : {}),
            validUntil,
            ttlDays: CLIPBOARD_CONFIG.blob.ttlDays,
          },
        };
      },
    });

    return NextResponse.json(jsonResponse, {
      headers: {
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Could not authorize Blob upload.";
    const status = message.includes("proof-of-work") ? 403 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
