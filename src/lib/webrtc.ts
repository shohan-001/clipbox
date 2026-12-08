export const RTC_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

export const LIVE_CHUNK_SIZE = 64 * 1024; // 64 KB chunks for smooth cross-browser WebRTC DataChannels
const HEADER_BYTES = 36; // Standard UUID string length (36 ASCII chars)

export interface ConnectedPeer {
  peerId: string;
  deviceName: string;
  state: string;
  transport?: "p2p" | "relay";
}

export interface RelayPlainPayload {
  kind: "text" | "image" | "file-link" | "file-status";
  transferId?: string;
  status?: "transferring" | "failed";
  note?: string;
  text?: string;
  dataUrl?: string;
  url?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export type LiveWireMessage =
  | {
      type: "hello";
      peerId: string;
      deviceName: string;
    }
  | {
      type: "peers";
      peers: Array<{
        peerId: string;
        deviceName: string;
        transport?: "p2p" | "relay";
      }>;
    }
  | {
      type: "text";
      id: string;
      senderId: string;
      senderName: string;
      text: string;
      timestamp: number;
    }
  | {
      type: "file-start";
      transferId: string;
      senderId: string;
      senderName: string;
      kind: "image" | "file";
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      timestamp: number;
    }
  | {
      type: "file-end";
      transferId: string;
    }
  | {
      type: "file-link";
      id: string;
      senderId: string;
      senderName: string;
      kind: "image" | "file";
      url?: string;
      dataUrl?: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      timestamp: number;
    };

export interface LiveFeedItem {
  id: string;
  kind: "text" | "image" | "file";
  senderId: string;
  senderName: string;
  isSelf: boolean;
  timestamp: number;
  text?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  receivedBytes?: number;
  progress?: number;
  speedMbps?: number;
  objectUrl?: string;
  remoteUrl?: string;
  note?: string;
  p2pCount?: number;
  relayPendingCount?: number;
  canCloudShare?: boolean;
  cloudSharing?: boolean;
  status: "transferring" | "complete" | "failed";
}

export async function fetchIceConfig(auth?: {
  room: string;
  peerId: string;
  hostToken?: string;
}): Promise<{
  iceServers: RTCIceServer[];
  turnEnabled: boolean;
}> {
  try {
    const res =
      auth?.room && auth?.peerId
        ? await fetch("/api/live/ice", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            cache: "no-store",
            body: JSON.stringify({
              room: auth.room,
              peerId: auth.peerId,
              hostToken: auth.hostToken,
            }),
          })
        : await fetch("/api/live/ice", { cache: "no-store" });
    if (!res.ok) return { iceServers: RTC_ICE_SERVERS, turnEnabled: false };
    const data = (await res.json()) as {
      iceServers?: RTCIceServer[];
      turnEnabled?: boolean;
    };
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
      return {
        iceServers: data.iceServers,
        turnEnabled: Boolean(data.turnEnabled),
      };
    }
    return { iceServers: RTC_ICE_SERVERS, turnEnabled: false };
  } catch {
    return { iceServers: RTC_ICE_SERVERS, turnEnabled: false };
  }
}

export async function fetchIceServers(): Promise<RTCIceServer[]> {
  const { iceServers } = await fetchIceConfig();
  return iceServers;
}

export function detectDeviceName(): string {
  if (typeof navigator === "undefined") return "My Device";
  const ua = navigator.userAgent;
  let os = "Device";
  if (/iPhone/i.test(ua)) os = "iPhone";
  else if (/iPad/i.test(ua)) os = "iPad";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Macintosh|Mac OS X/i.test(ua)) os = "Mac";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser = "";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua)) browser = "Safari";

  return browser ? `${os} ${browser}` : os;
}

export function createClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 10)}`.padEnd(36, "0").slice(0, 36);
}

/**
 * Waits for ICE gathering to collect srflx/relay candidates (up to maxTimeoutMs).
 * Finishes 800ms after the first srflx/relay candidate so fast networks stay snappy
 * while slower networks get up to 4.5s to gather public candidates.
 */
export function gatherIceSdp(
  pc: RTCPeerConnection,
  maxTimeoutMs = 4500
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (pc.iceGatheringState === "complete" && pc.localDescription?.sdp) {
      resolve(pc.localDescription.sdp);
      return;
    }

    let settled = false;
    let earlyTimer: number | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(maxTimer);
      if (earlyTimer !== null) window.clearTimeout(earlyTimer);
      pc.removeEventListener("icegatheringstatechange", onState);
      pc.removeEventListener("icecandidate", onCandidate);
      const sdp = pc.localDescription?.sdp;
      if (sdp) {
        resolve(sdp);
      } else {
        reject(new Error("WebRTC local description unavailable."));
      }
    };

    const onState = () => {
      if (pc.iceGatheringState === "complete") {
        finish();
      }
    };

    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      const cand = event.candidate?.candidate || "";
      if (
        (cand.includes(" typ srflx ") || cand.includes(" typ relay ")) &&
        earlyTimer === null
      ) {
        earlyTimer = window.setTimeout(finish, 800);
      }
    };

    pc.addEventListener("icegatheringstatechange", onState);
    pc.addEventListener("icecandidate", onCandidate);
    const maxTimer = window.setTimeout(finish, maxTimeoutMs);
  });
}

export function encodeBinaryChunk(
  transferId: string,
  chunk: Uint8Array
): ArrayBuffer {
  const paddedId = transferId.padEnd(HEADER_BYTES, " ").slice(0, HEADER_BYTES);
  const out = new Uint8Array(HEADER_BYTES + chunk.byteLength);
  for (let i = 0; i < HEADER_BYTES; i++) {
    out[i] = paddedId.charCodeAt(i);
  }
  out.set(chunk, HEADER_BYTES);
  return out.buffer;
}

export function decodeBinaryChunk(
  buffer: ArrayBuffer
): { transferId: string; chunk: ArrayBuffer } | null {
  if (buffer.byteLength <= HEADER_BYTES) return null;
  const headerView = new Uint8Array(buffer, 0, HEADER_BYTES);
  let transferId = "";
  for (let i = 0; i < HEADER_BYTES; i++) {
    transferId += String.fromCharCode(headerView[i]);
  }
  return {
    transferId: transferId.trim(),
    chunk: buffer.slice(HEADER_BYTES),
  };
}

export async function sendChannelWithBackpressure(
  channel: RTCDataChannel,
  data: string | ArrayBuffer
): Promise<void> {
  if (channel.readyState !== "open") {
    throw new Error("Peer channel is not open.");
  }

  channel.bufferedAmountLowThreshold = 512 * 1024;
  if (channel.bufferedAmount > 4 * 1024 * 1024) {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        channel.removeEventListener("bufferedamountlow", onLow);
        channel.removeEventListener("close", onClose);
        channel.removeEventListener("error", onClose);
      };
      const onLow = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Peer disconnected during transfer."));
      };
      channel.addEventListener("bufferedamountlow", onLow);
      channel.addEventListener("close", onClose);
      channel.addEventListener("error", onClose);
    });
  }

  if (typeof data === "string") {
    channel.send(data);
  } else {
    channel.send(data);
  }
}
