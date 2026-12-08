"use client";

/* eslint-disable @next/next/no-img-element */

import { uploadPresigned as uploadToVercelBlob } from "@vercel/blob/client";
import QRCode from "qrcode";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ArrowRight,
  Check,
  ClipboardPaste,
  CloudUpload,
  Copy,
  Download,
  FileText,
  FileUp,
  Link2,
  Loader2,
  Lock,
  LockOpen,
  LogOut,
  Radio,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Users,
  Wifi,
} from "lucide-react";
import { computeSha256Hex, solvePow } from "@/lib/anti-abuse";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import {
  decryptRelayPayload,
  deriveRoomKey,
  encryptRelayPayload,
} from "@/lib/live-crypto";
import type { StorageStatus } from "@/lib/types";
import {
  createClientId,
  decodeBinaryChunk,
  detectDeviceName,
  encodeBinaryChunk,
  fetchIceConfig,
  LIVE_CHUNK_SIZE,
  sendChannelWithBackpressure,
  type ConnectedPeer,
  type LiveFeedItem,
  type LiveWireMessage,
  type RelayPlainPayload,
} from "@/lib/webrtc";

const MAX_INLINE_RELAY_IMAGE_BYTES = 120 * 1024; // 120 KB fits cleanly inside 220 KB encrypted relay limit
const PROGRESS_THROTTLE_MS = 200;
const P2P_CONNECT_FALLBACK_MS = 12_000;
const CANDIDATE_BATCH_MS = 150;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read image."));
    reader.readAsDataURL(file);
  });
}

interface MeshPeerRecord {
  peerId: string;
  deviceName: string;
  isHost: boolean;
  lastSeen: number;
}

interface MeshSignalRecord {
  id: string;
  from: string;
  fromName: string;
  to: string;
  kind: "offer" | "answer" | "candidates";
  sdp?: string;
  candidates?: RTCIceCandidateInit[];
  createdAt: number;
}

interface MeshPeerConn {
  peerId: string;
  deviceName: string;
  isHost: boolean;
  pc: RTCPeerConnection | null;
  channel: RTCDataChannel | null;
  transport: "connecting" | "p2p" | "relay";
  pendingRemoteCandidates: RTCIceCandidateInit[];
  remoteDescSet: boolean;
  fallbackTimer: number | null;
  candidateQueue: RTCIceCandidateInit[];
  candidateFlushTimer: number | null;
}

interface IncomingTransfer {
  meta: Extract<LiveWireMessage, { type: "file-start" }>;
  chunks: ArrayBuffer[];
  receivedBytes: number;
  startTime: number;
  lastUiUpdate: number;
}

interface RelayWireRecord {
  id: string;
  seq: number;
  senderId: string;
  senderName: string;
  iv: string;
  ciphertext: string;
  timestamp: number;
}

interface LivePanelProps {
  storage?: StorageStatus | null;
  initialRoomCode?: string;
  autoJoin?: boolean;
  onFallbackToSend?: () => void;
}

export function LivePanel({
  storage,
  initialRoomCode = "",
  autoJoin = false,
  onFallbackToSend,
}: LivePanelProps) {
  const detectedName = useSyncExternalStore(
    () => () => {},
    detectDeviceName,
    () => "My Device"
  );
  const supportsClipboardRead = useSyncExternalStore(
    () => () => {},
    () =>
      Boolean(
        typeof navigator !== "undefined" &&
          navigator.clipboard &&
          typeof navigator.clipboard.read === "function"
      ),
    () => false
  );

  const [customName, setCustomName] = useState<string | null>(null);
  const deviceName = customName ?? detectedName;

  const [phase, setPhase] = useState<"idle" | "host" | "joining" | "guest">("idle");
  const [joinStatus, setJoinStatus] = useState("Connecting...");
  const [joinCode, setJoinCode] = useState(initialRoomCode);
  const [roomCode, setRoomCode] = useState("");
  const [roomLocked, setRoomLocked] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [peers, setPeers] = useState<ConnectedPeer[]>([]);
  const [feed, setFeed] = useState<LiveFeedItem[]>([]);
  const [composerText, setComposerText] = useState("");
  const [turnEnabled, setTurnEnabled] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedItemId, setCopiedItemId] = useState<string | null>(null);

  const selfIdRef = useRef<string>(createClientId());
  const hostTokenRef = useRef<string>("");
  const roomKeyRef = useRef<CryptoKey | null>(null);
  const meshPeersRef = useRef<Map<string, MeshPeerConn>>(new Map());
  const iceConfigRef = useRef<{
    iceServers: RTCIceServer[];
    turnEnabled: boolean;
  } | null>(null);
  const incomingRef = useRef<Map<string, IncomingTransfer>>(new Map());
  const localFilesRef = useRef<Map<string, File>>(new Map());
  const channelQueuesRef = useRef<Map<RTCDataChannel, Promise<void>>>(new Map());
  const objectUrlsRef = useRef<string[]>([]);
  const pollTimerRef = useRef<number | null>(null);
  const didAutoJoinRef = useRef<boolean>(false);
  const lastSeqRef = useRef<number>(0);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const fileInputRef = useRef<HTMLInputElement>(null);

  const phaseRef = useRef(phase);
  const deviceNameRef = useRef(deviceName);
  const roomCodeRef = useRef(roomCode);
  const roomLockedRef = useRef(roomLocked);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    deviceNameRef.current = deviceName;
  }, [deviceName]);

  useEffect(() => {
    roomCodeRef.current = roomCode;
  }, [roomCode]);

  useEffect(() => {
    roomLockedRef.current = roomLocked;
  }, [roomLocked]);

  const trackObjectUrl = (url: string) => {
    objectUrlsRef.current.push(url);
    return url;
  };

  const closeMeshConnection = useCallback((conn: MeshPeerConn) => {
    if (conn.fallbackTimer !== null) {
      window.clearTimeout(conn.fallbackTimer);
      conn.fallbackTimer = null;
    }
    if (conn.candidateFlushTimer !== null) {
      window.clearTimeout(conn.candidateFlushTimer);
      conn.candidateFlushTimer = null;
    }
    if (conn.channel) {
      channelQueuesRef.current.delete(conn.channel);
      try {
        conn.channel.close();
      } catch {}
      conn.channel = null;
    }
    if (conn.pc) {
      try {
        conn.pc.close();
      } catch {}
      conn.pc = null;
    }
    conn.pendingRemoteCandidates = [];
    conn.candidateQueue = [];
    conn.remoteDescSet = false;
  }, []);

  const cleanupAllConnections = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }

    for (const conn of meshPeersRef.current.values()) {
      closeMeshConnection(conn);
    }
    meshPeersRef.current.clear();
    iceConfigRef.current = null;
    incomingRef.current.clear();
    localFilesRef.current.clear();
    channelQueuesRef.current.clear();
    lastSeqRef.current = 0;
    seenIdsRef.current.clear();
    setPeers([]);
  }, [closeMeshConnection]);

  useEffect(() => {
    return () => {
      cleanupAllConnections();
      for (const url of objectUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
      objectUrlsRef.current = [];
    };
  }, [cleanupAllConnections]);

  const syncPeerListUi = useCallback(() => {
    const list: ConnectedPeer[] = [];
    for (const conn of meshPeersRef.current.values()) {
      const open = conn.channel?.readyState === "open";
      const label = conn.isHost ? `${conn.deviceName} (Host)` : conn.deviceName;
      if (open) {
        conn.transport = "p2p";
        list.push({
          peerId: conn.peerId,
          deviceName: label,
          state: "connected",
          transport: "p2p",
        });
      } else if (conn.transport === "relay") {
        list.push({
          peerId: conn.peerId,
          deviceName: label,
          state: "connected",
          transport: "relay",
        });
      } else {
        list.push({
          peerId: conn.peerId,
          deviceName: label,
          state: "connecting",
          transport: "p2p",
        });
      }
    }
    setPeers(list);
  }, []);

  const enqueueChannelSend = useCallback(
    (channel: RTCDataChannel, data: string | ArrayBuffer): Promise<void> => {
      const prev = channelQueuesRef.current.get(channel) ?? Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(() => sendChannelWithBackpressure(channel, data));
      channelQueuesRef.current.set(channel, next);
      return next;
    },
    []
  );

  const postMeshSignal = useCallback(
    async (
      room: string,
      toPeerId: string,
      kind: "offer" | "answer" | "candidates",
      extra: { sdp?: string; candidates?: RTCIceCandidateInit[] }
    ) => {
      await fetch(`/api/live/${room}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mesh-signal",
          peerId: selfIdRef.current,
          deviceName: deviceNameRef.current,
          hostToken: phaseRef.current === "host" ? hostTokenRef.current : undefined,
          to: toPeerId,
          kind,
          ...extra,
        }),
      });
    },
    []
  );

  const flushLocalCandidates = useCallback(
    (conn: MeshPeerConn) => {
      if (conn.candidateFlushTimer !== null) {
        window.clearTimeout(conn.candidateFlushTimer);
        conn.candidateFlushTimer = null;
      }
      if (!conn.candidateQueue.length || !roomCodeRef.current) return;
      const batch = conn.candidateQueue.splice(0, 32);
      void postMeshSignal(roomCodeRef.current, conn.peerId, "candidates", {
        candidates: batch,
      }).catch(() => {});
      if (conn.candidateQueue.length > 0) {
        conn.candidateFlushTimer = window.setTimeout(
          () => flushLocalCandidates(conn),
          CANDIDATE_BATCH_MS
        );
      }
    },
    [postMeshSignal]
  );

  const getIceConfig = useCallback(async () => {
    if (iceConfigRef.current) return iceConfigRef.current;
    const room = roomCodeRef.current;
    const cfg = await fetchIceConfig(
      room
        ? {
            room,
            peerId: selfIdRef.current,
            hostToken:
              phaseRef.current === "host" ? hostTokenRef.current : undefined,
          }
        : undefined
    );
    iceConfigRef.current = cfg;
    setTurnEnabled(cfg.turnEnabled);
    return cfg;
  }, []);

  const postEncryptedRelay = useCallback(
    async (
      id: string,
      payload: RelayPlainPayload,
      timestamp: number
    ): Promise<void> => {
      const key = roomKeyRef.current;
      const room = roomCodeRef.current;
      if (!key || !room) return;
      const { iv, ciphertext } = await encryptRelayPayload(key, payload);
      const res = await fetch(`/api/live/${room}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "relay-send",
          peerId: selfIdRef.current,
          hostToken: phaseRef.current === "host" ? hostTokenRef.current : undefined,
          id,
          senderName: deviceNameRef.current,
          iv,
          ciphertext,
          timestamp,
        }),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errData.error || "Encrypted relay send failed.");
      }
    },
    []
  );

  const uploadRelayBlobFile = useCallback(
    async (
      file: File,
      kind: "image" | "file",
      onProgress?: (pct: number) => void
    ): Promise<string> => {
      const mimeType = file.type || "application/octet-stream";
      const blobPow = CLIPBOARD_CONFIG.antiAbuse.enablePow
        ? await solvePow(
            await computeSha256Hex(`${kind}:${file.name}:${file.size}:${mimeType}`)
          )
        : undefined;
      const safeName =
        (file.name.split(/[/\\]/).pop() || "file")
          .replace(/[^a-zA-Z0-9._-]/g, "_")
          .slice(0, 120) || "file";

      const blobAccess = storage?.blobAccess ?? "private";
      const blob = await uploadToVercelBlob(`clips/u/${safeName}`, file, {
        access: blobAccess,
        handleUploadUrl: "/api/clips/blob",
        contentType: mimeType,
        multipart: file.size > CLIPBOARD_CONFIG.blob.multipartThresholdBytes,
        clientPayload: JSON.stringify({
          kind,
          fileName: file.name,
          mimeType,
          sizeBytes: file.size,
          pow: blobPow,
        }),
        onUploadProgress: ({ percentage }) => {
          onProgress?.(Math.min(99, Math.round(percentage)));
        },
      });

      const isPrivateBlob =
        blobAccess === "private" ||
        blob.url.includes(".private.blob.vercel-storage.com");
      if (isPrivateBlob) {
        const signRes = await fetch("/api/clips/blob/sign", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pathname: blob.pathname,
            roomCode: roomCodeRef.current,
            forceDownload: kind === "file",
          }),
        });
        const signData = (await signRes.json().catch(() => ({}))) as {
          url?: string;
          error?: string;
        };
        if (!signRes.ok || !signData.url) {
          throw new Error(signData.error || "Could not sign Blob download URL.");
        }
        return signData.url;
      }

      return kind === "file" ? blob.downloadUrl || blob.url : blob.url;
    },
    [storage?.blobAccess]
  );

  const processRelayMessages = useCallback(async (messages: RelayWireRecord[]) => {
    const key = roomKeyRef.current;
    if (!key || !messages.length) return;

    for (const msg of messages) {
      if (msg.seq > lastSeqRef.current) {
        lastSeqRef.current = msg.seq;
      }
      if (seenIdsRef.current.has(msg.id) || msg.senderId === selfIdRef.current) {
        continue;
      }
      seenIdsRef.current.add(msg.id);

      const plain = await decryptRelayPayload<RelayPlainPayload>(
        key,
        msg.iv,
        msg.ciphertext
      );
      if (!plain) continue;

      if (plain.kind === "text" && plain.text) {
        setFeed((prev) => {
          if (prev.some((item) => item.id === msg.id)) return prev;
          return [
            {
              id: msg.id,
              kind: "text",
              senderId: msg.senderId,
              senderName: msg.senderName,
              isSelf: false,
              timestamp: msg.timestamp,
              text: plain.text,
              status: "complete",
            },
            ...prev,
          ];
        });
      } else if (plain.kind === "image" && (plain.dataUrl || plain.url)) {
        const targetId = plain.transferId || msg.id;
        seenIdsRef.current.add(targetId);
        setFeed((prev) => {
          const idx = prev.findIndex((item) => item.id === targetId);
          if (idx >= 0) {
            if (prev[idx].status === "complete" && (prev[idx].objectUrl || prev[idx].remoteUrl)) {
              return prev;
            }
            const updated = [...prev];
            updated[idx] = {
              ...updated[idx],
              objectUrl: plain.dataUrl ?? updated[idx].objectUrl,
              remoteUrl: plain.url ?? updated[idx].remoteUrl,
              progress: 100,
              status: "complete",
              note: undefined,
            };
            return updated;
          }
          return [
            {
              id: targetId,
              kind: "image",
              senderId: msg.senderId,
              senderName: msg.senderName,
              isSelf: false,
              timestamp: msg.timestamp,
              fileName: plain.fileName || "shared-image.png",
              mimeType: plain.mimeType || "image/png",
              sizeBytes: plain.sizeBytes || 0,
              objectUrl: plain.dataUrl,
              remoteUrl: plain.url,
              progress: 100,
              status: "complete",
            },
            ...prev,
          ];
        });
      } else if (plain.kind === "file-link" && plain.url) {
        const targetId = plain.transferId || msg.id;
        seenIdsRef.current.add(targetId);
        const itemKind: "image" | "file" = plain.mimeType?.startsWith("image/")
          ? "image"
          : "file";
        setFeed((prev) => {
          const idx = prev.findIndex((item) => item.id === targetId);
          if (idx >= 0) {
            if (prev[idx].status === "complete" && (prev[idx].objectUrl || prev[idx].remoteUrl)) {
              return prev;
            }
            const updated = [...prev];
            updated[idx] = {
              ...updated[idx],
              remoteUrl: plain.url,
              progress: 100,
              status: "complete",
              note: "Shared via Blob link",
            };
            return updated;
          }
          return [
            {
              id: targetId,
              kind: itemKind,
              senderId: msg.senderId,
              senderName: msg.senderName,
              isSelf: false,
              timestamp: msg.timestamp,
              fileName: plain.fileName || "shared-file",
              mimeType: plain.mimeType || "application/octet-stream",
              sizeBytes: plain.sizeBytes || 0,
              remoteUrl: plain.url,
              progress: 100,
              status: "complete",
              note: "Shared via Blob link",
            },
            ...prev,
          ];
        });
      }
    }
  }, []);

  const handleIncomingWireData = useCallback(
    (rawData: string | ArrayBuffer, fromPeerId: string) => {
      if (typeof rawData === "string") {
        let msg: LiveWireMessage;
        try {
          msg = JSON.parse(rawData) as LiveWireMessage;
        } catch {
          return;
        }

        if (msg.type === "hello") {
          const conn = meshPeersRef.current.get(fromPeerId);
          if (conn) {
            conn.deviceName = msg.deviceName;
            syncPeerListUi();
          }
          return;
        }

        if (msg.type === "text") {
          if (msg.senderId === selfIdRef.current || seenIdsRef.current.has(msg.id)) {
            return;
          }
          seenIdsRef.current.add(msg.id);
          setFeed((prev) => [
            {
              id: msg.id,
              kind: "text",
              senderId: msg.senderId,
              senderName: msg.senderName,
              isSelf: false,
              timestamp: msg.timestamp,
              text: msg.text,
              status: "complete",
            },
            ...prev,
          ]);
          return;
        }

        if (msg.type === "file-start") {
          if (msg.senderId === selfIdRef.current || seenIdsRef.current.has(msg.transferId)) {
            return;
          }
          seenIdsRef.current.add(msg.transferId);
          const now = Date.now();
          incomingRef.current.set(msg.transferId, {
            meta: msg,
            chunks: [],
            receivedBytes: 0,
            startTime: now,
            lastUiUpdate: now,
          });
          setFeed((prev) => [
            {
              id: msg.transferId,
              kind: msg.kind,
              senderId: msg.senderId,
              senderName: msg.senderName,
              isSelf: false,
              timestamp: msg.timestamp,
              fileName: msg.fileName,
              mimeType: msg.mimeType,
              sizeBytes: msg.sizeBytes,
              receivedBytes: 0,
              progress: 0,
              status: "transferring",
            },
            ...prev,
          ]);
          return;
        }

        if (msg.type === "file-end") {
          const transfer = incomingRef.current.get(msg.transferId);
          if (transfer) {
            incomingRef.current.delete(msg.transferId);
            const blob = new Blob(transfer.chunks, {
              type: transfer.meta.mimeType || "application/octet-stream",
            });
            // Free intermediate chunk references right away to minimize peak RAM
            transfer.chunks.length = 0;

            const url = trackObjectUrl(URL.createObjectURL(blob));
            const elapsedSec = Math.max(0.05, (Date.now() - transfer.startTime) / 1000);
            const mbps = Number(
              (transfer.meta.sizeBytes / (1024 * 1024) / elapsedSec).toFixed(2)
            );

            setFeed((prev) =>
              prev.map((item) =>
                item.id === msg.transferId
                  ? {
                      ...item,
                      receivedBytes: transfer.meta.sizeBytes,
                      progress: 100,
                      speedMbps: mbps,
                      objectUrl: url,
                      status: "complete",
                    }
                  : item
              )
            );
          }
          return;
        }

        return;
      }

      if (rawData instanceof ArrayBuffer) {
        const decoded = decodeBinaryChunk(rawData);
        if (!decoded) return;
        const transfer = incomingRef.current.get(decoded.transferId);
        if (!transfer) return;

        transfer.chunks.push(decoded.chunk);
        transfer.receivedBytes += decoded.chunk.byteLength;

        const now = Date.now();
        if (now - transfer.lastUiUpdate < PROGRESS_THROTTLE_MS) {
          return;
        }
        transfer.lastUiUpdate = now;

        const pct = Math.min(
          99,
          Math.round(
            (transfer.receivedBytes / Math.max(1, transfer.meta.sizeBytes)) * 100
          )
        );
        const elapsedSec = Math.max(0.1, (now - transfer.startTime) / 1000);
        const mbps = Number(
          (transfer.receivedBytes / (1024 * 1024) / elapsedSec).toFixed(2)
        );

        const received = transfer.receivedBytes;
        setFeed((prev) =>
          prev.map((item) =>
            item.id === decoded.transferId
              ? {
                  ...item,
                  receivedBytes: received,
                  progress: pct,
                  speedMbps: mbps,
                }
              : item
          )
        );
      }
    },
    [syncPeerListUi]
  );

  const setupPeerConnection = useCallback(
    async (
      conn: MeshPeerConn,
      options: { initiator: boolean }
    ): Promise<RTCPeerConnection> => {
      if (conn.pc) {
        if (conn.fallbackTimer !== null) {
          window.clearTimeout(conn.fallbackTimer);
          conn.fallbackTimer = null;
        }
        if (conn.candidateFlushTimer !== null) {
          window.clearTimeout(conn.candidateFlushTimer);
          conn.candidateFlushTimer = null;
        }
        if (conn.channel) {
          channelQueuesRef.current.delete(conn.channel);
          try {
            conn.channel.close();
          } catch {}
          conn.channel = null;
        }
        try {
          conn.pc.close();
        } catch {}
        conn.pc = null;
        conn.pendingRemoteCandidates = [];
        conn.candidateQueue = [];
        conn.remoteDescSet = false;
      }

      const { iceServers } = await getIceConfig();
      const pc = new RTCPeerConnection({
        iceServers,
        iceCandidatePoolSize: 6,
      });
      conn.pc = pc;
      conn.transport = "connecting";

      const attachChannel = (channel: RTCDataChannel) => {
        channel.binaryType = "arraybuffer";
        conn.channel = channel;

        channel.onopen = () => {
          if (conn.fallbackTimer !== null) {
            window.clearTimeout(conn.fallbackTimer);
            conn.fallbackTimer = null;
          }
          conn.transport = "p2p";
          syncPeerListUi();
          try {
            channel.send(
              JSON.stringify({
                type: "hello",
                peerId: selfIdRef.current,
                deviceName: deviceNameRef.current,
              } satisfies LiveWireMessage)
            );
          } catch {}
        };

        channel.onclose = () => {
          channelQueuesRef.current.delete(channel);
          if (conn.channel === channel) {
            conn.channel = null;
          }
          if (meshPeersRef.current.has(conn.peerId)) {
            conn.transport = "relay";
            syncPeerListUi();
          }
        };

        channel.onmessage = (event) => {
          handleIncomingWireData(event.data as string | ArrayBuffer, conn.peerId);
        };
      };

      pc.onicecandidate = (event) => {
        if (!event.candidate) {
          flushLocalCandidates(conn);
          return;
        }
        conn.candidateQueue.push(event.candidate.toJSON());
        if (conn.candidateFlushTimer === null) {
          conn.candidateFlushTimer = window.setTimeout(
            () => flushLocalCandidates(conn),
            CANDIDATE_BATCH_MS
          );
        }
      };

      pc.onconnectionstatechange = () => {
        const st = pc.connectionState;
        if (st === "connected" && conn.channel?.readyState === "open") {
          if (conn.fallbackTimer !== null) {
            window.clearTimeout(conn.fallbackTimer);
            conn.fallbackTimer = null;
          }
          conn.transport = "p2p";
          syncPeerListUi();
        } else if (st === "failed" || st === "closed") {
          if (conn.channel?.readyState !== "open") {
            conn.transport = "relay";
            syncPeerListUi();
          }
        }
      };

      conn.fallbackTimer = window.setTimeout(() => {
        conn.fallbackTimer = null;
        if (
          meshPeersRef.current.has(conn.peerId) &&
          conn.channel?.readyState !== "open"
        ) {
          conn.transport = "relay";
          syncPeerListUi();
        }
      }, P2P_CONNECT_FALLBACK_MS);

      if (options.initiator) {
        const channel = pc.createDataChannel("clipbox", { ordered: true });
        attachChannel(channel);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (offer.sdp && roomCodeRef.current) {
          await postMeshSignal(roomCodeRef.current, conn.peerId, "offer", {
            sdp: offer.sdp,
          });
        }
      } else {
        pc.ondatachannel = (event) => {
          attachChannel(event.channel);
        };
      }

      syncPeerListUi();
      return pc;
    },
    [
      flushLocalCandidates,
      getIceConfig,
      handleIncomingWireData,
      postMeshSignal,
      syncPeerListUi,
    ]
  );

  const handleMeshSignals = useCallback(
    async (signals: MeshSignalRecord[]) => {
      for (const sig of signals) {
        if (!sig.from || sig.from === selfIdRef.current) continue;

        let conn = meshPeersRef.current.get(sig.from);
        if (!conn) {
          conn = {
            peerId: sig.from,
            deviceName: sig.fromName || "Device",
            isHost: false,
            pc: null,
            channel: null,
            transport: "connecting",
            pendingRemoteCandidates: [],
            remoteDescSet: false,
            fallbackTimer: null,
            candidateQueue: [],
            candidateFlushTimer: null,
          };
          meshPeersRef.current.set(sig.from, conn);
        }

        if (sig.kind === "offer" && sig.sdp) {
          try {
            const pc = await setupPeerConnection(conn, { initiator: false });
            await pc.setRemoteDescription({ type: "offer", sdp: sig.sdp });
            conn.remoteDescSet = true;

            for (const cand of conn.pendingRemoteCandidates.splice(0)) {
              await pc.addIceCandidate(cand).catch(() => {});
            }

            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            if (answer.sdp && roomCodeRef.current) {
              await postMeshSignal(roomCodeRef.current, conn.peerId, "answer", {
                sdp: answer.sdp,
              });
            }
          } catch {}
        } else if (sig.kind === "answer" && sig.sdp) {
          const pc = conn.pc;
          if (pc && pc.signalingState === "have-local-offer") {
            try {
              await pc.setRemoteDescription({ type: "answer", sdp: sig.sdp });
              conn.remoteDescSet = true;
              for (const cand of conn.pendingRemoteCandidates.splice(0)) {
                await pc.addIceCandidate(cand).catch(() => {});
              }
            } catch {}
          }
        } else if (sig.kind === "candidates" && sig.candidates?.length) {
          for (const cand of sig.candidates) {
            if (conn.pc && conn.remoteDescSet) {
              await conn.pc.addIceCandidate(cand).catch(() => {});
            } else {
              conn.pendingRemoteCandidates.push(cand);
            }
          }
        }
      }
    },
    [postMeshSignal, setupPeerConnection]
  );

  const reconcileMeshPeers = useCallback(
    (serverPeers: MeshPeerRecord[]) => {
      const serverIds = new Set(serverPeers.map((p) => p.peerId));
      let changed = false;

      for (const [peerId, conn] of meshPeersRef.current.entries()) {
        if (!serverIds.has(peerId)) {
          closeMeshConnection(conn);
          meshPeersRef.current.delete(peerId);
          changed = true;
        }
      }

      for (const remote of serverPeers) {
        if (remote.peerId === selfIdRef.current) continue;
        const existing = meshPeersRef.current.get(remote.peerId);
        if (existing) {
          if (
            existing.deviceName !== remote.deviceName ||
            existing.isHost !== remote.isHost
          ) {
            existing.deviceName = remote.deviceName;
            existing.isHost = remote.isHost;
            changed = true;
          }
          continue;
        }

        const conn: MeshPeerConn = {
          peerId: remote.peerId,
          deviceName: remote.deviceName,
          isHost: remote.isHost,
          pc: null,
          channel: null,
          transport: "connecting",
          pendingRemoteCandidates: [],
          remoteDescSet: false,
          fallbackTimer: null,
          candidateQueue: [],
          candidateFlushTimer: null,
        };
        meshPeersRef.current.set(remote.peerId, conn);
        changed = true;

        if (selfIdRef.current < remote.peerId) {
          void setupPeerConnection(conn, { initiator: true }).catch(() => {
            conn.transport = "relay";
            syncPeerListUi();
          });
        } else {
          // Non-initiator waits for the peer's offer, with fallback timer to Relay
          conn.fallbackTimer = window.setTimeout(() => {
            conn.fallbackTimer = null;
            if (
              meshPeersRef.current.has(conn.peerId) &&
              conn.channel?.readyState !== "open"
            ) {
              conn.transport = "relay";
              syncPeerListUi();
            }
          }, P2P_CONNECT_FALLBACK_MS);
        }
      }

      if (changed) {
        syncPeerListUi();
      }
    },
    [closeMeshConnection, setupPeerConnection, syncPeerListUi]
  );

  const runMeshPollTick = useCallback(
    async (room: string) => {
      if (phaseRef.current !== "host" && phaseRef.current !== "guest") return;

      try {
        const params = new URLSearchParams({
          role: "mesh",
          peerId: selfIdRef.current,
          since: String(lastSeqRef.current),
        });
        if (phaseRef.current === "host" && hostTokenRef.current) {
          params.set("token", hostTokenRef.current);
        }

        const res = await fetch(`/api/live/${room}?${params.toString()}`, {
          cache: "no-store",
        });

        if (res.status === 404) {
          cleanupAllConnections();
          roomKeyRef.current = null;
          phaseRef.current = "idle";
          roomCodeRef.current = "";
          setPhase("idle");
          setRoomCode("");
          setQrDataUrl(null);
          setError("Live room closed or expired.");
          return;
        }

        if (!res.ok) return;

        const data = (await res.json()) as {
          locked: boolean;
          peers: MeshPeerRecord[];
          signals: MeshSignalRecord[];
          messages: RelayWireRecord[];
        };

        if (data.locked !== roomLockedRef.current) {
          roomLockedRef.current = data.locked;
          setRoomLocked(data.locked);
        }

        reconcileMeshPeers(data.peers ?? []);

        if (data.signals?.length) {
          await handleMeshSignals(data.signals);
        }

        if (data.messages?.length) {
          await processRelayMessages(data.messages);
        }
      } catch {}
    },
    [
      cleanupAllConnections,
      handleMeshSignals,
      processRelayMessages,
      reconcileMeshPeers,
    ]
  );

  const retryPeerP2p = (peerId: string) => {
    const conn = meshPeersRef.current.get(peerId);
    if (!conn) return;
    void setupPeerConnection(conn, { initiator: true }).catch(() => {
      conn.transport = "relay";
      syncPeerListUi();
    });
  };

  const startHostRoom = async () => {
    setError(null);
    cleanupAllConnections();

    try {
      const res = await fetch("/api/live", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostName: deviceName }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Could not start live room.");
      }

      const room = data.room as string;
      const token = data.hostToken as string;
      const secret = data.roomSecret as string;
      hostTokenRef.current = token;
      roomKeyRef.current = await deriveRoomKey(room, secret);
      phaseRef.current = "host";
      roomCodeRef.current = room;
      roomLockedRef.current = false;

      // Register host in mesh room directory
      await fetch(`/api/live/${room}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mesh-join",
          peerId: selfIdRef.current,
          deviceName: deviceNameRef.current,
          hostToken: token,
        }),
      });

      setRoomCode(room);
      setRoomLocked(false);
      setPhase("host");
      setFeed([]);

      void getIceConfig();

      const shareUrl = `${window.location.origin}/live/${room}`;
      const qr = await QRCode.toDataURL(shareUrl, {
        width: 176,
        margin: 1,
        color: { dark: "#0f172a", light: "#ffffff" },
      });
      setQrDataUrl(qr);

      void runMeshPollTick(room);
      pollTimerRef.current = window.setInterval(() => {
        void runMeshPollTick(room);
      }, 1800);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start live room.");
    }
  };

  const toggleHostLock = async () => {
    if (phase !== "host" || !roomCode || !hostTokenRef.current) return;
    const nextLocked = !roomLocked;
    try {
      const res = await fetch(`/api/live/${roomCode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "lock",
          hostToken: hostTokenRef.current,
          locked: nextLocked,
        }),
      });
      if (!res.ok) return;
      roomLockedRef.current = nextLocked;
      setRoomLocked(nextLocked);
    } catch {}
  };

  const joinRoom = useCallback(
    async (rawCode: string) => {
      const cleaned = rawCode.replace(/\D/g, "").slice(0, 6);
      if (cleaned.length !== 6) {
        setError("Enter a valid 6-digit live room code.");
        return;
      }

      setError(null);
      cleanupAllConnections();
      phaseRef.current = "joining";
      setPhase("joining");
      setJoinStatus("Joining mesh room...");

      try {
        const joinRes = await fetch(`/api/live/${cleaned}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "mesh-join",
            peerId: selfIdRef.current,
            deviceName: deviceNameRef.current,
          }),
        });
        const joinData = (await joinRes.json()) as {
          error?: string;
          roomSecret?: string;
          locked?: boolean;
          peers?: MeshPeerRecord[];
          messages?: RelayWireRecord[];
        };
        if (!joinRes.ok || !joinData.roomSecret) {
          throw new Error(joinData.error || "Could not join live room.");
        }

        roomKeyRef.current = await deriveRoomKey(cleaned, joinData.roomSecret);
        phaseRef.current = "guest";
        roomCodeRef.current = cleaned;
        roomLockedRef.current = Boolean(joinData.locked);
        setRoomCode(cleaned);
        setRoomLocked(Boolean(joinData.locked));
        setPhase("guest");
        setFeed([]);

        void getIceConfig();
        reconcileMeshPeers(joinData.peers ?? []);
        if (joinData.messages?.length) {
          await processRelayMessages(joinData.messages);
        }

        void runMeshPollTick(cleaned);
        pollTimerRef.current = window.setInterval(() => {
          void runMeshPollTick(cleaned);
        }, 1800);
      } catch (err) {
        cleanupAllConnections();
        phaseRef.current = "idle";
        setPhase("idle");
        setError(err instanceof Error ? err.message : "Failed to join live room.");
      }
    },
    [
      cleanupAllConnections,
      getIceConfig,
      processRelayMessages,
      reconcileMeshPeers,
      runMeshPollTick,
    ]
  );

  useEffect(() => {
    if (autoJoin && /^\d{6}$/.test(initialRoomCode) && !didAutoJoinRef.current) {
      didAutoJoinRef.current = true;
      const timer = window.setTimeout(() => {
        void joinRoom(initialRoomCode);
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [autoJoin, initialRoomCode, joinRoom]);

  const leaveOrCloseRoom = async () => {
    const activePhase = phase;
    const activeRoom = roomCode;
    const token = hostTokenRef.current;

    cleanupAllConnections();
    roomKeyRef.current = null;
    phaseRef.current = "idle";
    roomCodeRef.current = "";
    setPhase("idle");
    setRoomCode("");
    setQrDataUrl(null);
    setRoomLocked(false);
    setError(null);

    if (activeRoom) {
      if (activePhase === "host" && token) {
        try {
          await fetch(`/api/live/${activeRoom}`, {
            method: "DELETE",
            headers: { "x-host-token": token },
          });
        } catch {}
        hostTokenRef.current = "";
      } else {
        try {
          await fetch(`/api/live/${activeRoom}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "mesh-leave",
              peerId: selfIdRef.current,
            }),
          });
        } catch {}
      }
    }
  };

  const getOpenP2pChannels = (): RTCDataChannel[] =>
    Array.from(meshPeersRef.current.values())
      .map((conn) => conn.channel)
      .filter((ch): ch is RTCDataChannel => Boolean(ch && ch.readyState === "open"));

  const getRelayOnlyCount = (): number =>
    Array.from(meshPeersRef.current.values()).filter(
      (conn) => conn.channel?.readyState !== "open"
    ).length;

  const sendLiveText = async (textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!trimmed) return;

    const totalPeers = meshPeersRef.current.size;
    if (totalPeers === 0) {
      setError("Wait for at least one device to join before sending.");
      return;
    }

    const channels = getOpenP2pChannels();
    const relayPendingCount = getRelayOnlyCount();

    setError(null);
    const id = createClientId();
    const now = Date.now();
    seenIdsRef.current.add(id);

    try {
      if (channels.length > 0) {
        const raw = JSON.stringify({
          type: "text",
          id,
          senderId: selfIdRef.current,
          senderName: deviceName,
          text: trimmed,
          timestamp: now,
        } satisfies LiveWireMessage);
        await Promise.allSettled(channels.map((ch) => enqueueChannelSend(ch, raw)));
      }

      if (relayPendingCount > 0) {
        await postEncryptedRelay(id, { kind: "text", text: trimmed }, now);
      }

      setFeed((prev) => [
        {
          id,
          kind: "text",
          senderId: selfIdRef.current,
          senderName: deviceName,
          isSelf: true,
          timestamp: now,
          text: trimmed,
          status: "complete",
        },
        ...prev,
      ]);
      setComposerText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send text.");
    }
  };

  const shareItemViaCloud = async (transferId: string) => {
    const file = localFilesRef.current.get(transferId);
    if (!file) {
      setError("Original file is no longer in memory. Select the file again.");
      return;
    }

    setError(null);
    setFeed((prev) =>
      prev.map((item) =>
        item.id === transferId
          ? {
              ...item,
              cloudSharing: true,
              status: "transferring",
              progress: 0,
              note: "Uploading to Vercel Blob for Relay devices...",
            }
          : item
      )
    );

    try {
      const kind: "image" | "file" = file.type.startsWith("image/") ? "image" : "file";
      const remoteUrl = await uploadRelayBlobFile(file, kind, (pct) => {
        setFeed((prev) =>
          prev.map((item) =>
            item.id === transferId ? { ...item, progress: pct } : item
          )
        );
      });

      await postEncryptedRelay(
        transferId,
        {
          kind: "file-link",
          transferId,
          url: remoteUrl,
          fileName: file.name,
          mimeType: file.type || "application/octet-stream",
          sizeBytes: file.size,
        },
        Date.now()
      );

      localFilesRef.current.delete(transferId);
      setFeed((prev) =>
        prev.map((item) =>
          item.id === transferId
            ? {
                ...item,
                status: "complete",
                progress: 100,
                canCloudShare: false,
                cloudSharing: false,
                remoteUrl,
                note: "Shared via Blob link",
              }
            : item
        )
      );
    } catch (err) {
      setFeed((prev) =>
        prev.map((item) =>
          item.id === transferId
            ? {
                ...item,
                cloudSharing: false,
                status: "failed",
                note:
                  err instanceof Error ? err.message : "Could not upload to Blob.",
              }
            : item
        )
      );
    }
  };

  const sendLiveBinary = useCallback(
    async (file: File) => {
      if (meshPeersRef.current.size === 0) {
        setError("Wait for at least one device to join before sending files.");
        return;
      }

      const channels = Array.from(meshPeersRef.current.values())
        .map((conn) => conn.channel)
        .filter((ch): ch is RTCDataChannel => Boolean(ch && ch.readyState === "open"));
      const relayPendingCount = Array.from(meshPeersRef.current.values()).filter(
        (conn) => conn.channel?.readyState !== "open"
      ).length;

      setError(null);
      const transferId = createClientId();
      seenIdsRef.current.add(transferId);
      const kind: "image" | "file" = file.type.startsWith("image/") ? "image" : "file";
      const mimeType = file.type || "application/octet-stream";
      const now = Date.now();
      const previewUrl =
        kind === "image" ? trackObjectUrl(URL.createObjectURL(file)) : undefined;

      setFeed((prev) => [
        {
          id: transferId,
          kind,
          senderId: selfIdRef.current,
          senderName: deviceNameRef.current,
          isSelf: true,
          timestamp: now,
          fileName: file.name,
          mimeType,
          sizeBytes: file.size,
          receivedBytes: 0,
          progress: 0,
          objectUrl: previewUrl,
          p2pCount: channels.length,
          relayPendingCount,
          status: "transferring",
        },
        ...prev,
      ]);

      try {
        const startTime = Date.now();

        // 1. Stream directly P2P to all open mesh DataChannels (0 storage, full speed)
        if (channels.length > 0) {
          const startRaw = JSON.stringify({
            type: "file-start",
            transferId,
            senderId: selfIdRef.current,
            senderName: deviceNameRef.current,
            kind,
            fileName: file.name,
            mimeType,
            sizeBytes: file.size,
            timestamp: now,
          } satisfies LiveWireMessage);
          await Promise.allSettled(
            channels.map((ch) => enqueueChannelSend(ch, startRaw))
          );

          let offset = 0;
          let lastUiUpdate = 0;
          while (offset < file.size) {
            const slice = file.slice(offset, offset + LIVE_CHUNK_SIZE);
            const buf = await slice.arrayBuffer();
            const framed = encodeBinaryChunk(transferId, new Uint8Array(buf));
            await Promise.allSettled(
              channels.map((ch) => enqueueChannelSend(ch, framed))
            );
            offset += buf.byteLength;

            const tNow = Date.now();
            if (tNow - lastUiUpdate >= PROGRESS_THROTTLE_MS || offset >= file.size) {
              lastUiUpdate = tNow;
              const pct = Math.min(
                99,
                Math.round((offset / Math.max(1, file.size)) * 100)
              );
              const elapsedSec = Math.max(0.1, (tNow - startTime) / 1000);
              const mbps = Number((offset / (1024 * 1024) / elapsedSec).toFixed(2));
              const sentSoFar = offset;
              setFeed((prev) =>
                prev.map((item) =>
                  item.id === transferId
                    ? {
                        ...item,
                        receivedBytes: sentSoFar,
                        progress: pct,
                        speedMbps: mbps,
                      }
                    : item
                )
              );
            }
          }

          const endRaw = JSON.stringify({
            type: "file-end",
            transferId,
          } satisfies LiveWireMessage);
          await Promise.allSettled(
            channels.map((ch) => enqueueChannelSend(ch, endRaw))
          );
        }

        // 2. For NAT-relayed peers: ONLY small inline images auto-relay (0 Blob storage used!)
        let inlineRelayed = false;
        if (relayPendingCount > 0 && kind === "image" && file.size <= MAX_INLINE_RELAY_IMAGE_BYTES) {
          const dataUrl = await fileToDataUrl(file);
          await postEncryptedRelay(
            transferId,
            {
              kind: "image",
              transferId,
              dataUrl,
              fileName: file.name,
              mimeType,
              sizeBytes: file.size,
            },
            now
          );
          inlineRelayed = true;
        }

        const totalSec = Math.max(0.05, (Date.now() - startTime) / 1000);
        const finalMbps = Number((file.size / (1024 * 1024) / totalSec).toFixed(2));

        // 3. Large files never auto-upload to Blob. Offer opt-in Cloud Link only if any peer is on Relay.
        const needsOptInCloud = relayPendingCount > 0 && !inlineRelayed;
        if (needsOptInCloud) {
          localFilesRef.current.set(transferId, file);
        }

        const canCloudShare = needsOptInCloud && storage?.fileBackend === "blob";
        const note = needsOptInCloud
          ? channels.length > 0
            ? `Sent via P2P to ${channels.length} device(s). ${relayPendingCount} Relay peer(s) skipped.`
            : "Direct P2P not connected (strict NAT). Click Retry P2P on the peer or use Cloud Link / Send tab."
          : undefined;

        setFeed((prev) =>
          prev.map((item) =>
            item.id === transferId
              ? {
                  ...item,
                  receivedBytes: file.size,
                  progress: channels.length > 0 || inlineRelayed ? 100 : 0,
                  speedMbps: channels.length > 0 ? finalMbps : undefined,
                  status:
                    channels.length > 0 || inlineRelayed ? "complete" : "failed",
                  canCloudShare,
                  note,
                }
              : item
          )
        );
      } catch (err) {
        setFeed((prev) =>
          prev.map((item) =>
            item.id === transferId ? { ...item, status: "failed" } : item
          )
        );
        setError(err instanceof Error ? err.message : "File transfer failed.");
      }
    },
    [enqueueChannelSend, postEncryptedRelay, storage?.fileBackend]
  );

  // Support Ctrl+V image paste directly into the Live room
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (phaseRef.current !== "host" && phaseRef.current !== "guest") return;
      const items = event.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith("image/")) {
          const blob = items[i].getAsFile();
          if (blob) {
            event.preventDefault();
            void sendLiveBinary(blob);
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [sendLiveBinary]);

  const handleSendClipboard = async () => {
    setError(null);
    try {
      const items = await navigator.clipboard.read();
      if (!items.length) {
        setError("Your clipboard appears to be empty.");
        return;
      }
      const item = items[0];
      const imgType = item.types.find((t) => t.startsWith("image/"));
      if (imgType) {
        const blob = await item.getType(imgType);
        const ext = imgType.split("/")[1] || "png";
        await sendLiveBinary(
          new File([blob], `clipboard-image.${ext}`, { type: imgType })
        );
        return;
      }
      const textType = item.types.find((t) => t.startsWith("text/plain")) || item.types[0];
      if (textType && textType.startsWith("text/")) {
        const blob = await item.getType(textType);
        await sendLiveText(await blob.text());
        return;
      }
      setError("Unsupported clipboard format.");
    } catch (err) {
      setError(
        err instanceof Error
          ? `Could not read clipboard: ${err.message}`
          : "Clipboard permission denied."
      );
    }
  };

  const handleCopyFeedText = async (id: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedItemId(id);
    window.setTimeout(() => setCopiedItemId(null), 1600);
  };

  const handleDownloadFeedItem = (item: LiveFeedItem) => {
    const targetUrl = item.objectUrl || item.remoteUrl;
    if (!targetUrl) return;
    const anchor = document.createElement("a");
    anchor.href = targetUrl;
    if (item.objectUrl) {
      anchor.download = item.fileName || "clipboard-file";
    } else {
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
    }
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  if (phase === "idle" || phase === "joining") {
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-border bg-surface-elevated p-5 shadow-sm sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-ink">
                Live Device-to-Device Channel
              </h2>
              <p className="mt-0.5 text-xs text-ink-muted">
                Direct full-mesh WebRTC P2P transfer — streams straight between devices using zero Redis or Blob storage.
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent-hover">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>E2E Encrypted</span>
            </span>
          </div>

          <div className="mt-4">
            <label
              htmlFor="live-device-name"
              className="block text-xs font-medium text-ink-muted"
            >
              This device name
            </label>
            <input
              id="live-device-name"
              type="text"
              maxLength={40}
              value={deviceName}
              onChange={(e) => setCustomName(e.target.value)}
              disabled={phase === "joining"}
              className="mt-1.5 w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-ink focus:border-accent focus:bg-surface-elevated focus:outline-none"
            />
          </div>

          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col justify-between rounded-lg border border-border bg-surface p-4">
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                  <Radio className="h-4 w-4 text-accent" aria-hidden="true" />
                  <span>Start a Live Room</span>
                </div>
                <p className="mt-1 text-xs text-ink-muted">
                  Create a 6-digit pairing code &amp; QR code to connect 2 or more devices.
                </p>
              </div>
              <button
                type="button"
                disabled={phase === "joining"}
                onClick={startHostRoom}
                className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-60 cursor-pointer"
              >
                <Wifi className="h-4 w-4" aria-hidden="true" />
                <span>Start Live Room</span>
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void joinRoom(joinCode);
              }}
              className="flex flex-col justify-between rounded-lg border border-border bg-surface p-4"
            >
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                  <Smartphone className="h-4 w-4 text-accent" aria-hidden="true" />
                  <span>Join Existing Room</span>
                </div>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={joinCode}
                  disabled={phase === "joining"}
                  onChange={(e) =>
                    setJoinCode(e.target.value.replace(/\D/g, "").slice(0, 6))
                  }
                  placeholder="6-digit code"
                  aria-label="Live room 6-digit code"
                  className="mt-2.5 w-full rounded-lg border border-border bg-surface-elevated px-3 py-2 text-center font-mono text-lg font-semibold tracking-[0.25em] text-ink placeholder:text-xs placeholder:tracking-normal placeholder:text-ink-subtle focus:border-accent focus:outline-none tabular-nums"
                />
              </div>
              <button
                type="submit"
                disabled={phase === "joining"}
                className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-border bg-surface-elevated px-4 py-2.5 text-sm font-medium text-ink transition-colors hover:bg-surface-muted disabled:opacity-60 cursor-pointer"
              >
                {phase === "joining" ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    <span>{joinStatus}</span>
                  </>
                ) : (
                  <>
                    <span>Connect</span>
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </>
                )}
              </button>
            </form>
          </div>

          {error && (
            <div
              role="alert"
              className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/25 bg-danger-soft px-3.5 py-2.5 text-xs font-medium text-danger"
            >
              <span>{error}</span>
              {onFallbackToSend && (
                <button
                  type="button"
                  onClick={onFallbackToSend}
                  className="underline hover:opacity-80 cursor-pointer"
                >
                  Switch to Send tab
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  const p2pPeers = peers.filter(
    (p) => p.state === "connected" && p.transport === "p2p"
  ).length;
  const relayPeers = peers.filter((p) => p.transport === "relay").length;
  const connectingPeers = peers.filter((p) => p.state === "connecting").length;
  const totalConnected = peers.length;

  let statusLabel = "Waiting for devices";
  if (totalConnected > 0) {
    if (p2pPeers > 0 && relayPeers === 0 && connectingPeers === 0) {
      statusLabel = `P2P Connected (${totalConnected + 1} devices)`;
    } else if (p2pPeers > 0 && relayPeers > 0) {
      statusLabel = `${p2pPeers} P2P · ${relayPeers} Relay (${totalConnected + 1} devices)`;
    } else if (relayPeers > 0 && p2pPeers === 0) {
      statusLabel = `Connected (${totalConnected + 1} devices · E2EE Relay)`;
    } else {
      statusLabel = `Connecting P2P (${totalConnected + 1} devices)...`;
    }
  }

  let shieldLabel = "DTLS Mesh P2P · Zero Storage";
  if (relayPeers > 0 && p2pPeers === 0) {
    shieldLabel = "AES-256-GCM Relay (NAT)";
  } else if (relayPeers > 0 && p2pPeers > 0) {
    shieldLabel = "Mesh P2P + E2EE Relay";
  }

  return (
    <div className="space-y-4">
      {/* Room Status & Pairing Bar */}
      <div className="rounded-xl border border-border bg-surface-elevated p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-success-soft px-2.5 py-1 text-xs font-medium text-success">
                <span className="h-2 w-2 rounded-full bg-success" />
                <span>{statusLabel}</span>
              </span>
              <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2.5 py-1 text-xs font-medium text-ink-muted">
                <ShieldCheck className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                <span>{shieldLabel}</span>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <span className="font-mono text-2xl font-bold tracking-[0.2em] text-ink tabular-nums">
                {roomCode}
              </span>
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(roomCode);
                  setCopiedCode(true);
                  window.setTimeout(() => setCopiedCode(false), 1600);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-ink hover:bg-surface-muted cursor-pointer"
              >
                {copiedCode ? (
                  <Check className="h-3.5 w-3.5 text-success" />
                ) : (
                  <Copy className="h-3.5 w-3.5 text-ink-muted" />
                )}
                <span>{copiedCode ? "Copied" : "Code"}</span>
              </button>
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(
                    `${window.location.origin}/live/${roomCode}`
                  );
                  setCopiedLink(true);
                  window.setTimeout(() => setCopiedLink(false), 1600);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-ink hover:bg-surface-muted cursor-pointer"
              >
                {copiedLink ? (
                  <Check className="h-3.5 w-3.5 text-success" />
                ) : (
                  <Link2 className="h-3.5 w-3.5 text-ink-muted" />
                )}
                <span>{copiedLink ? "Link Copied" : "Link"}</span>
              </button>
            </div>
          </div>

          {phase === "host" && qrDataUrl && (
            <div className="hidden rounded-lg border border-border bg-white p-1.5 sm:block">
              <img
                src={qrDataUrl}
                alt={`QR code to join room ${roomCode}`}
                className="h-24 w-24"
              />
            </div>
          )}
        </div>

        {/* Connected Peers & Host Controls */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <Users className="h-3.5 w-3.5 text-ink-subtle" aria-hidden="true" />
            <span className="rounded-md bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent-hover">
              {deviceName} (You)
            </span>
            {peers.map((peer) => (
              <span
                key={peer.peerId}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-xs font-medium text-ink"
              >
                {peer.state === "connecting" ? (
                  <Loader2 className="h-3 w-3 animate-spin text-accent" />
                ) : peer.transport === "p2p" ? (
                  <span className="h-2 w-2 rounded-full bg-success" title="Direct P2P" />
                ) : (
                  <span className="h-2 w-2 rounded-full bg-amber-500" title="Relay fallback" />
                )}
                <span>{peer.deviceName}</span>
                {peer.state === "connecting" ? (
                  <span className="text-[10px] text-ink-subtle">(P2P...)</span>
                ) : peer.transport === "relay" ? (
                  <>
                    <span className="text-[10px] text-ink-subtle">(Relay)</span>
                    <button
                      type="button"
                      onClick={() => retryPeerP2p(peer.peerId)}
                      title="Retry direct P2P handshake"
                      aria-label={`Retry direct P2P with ${peer.deviceName}`}
                      className="ml-0.5 text-accent hover:text-accent-hover cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" />
                    </button>
                  </>
                ) : null}
              </span>
            ))}
          </div>

          <div className="flex items-center gap-2">
            {phase === "host" && (
              <button
                type="button"
                onClick={toggleHostLock}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-ink hover:bg-surface-muted cursor-pointer"
              >
                {roomLocked ? (
                  <>
                    <Lock className="h-3.5 w-3.5 text-accent" />
                    <span>Unlock Room</span>
                  </>
                ) : (
                  <>
                    <LockOpen className="h-3.5 w-3.5 text-ink-muted" />
                    <span>Lock Room</span>
                  </>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={leaveOrCloseRoom}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger-soft cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>{phase === "host" ? "Close Room" : "Leave"}</span>
            </button>
          </div>
        </div>

        {relayPeers > 0 && !turnEnabled && (
          <p className="mt-2.5 text-[11px] text-ink-muted">
            One or more devices are on Relay due to strict NAT. Text &amp; small images work over E2EE Relay; click{" "}
            <span className="font-medium text-ink">Retry P2P</span> or configure a free TURN server for direct large-file streaming with 0 Blob usage.
          </p>
        )}
      </div>

      {/* Live Composer */}
      <div className="rounded-xl border border-border bg-surface-elevated p-5 shadow-sm">
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void sendLiveBinary(f);
            e.target.value = "";
          }}
        />

        <textarea
          rows={3}
          value={composerText}
          onChange={(e) => setComposerText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void sendLiveText(composerText);
            }
          }}
          spellCheck={false}
          placeholder="Type or paste text (Enter to send), or Ctrl+V an image..."
          className="w-full resize-y rounded-lg border border-border bg-surface px-3.5 py-2.5 font-mono text-sm text-ink placeholder:text-ink-subtle focus:border-accent focus:bg-surface-elevated focus:outline-none"
        />

        {error && (
          <div
            role="alert"
            className="mt-3 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2 text-xs font-medium text-danger"
          >
            {error}
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!composerText.trim() || totalConnected === 0}
            onClick={() => void sendLiveText(composerText)}
            className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
          >
            <Send className="h-4 w-4" aria-hidden="true" />
            <span>Send Text</span>
          </button>

          <button
            type="button"
            disabled={totalConnected === 0}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface-elevated px-3.5 py-2 text-sm font-medium text-ink transition-colors hover:bg-surface-muted disabled:opacity-50 cursor-pointer"
          >
            <FileUp className="h-4 w-4 text-ink-muted" aria-hidden="true" />
            <span>Send File / Image</span>
          </button>

          {supportsClipboardRead && (
            <button
              type="button"
              disabled={totalConnected === 0}
              onClick={handleSendClipboard}
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface-elevated px-3.5 py-2 text-sm font-medium text-ink transition-colors hover:bg-surface-muted disabled:opacity-50 cursor-pointer"
            >
              <ClipboardPaste className="h-4 w-4 text-ink-muted" aria-hidden="true" />
              <span>Send Clipboard</span>
            </button>
          )}
        </div>
      </div>

      {/* Live Feed */}
      <div className="space-y-3">
        {feed.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-surface-elevated p-6 text-center text-xs text-ink-subtle">
            {totalConnected === 0
              ? "Scan the QR code or enter the 6-digit code on another device to connect."
              : "Connected! Anything you send here streams directly peer-to-peer with zero Blob storage."}
          </div>
        ) : (
          feed.map((item) => {
            const imgSrc = item.objectUrl || item.remoteUrl;
            const downloadHref = item.objectUrl || item.remoteUrl;
            return (
              <div
                key={item.id}
                className="rounded-xl border border-border bg-surface-elevated p-4 shadow-xs"
              >
                <div className="flex items-center justify-between gap-2 text-xs text-ink-muted">
                  <span className="font-medium text-ink">
                    {item.isSelf ? "You" : item.senderName}
                  </span>
                  <span className="tabular-nums">{formatTime(item.timestamp)}</span>
                </div>

                {item.kind === "text" && item.text && (
                  <div className="mt-2">
                    <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface p-3 font-mono text-xs text-ink">
                      {item.text}
                    </pre>
                    <div className="mt-2 flex justify-end">
                      <button
                        type="button"
                        onClick={() => void handleCopyFeedText(item.id, item.text!)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-ink hover:bg-surface-muted cursor-pointer"
                      >
                        {copiedItemId === item.id ? (
                          <Check className="h-3.5 w-3.5 text-success" />
                        ) : (
                          <Copy className="h-3.5 w-3.5 text-ink-muted" />
                        )}
                        <span>{copiedItemId === item.id ? "Copied" : "Copy"}</span>
                      </button>
                    </div>
                  </div>
                )}

                {item.kind === "image" && (
                  <div className="mt-2 space-y-2">
                    {imgSrc && item.status === "complete" && (
                      <div className="overflow-hidden rounded-lg border border-border bg-surface">
                        <img
                          src={imgSrc}
                          alt={item.fileName || "Live shared image"}
                          className="max-h-80 w-full object-contain"
                        />
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted tabular-nums">
                      <span className="truncate">
                        {item.fileName} · {formatBytes(item.sizeBytes || 0)}
                        {item.speedMbps ? ` · ${item.speedMbps} MB/s` : ""}
                      </span>
                      <div className="flex items-center gap-2">
                        {item.canCloudShare && (
                          <button
                            type="button"
                            disabled={item.cloudSharing}
                            onClick={() => void shareItemViaCloud(item.id)}
                            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-ink hover:bg-surface-muted disabled:opacity-50 cursor-pointer"
                          >
                            {item.cloudSharing ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <CloudUpload className="h-3.5 w-3.5 text-accent" />
                            )}
                            <span>Share via Blob (uses storage)</span>
                          </button>
                        )}
                        {downloadHref && item.status === "complete" && (
                          <button
                            type="button"
                            onClick={() => handleDownloadFeedItem(item)}
                            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1 text-xs font-medium text-white hover:bg-accent-hover cursor-pointer"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>Download</span>
                          </button>
                        )}
                      </div>
                    </div>
                    {item.note && (
                      <p
                        className={`text-[11px] ${
                          item.status === "failed" ? "text-danger" : "text-ink-muted"
                        }`}
                      >
                        {item.note}
                      </p>
                    )}
                    {item.status === "transferring" && (
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-muted">
                        <div
                          className="h-full bg-accent transition-[width] duration-150"
                          style={{ width: `${item.progress ?? 0}%` }}
                        />
                      </div>
                    )}
                  </div>
                )}

                {item.kind === "file" && (
                  <div className="mt-2 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface p-3">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <FileText className="h-4 w-4 shrink-0 text-accent" />
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-ink">
                            {item.fileName}
                          </p>
                          <p className="text-[11px] text-ink-muted tabular-nums">
                            {item.receivedBytes !== undefined
                              ? `${formatBytes(item.receivedBytes)} / `
                              : ""}
                            {formatBytes(item.sizeBytes || 0)}
                            {item.speedMbps ? ` · ${item.speedMbps} MB/s` : ""}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {item.canCloudShare && (
                          <button
                            type="button"
                            disabled={item.cloudSharing}
                            onClick={() => void shareItemViaCloud(item.id)}
                            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-elevated px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-surface-muted disabled:opacity-50 cursor-pointer"
                          >
                            {item.cloudSharing ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <CloudUpload className="h-3.5 w-3.5 text-accent" />
                            )}
                            <span>Share via Blob (uses storage)</span>
                          </button>
                        )}
                        {downloadHref && item.status === "complete" && (
                          <button
                            type="button"
                            onClick={() => handleDownloadFeedItem(item)}
                            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover cursor-pointer"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>Download</span>
                          </button>
                        )}
                      </div>
                    </div>
                    {item.note && (
                      <p
                        className={`text-[11px] ${
                          item.status === "failed" ? "text-danger" : "text-ink-muted"
                        }`}
                      >
                        {item.note}
                      </p>
                    )}
                    {item.status === "transferring" && (
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-muted">
                        <div
                          className="h-full bg-accent transition-[width] duration-150"
                          style={{ width: `${item.progress ?? 0}%` }}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
