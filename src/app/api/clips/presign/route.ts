import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { computeSha256Hex, verifyPow } from "@/lib/anti-abuse";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import { createPresignedUploadUrl, isR2Configured, sanitizeFileName } from "@/lib/r2";
import type { PowProof } from "@/lib/types";

export async function POST(request: Request) {
  if (!isR2Configured()) {
    return NextResponse.json(
      { error: "Cloudflare R2 is not configured on this deployment." },
      { status: 501 }
    );
  }

  const body = (await request.json().catch(() => null)) as {
    kind?: string;
    fileName?: string;
    mimeType?: string;
    sizeBytes?: number;
    pow?: PowProof;
  } | null;

  if (!body || (body.kind !== "image" && body.kind !== "file")) {
    return NextResponse.json({ error: "Invalid upload kind." }, { status: 400 });
  }

  const fileName = typeof body.fileName === "string" ? body.fileName : "file";
  const mimeType =
    typeof body.mimeType === "string" && body.mimeType.trim()
      ? body.mimeType.trim()
      : "application/octet-stream";
  const sizeBytes = typeof body.sizeBytes === "number" ? body.sizeBytes : Number(body.sizeBytes);

  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return NextResponse.json({ error: "Invalid file size." }, { status: 400 });
  }

  const maxAllowed =
    body.kind === "image"
      ? CLIPBOARD_CONFIG.limits.maxR2ImageBytes
      : CLIPBOARD_CONFIG.limits.maxR2FileBytes;

  if (sizeBytes > maxAllowed) {
    return NextResponse.json(
      {
        error: `File exceeds the ${Math.round(maxAllowed / (1024 * 1024))} MB R2 limit.`,
      },
      { status: 413 }
    );
  }

  if (body.kind === "image" && !mimeType.startsWith("image/")) {
    return NextResponse.json(
      { error: "Uploaded file is not a valid image." },
      { status: 400 }
    );
  }

  if (CLIPBOARD_CONFIG.antiAbuse.enablePow) {
    const payloadHash = await computeSha256Hex(
      `${body.kind}:${fileName}:${sizeBytes}:${mimeType}`
    );
    if (
      !body.pow ||
      !(await verifyPow(payloadHash, body.pow.nonce, body.pow.timestamp, body.pow.hash))
    ) {
      return NextResponse.json(
        { error: "Invalid or expired proof-of-work token." },
        { status: 403 }
      );
    }
  }

  const safeName = sanitizeFileName(fileName);
  const r2Key = `clips/u/${crypto.randomUUID()}/${safeName}`;
  const uploadUrl = await createPresignedUploadUrl(r2Key, mimeType);

  return NextResponse.json(
    {
      uploadUrl,
      r2Key,
      expiresIn: CLIPBOARD_CONFIG.r2.presignUploadTtlSeconds,
    },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
      },
    }
  );
}
