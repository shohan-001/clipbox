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
  Send,
  ShieldCheck,
  Smartphone,
  Users,
  Wifi,
  X,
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
  fetchIceServers,
  gatherIceSdp,
  LIVE_CHUNK_SIZE,
  sendChannelWithBackpressure,
  type ConnectedPeer,
  type LiveFeedItem,
  type LiveWireMessage,
  type RelayPlainPayload,
} from "@/lib/webrtc";

const MAX_INLINE_RELAY_IMAGE_BYTES = 120 * 1024; // 120 KB fits cleanly inside 220 KB encrypted relay limit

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

interface HostPeerRecord {
  peerId: string;
  deviceName: string;
  pc: RTCPeerConnection;
  channel: RTCDataChannel | null;
  state: string;
}

interface IncomingTransfer {
  meta: Extract<LiveWireMessage, { type: "file-start" }>;
  chunks: Uint8Array[];
  receivedBytes: number;
  startTime: number;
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
  const [transportMode, setTransportMode] = useState<"p2p" | "relay">("p2p");
  const [joinStatus, setJoinStatus] = useState("Connecting...");
  const [joinCode, setJoinCode] = useState(initialRoomCode);
  const [roomCode, setRoomCode] = useState("");
  const [roomLocked, setRoomLocked] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [peers, setPeers] = useState<ConnectedPeer[]>([]);
  const [feed, setFeed] = useState<LiveFeedItem[]>([]);
  const [composerText, setComposerText] = useState("");
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedItemId, setCopiedItemId] = useState<string | null>(null);

  const selfIdRef = useRef<string>(createClientId());
  const hostTokenRef = useRef<string>("");
  const roomKeyRef = useRef<CryptoKey | null>(null);
  const hostPeersRef = useRef<Map<string, HostPeerRecord>>(new Map());
  const relayPeersRef = useRef<Array<{ peerId: string; deviceName: string }>>([]);
  const guestPcRef = useRef<RTCPeerConnection | null>(null);
  const guestChannelRef = useRef<RTCDataChannel | null>(null);
  const incomingRef = useRef<Map<string, IncomingTransfer>>(new Map());
  const channelQueuesRef = useRef<Map<RTCDataChannel, Promise<void>>>(new Map());
  const objectUrlsRef = useRef<string[]>([]);
  const pollTimerRef = useRef<number | null>(null);
  const guestPollStopRef = useRef<boolean>(false);
  const didAutoJoinRef = useRef<boolean>(false);
  const lastSeqRef = useRef<number>(0);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const fileInputRef = useRef<HTMLInputElement>(null);

  const phaseRef = useRef(phase);
  const transportModeRef = useRef(transportMode);
  const deviceNameRef = useRef(deviceName);
  const roomCodeRef = useRef(roomCode);
  const roomLockedRef = useRef(roomLocked);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    transportModeRef.current = transportMode;
  }, [transportMode]);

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

  const cleanupAllConnections = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    guestPollStopRef.current = true;

    for (const rec of hostPeersRef.current.values()) {
      try {
        rec.channel?.close();
      } catch {}
      try {
        rec.pc.close();
      } catch {}
    }
    hostPeersRef.current.clear();
    relayPeersRef.current = [];

    try {
      guestChannelRef.current?.close();
    } catch {}
    guestChannelRef.current = null;
    try {
      guestPcRef.current?.close();
    } catch {}
    guestPcRef.current = null;

    incomingRef.current.clear();
    channelQueuesRef.current.clear();
    lastSeqRef.current = 0;
    seenIdsRef.current.clear();
    setPeers([]);
  }, []);

  useEffect(() => {
    return () => {
      cleanupAllConnections();
      for (const url of objectUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
      objectUrlsRef.current = [];
    };
  }, [cleanupAllConnections]);

  const syncHostPeerList = useCallback(() => {
    const list: ConnectedPeer[] = [];
    const wirePeers: Array<{
      peerId: string;
      deviceName: string;
      transport?: "p2p" | "relay";
    }> = [
      {
        peerId: selfIdRef.current,
        deviceName: `${deviceNameRef.current} (Host)`,
        transport: "p2p",
      },
    ];

    for (const rec of hostPeersRef.current.values()) {
      const open = rec.channel?.readyState === "open";
      const state = open ? "connected" : rec.pc.connectionState || "connecting";
      if (open || state === "connecting" || state === "new") {
        list.push({
          peerId: rec.peerId,
          deviceName: rec.deviceName,
          state,
          transport: "p2p",
        });
      }
      if (open) {
        wirePeers.push({
          peerId: rec.peerId,
          deviceName: rec.deviceName,
          transport: "p2p",
        });
      }
    }

    for (const rp of relayPeersRef.current) {
      if (
        rp.peerId !== selfIdRef.current &&
        !list.some((item) => item.peerId === rp.peerId)
      ) {
        list.push({
          peerId: rp.peerId,
          deviceName: rp.deviceName,
          state: "connected",
          transport: "relay",
        });
        wirePeers.push({
          peerId: rp.peerId,
          deviceName: rp.deviceName,
          transport: "relay",
        });
      }
    }

    setPeers(list);

    const payload = JSON.stringify({
      type: "peers",
      peers: wirePeers,
    } satisfies LiveWireMessage);

    for (const rec of hostPeersRef.current.values()) {
      if (rec.channel?.readyState === "open") {
        try {
          rec.channel.send(payload);
        } catch {}
      }
    }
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

  const broadcastFromHost = useCallback(
    async (data: string | ArrayBuffer, excludePeerId?: string) => {
      const targets = Array.from(hostPeersRef.current.values()).filter(
        (p) => p.peerId !== excludePeerId && p.channel?.readyState === "open"
      );
      await Promise.all(
        targets.map((target) =>
          enqueueChannelSend(target.channel!, data).catch(() => {})
        )
      );
    },
    [enqueueChannelSend]
  );

  const postEncryptedRelay = useCallback(
    async (
      id: string,
      payload: RelayPlainPayload,
      timestamp: number,
      overrideSender?: { id: string; name: string }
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
          senderId: overrideSender?.id,
          hostToken: phaseRef.current === "host" ? hostTokenRef.current : undefined,
          id,
          senderName: overrideSender?.name ?? deviceNameRef.current,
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

  const processRelayMessages = useCallback(
    async (messages: RelayWireRecord[]) => {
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
          setFeed((prev) => [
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
          ]);
          if (phaseRef.current === "host") {
            void broadcastFromHost(
              JSON.stringify({
                type: "text",
                id: msg.id,
                senderId: msg.senderId,
                senderName: msg.senderName,
                text: plain.text,
                timestamp: msg.timestamp,
              } satisfies LiveWireMessage)
            );
          }
        } else if (plain.kind === "file-status") {
          const targetId = plain.transferId || msg.id;
          const itemKind: "image" | "file" = plain.mimeType?.startsWith("image/")
            ? "image"
            : "file";
          const nextStatus = plain.status || "transferring";
          setFeed((prev) => {
            const idx = prev.findIndex((item) => item.id === targetId);
            if (idx >= 0) {
              const existing = prev[idx];
              if (existing.status === "complete") return prev;
              const updated = [...prev];
              updated[idx] = {
                ...existing,
                status: nextStatus,
                note: plain.note,
                progress: nextStatus === "failed" ? 0 : existing.progress ?? 35,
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
                progress: nextStatus === "failed" ? 0 : 35,
                status: nextStatus,
                note: plain.note,
              },
              ...prev,
            ];
          });
        } else if (plain.kind === "image" && (plain.dataUrl || plain.url)) {
          const targetId = plain.transferId || msg.id;
          setFeed((prev) => {
            const idx = prev.findIndex((item) => item.id === targetId);
            if (idx >= 0) {
              const updated = [...prev];
              updated[idx] = {
                ...updated[idx],
                objectUrl: plain.dataUrl,
                remoteUrl: plain.url,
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
          if (phaseRef.current === "host") {
            void broadcastFromHost(
              JSON.stringify({
                type: "file-link",
                id: targetId,
                senderId: msg.senderId,
                senderName: msg.senderName,
                kind: "image",
                dataUrl: plain.dataUrl,
                url: plain.url,
                fileName: plain.fileName || "shared-image.png",
                mimeType: plain.mimeType || "image/png",
                sizeBytes: plain.sizeBytes || 0,
                timestamp: msg.timestamp,
              } satisfies LiveWireMessage)
            );
          }
        } else if (plain.kind === "file-link" && plain.url) {
          const targetId = plain.transferId || msg.id;
          const itemKind: "image" | "file" = plain.mimeType?.startsWith("image/")
            ? "image"
            : "file";
          setFeed((prev) => {
            const idx = prev.findIndex((item) => item.id === targetId);
            if (idx >= 0) {
              const updated = [...prev];
              updated[idx] = {
                ...updated[idx],
                remoteUrl: plain.url,
                progress: 100,
                status: "complete",
                note: undefined,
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
              },
              ...prev,
            ];
          });
          if (phaseRef.current === "host") {
            void broadcastFromHost(
              JSON.stringify({
                type: "file-link",
                id: targetId,
                senderId: msg.senderId,
                senderName: msg.senderName,
                kind: itemKind,
                url: plain.url,
                fileName: plain.fileName || "shared-file",
                mimeType: plain.mimeType || "application/octet-stream",
                sizeBytes: plain.sizeBytes || 0,
                timestamp: msg.timestamp,
              } satisfies LiveWireMessage)
            );
          }
        }
      }
    },
    [broadcastFromHost]
  );

  const handleIncomingWireData = useCallback(
    (rawData: string | ArrayBuffer, fromPeerId?: string) => {
      if (typeof rawData === "string") {
        let msg: LiveWireMessage;
        try {
          msg = JSON.parse(rawData) as LiveWireMessage;
        } catch {
          return;
        }

        if (msg.type === "peers") {
          setPeers(
            msg.peers
              .filter((p) => p.peerId !== selfIdRef.current)
              .map((p) => ({
                peerId: p.peerId,
                deviceName: p.deviceName,
                state: "connected",
                transport: p.transport || "p2p",
              }))
          );
          return;
        }

        if (msg.type === "hello") {
          if (phaseRef.current === "host" && fromPeerId) {
            const rec = hostPeersRef.current.get(fromPeerId);
            if (rec) {
              rec.deviceName = msg.deviceName;
              syncHostPeerList();
            }
          }
          return;
        }

        if (msg.type === "text") {
          if (msg.senderId === selfIdRef.current) return;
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
          if (phaseRef.current === "host" && fromPeerId) {
            void broadcastFromHost(rawData, fromPeerId);
            if (relayPeersRef.current.length > 0 && roomKeyRef.current) {
              void encryptRelayPayload(roomKeyRef.current, {
                kind: "text",
                text: msg.text,
              } satisfies RelayPlainPayload).then(({ iv, ciphertext }) =>
                fetch(`/api/live/${roomCodeRef.current}`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    action: "relay-send",
                    peerId: msg.senderId,
                    hostToken: hostTokenRef.current,
                    id: msg.id,
                    senderName: msg.senderName,
                    iv,
                    ciphertext,
                    timestamp: msg.timestamp,
                  }),
                }).catch(() => {})
              );
            }
          }
          return;
        }

        if (msg.type === "file-start") {
          if (msg.senderId === selfIdRef.current) return;
          incomingRef.current.set(msg.transferId, {
            meta: msg,
            chunks: [],
            receivedBytes: 0,
            startTime: Date.now(),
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
          if (phaseRef.current === "host" && fromPeerId) {
            void broadcastFromHost(rawData, fromPeerId);
            if (relayPeersRef.current.length > 0) {
              const canBridgeInline =
                msg.kind === "image" &&
                msg.sizeBytes <= MAX_INLINE_RELAY_IMAGE_BYTES;
              const canBridgeBlob = storage?.fileBackend === "blob";
              const sender = { id: msg.senderId, name: msg.senderName };
              void postEncryptedRelay(
                `${msg.transferId}:status`,
                {
                  kind: "file-status",
                  transferId: msg.transferId,
                  fileName: msg.fileName,
                  mimeType: msg.mimeType,
                  sizeBytes: msg.sizeBytes,
                  status:
                    canBridgeInline || canBridgeBlob
                      ? "transferring"
                      : "failed",
                  note:
                    canBridgeInline || canBridgeBlob
                      ? "Receiving via Host..."
                      : "Enable Vercel Blob to bridge large files to Relay devices.",
                },
                msg.timestamp,
                sender
              ).catch(() => {});
            }
          }
          return;
        }

        if (msg.type === "file-link") {
          if (msg.senderId === selfIdRef.current || seenIdsRef.current.has(msg.id)) {
            return;
          }
          seenIdsRef.current.add(msg.id);
          setFeed((prev) => [
            {
              id: msg.id,
              kind: msg.kind,
              senderId: msg.senderId,
              senderName: msg.senderName,
              isSelf: false,
              timestamp: msg.timestamp,
              fileName: msg.fileName,
              mimeType: msg.mimeType,
              sizeBytes: msg.sizeBytes,
              objectUrl: msg.dataUrl,
              remoteUrl: msg.url,
              progress: 100,
              status: "complete",
            },
            ...prev,
          ]);
          if (phaseRef.current === "host" && fromPeerId) {
            void broadcastFromHost(rawData, fromPeerId);
          }
          return;
        }

        if (msg.type === "file-end") {
          const transfer = incomingRef.current.get(msg.transferId);
          if (transfer) {
            incomingRef.current.delete(msg.transferId);
            seenIdsRef.current.add(msg.transferId);
            const parts = transfer.chunks.map((c) => {
              const copy = new Uint8Array(c.byteLength);
              copy.set(c);
              return copy.buffer;
            });
            const blob = new Blob(parts, {
              type: transfer.meta.mimeType || "application/octet-stream",
            });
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

            // Bridge P2P guest's file/image to any Relay-connected guests
            if (phaseRef.current === "host" && relayPeersRef.current.length > 0) {
              const sender = {
                id: transfer.meta.senderId,
                name: transfer.meta.senderName,
              };
              if (
                transfer.meta.kind === "image" &&
                blob.size <= MAX_INLINE_RELAY_IMAGE_BYTES
              ) {
                const bridgeFile = new File([blob], transfer.meta.fileName, {
                  type: transfer.meta.mimeType,
                });
                void fileToDataUrl(bridgeFile)
                  .then((dataUrl) =>
                    postEncryptedRelay(
                      transfer.meta.transferId,
                      {
                        kind: "image",
                        transferId: transfer.meta.transferId,
                        dataUrl,
                        fileName: transfer.meta.fileName,
                        mimeType: transfer.meta.mimeType,
                        sizeBytes: transfer.meta.sizeBytes,
                      },
                      transfer.meta.timestamp,
                      sender
                    )
                  )
                  .catch((err) => {
                    void postEncryptedRelay(
                      `${transfer.meta.transferId}:err`,
                      {
                        kind: "file-status",
                        transferId: transfer.meta.transferId,
                        fileName: transfer.meta.fileName,
                        mimeType: transfer.meta.mimeType,
                        sizeBytes: transfer.meta.sizeBytes,
                        status: "failed",
                        note:
                          err instanceof Error
                            ? err.message
                            : "Relay image bridge failed.",
                      },
                      transfer.meta.timestamp,
                      sender
                    ).catch(() => {});
                  });
              } else if (storage?.fileBackend === "blob") {
                const bridgeFile = new File([blob], transfer.meta.fileName, {
                  type: transfer.meta.mimeType,
                });
                void postEncryptedRelay(
                  `${transfer.meta.transferId}:uploading`,
                  {
                    kind: "file-status",
                    transferId: transfer.meta.transferId,
                    fileName: transfer.meta.fileName,
                    mimeType: transfer.meta.mimeType,
                    sizeBytes: transfer.meta.sizeBytes,
                    status: "transferring",
                    note: "Host uploading to Relay...",
                  },
                  transfer.meta.timestamp,
                  sender
                ).catch(() => {});
                void uploadRelayBlobFile(bridgeFile, transfer.meta.kind)
                  .then((remoteUrl) =>
                    postEncryptedRelay(
                      transfer.meta.transferId,
                      {
                        kind: "file-link",
                        transferId: transfer.meta.transferId,
                        url: remoteUrl,
                        fileName: transfer.meta.fileName,
                        mimeType: transfer.meta.mimeType,
                        sizeBytes: transfer.meta.sizeBytes,
                      },
                      transfer.meta.timestamp,
                      sender
                    )
                  )
                  .catch((err) => {
                    void postEncryptedRelay(
                      `${transfer.meta.transferId}:err`,
                      {
                        kind: "file-status",
                        transferId: transfer.meta.transferId,
                        fileName: transfer.meta.fileName,
                        mimeType: transfer.meta.mimeType,
                        sizeBytes: transfer.meta.sizeBytes,
                        status: "failed",
                        note:
                          err instanceof Error
                            ? err.message
                            : "Host Blob upload failed.",
                      },
                      transfer.meta.timestamp,
                      sender
                    ).catch(() => {});
                  });
              }
            }
          }
          if (phaseRef.current === "host" && fromPeerId) {
            void broadcastFromHost(rawData, fromPeerId);
          }
        }
        return;
      }

      if (rawData instanceof ArrayBuffer) {
        const decoded = decodeBinaryChunk(rawData);
        if (!decoded) return;
        const transfer = incomingRef.current.get(decoded.transferId);
        if (transfer) {
          transfer.chunks.push(decoded.chunk);
          transfer.receivedBytes += decoded.chunk.byteLength;
          const pct = Math.min(
            99,
            Math.round(
              (transfer.receivedBytes / Math.max(1, transfer.meta.sizeBytes)) * 100
            )
          );
          const elapsedSec = Math.max(0.1, (Date.now() - transfer.startTime) / 1000);
          const mbps = Number(
            (transfer.receivedBytes / (1024 * 1024) / elapsedSec).toFixed(2)
          );
          setFeed((prev) =>
            prev.map((item) =>
              item.id === decoded.transferId
                ? {
                    ...item,
                    receivedBytes: transfer.receivedBytes,
                    progress: pct,
                    speedMbps: mbps,
                  }
                : item
            )
          );
        }
        if (phaseRef.current === "host" && fromPeerId) {
          void broadcastFromHost(rawData, fromPeerId);
        }
      }
    },
    [
      broadcastFromHost,
      postEncryptedRelay,
      storage?.fileBackend,
      syncHostPeerList,
      uploadRelayBlobFile,
    ]
  );

  const acceptOfferAsHost = useCallback(
    async (
      room: string,
      hostToken: string,
      offer: { peerId: string; deviceName: string; sdp: string }
    ) => {
      const existing = hostPeersRef.current.get(offer.peerId);
      if (existing) {
        try {
          existing.channel?.close();
          existing.pc.close();
        } catch {}
        hostPeersRef.current.delete(offer.peerId);
      }

      const iceServers = await fetchIceServers();
      const pc = new RTCPeerConnection({
        iceServers,
        iceCandidatePoolSize: 4,
      });
      const record: HostPeerRecord = {
        peerId: offer.peerId,
        deviceName: offer.deviceName,
        pc,
        channel: null,
        state: "connecting",
      };
      hostPeersRef.current.set(offer.peerId, record);
      syncHostPeerList();

      pc.ondatachannel = (event) => {
        const channel = event.channel;
        channel.binaryType = "arraybuffer";
        record.channel = channel;

        channel.onopen = () => {
          record.state = "connected";
          syncHostPeerList();
        };
        channel.onclose = () => {
          channelQueuesRef.current.delete(channel);
          hostPeersRef.current.delete(offer.peerId);
          syncHostPeerList();
        };
        channel.onmessage = (msgEvent) => {
          handleIncomingWireData(msgEvent.data as string | ArrayBuffer, offer.peerId);
        };
      };

      pc.onconnectionstatechange = () => {
        const st = pc.connectionState;
        record.state = st;
        if (st === "failed" || st === "closed" || st === "disconnected") {
          hostPeersRef.current.delete(offer.peerId);
        }
        syncHostPeerList();
      };

      await pc.setRemoteDescription({ type: "offer", sdp: offer.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const gatheredSdp = await gatherIceSdp(pc, 4500);

      await fetch(`/api/live/${room}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "answer",
          hostToken,
          peerId: offer.peerId,
          sdp: gatheredSdp,
        }),
      });
    },
    [handleIncomingWireData, syncHostPeerList]
  );

  const runHostPollTick = useCallback(
    async (room: string, token: string) => {
      if (phaseRef.current !== "host") return;
      if (roomLockedRef.current && relayPeersRef.current.length === 0) return;

      try {
        const pollRes = await fetch(
          `/api/live/${room}?role=host&token=${encodeURIComponent(
            token
          )}&since=${lastSeqRef.current}`,
          { cache: "no-store" }
        );
        if (!pollRes.ok) return;
        const pollData = (await pollRes.json()) as {
          locked: boolean;
          offers: Array<{ peerId: string; deviceName: string; sdp: string }>;
          relayPeers?: Array<{ peerId: string; deviceName: string }>;
          relayMessages?: RelayWireRecord[];
        };

        for (const offer of pollData.offers) {
          await acceptOfferAsHost(room, token, offer);
        }

        const nextRelayPeers = pollData.relayPeers ?? [];
        const changed =
          nextRelayPeers.length !== relayPeersRef.current.length ||
          nextRelayPeers.some(
            (p, idx) => p.peerId !== relayPeersRef.current[idx]?.peerId
          );
        if (changed) {
          relayPeersRef.current = nextRelayPeers;
          syncHostPeerList();
        }

        if (pollData.relayMessages?.length) {
          await processRelayMessages(pollData.relayMessages);
        }
      } catch {}
    },
    [acceptOfferAsHost, processRelayMessages, syncHostPeerList]
  );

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
      setTransportMode("p2p");
      setRoomCode(room);
      setRoomLocked(false);
      setPhase("host");
      setFeed([]);

      const shareUrl = `${window.location.origin}/live/${room}`;
      const qr = await QRCode.toDataURL(shareUrl, {
        width: 176,
        margin: 1,
        color: { dark: "#0f172a", light: "#ffffff" },
      });
      setQrDataUrl(qr);

      pollTimerRef.current = window.setInterval(() => {
        void runHostPollTick(room, token);
      }, 2200);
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
      if (!nextLocked) {
        void runHostPollTick(roomCode, hostTokenRef.current);
      }
    } catch {}
  };

  const enterRelayFallback = useCallback(
    async (room: string) => {
      if (phaseRef.current !== "joining") return;
      setJoinStatus("NAT blocked P2P — switching to E2EE Relay...");

      try {
        guestChannelRef.current?.close();
      } catch {}
      guestChannelRef.current = null;
      try {
        guestPcRef.current?.close();
      } catch {}
      guestPcRef.current = null;

      const peerId = selfIdRef.current;
      const res = await fetch(`/api/live/${room}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "relay-join",
          peerId,
          deviceName: deviceNameRef.current,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        roomSecret?: string;
        hostName?: string;
        peers?: Array<{ peerId: string; deviceName: string }>;
        messages?: RelayWireRecord[];
      };

      if (!res.ok || !data.roomSecret) {
        throw new Error(data.error || "Could not connect to live room.");
      }

      roomKeyRef.current = await deriveRoomKey(room, data.roomSecret);
      roomCodeRef.current = room;
      transportModeRef.current = "relay";
      phaseRef.current = "guest";
      setTransportMode("relay");
      setPhase("guest");
      setError(null);

      const initialPeers: ConnectedPeer[] = [
        {
          peerId: "host",
          deviceName: `${data.hostName || "Host"} (Host)`,
          state: "connected",
          transport: "relay",
        },
        ...(data.peers || [])
          .filter((p) => p.peerId !== peerId)
          .map((p) => ({
            peerId: p.peerId,
            deviceName: p.deviceName,
            state: "connected",
            transport: "relay" as const,
          })),
      ];
      setPeers(initialPeers);

      if (data.messages?.length) {
        await processRelayMessages(data.messages);
      }

      pollTimerRef.current = window.setInterval(async () => {
        if (phaseRef.current !== "guest" || transportModeRef.current !== "relay") {
          return;
        }
        try {
          const pollRes = await fetch(
            `/api/live/${room}?role=relay&peerId=${encodeURIComponent(
              peerId
            )}&since=${lastSeqRef.current}`,
            { cache: "no-store" }
          );
          if (pollRes.status === 404) {
            setError("Host closed the live room.");
            setPeers([]);
            if (pollTimerRef.current !== null) {
              window.clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
            }
            return;
          }
          if (!pollRes.ok) return;
          const pollData = (await pollRes.json()) as {
            hostName: string;
            peers: Array<{ peerId: string; deviceName: string }>;
            messages: RelayWireRecord[];
          };
          setPeers([
            {
              peerId: "host",
              deviceName: `${pollData.hostName} (Host)`,
              state: "connected",
              transport: "relay",
            },
            ...pollData.peers
              .filter((p) => p.peerId !== peerId)
              .map((p) => ({
                peerId: p.peerId,
                deviceName: p.deviceName,
                state: "connected",
                transport: "relay" as const,
              })),
          ]);
          if (pollData.messages?.length) {
            await processRelayMessages(pollData.messages);
          }
        } catch {}
      }, 2000);
    },
    [processRelayMessages]
  );

  const joinRoom = useCallback(
    async (targetRoom: string) => {
      const cleaned = targetRoom.replace(/\D/g, "").slice(0, 6);
      if (cleaned.length !== 6) {
        setError("Please enter a valid 6-digit live room code.");
        return;
      }

      setError(null);
      cleanupAllConnections();
      phaseRef.current = "joining";
      roomCodeRef.current = cleaned;
      setPhase("joining");
      setJoinStatus(`Connecting to ${cleaned}...`);
      setTransportMode("p2p");
      setRoomCode(cleaned);
      setFeed([]);
      guestPollStopRef.current = false;

      let p2pTimer: number | null = null;
      const clearP2pTimer = () => {
        if (p2pTimer !== null) {
          window.clearTimeout(p2pTimer);
          p2pTimer = null;
        }
      };

      const switchToRelay = async () => {
        clearP2pTimer();
        if (phaseRef.current !== "joining") return;
        guestPollStopRef.current = true;
        try {
          await enterRelayFallback(cleaned);
        } catch (err) {
          cleanupAllConnections();
          phaseRef.current = "idle";
          setPhase("idle");
          setError(
            err instanceof Error
              ? err.message
              : "Could not connect to live room."
          );
        }
      };

      try {
        const peerId = selfIdRef.current;
        const iceServers = await fetchIceServers();
        const pc = new RTCPeerConnection({
          iceServers,
          iceCandidatePoolSize: 4,
        });
        guestPcRef.current = pc;

        const channel = pc.createDataChannel("clipbox", { ordered: true });
        channel.binaryType = "arraybuffer";
        guestChannelRef.current = channel;

        channel.onopen = () => {
          clearP2pTimer();
          guestPollStopRef.current = true;
          transportModeRef.current = "p2p";
          phaseRef.current = "guest";
          setTransportMode("p2p");
          setPhase("guest");
          try {
            channel.send(
              JSON.stringify({
                type: "hello",
                peerId,
                deviceName: deviceNameRef.current,
              } satisfies LiveWireMessage)
            );
          } catch {}
        };

        channel.onclose = () => {
          if (
            phaseRef.current === "guest" &&
            transportModeRef.current === "p2p"
          ) {
            setError("Host closed the live room or connection dropped.");
            setPeers([]);
          }
        };

        channel.onmessage = (event) => {
          handleIncomingWireData(event.data as string | ArrayBuffer);
        };

        pc.onconnectionstatechange = () => {
          if (pc.connectionState === "failed" && phaseRef.current === "joining") {
            void switchToRelay();
          }
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const gatheredSdp = await gatherIceSdp(pc, 4500);

        const offerRes = await fetch(`/api/live/${cleaned}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "offer",
            peerId,
            deviceName: deviceNameRef.current,
            sdp: gatheredSdp,
          }),
        });
        const offerData = await offerRes.json();
        if (!offerRes.ok) {
          throw new Error(offerData.error || "Could not join live room.");
        }

        // Poll for host SDP answer
        let answered = false;
        for (let attempt = 0; attempt < 20; attempt++) {
          if (guestPollStopRef.current) break;
          await new Promise((r) => window.setTimeout(r, 1200));
          if (guestPollStopRef.current) break;

          const ansRes = await fetch(
            `/api/live/${cleaned}?role=guest&peerId=${encodeURIComponent(peerId)}`,
            { cache: "no-store" }
          );
          if (ansRes.status === 404) {
            throw new Error("Live room closed or expired.");
          }
          if (!ansRes.ok) continue;

          const ansData = (await ansRes.json()) as {
            answer: { hostName: string; sdp: string } | null;
          };
          if (ansData.answer) {
            await pc.setRemoteDescription({
              type: "answer",
              sdp: ansData.answer.sdp,
            });
            answered = true;
            setJoinStatus("Negotiating direct P2P...");
            setPeers([
              {
                peerId: "host",
                deviceName: `${ansData.answer.hostName} (Host)`,
                state: "connecting",
                transport: "p2p",
              },
            ]);
            break;
          }
        }

        if (!answered && !guestPollStopRef.current) {
          await switchToRelay();
          return;
        }

        // Wait up to 8s for direct WebRTC P2P; automatically fall back to E2EE Relay on strict NAT
        p2pTimer = window.setTimeout(() => {
          if (
            phaseRef.current === "joining" &&
            guestChannelRef.current?.readyState !== "open"
          ) {
            void switchToRelay();
          }
        }, 8000);
      } catch (err) {
        clearP2pTimer();
        cleanupAllConnections();
        phaseRef.current = "idle";
        setPhase("idle");
        setError(err instanceof Error ? err.message : "Failed to join live room.");
      }
    },
    [cleanupAllConnections, enterRelayFallback, handleIncomingWireData]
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

    if (activePhase === "host" && activeRoom && token) {
      try {
        await fetch(`/api/live/${activeRoom}`, {
          method: "DELETE",
          headers: { "x-host-token": token },
        });
      } catch {}
      hostTokenRef.current = "";
    }
  };

  const getOpenP2pChannels = (): RTCDataChannel[] => {
    if (phaseRef.current === "host") {
      return Array.from(hostPeersRef.current.values())
        .map((p) => p.channel)
        .filter((c): c is RTCDataChannel => Boolean(c && c.readyState === "open"));
    }
    if (
      phaseRef.current === "guest" &&
      transportModeRef.current === "p2p" &&
      guestChannelRef.current?.readyState === "open"
    ) {
      return [guestChannelRef.current];
    }
    return [];
  };

  const hasRelayTargets = (): boolean => {
    if (phaseRef.current === "guest" && transportModeRef.current === "relay") {
      return true;
    }
    if (phaseRef.current === "host" && relayPeersRef.current.length > 0) {
      return true;
    }
    return false;
  };

  const sendLiveText = async (textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!trimmed) return;
    const channels = getOpenP2pChannels();
    const useRelay = hasRelayTargets();

    if (!channels.length && !useRelay) {
      setError("Wait for at least one device to connect before sending.");
      return;
    }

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
        await Promise.all(channels.map((ch) => enqueueChannelSend(ch, raw)));
      }

      if (useRelay) {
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

  const sendLiveBinary = useCallback(
    async (file: File) => {
      const channels =
        phaseRef.current === "host"
          ? Array.from(hostPeersRef.current.values())
              .map((p) => p.channel)
              .filter((c): c is RTCDataChannel => Boolean(c && c.readyState === "open"))
          : transportModeRef.current === "p2p" &&
            guestChannelRef.current?.readyState === "open"
          ? [guestChannelRef.current]
          : [];

      const useRelay =
        (phaseRef.current === "guest" && transportModeRef.current === "relay") ||
        (phaseRef.current === "host" && relayPeersRef.current.length > 0);

      if (!channels.length && !useRelay) {
        setError("Wait for at least one device to connect before sending files.");
        return;
      }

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
          status: "transferring",
        },
        ...prev,
      ]);

      try {
        const startTime = Date.now();

        if (
          channels.length > 0 &&
          useRelay &&
          storage?.fileBackend === "blob" &&
          !(kind === "image" && file.size <= MAX_INLINE_RELAY_IMAGE_BYTES)
        ) {
          void postEncryptedRelay(
            `${transferId}:status`,
            {
              kind: "file-status",
              transferId,
              fileName: file.name,
              mimeType,
              sizeBytes: file.size,
              status: "transferring",
              note: "Uploading for Relay devices...",
            },
            now
          ).catch(() => {});
        }

        // 1. Stream directly via WebRTC DataChannels to any P2P-connected peers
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
          await Promise.all(
            channels.map((ch) => enqueueChannelSend(ch, startRaw))
          );

          let offset = 0;
          while (offset < file.size) {
            const slice = file.slice(offset, offset + LIVE_CHUNK_SIZE);
            const buf = await slice.arrayBuffer();
            const framed = encodeBinaryChunk(transferId, new Uint8Array(buf));
            await Promise.all(
              channels.map((ch) => enqueueChannelSend(ch, framed))
            );
            offset += buf.byteLength;
            const pct = Math.min(99, Math.round((offset / Math.max(1, file.size)) * 100));
            const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
            const mbps = Number((offset / (1024 * 1024) / elapsedSec).toFixed(2));
            setFeed((prev) =>
              prev.map((item) =>
                item.id === transferId
                  ? { ...item, receivedBytes: offset, progress: pct, speedMbps: mbps }
                  : item
              )
            );
          }

          const endRaw = JSON.stringify({
            type: "file-end",
            transferId,
          } satisfies LiveWireMessage);
          await Promise.all(
            channels.map((ch) => enqueueChannelSend(ch, endRaw))
          );
        }

        // 2. Deliver to any NAT-relayed peers via E2EE small image or Vercel Blob link
        if (useRelay) {
          if (kind === "image" && file.size <= MAX_INLINE_RELAY_IMAGE_BYTES) {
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
          } else if (storage?.fileBackend === "blob") {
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
                mimeType,
                sizeBytes: file.size,
              },
              now
            );
          } else {
            throw new Error(
              "Direct P2P is unavailable for large files on this NAT network unless Vercel Blob is enabled. Try the Send tab."
            );
          }
        }

        const totalSec = Math.max(0.05, (Date.now() - startTime) / 1000);
        const finalMbps = Number((file.size / (1024 * 1024) / totalSec).toFixed(2));

        setFeed((prev) =>
          prev.map((item) =>
            item.id === transferId
              ? {
                  ...item,
                  receivedBytes: file.size,
                  progress: 100,
                  speedMbps: finalMbps,
                  status: "complete",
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
    [enqueueChannelSend, postEncryptedRelay, storage?.fileBackend, uploadRelayBlobFile]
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

  const disconnectHostPeer = (peerId: string) => {
    const rec = hostPeersRef.current.get(peerId);
    if (!rec) return;
    try {
      rec.channel?.close();
    } catch {}
    try {
      rec.pc.close();
    } catch {}
    hostPeersRef.current.delete(peerId);
    syncHostPeerList();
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
                Direct WebRTC P2P encrypted transfer — with automatic E2EE relay fallback if a friend&apos;s network blocks P2P.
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

  const openCount = peers.filter((p) => p.state === "connected").length;
  const usingRelay =
    (phase === "guest" && transportMode === "relay") ||
    peers.some((p) => p.transport === "relay");

  return (
    <div className="space-y-4">
      {/* Room Status & Pairing Bar */}
      <div className="rounded-xl border border-border bg-surface-elevated p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-success-soft px-2.5 py-1 text-xs font-medium text-success">
                <span className="h-2 w-2 rounded-full bg-success" />
                <span>
                  {openCount > 0
                    ? usingRelay
                      ? `Connected (${openCount + 1} devices · E2EE Relay)`
                      : `P2P Connected (${openCount + 1} devices)`
                    : phase === "host"
                    ? "Waiting for devices"
                    : "Connected"}
                </span>
              </span>
              <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2.5 py-1 text-xs font-medium text-ink-muted">
                <ShieldCheck className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                <span>
                  {usingRelay ? "AES-256-GCM Relay (NAT)" : "DTLS P2P · Zero Storage"}
                </span>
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
                <span>{peer.deviceName}</span>
                {peer.transport === "relay" && (
                  <span className="text-[10px] text-ink-subtle">(Relay)</span>
                )}
                {phase === "host" && peer.transport !== "relay" && (
                  <button
                    type="button"
                    onClick={() => disconnectHostPeer(peer.peerId)}
                    aria-label={`Disconnect ${peer.deviceName}`}
                    className="ml-0.5 text-ink-subtle hover:text-danger cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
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
            disabled={!composerText.trim() || openCount === 0}
            onClick={() => void sendLiveText(composerText)}
            className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
          >
            <Send className="h-4 w-4" aria-hidden="true" />
            <span>Send Text</span>
          </button>

          <button
            type="button"
            disabled={openCount === 0}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface-elevated px-3.5 py-2 text-sm font-medium text-ink transition-colors hover:bg-surface-muted disabled:opacity-50 cursor-pointer"
          >
            <FileUp className="h-4 w-4 text-ink-muted" aria-hidden="true" />
            <span>Send File / Image</span>
          </button>

          {supportsClipboardRead && (
            <button
              type="button"
              disabled={openCount === 0}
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
            {openCount === 0
              ? "Scan the QR code or enter the 6-digit code on another device to connect."
              : "Connected! Anything you send here streams straight to the other devices."}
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
                    <div className="flex items-center justify-between gap-2 text-xs text-ink-muted tabular-nums">
                      <span className="truncate">
                        {item.fileName} · {formatBytes(item.sizeBytes || 0)}
                        {item.speedMbps ? ` · ${item.speedMbps} MB/s` : ""}
                      </span>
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
                            {item.note ? ` · ${item.note}` : ""}
                          </p>
                        </div>
                      </div>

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
