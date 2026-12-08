import { NextResponse, connection } from "next/server";
import { isAuthorizedRoomPeer } from "@/lib/live-signaling";

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

const PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{6,64}$/;

function isTurnConfigured(): boolean {
  const hasCloudflare = Boolean(
    process.env.CLOUDFLARE_TURN_TOKEN_ID?.trim() &&
      process.env.CLOUDFLARE_TURN_API_TOKEN?.trim()
  );
  const hasMetered = Boolean(
    process.env.METERED_DOMAIN?.trim() && process.env.METERED_API_KEY?.trim()
  );
  const hasStatic = Boolean(process.env.TURN_URLS?.trim());
  return hasCloudflare || hasMetered || hasStatic;
}

function normalizeMeteredHost(raw: string): string | null {
  const stripped = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .split("/")[0]
    ?.trim();
  if (!stripped) return null;
  const host = stripped.includes(".") ? stripped : `${stripped}.metered.live`;
  return /^[a-zA-Z0-9.-]+$/.test(host) ? host : null;
}

async function resolveIceServersWithTurn(): Promise<{
  iceServers: RTCIceServer[];
  turnEnabled: boolean;
}> {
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
      // Fall back to other TURN or STUN
    }
  }

  if (!turnEnabled) {
    const meteredDomain = process.env.METERED_DOMAIN?.trim();
    const meteredApiKey = process.env.METERED_API_KEY?.trim();
    if (meteredDomain && meteredApiKey) {
      const host = normalizeMeteredHost(meteredDomain);
      if (host) {
        try {
          const res = await fetch(
            `https://${host}/api/v1/turn/credentials?apiKey=${encodeURIComponent(
              meteredApiKey
            )}`,
            { cache: "no-store" }
          );
          if (res.ok) {
            const list = (await res.json()) as RTCIceServer[];
            if (Array.isArray(list)) {
              const valid = list.filter(
                (entry) =>
                  entry &&
                  (typeof entry.urls === "string" || Array.isArray(entry.urls))
              );
              if (valid.length > 0) {
                iceServers.push(...valid);
                turnEnabled = true;
              }
            }
          }
        } catch {
          // Fall back to static TURN or STUN
        }
      }
    }
  }

  if (!turnEnabled) {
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

  return { iceServers, turnEnabled };
}

// Public GET returns STUN servers only — NEVER exposes TURN credentials
export async function GET() {
  await connection();
  return NextResponse.json(
    {
      iceServers: DEFAULT_STUN_SERVERS,
      turnConfigured: isTurnConfigured(),
      turnEnabled: false,
    },
    {
      headers: {
        "Cache-Control": "no-store",
      },
    }
  );
}

// Authenticated POST issues TURN credentials only to active room members
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    room?: string;
    peerId?: string;
    hostToken?: string;
  } | null;

  const room = typeof body?.room === "string" ? body.room.trim() : "";
  const peerId = typeof body?.peerId === "string" ? body.peerId.trim() : "";
  const hostToken =
    typeof body?.hostToken === "string" ? body.hostToken.trim() : undefined;

  if (!/^\d{6}$/.test(room) || !PEER_ID_PATTERN.test(peerId)) {
    return NextResponse.json(
      { error: "Valid 6-digit room and peerId are required." },
      { status: 400 }
    );
  }

  const authorized = await isAuthorizedRoomPeer(room, peerId, hostToken);
  if (!authorized) {
    return NextResponse.json(
      { error: "Join an active live room first." },
      { status: 401 }
    );
  }

  const { iceServers, turnEnabled } = await resolveIceServersWithTurn();
  return NextResponse.json(
    {
      iceServers,
      turnConfigured: isTurnConfigured(),
      turnEnabled,
    },
    {
      headers: {
        "Cache-Control": "no-store",
      },
    }
  );
}
