import { NextResponse } from "next/server";
import { getLiveRoom } from "@/lib/live-signaling";
import {
  createPresignedBlobGetUrl,
  getBlobAccess,
  isBlobConfigured,
} from "@/lib/storage";

export async function POST(request: Request) {
  if (!isBlobConfigured()) {
    return NextResponse.json(
      { error: "Vercel Blob is not configured on this deployment." },
      { status: 501 }
    );
  }

  const body = (await request.json().catch(() => null)) as {
    pathname?: string;
    roomCode?: string;
    forceDownload?: boolean;
  } | null;

  const pathname = typeof body?.pathname === "string" ? body.pathname.trim() : "";
  if (
    !pathname ||
    !pathname.startsWith("clips/u/") ||
    pathname.includes("..")
  ) {
    return NextResponse.json({ error: "Invalid Blob pathname." }, { status: 400 });
  }

  const roomCode = typeof body?.roomCode === "string" ? body.roomCode.trim() : "";
  if (!/^\d{6}$/.test(roomCode)) {
    return NextResponse.json({ error: "Invalid 6-digit room code." }, { status: 400 });
  }

  const room = await getLiveRoom(roomCode);
  if (!room) {
    return NextResponse.json(
      { error: "Live room not found or expired." },
      { status: 404 }
    );
  }

  try {
    const validUntil = Math.trunc(Date.now() + 2 * 60 * 60 * 1000);
    const url = await createPresignedBlobGetUrl(pathname, {
      access: getBlobAccess(),
      validUntil,
      download: Boolean(body?.forceDownload),
    });

    return NextResponse.json(
      { url, expiresAt: validUntil },
      {
        headers: {
          "Cache-Control": "no-store",
        },
      }
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Could not sign Blob download URL.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
