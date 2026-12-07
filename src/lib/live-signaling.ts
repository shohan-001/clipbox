import crypto from "node:crypto";
import { getSharedRedisClient } from "./storage";

const LIVE_ROOM_TTL_SECONDS = 120;
const LIVE_ANSWER_TTL_SECONDS = 60;
const MAX_PENDING_OFFERS = 12;

export interface LiveRoomMeta {
  room: string;
  hostToken: string;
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

interface LiveMemoryStore {
  rooms: Map<string, LiveRoomMeta>;
  offers: Map<string, PendingOffer[]>;
  answers: Map<string, PendingAnswer>;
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
    };
  }
  return globalForLive.__liveRoomMemoryStore;
}

function pruneMemoryStore(store: LiveMemoryStore): void {
  const now = Date.now();
  for (const [room, meta] of store.rooms.entries()) {
    if (meta.expiresAt <= now) {
      store.rooms.delete(room);
      store.offers.delete(room);
    }
  }
  for (const [key, ans] of store.answers.entries()) {
    if ((ans.expiresAt ?? 0) <= now) {
      store.answers.delete(key);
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
): Promise<{ room: string; hostToken: string; hostName: string; expiresAt: number }> {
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
  const now = Date.now();
  const expiresAt = now + LIVE_ROOM_TTL_SECONDS * 1000;
  const meta: LiveRoomMeta = {
    room,
    hostToken,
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

  return { room, hostToken, hostName, expiresAt };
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
    await redis.del(metaKey(room), offersKey(room));
  } else {
    const store = getMemoryStore();
    store.rooms.delete(room);
    store.offers.delete(room);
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

export async function consumeHostOffers(
  room: string,
  hostToken: string
): Promise<
  | { ok: true; locked: boolean; offers: PendingOffer[] }
  | { ok: false; status: 401 | 404 }
> {
  const meta = await getLiveRoom(room);
  if (!meta) return { ok: false, status: 404 };
  if (!tokensMatch(meta.hostToken, hostToken)) return { ok: false, status: 401 };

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
    if (!meta.locked) {
      await redis.set(metaKey(room), refreshedMeta, { ex: LIVE_ROOM_TTL_SECONDS });
    }
    return { ok: true, locked: meta.locked, offers };
  }

  const store = getMemoryStore();
  const offers = store.offers.get(room) ?? [];
  if (offers.length > 0) {
    store.offers.delete(room);
  }
  if (!meta.locked) {
    store.rooms.set(room, refreshedMeta);
  }
  return { ok: true, locked: meta.locked, offers };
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
