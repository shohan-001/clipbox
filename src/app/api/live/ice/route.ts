import { NextResponse, connection } from "next/server";

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

export async function GET() {
  await connection();
  const iceServers: RTCIceServer[] = [...DEFAULT_STUN_SERVERS];
  let turnEnabled = false;

  const cfTokenId = process.env.CLOUDFLARE_TURN_TOKEN_ID?.trim();
  const cfApiToken = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();

  if (cfTokenId && cfApiToken) {
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${cfTokenId}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cfApiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl: 3600 }),
          cache: "no-store",
        }
      );
      if (res.ok) {
        const data = (await res.json()) as { iceServers?: RTCIceServer[] };
        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          iceServers.push(...data.iceServers);
          turnEnabled = true;
        }
      }
    } catch {
      // Fall back to default STUN servers if Cloudflare TURN API fails
    }
  } else {
    const turnUrls = process.env.TURN_URLS?.trim();
    const turnUsername = process.env.TURN_USERNAME?.trim();
    const turnCredential = process.env.TURN_CREDENTIAL?.trim();
    if (turnUrls) {
      const urls = turnUrls
        .split(",")
        .map((u) => u.trim())
        .filter(Boolean);
      if (urls.length > 0) {
        iceServers.push({
          urls,
          ...(turnUsername ? { username: turnUsername } : {}),
          ...(turnCredential ? { credential: turnCredential } : {}),
        });
        turnEnabled = true;
      }
    }
  }

  return NextResponse.json(
    { iceServers, turnEnabled },
    {
      headers: {
        "Cache-Control": "no-store",
      },
    }
  );
}
