import { NextRequest, NextResponse } from "next/server";
import { buildVdfSeed, verifySlothVdf } from "@/lib/anti-abuse";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import { createPresignedDownloadUrl, isR2Configured } from "@/lib/r2";
import {
  createPresignedBlobGetUrl,
  deleteClip,
  extractPathnameFromBlobUrl,
  getClip,
  isBlobConfigured,
  sanitizeFileName,
} from "@/lib/storage";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ code: string }> }
) {
  const { code } = await params;
  if (!/^\d{6}$/.test(code)) {
    return NextResponse.json(
      { error: "Please enter a valid 6-digit code." },
      { status: 400 }
    );
  }

  if (CLIPBOARD_CONFIG.antiAbuse.enableVdf) {
    const tsParam = request.nextUrl.searchParams.get("ts");
    const proofParam = request.nextUrl.searchParams.get("proof");
    const ts = Number(tsParam);

    if (
      !tsParam ||
      !proofParam ||
      !Number.isFinite(ts) ||
      Math.abs(Date.now() - ts) > CLIPBOARD_CONFIG.antiAbuse.maxTimestampSkewMs
    ) {
      return NextResponse.json(
        { error: "Invalid or expired retrieval proof timestamp." },
        { status: 403 }
      );
    }

    let proofBigInt: bigint;
    try {
      proofBigInt = BigInt(proofParam);
    } catch {
      return NextResponse.json({ error: "Malformed retrieval proof." }, { status: 403 });
    }

    const seed = buildVdfSeed(code, Math.trunc(ts));
    if (!verifySlothVdf(seed, proofBigInt)) {
      return NextResponse.json({ error: "Retrieval proof verification failed." }, { status: 403 });
    }
  }

  const clip = await getClip(code);
  if (!clip) {
    return NextResponse.json(
      { error: "No active data found for that code. It may have expired." },
      { status: 404 }
    );
  }

  const remainingSeconds = Math.max(0, Math.ceil((clip.expiresAt - Date.now()) / 1000));
  let downloadUrl: string | undefined;
  let responseBlobUrl = clip.blobUrl;

  if (clip.r2Key) {
    if (!isR2Configured()) {
      return NextResponse.json(
        { error: "Cloudflare R2 is not configured to serve this file." },
        { status: 500 }
      );
    }
    const forceAttachment =
      clip.kind === "file" || clip.mimeType === "image/svg+xml";
    const urlTtl = clip.burnAfterRead
      ? CLIPBOARD_CONFIG.r2.burnDownloadTtlSeconds
      : Math.max(
          15,
          Math.min(remainingSeconds, CLIPBOARD_CONFIG.r2.presignDownloadTtlSeconds)
        );
    downloadUrl = await createPresignedDownloadUrl(
      clip.r2Key,
      clip.fileName || "clipboard-file",
      forceAttachment,
      urlTtl
    );
  } else if (clip.blobUrl) {
    const forceAttachment =
      clip.kind === "file" || clip.mimeType === "image/svg+xml";
    const isPrivateBlob =
      clip.blobAccess === "private" ||
      clip.blobUrl.includes(".private.blob.vercel-storage.com");

    if (isPrivateBlob) {
      if (!isBlobConfigured()) {
        return NextResponse.json(
          { error: "Vercel Blob is not configured to serve this file." },
          { status: 500 }
        );
      }
      const pathname = clip.blobPathname || extractPathnameFromBlobUrl(clip.blobUrl);
      if (!pathname) {
        return NextResponse.json({ error: "Invalid Blob pathname." }, { status: 500 });
      }
      const urlTtlSec = clip.burnAfterRead
        ? Math.max(300, CLIPBOARD_CONFIG.r2.burnDownloadTtlSeconds)
        : Math.max(60, Math.min(remainingSeconds, 3600));
      const validUntil = Math.trunc(Date.now() + urlTtlSec * 1000);

      downloadUrl = await createPresignedBlobGetUrl(pathname, {
        access: "private",
        validUntil,
        download: forceAttachment,
      });
      responseBlobUrl = forceAttachment
        ? await createPresignedBlobGetUrl(pathname, {
            access: "private",
            validUntil,
            download: false,
          })
        : downloadUrl;
    } else {
      downloadUrl = forceAttachment
        ? clip.blobDownloadUrl || clip.blobUrl
        : clip.blobUrl;
    }
  }

  if (clip.burnAfterRead) {
    await deleteClip(clip, {
      preserveR2Object: Boolean(clip.r2Key),
      preserveBlobObject: Boolean(clip.blobUrl),
    });
  }

  const wantsDownload = request.nextUrl.searchParams.get("download") === "1";
  if (wantsDownload && clip.kind !== "text") {
    if (downloadUrl) {
      return NextResponse.redirect(downloadUrl);
    }
    if (responseBlobUrl) {
      return NextResponse.redirect(responseBlobUrl);
    }
    if (clip.content && clip.content.startsWith("data:")) {
      const commaIdx = clip.content.indexOf(",");
      const b64 = commaIdx >= 0 ? clip.content.slice(commaIdx + 1) : "";
      const buffer = Buffer.from(b64, "base64");
      const safeName = sanitizeFileName(clip.fileName || "clipboard-file");
      return new NextResponse(buffer, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${safeName}"`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        },
      });
    }
  }

  return NextResponse.json(
    {
      code: clip.code,
      kind: clip.kind,
      content: clip.content,
      blobUrl: responseBlobUrl,
      downloadUrl,
      mimeType: clip.mimeType,
      fileName: clip.fileName,
      sizeBytes: clip.sizeBytes,
      createdAt: clip.createdAt,
      expiresAt: clip.expiresAt,
      remainingSeconds,
      burnAfterRead: clip.burnAfterRead,
    },
    {
      headers: {
        "Cache-Control": "no-store",
      },
    }
  );
}
