import { NextRequest, NextResponse } from "next/server";
import {
  closeLiveRoom,
  consumeGuestAnswer,
  consumeHostOffers,
  getLiveRoom,
  joinMeshRoom,
  joinRelayRoom,
  leaveMeshRoom,
  pollMeshRoom,
  pollRelayRoom,
  postRelayMessage,
  pushMeshSignal,
  setLiveRoomLocked,
  submitGuestOffer,
  submitHostAnswer,
} from "@/lib/live-signaling";

const PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{6,64}$/;
const MAX_SDP_LENGTH = 65_536;
const MAX_RELAY_CIPHERTEXT = 220_000;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ room: string }> }
) {
  const { room } = await params;
  if (!/^\d{6}$/.test(room)) {
    return NextResponse.json({ error: "Invalid 6-digit room code." }, { status: 400 });
  }

  const role = request.nextUrl.searchParams.get("role");
  const sinceRaw = Number(request.nextUrl.searchParams.get("since") || "0");
  const sinceSeq = Number.isFinite(sinceRaw) && sinceRaw >= 0 ? Math.trunc(sinceRaw) : 0;

  if (role === "host") {
    const token =
      request.headers.get("x-host-token") ||
      request.nextUrl.searchParams.get("token") ||
      "";
    if (!token) {
      return NextResponse.json({ error: "Missing host token." }, { status: 401 });
    }
    const result = await consumeHostOffers(room, token, sinceSeq);
    if (!result.ok) {
      return NextResponse.json(
        { error: result.status === 404 ? "Room not found or expired." : "Unauthorized." },
        { status: result.status }
      );
    }
    return NextResponse.json(
      {
        locked: result.locked,
        offers: result.offers,
        relayPeers: result.relayPeers,
        relayMessages: result.relayMessages,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  if (role === "guest") {
    const peerId = request.nextUrl.searchParams.get("peerId") || "";
    if (!PEER_ID_PATTERN.test(peerId)) {
      return NextResponse.json({ error: "Invalid peerId." }, { status: 400 });
    }
    const result = await consumeGuestAnswer(room, peerId);
    if (!result.roomOpen) {
      return NextResponse.json(
        { error: "Live room not found or expired." },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { answer: result.answer },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  if (role === "relay") {
    const peerId = request.nextUrl.searchParams.get("peerId") || "";
    if (!PEER_ID_PATTERN.test(peerId)) {
      return NextResponse.json({ error: "Invalid peerId." }, { status: 400 });
    }
    const result = await pollRelayRoom(room, peerId, sinceSeq);
    if (!result.ok) {
      return NextResponse.json(
        { error: "Live room not found or expired." },
        { status: 404 }
      );
    }
    return NextResponse.json(
      {
        locked: result.locked,
        hostName: result.hostName,
        peers: result.peers,
        messages: result.messages,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  if (role === "mesh") {
    const peerId = request.nextUrl.searchParams.get("peerId") || "";
    if (!PEER_ID_PATTERN.test(peerId)) {
      return NextResponse.json({ error: "Invalid peerId." }, { status: 400 });
    }
    const token =
      request.headers.get("x-host-token") ||
      request.nextUrl.searchParams.get("token") ||
      undefined;
    const result = await pollMeshRoom(room, peerId, sinceSeq, token);
    if (!result.ok) {
      return NextResponse.json(
        { error: "Live room not found or expired." },
        { status: 404 }
      );
    }
    return NextResponse.json(
      {
        locked: result.locked,
        hostName: result.hostName,
        peers: result.peers,
        signals: result.signals,
        messages: result.messages,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  const meta = await getLiveRoom(room);
  if (!meta) {
    return NextResponse.json({ error: "Live room not found or expired." }, { status: 404 });
  }
  return NextResponse.json(
    { room: meta.room, hostName: meta.hostName, locked: meta.locked },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ room: string }> }
) {
  const { room } = await params;
  if (!/^\d{6}$/.test(room)) {
    return NextResponse.json({ error: "Invalid 6-digit room code." }, { status: 400 });
  }

  const body = (await request.json().catch(() => null)) as {
    action?: string;
    peerId?: string;
    senderId?: string;
    deviceName?: string;
    sdp?: string;
    hostToken?: string;
    locked?: boolean;
    id?: string;
    senderName?: string;
    iv?: string;
    ciphertext?: string;
    timestamp?: number;
    to?: string;
    kind?: string;
    candidates?: Array<Record<string, unknown>>;
  } | null;

  if (!body || typeof body.action !== "string") {
    return NextResponse.json({ error: "Invalid signaling payload." }, { status: 400 });
  }

  if (body.action === "offer") {
    if (
      typeof body.peerId !== "string" ||
      !PEER_ID_PATTERN.test(body.peerId) ||
      typeof body.sdp !== "string" ||
      body.sdp.length === 0 ||
      body.sdp.length > MAX_SDP_LENGTH
    ) {
      return NextResponse.json({ error: "Invalid WebRTC offer." }, { status: 400 });
    }
    const deviceName =
      typeof body.deviceName === "string" && body.deviceName.trim()
        ? body.deviceName.trim().slice(0, 40)
        : "Guest Device";

    const res = await submitGuestOffer(room, {
      peerId: body.peerId,
      deviceName,
      sdp: body.sdp,
      createdAt: Date.now(),
    });
    if (!res.ok) {
      if (res.reason === "not_found") {
        return NextResponse.json(
          { error: "Live room not found or expired." },
          { status: 404 }
        );
      }
      if (res.reason === "locked") {
        return NextResponse.json(
          { error: "This live room is locked by the host." },
          { status: 423 }
        );
      }
      return NextResponse.json(
        { error: "Too many pending joins in this room. Try again shortly." },
        { status: 429 }
      );
    }
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }

  if (body.action === "answer") {
    if (
      typeof body.hostToken !== "string" ||
      !body.hostToken ||
      typeof body.peerId !== "string" ||
      !PEER_ID_PATTERN.test(body.peerId) ||
      typeof body.sdp !== "string" ||
      body.sdp.length === 0 ||
      body.sdp.length > MAX_SDP_LENGTH
    ) {
      return NextResponse.json({ error: "Invalid WebRTC answer." }, { status: 400 });
    }
    const res = await submitHostAnswer(room, body.hostToken, {
      peerId: body.peerId,
      hostName: "Host",
      sdp: body.sdp,
      createdAt: Date.now(),
    });
    if (!res.ok) {
      return NextResponse.json(
        { error: res.status === 404 ? "Room not found." : "Unauthorized." },
        { status: res.status }
      );
    }
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }

  if (body.action === "lock") {
    if (typeof body.hostToken !== "string" || typeof body.locked !== "boolean") {
      return NextResponse.json({ error: "Invalid lock payload." }, { status: 400 });
    }
    const res = await setLiveRoomLocked(room, body.hostToken, body.locked);
    if (!res.ok) {
      return NextResponse.json(
        { error: res.status === 404 ? "Room not found." : "Unauthorized." },
        { status: res.status }
      );
    }
    return NextResponse.json(
      { ok: true, locked: body.locked },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  if (body.action === "relay-join") {
    if (typeof body.peerId !== "string" || !PEER_ID_PATTERN.test(body.peerId)) {
      return NextResponse.json({ error: "Invalid peerId." }, { status: 400 });
    }
    const deviceName =
      typeof body.deviceName === "string" && body.deviceName.trim()
        ? body.deviceName.trim().slice(0, 40)
        : "Guest Device";
    const res = await joinRelayRoom(room, body.peerId, deviceName);
    if (!res.ok) {
      return NextResponse.json(
        {
          error:
            res.status === 423
              ? "This live room is locked by the host."
              : "Live room not found or expired.",
        },
        { status: res.status }
      );
    }
    return NextResponse.json(
      {
        roomSecret: res.roomSecret,
        hostName: res.hostName,
        peers: res.peers,
        messages: res.messages,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  if (body.action === "relay-send") {
    if (
      typeof body.peerId !== "string" ||
      !PEER_ID_PATTERN.test(body.peerId) ||
      typeof body.id !== "string" ||
      !body.id ||
      typeof body.iv !== "string" ||
      !body.iv ||
      typeof body.ciphertext !== "string" ||
      body.ciphertext.length === 0 ||
      body.ciphertext.length > MAX_RELAY_CIPHERTEXT
    ) {
      return NextResponse.json({ error: "Invalid relay payload." }, { status: 400 });
    }
    const senderName =
      typeof body.senderName === "string" && body.senderName.trim()
        ? body.senderName.trim().slice(0, 40)
        : "Device";
    const senderId =
      typeof body.hostToken === "string" &&
      typeof body.senderId === "string" &&
      PEER_ID_PATTERN.test(body.senderId)
        ? body.senderId
        : body.peerId;

    const res = await postRelayMessage(
      room,
      body.peerId,
      {
        id: body.id.slice(0, 64),
        senderId,
        senderName,
        iv: body.iv,
        ciphertext: body.ciphertext,
        timestamp:
          typeof body.timestamp === "number" ? body.timestamp : Date.now(),
      },
      typeof body.hostToken === "string" ? body.hostToken : undefined
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.status === 404 ? "Room not found." : "Unauthorized peer." },
        { status: res.status }
      );
    }
    return NextResponse.json(
      { ok: true, seq: res.seq },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  if (body.action === "mesh-join") {
    if (typeof body.peerId !== "string" || !PEER_ID_PATTERN.test(body.peerId)) {
      return NextResponse.json({ error: "Invalid peerId." }, { status: 400 });
    }
    const deviceName =
      typeof body.deviceName === "string" && body.deviceName.trim()
        ? body.deviceName.trim().slice(0, 40)
        : "Device";
    const res = await joinMeshRoom(
      room,
      body.peerId,
      deviceName,
      typeof body.hostToken === "string" ? body.hostToken : undefined
    );
    if (!res.ok) {
      return NextResponse.json(
        {
          error:
            res.status === 423
              ? "This live room is locked by the host."
              : "Live room not found or expired.",
        },
        { status: res.status }
      );
    }
    return NextResponse.json(
      {
        isHost: res.isHost,
        hostName: res.hostName,
        roomSecret: res.roomSecret,
        locked: res.locked,
        peers: res.peers,
        messages: res.messages,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  if (body.action === "mesh-signal") {
    if (
      typeof body.peerId !== "string" ||
      !PEER_ID_PATTERN.test(body.peerId) ||
      typeof body.to !== "string" ||
      !PEER_ID_PATTERN.test(body.to) ||
      body.peerId === body.to ||
      (body.kind !== "offer" &&
        body.kind !== "answer" &&
        body.kind !== "candidates")
    ) {
      return NextResponse.json({ error: "Invalid mesh signal." }, { status: 400 });
    }

    if (body.kind === "offer" || body.kind === "answer") {
      if (
        typeof body.sdp !== "string" ||
        body.sdp.length === 0 ||
        body.sdp.length > MAX_SDP_LENGTH
      ) {
        return NextResponse.json({ error: "Invalid SDP payload." }, { status: 400 });
      }
    } else {
      if (
        !Array.isArray(body.candidates) ||
        body.candidates.length === 0 ||
        body.candidates.length > 32
      ) {
        return NextResponse.json(
          { error: "Invalid ICE candidates batch." },
          { status: 400 }
        );
      }
      const serializedLen = JSON.stringify(body.candidates).length;
      if (serializedLen > 24_000) {
        return NextResponse.json(
          { error: "ICE candidates payload too large." },
          { status: 400 }
        );
      }
    }

    const fromName =
      typeof body.deviceName === "string" && body.deviceName.trim()
        ? body.deviceName.trim().slice(0, 40)
        : "Device";

    const res = await pushMeshSignal(
      room,
      {
        id:
          typeof body.id === "string" && body.id
            ? body.id.slice(0, 64)
            : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        from: body.peerId,
        fromName,
        to: body.to,
        kind: body.kind,
        sdp: body.sdp,
        candidates: body.candidates,
        createdAt: Date.now(),
      },
      typeof body.hostToken === "string" ? body.hostToken : undefined
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.status === 404 ? "Room not found." : "Unauthorized peer." },
        { status: res.status }
      );
    }
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }

  if (body.action === "mesh-leave") {
    if (typeof body.peerId !== "string" || !PEER_ID_PATTERN.test(body.peerId)) {
      return NextResponse.json({ error: "Invalid peerId." }, { status: 400 });
    }
    await leaveMeshRoom(room, body.peerId);
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  }

  return NextResponse.json({ error: "Unsupported signaling action." }, { status: 400 });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ room: string }> }
) {
  const { room } = await params;
  if (!/^\d{6}$/.test(room)) {
    return NextResponse.json({ error: "Invalid 6-digit room code." }, { status: 400 });
  }

  let token = request.headers.get("x-host-token") || "";
  if (!token) {
    const body = (await request.json().catch(() => null)) as { hostToken?: string } | null;
    token = body?.hostToken || "";
  }
  if (!token) {
    return NextResponse.json({ error: "Missing host token." }, { status: 401 });
  }

  const res = await closeLiveRoom(room, token);
  if (!res.ok) {
    return NextResponse.json(
      { error: res.status === 404 ? "Room already closed." : "Unauthorized." },
      { status: res.status }
    );
  }
  return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
