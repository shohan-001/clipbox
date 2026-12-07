"use client";

import { useEffect, useState } from "react";
import { ArrowDownToLine, ArrowUpFromLine } from "lucide-react";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import type { StorageStatus } from "@/lib/types";
import { BrandHeader } from "./BrandHeader";
import { RetrievePanel } from "./RetrievePanel";
import { SendPanel } from "./SendPanel";

interface ClipboardAppProps {
  initialTab?: "send" | "retrieve";
  initialCode?: string;
}

export function ClipboardApp({
  initialTab = "send",
  initialCode = "",
}: ClipboardAppProps) {
  const [tab, setTab] = useState<"send" | "retrieve">(initialTab);
  const [storage, setStorage] = useState<StorageStatus | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/health", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data?.storage) {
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

        {/* Send / Retrieve mode switcher */}
        <div className="mt-7 flex justify-center">
          <div
            className="inline-grid grid-cols-2 rounded-xl border border-border bg-surface-elevated p-1 shadow-xs"
            role="tablist"
            aria-label="Clipboard mode"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "send"}
              onClick={() => setTab("send")}
              className={`inline-flex items-center justify-center gap-2 rounded-lg px-6 py-2 text-sm font-medium transition-colors cursor-pointer ${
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
              className={`inline-flex items-center justify-center gap-2 rounded-lg px-6 py-2 text-sm font-medium transition-colors cursor-pointer ${
                tab === "retrieve"
                  ? "bg-accent text-white shadow-xs"
                  : "text-ink-muted hover:text-ink"
              }`}
            >
              <ArrowDownToLine className="h-4 w-4" aria-hidden="true" />
              <span>Retrieve</span>
            </button>
          </div>
        </div>

        <div className="mt-6">
          {tab === "send" ? (
            <SendPanel storage={storage} />
          ) : (
            <RetrievePanel
              initialCode={initialCode}
              autoFetch={Boolean(initialCode)}
            />
          )}
        </div>
      </main>

      <footer className="border-t border-border bg-surface-elevated py-4 text-center text-xs text-ink-subtle">
        <div className="mx-auto max-w-3xl px-4">
          <span>
            {CLIPBOARD_CONFIG.appName} · Temporary 6-digit clipboard · Self-hosted on Vercel
          </span>
        </div>
      </footer>
    </div>
  );
}
