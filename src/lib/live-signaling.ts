import crypto from "node:crypto";
import { getSharedRedisClient } from "./storage";

const LIVE_ROOM_TTL_SECONDS = 300;
const LIVE_ANSWER_TTL_SECONDS = 60;
const LIVE_RELAY_TTL_SECONDS = 180;
const LIVE_SIGNAL_TTL_SECONDS = 60;
const MAX_PENDING_OFFERS = 12;
const MAX_RELAY_MESSAGES = 40;
const MAX_MESH_SIGNALS = 80;
const RELAY_PEER_STALE_MS = 25_000;

export interface LiveRoomMeta {
  room: string;
  hostToken: string;
  roomSecret: string;
  hostName: string;
  locked: boolean;
  createdAt: number;
  expiresAt: number;
}

export interface PendingOffer {
  peerId: string;
  deviceName: string;
  sdp: string;
  createdAt: number;
}

export interface PendingAnswer {
  peerId: string;
  hostName: string;
  sdp: string;
  createdAt: number;
  expiresAt?: number;
}

export interface RelayPeer {
  peerId: string;
  deviceName: string;
  lastSeen: number;
}

export interface EncryptedRelayMessage {
  id: string;
  seq: number;
  senderId: string;
  senderName: string;
  iv: string;
  ciphertext: string;
  timestamp: number;
}

export interface MeshPeer {
  peerId: string;
  deviceName: string;
  isHost: boolean;
  lastSeen: number;
}

export interface MeshSignal {
  id: string;
  from: string;
  fromName: string;
  to: string;
  kind: "offer" | "answer" | "candidates";
  sdp?: string;
  candidates?: Array<Record<string, unknown>>;
  createdAt: number;
}

interface LiveMemoryStore {
  rooms: Map<string, LiveRoomMeta>;
  offers: Map<string, PendingOffer[]>;
  answers: Map<string, PendingAnswer>;
  relayPeers: Map<string, RelayPeer[]>;
  relayMessages: Map<string, EncryptedRelayMessage[]>;
  meshPeers: Map<string, MeshPeer[]>;
  meshSignals: Map<string, { signals: MeshSignal[]; expiresAt: number }>;
}

const globalForLive = globalThis as typeof globalThis & {
  __liveRoomMemoryStore?: LiveMemoryStore;
};

function getMemoryStore(): LiveMemoryStore {
  if (!globalForLive.__liveRoomMemoryStore) {
    globalForLive.__liveRoomMemoryStore = {
      rooms: new Map(),
      offers: new Map(),
      answers: new Map(),
      relayPeers: new Map(),
      relayMessages: new Map(),
      meshPeers: new Map(),
      meshSignals: new Map(),
    };
  }
  if (!globalForLive.__liveRoomMemoryStore.meshPeers) {
    globalForLive.__liveRoomMemoryStore.meshPeers = new Map();
  }
  if (!globalForLive.__liveRoomMemoryStore.meshSignals) {
    globalForLive.__liveRoomMemoryStore.meshSignals = new Map();
  }
  return globalForLive.__liveRoomMemoryStore;
}

function pruneMemoryStore(store: LiveMemoryStore): void {
  const now = Date.now();
  for (const [room, meta] of store.rooms.entries()) {
    if (meta.expiresAt <= now) {
      store.rooms.delete(room);
      store.offers.delete(room);
      store.relayPeers.delete(room);
      store.relayMessages.delete(room);
      store.meshPeers.delete(room);
    }
  }
  for (const [key, ans] of store.answers.entries()) {
    if ((ans.expiresAt ?? 0) <= now) {
      store.answers.delete(key);
    }
  }
  for (const [key, box] of store.meshSignals.entries()) {
    if (box.expiresAt <= now) {
      store.meshSignals.delete(key);
    }
  }
}

function metaKey(room: string): string {
  return `live:${room}:meta`;
}

function offersKey(room: string): string {
  return `live:${room}:offers`;
}

function answerKey(room: string, peerId: string): string {
  return `live:${room}:answer:${peerId}`;
}

function relayPeersKey(room: string): string {
  return `live:${room}:relay-peers`;
}

function relayMessagesKey(room: string): string {
  return `live:${room}:relay-msgs`;
}

function meshPeersKey(room: string): string {
  return `live:${room}:mesh-peers`;
}

function meshSignalsKey(room: string, peerId: string): string {
  return `live:${room}:signals:${peerId}`;
}

function tokensMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function roomExists(room: string): Promise<boolean> {
  const redis = getSharedRedisClient();
  if (redis) {
    return (await redis.exists(metaKey(room))) > 0;
  }
  const store = getMemoryStore();
  pruneMemoryStore(store);
  return store.rooms.has(room);
}

export async function createLiveRoom(
  rawHostName?: string
): Promise<{
  room: string;
  hostToken: string;
  roomSecret: string;
  hostName: string;
  expiresAt: number;
}> {
  const hostName = (rawHostName || "Host Device").trim().slice(0, 40) || "Host Device";
  let room = "";
  for (let i = 0; i < 10; i++) {
    const candidate = crypto.randomInt(100_000, 1_000_000).toString();
    if (!(await roomExists(candidate))) {
      room = candidate;
      break;
    }
  }
  if (!room) {
    throw new Error("Unable to allocate a live room code. Please retry.");
  }

  const hostToken = crypto.randomBytes(24).toString("hex");
  const roomSecret = crypto.randomBytes(24).toString("base64url");
  const now = Date.now();
  const expiresAt = now + LIVE_ROOM_TTL_SECONDS * 1000;
  const meta: LiveRoomMeta = {
    room,
    hostToken,
    roomSecret,
    hostName,
    locked: false,
    createdAt: now,
    expiresAt,
  };

  const redis = getSharedRedisClient();
  if (redis) {
    await redis.set(metaKey(room), meta, { ex: LIVE_ROOM_TTL_SECONDS });
  } else {
    const store = getMemoryStore();
    pruneMemoryStore(store);
    store.rooms.set(room, meta);
  }

  return { room, hostToken, roomSecret, hostName, expiresAt };
}

export async function getLiveRoom(room: string): Promise<LiveRoomMeta | null> {
  const redis = getSharedRedisClient();
  if (redis) {
    const meta = await redis.get<LiveRoomMeta>(metaKey(room));
    if (!meta) return null;
    if (meta.expiresAt <= Date.now()) {
      await redis.del(metaKey(room));
      return null;
    }
    return meta;
  }

  const store = getMemoryStore();
  pruneMemoryStore(store);
  return store.rooms.get(room) ?? null;
}

export async function setLiveRoomLocked(
  room: string,
  hostToken: string,
  locked: boolean
): Promise<{ ok: boolean; status: 200 | 401 | 404 }> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };
  if (!tokensMatch(meta.hostToken, hostToken)) return { ok: false, status: 401 };

  const updated: LiveRoomMeta = {
    ...meta,
    locked,
    expiresAt: Date.now() + LIVE_ROOM_TTL_SECONDS * 1000,
  };

  const redis = getSharedRedisClient();
  if (redis) {
    await redis.set(metaKey(room), updated, { ex: LIVE_ROOM_TTL_SECONDS });
  } else {
    getMemoryStore().rooms.set(room, updated);
  }
  return { ok: true, status: 200 };
}

export async function closeLiveRoom(
  room: string,
  hostToken: string
): Promise<{ ok: boolean; status: 200 | 401 | 404 }> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };
  if (!tokensMatch(meta.hostToken, hostToken)) return { ok: false, status: 401 };

  const redis = getSharedRedisClient();
  if (redis) {
    await redis.del(
      metaKey(room),
      offersKey(room),
      relayPeersKey(room),
      relayMessagesKey(room),
      meshPeersKey(room)
    );
  } else {
    const store = getMemoryStore();
    store.rooms.delete(room);
    store.offers.delete(room);
    store.relayPeers.delete(room);
    store.relayMessages.delete(room);
    store.meshPeers.delete(room);
  }
  return { ok: true, status: 200 };
}

export async function submitGuestOffer(
  room: string,
  offer: PendingOffer
): Promise<{ ok: true } | { ok: false; reason: "not_found" | "locked" | "full" }> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, reason: "not_found" };
  if (meta.locked) return { ok: false, reason: "locked" };

  const redis = getSharedRedisClient();
  if (redis) {
    const existing = (await redis.get<PendingOffer[]>(offersKey(room))) ?? [];
    const filtered = existing.filter((item) => item.peerId !== offer.peerId);
    if (filtered.length >= MAX_PENDING_OFFERS) {
      return { ok: false, reason: "full" };
    }
    filtered.push(offer);
    await redis.set(offersKey(room), filtered, { ex: LIVE_ROOM_TTL_SECONDS });
    return { ok: true };
  }

  const store = getMemoryStore();
  const existing = store.offers.get(room) ?? [];
  const filtered = existing.filter((item) => item.peerId !== offer.peerId);
  if (filtered.length >= MAX_PENDING_OFFERS) {
    return { ok: false, reason: "full" };
  }
  filtered.push(offer);
  store.offers.set(room, filtered);
  return { ok: true };
}

async function readActiveRelayPeers(room: string): Promise<RelayPeer[]> {
  const cutoff = Date.now() - RELAY_PEER_STALE_MS;
  const redis = getSharedRedisClient();
  if (redis) {
    const list = (await redis.get<RelayPeer[]>(relayPeersKey(room))) ?? [];
    return list.filter((p) => p.lastSeen > cutoff);
  }
  const store = getMemoryStore();
  return (store.relayPeers.get(room) ?? []).filter((p) => p.lastSeen > cutoff);
}

async function readActiveMeshPeers(room: string): Promise<MeshPeer[]> {
  const cutoff = Date.now() - RELAY_PEER_STALE_MS;
  const redis = getSharedRedisClient();
  if (redis) {
    const list = (await redis.get<MeshPeer[]>(meshPeersKey(room))) ?? [];
    return list.filter((p) => p.lastSeen > cutoff);
  }
  const store = getMemoryStore();
  return (store.meshPeers.get(room) ?? []).filter((p) => p.lastSeen > cutoff);
}

async function readRelayMessages(room: string): Promise<EncryptedRelayMessage[]> {
  const redis = getSharedRedisClient();
  if (redis) {
    return (await redis.get<EncryptedRelayMessage[]>(relayMessagesKey(room))) ?? [];
  }
  return getMemoryStore().relayMessages.get(room) ?? [];
}

export async function consumeHostOffers(
  room: string,
  hostToken: string,
  sinceSeq = 0
): Promise<
  | {
      ok: true;
      locked: boolean;
      offers: PendingOffer[];
      relayPeers: RelayPeer[];
      relayMessages: EncryptedRelayMessage[];
    }
  | { ok: false; status: 401 | 404 }
> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };
  if (!tokensMatch(meta.hostToken, hostToken)) return { ok: false, status: 401 };

  const relayPeers = await readActiveRelayPeers(room);
  const allMessages = await readRelayMessages(room);
  const relayMessages = allMessages.filter((m) => m.seq > sinceSeq);
  const shouldKeepAlive = !meta.locked || relayPeers.length > 0;

  const refreshedMeta: LiveRoomMeta = {
    ...meta,
    expiresAt: Date.now() + LIVE_ROOM_TTL_SECONDS * 1000,
  };

  const redis = getSharedRedisClient();
  if (redis) {
    const offers = (await redis.get<PendingOffer[]>(offersKey(room))) ?? [];
    if (offers.length > 0) {
      await redis.del(offersKey(room));
    }
    if (shouldKeepAlive) {
      await redis.set(metaKey(room), refreshedMeta, { ex: LIVE_ROOM_TTL_SECONDS });
    }
    return {
      ok: true,
      locked: meta.locked,
      offers,
      relayPeers,
      relayMessages,
    };
  }

  const store = getMemoryStore();
  const offers = store.offers.get(room) ?? [];
  if (offers.length > 0) {
    store.offers.delete(room);
  }
  if (shouldKeepAlive) {
    store.rooms.set(room, refreshedMeta);
  }
  return {
    ok: true,
    locked: meta.locked,
    offers,
    relayPeers,
    relayMessages,
  };
}

export async function submitHostAnswer(
  room: string,
  hostToken: string,
  answer: PendingAnswer
): Promise<{ ok: boolean; status: 200 | 401 | 404 }> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };
  if (!tokensMatch(meta.hostToken, hostToken)) return { ok: false, status: 401 };

  const stored: PendingAnswer = {
    ...answer,
    hostName: meta.hostName,
    expiresAt: Date.now() + LIVE_ANSWER_TTL_SECONDS * 1000,
  };

  const redis = getSharedRedisClient();
  if (redis) {
    await redis.set(answerKey(room, answer.peerId), stored, {
      ex: LIVE_ANSWER_TTL_SECONDS,
    });
  } else {
    const store = getMemoryStore();
    pruneMemoryStore(store);
    store.answers.set(answerKey(room, answer.peerId), stored);
  }
  return { ok: true, status: 200 };
}

export async function consumeGuestAnswer(
  room: string,
  peerId: string
): Promise<{ roomOpen: boolean; answer: PendingAnswer | null }> {
  const meta = await getLiveRoom(room);
  if (!meta) {
    return { roomOpen: false, answer: null };
  }

  const key = answerKey(room, peerId);
  const redis = getSharedRedisClient();
  if (redis) {
    const answer = await redis.get<PendingAnswer>(key);
    if (answer) {
      await redis.del(key);
    }
    return { roomOpen: true, answer: answer ?? null };
  }

  const store = getMemoryStore();
  pruneMemoryStore(store);
  const answer = store.answers.get(key) ?? null;
  if (answer) {
    store.answers.delete(key);
  }
  return { roomOpen: true, answer };
}

export async function joinRelayRoom(
  room: string,
  peerId: string,
  deviceName: string
): Promise<
  | {
      ok: true;
      hostName: string;
      roomSecret: string;
      peers: RelayPeer[];
      messages: EncryptedRelayMessage[];
    }
  | { ok: false; status: 404 | 423 }
> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };

  const now = Date.now();
  const activePeers = await readActiveRelayPeers(room);
  const alreadyJoined = activePeers.some((p) => p.peerId === peerId);
  if (meta.locked && !alreadyJoined) {
    return { ok: false, status: 423 };
  }

  const updatedPeers = activePeers.filter((p) => p.peerId !== peerId);
  updatedPeers.push({ peerId, deviceName, lastSeen: now });

  const redis = getSharedRedisClient();
  if (redis) {
    await redis.set(relayPeersKey(room), updatedPeers, {
      ex: LIVE_RELAY_TTL_SECONDS,
    });
  } else {
    getMemoryStore().relayPeers.set(room, updatedPeers);
  }

  const messages = await readRelayMessages(room);
  return {
    ok: true,
    hostName: meta.hostName,
    roomSecret: meta.roomSecret,
    peers: updatedPeers,
    messages,
  };
}

export async function postRelayMessage(
  room: string,
  peerId: string,
  msg: Omit<EncryptedRelayMessage, "seq">,
  hostToken?: string
): Promise<{ ok: true; seq: number } | { ok: false; status: 401 | 404 }> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };

  const isHost = Boolean(hostToken && tokensMatch(meta.hostToken, hostToken));
  if (!isHost) {
    const [activeRelay, activeMesh] = await Promise.all([
      readActiveRelayPeers(room),
      readActiveMeshPeers(room),
    ]);
    if (
      !activeRelay.some((p) => p.peerId === peerId) &&
      !activeMesh.some((p) => p.peerId === peerId)
    ) {
      return { ok: false, status: 401 };
    }
  }

  const existing = await readRelayMessages(room);
  const nextSeq = (existing[existing.length - 1]?.seq ?? 0) + 1;
  const storedMsg: EncryptedRelayMessage = {
    ...msg,
    seq: nextSeq,
  };
  const updated = [...existing, storedMsg].slice(-MAX_RELAY_MESSAGES);

  const redis = getSharedRedisClient();
  if (redis) {
    await redis.set(relayMessagesKey(room), updated, {
      ex: LIVE_RELAY_TTL_SECONDS,
    });
  } else {
    getMemoryStore().relayMessages.set(room, updated);
  }

  return { ok: true, seq: nextSeq };
}

export async function pollRelayRoom(
  room: string,
  peerId: string,
  sinceSeq: number
): Promise<
  | {
      ok: true;
      locked: boolean;
      hostName: string;
      peers: RelayPeer[];
      messages: EncryptedRelayMessage[];
    }
  | { ok: false; status: 404 }
> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };

  const now = Date.now();
  const activePeers = await readActiveRelayPeers(room);
  const idx = activePeers.findIndex((p) => p.peerId === peerId);
  if (idx >= 0) {
    activePeers[idx] = { ...activePeers[idx], lastSeen: now };
    const redis = getSharedRedisClient();
    if (redis) {
      await redis.set(relayPeersKey(room), activePeers, {
        ex: LIVE_RELAY_TTL_SECONDS,
      });
    } else {
      getMemoryStore().relayPeers.set(room, activePeers);
    }
  }

  const allMessages = await readRelayMessages(room);
  const messages = allMessages.filter((m) => m.seq > sinceSeq);

  return {
    ok: true,
    locked: meta.locked,
    hostName: meta.hostName,
    peers: activePeers,
    messages,
  };
}

export async function joinMeshRoom(
  room: string,
  peerId: string,
  deviceName: string,
  hostToken?: string
): Promise<
  | {
      ok: true;
      isHost: boolean;
      hostName: string;
      roomSecret: string;
      locked: boolean;
      peers: MeshPeer[];
      messages: EncryptedRelayMessage[];
    }
  | { ok: false; status: 404 | 423 }
> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };

  const isHost = Boolean(hostToken && tokensMatch(meta.hostToken, hostToken));
  const activePeers = await readActiveMeshPeers(room);
  const alreadyJoined = activePeers.some((p) => p.peerId === peerId);
  if (meta.locked && !isHost && !alreadyJoined) {
    return { ok: false, status: 423 };
  }

  const now = Date.now();
  const updatedPeers = activePeers.filter((p) => p.peerId !== peerId);
  updatedPeers.push({ peerId, deviceName, isHost, lastSeen: now });

  const redis = getSharedRedisClient();
  if (redis) {
    await redis.set(meshPeersKey(room), updatedPeers, {
      ex: LIVE_RELAY_TTL_SECONDS,
    });
    if (!meta.locked || isHost) {
      await redis.set(
        metaKey(room),
        { ...meta, expiresAt: now + LIVE_ROOM_TTL_SECONDS * 1000 },
        { ex: LIVE_ROOM_TTL_SECONDS }
      );
    }
  } else {
    const store = getMemoryStore();
    store.meshPeers.set(room, updatedPeers);
    if (!meta.locked || isHost) {
      store.rooms.set(room, {
        ...meta,
        expiresAt: now + LIVE_ROOM_TTL_SECONDS * 1000,
      });
    }
  }

  const messages = await readRelayMessages(room);
  return {
    ok: true,
    isHost,
    hostName: meta.hostName,
    roomSecret: meta.roomSecret,
    locked: meta.locked,
    peers: updatedPeers,
    messages,
  };
}

export async function leaveMeshRoom(room: string, peerId: string): Promise<void> {
  const [meshPeers, relayPeers] = await Promise.all([
    readActiveMeshPeers(room),
    readActiveRelayPeers(room),
  ]);
  const nextMesh = meshPeers.filter((p) => p.peerId !== peerId);
  const nextRelay = relayPeers.filter((p) => p.peerId !== peerId);
  const sigKey = meshSignalsKey(room, peerId);

  const redis = getSharedRedisClient();
  if (redis) {
    await Promise.all([
      redis.set(meshPeersKey(room), nextMesh, { ex: LIVE_RELAY_TTL_SECONDS }),
      redis.set(relayPeersKey(room), nextRelay, { ex: LIVE_RELAY_TTL_SECONDS }),
      redis.del(sigKey),
    ]);
  } else {
    const store = getMemoryStore();
    store.meshPeers.set(room, nextMesh);
    store.relayPeers.set(room, nextRelay);
    store.meshSignals.delete(sigKey);
  }
}

export async function pushMeshSignal(
  room: string,
  signal: MeshSignal,
  hostToken?: string
): Promise<{ ok: true } | { ok: false; status: 401 | 404 }> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };

  const isHost = Boolean(hostToken && tokensMatch(meta.hostToken, hostToken));
  if (!isHost) {
    const activePeers = await readActiveMeshPeers(room);
    if (!activePeers.some((p) => p.peerId === signal.from)) {
      return { ok: false, status: 401 };
    }
  }

  const sigKey = meshSignalsKey(room, signal.to);
  const redis = getSharedRedisClient();
  if (redis) {
    const existing = (await redis.get<MeshSignal[]>(sigKey)) ?? [];
    const updated = [...existing, signal].slice(-MAX_MESH_SIGNALS);
    await redis.set(sigKey, updated, { ex: LIVE_SIGNAL_TTL_SECONDS });
  } else {
    const store = getMemoryStore();
    pruneMemoryStore(store);
    const existing = store.meshSignals.get(sigKey)?.signals ?? [];
    const updated = [...existing, signal].slice(-MAX_MESH_SIGNALS);
    store.meshSignals.set(sigKey, {
      signals: updated,
      expiresAt: Date.now() + LIVE_SIGNAL_TTL_SECONDS * 1000,
    });
  }
  return { ok: true };
}

export async function pollMeshRoom(
  room: string,
  peerId: string,
  sinceSeq: number,
  hostToken?: string
): Promise<
  | {
      ok: true;
      locked: boolean;
      hostName: string;
      peers: MeshPeer[];
      signals: MeshSignal[];
      messages: EncryptedRelayMessage[];
    }
  | { ok: false; status: 404 }
> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };

  const now = Date.now();
  const isHost = Boolean(hostToken && tokensMatch(meta.hostToken, hostToken));
  const activePeers = await readActiveMeshPeers(room);
  const idx = activePeers.findIndex((p) => p.peerId === peerId);
  const sigKey = meshSignalsKey(room, peerId);

  const redis = getSharedRedisClient();
  let signals: MeshSignal[] = [];

  if (redis) {
    if (idx >= 0) {
      activePeers[idx] = { ...activePeers[idx], lastSeen: now };
      await redis.set(meshPeersKey(room), activePeers, {
        ex: LIVE_RELAY_TTL_SECONDS,
      });
    }
    if (isHost) {
      await redis.set(
        metaKey(room),
        { ...meta, expiresAt: now + LIVE_ROOM_TTL_SECONDS * 1000 },
        { ex: LIVE_ROOM_TTL_SECONDS }
      );
    }
    signals = (await redis.get<MeshSignal[]>(sigKey)) ?? [];
    if (signals.length > 0) {
      await redis.del(sigKey);
    }
  } else {
    const store = getMemoryStore();
    pruneMemoryStore(store);
    if (idx >= 0) {
      activePeers[idx] = { ...activePeers[idx], lastSeen: now };
      store.meshPeers.set(room, activePeers);
    }
    if (isHost) {
      store.rooms.set(room, {
        ...meta,
        expiresAt: now + LIVE_ROOM_TTL_SECONDS * 1000,
      });
    }
    const box = store.meshSignals.get(sigKey);
    signals = box?.signals ?? [];
    if (signals.length > 0) {
      store.meshSignals.delete(sigKey);
    }
  }

  const allMessages = await readRelayMessages(room);
  const messages = allMessages.filter((m) => m.seq > sinceSeq);

  return {
    ok: true,
    locked: meta.locked,
    hostName: meta.hostName,
    peers: activePeers,
    signals,
    messages,
  };
}

export async function isAuthorizedRoomPeer(
  room: string,
  peerId: string,
  hostToken?: string
): Promise<boolean> {
  const meta = await getLiveRoom(room);
  if (!meta) return false;

  if (hostToken && tokensMatch(meta.hostToken, hostToken)) {
    return true;
  }

  const [meshPeers, relayPeers] = await Promise.all([
    readActiveMeshPeers(room),
    readActiveRelayPeers(room),
  ]);
  return (
    meshPeers.some((p) => p.peerId === peerId) ||
    relayPeers.some((p) => p.peerId === peerId)
  );
}
