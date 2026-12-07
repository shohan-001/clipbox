"use client";

import Link from "next/link";
import { ClipboardCopy, Database } from "lucide-react";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import type { StorageStatus } from "@/lib/types";

interface BrandHeaderProps {
  storage?: StorageStatus | null;
}

export function BrandHeader({ storage }: BrandHeaderProps) {
  return (
    <header className="sticky top-0 z-20 border-b border-border bg-surface-elevated/90 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-3xl items-center justify-between px-4 sm:px-6">
        <Link
          href="/"
          className="inline-flex items-center gap-2.5 text-sm font-semibold tracking-tight text-ink transition-colors hover:text-accent"
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-white shadow-xs">
            <ClipboardCopy className="h-4 w-4" aria-hidden="true" />
          </span>
          <span className="text-base">{CLIPBOARD_CONFIG.appName}</span>
        </Link>

        <div className="flex items-center gap-3 text-xs text-ink-muted">
          {storage && (
            <span
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 font-medium text-ink-muted"
              title={
                storage.driver === "upstash-redis"
                  ? "Backed by Upstash Redis"
                  : "Using local in-memory dev store"
              }
            >
              <Database className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span>
                {storage.driver === "upstash-redis" ? "Upstash Redis" : "Local Memory"}
                {storage.fileBackend === "r2"
                  ? " + R2"
                  : storage.fileBackend === "blob"
                  ? " + Blob"
                  : ""}
              </span>
            </span>
          )}
        </div>
      </div>
    </header>
  );
}
