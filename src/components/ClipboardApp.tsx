"use client";

import { useEffect, useState } from "react";
import { ArrowDownToLine, ArrowUpFromLine, Radio } from "lucide-react";
import { setServerClockOffset } from "@/lib/anti-abuse";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import type { StorageStatus } from "@/lib/types";
import { BrandHeader } from "./BrandHeader";
import { LivePanel } from "./LivePanel";
import { RetrievePanel } from "./RetrievePanel";
import { SendPanel } from "./SendPanel";

interface ClipboardAppProps {
  initialTab?: "send" | "retrieve" | "live";
  initialCode?: string;
  initialRoomCode?: string;
}

export function ClipboardApp({
  initialTab = "send",
  initialCode = "",
  initialRoomCode = "",
}: ClipboardAppProps) {
  const [tab, setTab] = useState<"send" | "retrieve" | "live">(initialTab);
  const [storage, setStorage] = useState<StorageStatus | null>(null);

  useEffect(() => {
    let active = true;
    const t0 = Date.now();
    fetch("/api/health", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active) return;
        if (typeof data?.serverTime === "number") {
          setServerClockOffset(data.serverTime, Math.round((t0 + Date.now()) / 2));
        }
        if (data?.storage) {
          setStorage(data.storage as StorageStatus);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="flex min-h-screen flex-col">
      <BrandHeader storage={storage} />

      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-8 sm:px-6 sm:py-12">
        <div className="text-center">
          <h1 className="text-2xl font-bold tracking-tight text-ink sm:text-3xl">
            Copy &amp; paste between devices
          </h1>
          <p className="mt-2 text-sm text-ink-muted">
            {CLIPBOARD_CONFIG.tagline}
          </p>
        </div>

        {/* Send / Retrieve / Live P2P mode switcher */}
        <div className="mt-7 flex justify-center">
          <div
            className="inline-grid grid-cols-3 rounded-xl border border-border bg-surface-elevated p-1 shadow-xs"
            role="tablist"
            aria-label="Clipboard mode"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "send"}
              onClick={() => setTab("send")}
              className={`inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors cursor-pointer sm:px-5 ${
                tab === "send"
                  ? "bg-accent text-white shadow-xs"
                  : "text-ink-muted hover:text-ink"
              }`}
            >
              <ArrowUpFromLine className="h-4 w-4" aria-hidden="true" />
              <span>Send</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "retrieve"}
              onClick={() => setTab("retrieve")}
              className={`inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors cursor-pointer sm:px-5 ${
                tab === "retrieve"
                  ? "bg-accent text-white shadow-xs"
                  : "text-ink-muted hover:text-ink"
              }`}
            >
              <ArrowDownToLine className="h-4 w-4" aria-hidden="true" />
              <span>Retrieve</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "live"}
              onClick={() => setTab("live")}
              className={`inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors cursor-pointer sm:px-5 ${
                tab === "live"
                  ? "bg-accent text-white shadow-xs"
                  : "text-ink-muted hover:text-ink"
              }`}
            >
              <Radio className="h-4 w-4" aria-hidden="true" />
              <span>Live P2P</span>
            </button>
          </div>
        </div>

        <div className="mt-6">
          {tab === "send" && <SendPanel storage={storage} />}
          {tab === "retrieve" && (
            <RetrievePanel
              initialCode={initialCode}
              autoFetch={Boolean(initialCode)}
            />
          )}
          {tab === "live" && (
            <LivePanel
              storage={storage}
              initialRoomCode={initialRoomCode}
              autoJoin={Boolean(initialRoomCode)}
              onFallbackToSend={() => setTab("send")}
            />
          )}
        </div>
      </main>

      <footer className="border-t border-border bg-surface-elevated py-4 text-center text-xs text-ink-subtle">
        <div className="mx-auto max-w-3xl px-4">
          <span>
            {CLIPBOARD_CONFIG.appName} · Temporary 6-digit clipboard · Live WebRTC P2P
          </span>
        </div>
      </footer>
    </div>
  );
}
