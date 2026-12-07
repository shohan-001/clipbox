"use client";

/* eslint-disable @next/next/no-img-element */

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
import {
  createClientId,
  decodeBinaryChunk,
  detectDeviceName,
  encodeBinaryChunk,
  gatherIceSdp,
  LIVE_CHUNK_SIZE,
  RTC_ICE_SERVERS,
  sendChannelWithBackpressure,
  type ConnectedPeer,
  type LiveFeedItem,
  type LiveWireMessage,
} from "@/lib/webrtc";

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

interface LivePanelProps {
  initialRoomCode?: string;
  autoJoin?: boolean;
  onFallbackToSend?: () => void;
}

export function LivePanel({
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
  const hostPeersRef = useRef<Map<string, HostPeerRecord>>(new Map());
  const guestPcRef = useRef<RTCPeerConnection | null>(null);
  const guestChannelRef = useRef<RTCDataChannel | null>(null);
  const incomingRef = useRef<Map<string, IncomingTransfer>>(new Map());
  const objectUrlsRef = useRef<string[]>([]);
  const pollTimerRef = useRef<number | null>(null);
  const guestPollStopRef = useRef<boolean>(false);
  const didAutoJoinRef = useRef<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const phaseRef = useRef(phase);
  const deviceNameRef = useRef(deviceName);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    deviceNameRef.current = deviceName;
  }, [deviceName]);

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

    try {
      guestChannelRef.current?.close();
    } catch {}
    guestChannelRef.current = null;
    try {
      guestPcRef.current?.close();
    } catch {}
    guestPcRef.current = null;

    incomingRef.current.clear();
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
    const wirePeers: Array<{ peerId: string; deviceName: string }> = [
      { peerId: selfIdRef.current, deviceName: `${deviceNameRef.current} (Host)` },
    ];

    for (const rec of hostPeersRef.current.values()) {
      const open = rec.channel?.readyState === "open";
      const state = open ? "connected" : rec.pc.connectionState || "connecting";
      if (open || state === "connecting" || state === "new") {
        list.push({ peerId: rec.peerId, deviceName: rec.deviceName, state });
      }
      if (open) {
        wirePeers.push({ peerId: rec.peerId, deviceName: rec.deviceName });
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

  const broadcastFromHost = useCallback(
    async (data: string | ArrayBuffer, excludePeerId?: string) => {
      const targets = Array.from(hostPeersRef.current.values()).filter(
        (p) => p.peerId !== excludePeerId && p.channel?.readyState === "open"
      );
      await Promise.all(
        targets.map((target) =>
          sendChannelWithBackpressure(target.channel!, data).catch(() => {})
        )
      );
    },
    []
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
          }
          return;
        }

        if (msg.type === "file-end") {
          const transfer = incomingRef.current.get(msg.transferId);
          if (transfer) {
            incomingRef.current.delete(msg.transferId);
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
            Math.round((transfer.receivedBytes / Math.max(1, transfer.meta.sizeBytes)) * 100)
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
    [broadcastFromHost, syncHostPeerList]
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

      const pc = new RTCPeerConnection({ iceServers: RTC_ICE_SERVERS });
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
      const gatheredSdp = await gatherIceSdp(pc);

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
      hostTokenRef.current = token;
      phaseRef.current = "host";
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

      pollTimerRef.current = window.setInterval(async () => {
        if (phaseRef.current !== "host") return;
        try {
          const pollRes = await fetch(
            `/api/live/${room}?role=host&token=${encodeURIComponent(token)}`,
            { cache: "no-store" }
          );
          if (!pollRes.ok) return;
          const pollData = (await pollRes.json()) as {
            locked: boolean;
            offers: Array<{ peerId: string; deviceName: string; sdp: string }>;
          };
          for (const offer of pollData.offers) {
            await acceptOfferAsHost(room, token, offer);
          }
        } catch {}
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
      setRoomLocked(nextLocked);
      if (nextLocked && pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      } else if (!nextLocked && pollTimerRef.current === null) {
        const room = roomCode;
        const token = hostTokenRef.current;
        pollTimerRef.current = window.setInterval(async () => {
          if (phaseRef.current !== "host") return;
          try {
            const pollRes = await fetch(
              `/api/live/${room}?role=host&token=${encodeURIComponent(token)}`,
              { cache: "no-store" }
            );
            if (!pollRes.ok) return;
            const pollData = (await pollRes.json()) as {
              offers: Array<{ peerId: string; deviceName: string; sdp: string }>;
            };
            for (const offer of pollData.offers) {
              await acceptOfferAsHost(room, token, offer);
            }
          } catch {}
        }, 2200);
      }
    } catch {}
  };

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
      setPhase("joining");
      setRoomCode(cleaned);
      setFeed([]);
      guestPollStopRef.current = false;

      try {
        const peerId = selfIdRef.current;
        const pc = new RTCPeerConnection({ iceServers: RTC_ICE_SERVERS });
        guestPcRef.current = pc;

        const channel = pc.createDataChannel("clipbox", { ordered: true });
        channel.binaryType = "arraybuffer";
        guestChannelRef.current = channel;

        channel.onopen = () => {
          guestPollStopRef.current = true;
          phaseRef.current = "guest";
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
          if (phaseRef.current === "guest") {
            setError("Host closed the live room or connection dropped.");
            setPeers([]);
          }
        };

        channel.onmessage = (event) => {
          handleIncomingWireData(event.data as string | ArrayBuffer);
        };

        pc.onconnectionstatechange = () => {
          if (pc.connectionState === "failed") {
            guestPollStopRef.current = true;
            setError(
              "Direct P2P connection blocked by strict NAT/firewall. Try the Send tab instead."
            );
            if (phaseRef.current === "joining") {
              setPhase("idle");
            }
          }
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const gatheredSdp = await gatherIceSdp(pc);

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

        // Poll for host SDP answer until received or timeout
        let answered = false;
        for (let attempt = 0; attempt < 25; attempt++) {
          if (guestPollStopRef.current) break;
          await new Promise((r) => window.setTimeout(r, 1500));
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
            setPeers([
              {
                peerId: "host",
                deviceName: `${ansData.answer.hostName} (Host)`,
                state: "connecting",
              },
            ]);
            break;
          }
        }

        if (!answered && !guestPollStopRef.current) {
          throw new Error(
            "Timed out waiting for host response. Check if the room is still open."
          );
        }

        // Guard against ICE stall after answer arrives
        window.setTimeout(() => {
          if (
            phaseRef.current === "joining" &&
            guestChannelRef.current?.readyState !== "open"
          ) {
            cleanupAllConnections();
            setPhase("idle");
            setError(
              "Direct P2P connection could not establish on this network (strict NAT/firewall). Use the Send tab instead."
            );
          }
        }, 12_000);
      } catch (err) {
        cleanupAllConnections();
        setPhase("idle");
        setError(err instanceof Error ? err.message : "Failed to join live room.");
      }
    },
    [cleanupAllConnections, handleIncomingWireData]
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

  const getOpenChannels = (): RTCDataChannel[] => {
    if (phaseRef.current === "host") {
      return Array.from(hostPeersRef.current.values())
        .map((p) => p.channel)
        .filter((c): c is RTCDataChannel => Boolean(c && c.readyState === "open"));
    }
    if (
      phaseRef.current === "guest" &&
      guestChannelRef.current?.readyState === "open"
    ) {
      return [guestChannelRef.current];
    }
    return [];
  };

  const sendLiveText = async (textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!trimmed) return;
    const channels = getOpenChannels();
    if (!channels.length) {
      setError("Wait for at least one device to connect before sending.");
      return;
    }

    setError(null);
    const id = createClientId();
    const now = Date.now();
    const wireMsg: LiveWireMessage = {
      type: "text",
      id,
      senderId: selfIdRef.current,
      senderName: deviceName,
      text: trimmed,
      timestamp: now,
    };

    const raw = JSON.stringify(wireMsg);
    await Promise.all(
      channels.map((ch) => sendChannelWithBackpressure(ch, raw))
    );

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
  };

  const sendLiveBinary = useCallback(
    async (file: File) => {
      const channels =
        phaseRef.current === "host"
          ? Array.from(hostPeersRef.current.values())
              .map((p) => p.channel)
              .filter((c): c is RTCDataChannel => Boolean(c && c.readyState === "open"))
          : guestChannelRef.current?.readyState === "open"
          ? [guestChannelRef.current]
          : [];

      if (!channels.length) {
        setError("Wait for at least one device to connect before sending files.");
        return;
      }

      setError(null);
      const transferId = createClientId();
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
        const startMsg: LiveWireMessage = {
          type: "file-start",
          transferId,
          senderId: selfIdRef.current,
          senderName: deviceNameRef.current,
          kind,
          fileName: file.name,
          mimeType,
          sizeBytes: file.size,
          timestamp: now,
        };
        const startRaw = JSON.stringify(startMsg);
        await Promise.all(
          channels.map((ch) => sendChannelWithBackpressure(ch, startRaw))
        );

        let offset = 0;
        const startTime = Date.now();
        while (offset < file.size) {
          const slice = file.slice(offset, offset + LIVE_CHUNK_SIZE);
          const buf = await slice.arrayBuffer();
          const framed = encodeBinaryChunk(transferId, new Uint8Array(buf));
          await Promise.all(
            channels.map((ch) => sendChannelWithBackpressure(ch, framed))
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
          channels.map((ch) => sendChannelWithBackpressure(ch, endRaw))
        );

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
        setError(err instanceof Error ? err.message : "File stream failed.");
      }
    },
    []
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
    if (!item.objectUrl) return;
    const anchor = document.createElement("a");
    anchor.href = item.objectUrl;
    anchor.download = item.fileName || "clipboard-file";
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
                Direct WebRTC encrypted transfer — streams between open devices using zero Redis or Blob storage.
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent-hover">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>DTLS E2E</span>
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
                    <span>Connecting to {roomCode}...</span>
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
                    ? `P2P Connected (${openCount + 1} devices)`
                    : phase === "host"
                    ? "Waiting for devices"
                    : "Connected"}
                </span>
              </span>
              <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2.5 py-1 text-xs font-medium text-ink-muted">
                <ShieldCheck className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                <span>Encrypted · Zero Storage</span>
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
                {phase === "host" && (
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
          placeholder="Type or paste text (Enter to send), or Ctrl+V an image to stream P2P..."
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
              : "Connected! Anything you send here streams directly between your devices."}
          </div>
        ) : (
          feed.map((item) => (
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
                  {item.objectUrl && item.status === "complete" && (
                    <div className="overflow-hidden rounded-lg border border-border bg-surface">
                      <img
                        src={item.objectUrl}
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
                    {item.objectUrl && item.status === "complete" && (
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
                          {formatBytes(item.receivedBytes ?? 0)} /{" "}
                          {formatBytes(item.sizeBytes || 0)}
                          {item.speedMbps ? ` · ${item.speedMbps} MB/s` : ""}
                        </p>
                      </div>
                    </div>

                    {item.objectUrl && item.status === "complete" && (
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
          ))
        )}
      </div>
    </div>
  );
}
