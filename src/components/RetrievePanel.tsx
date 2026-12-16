"use client";

/* eslint-disable @next/next/no-img-element */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  FileText,
  Flame,
  Loader2,
  Search,
} from "lucide-react";
import {
  buildVdfSeed,
  computeSlothVdf,
  getSyncedNow,
  syncServerClock,
} from "@/lib/anti-abuse";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import type { RetrieveClipResponse } from "@/lib/types";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function dataUriToBlob(dataUri: string): Blob {
  const [header, b64] = dataUri.split(",");
  const mimeMatch = header.match(/data:([^;]+)/);
  const mime = mimeMatch?.[1] || "application/octet-stream";
  const bin = atob(b64 || "");
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

interface RetrievePanelProps {
  initialCode?: string;
  autoFetch?: boolean;
}

export function RetrievePanel({
  initialCode = "",
  autoFetch = false,
}: RetrievePanelProps) {
  const [code, setCode] = useState(initialCode);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RetrieveClipResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [autoCopied, setAutoCopied] = useState(false);

  const imageRef = useRef<HTMLImageElement>(null);
  const didAutoFetchRef = useRef(false);

  const handleRetrieve = useCallback(
    async (targetCode: string) => {
      const cleaned = targetCode.replace(/\D/g, "").slice(0, 6);
      if (cleaned.length !== 6) {
        setError("Please enter a valid 6-digit code.");
        return;
      }

      setLoading(true);
      setError(null);
      setAutoCopied(false);

      try {
        if (CLIPBOARD_CONFIG.antiAbuse.enableVdf) {
          await syncServerClock();
        }

        let clip: RetrieveClipResponse | null = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          const params = new URLSearchParams();
          if (CLIPBOARD_CONFIG.antiAbuse.enableVdf) {
            const ts = getSyncedNow();
            const seed = buildVdfSeed(cleaned, ts);
            const proof = computeSlothVdf(seed);
            params.set("ts", String(ts));
            params.set("proof", proof.toString());
          }

          const qs = params.toString();
          const res = await fetch(`/api/clips/${cleaned}${qs ? `?${qs}` : ""}`, {
            cache: "no-store",
          });
          const data = await res.json();
          if (res.ok) {
            clip = data as RetrieveClipResponse;
            break;
          }
          if (
            res.status === 403 &&
            attempt === 0 &&
            CLIPBOARD_CONFIG.antiAbuse.enableVdf
          ) {
            await syncServerClock(true);
            continue;
          }
          throw new Error(data.error || "No data found for that code.");
        }

        if (!clip) {
          throw new Error("No data found for that code.");
        }
        setResult(clip);

        // Best-effort clipboard copy on text retrieve (matches online-clipboard.online UX)
        if (clip.kind === "text" && clip.content && navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(clip.content);
            setAutoCopied(true);
          } catch {
            // Browser requires user gesture in some contexts; manual Copy button remains available
          }
        }
      } catch (err) {
        setResult(null);
        setError(err instanceof Error ? err.message : "Unable to retrieve clip.");
      } finally {
        setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    if (autoFetch && /^\d{6}$/.test(initialCode) && !didAutoFetchRef.current) {
      didAutoFetchRef.current = true;
      void handleRetrieve(initialCode);
    }
  }, [autoFetch, handleRetrieve, initialCode]);

  const handleCopyText = async () => {
    if (!result?.content) return;
    await navigator.clipboard.writeText(result.content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleCopyImage = async () => {
    const img = imageRef.current;
    if (!img || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      return;
    }
    try {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      canvas.toBlob(async (blob) => {
        if (!blob) return;
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      }, "image/png");
    } catch {
      setError("Could not copy image directly. Use Download Image instead.");
    }
  };

  const handleDownloadBinary = () => {
    if (!result) return;
    const remoteUrl = result.downloadUrl || result.blobUrl;
    if (remoteUrl) {
      const anchor = document.createElement("a");
      anchor.href = remoteUrl;
      if (result.kind === "image") {
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
      } else {
        anchor.download = result.fileName || "clipboard-file";
      }
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      return;
    }
    if (result.content && result.content.startsWith("data:")) {
      const blob = dataUriToBlob(result.content);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = result.fileName || "clipboard-file";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    }
  };

  const imageSrc = result?.downloadUrl || result?.blobUrl || result?.content || "";

  return (
    <div className="space-y-4">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleRetrieve(code);
        }}
        className="rounded-xl border border-border bg-surface-elevated p-5 shadow-sm sm:p-6"
      >
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor="retrieve-code-input" className="text-sm font-medium text-ink">
            Retrieval code
          </label>
          <span className="text-xs text-ink-subtle">6-digit number</span>
        </div>

        <div className="mt-2.5 flex flex-col gap-2.5 sm:flex-row">
          <input
            id="retrieve-code-input"
            type="text"
            inputMode="numeric"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            placeholder="543210"
            className="flex-1 rounded-lg border border-border bg-surface px-4 py-2.5 text-center font-mono text-2xl font-semibold tracking-[0.28em] text-ink placeholder:text-ink-subtle/60 focus:border-accent focus:bg-surface-elevated focus:outline-none tabular-nums"
          />

          <button
            type="submit"
            disabled={loading}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-accent px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-60 cursor-pointer"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Search className="h-4 w-4" aria-hidden="true" />
            )}
            <span>{loading ? "Retrieving..." : "Retrieve"}</span>
          </button>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-danger/25 bg-danger-soft px-3.5 py-2.5 text-xs font-medium text-danger"
          >
            {error}
          </div>
        )}
      </form>

      {result && (
        <div className="rounded-xl border border-border bg-surface-elevated p-5 shadow-sm sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-ink-muted tabular-nums">
              <span className="font-semibold text-ink">Code {result.code}</span>
              <span aria-hidden="true">·</span>
              <span>{formatBytes(result.sizeBytes)}</span>
              {result.burnAfterRead ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="inline-flex items-center gap-1 font-medium text-danger">
                    <Flame className="h-3.5 w-3.5" aria-hidden="true" />
                    Deleted after read
                  </span>
                </>
              ) : (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Expires in {Math.ceil(result.remainingSeconds / 60)}m</span>
                </>
              )}
            </div>

            {autoCopied && (
              <span className="inline-flex items-center gap-1 text-xs font-medium text-success">
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                Auto-copied
              </span>
            )}
          </div>

          {result.kind === "text" && (
            <div className="mt-4">
              <textarea
                readOnly
                rows={7}
                value={result.content || ""}
                spellCheck={false}
                aria-label="Retrieved text"
                className="w-full resize-y rounded-lg border border-border bg-surface px-3.5 py-3 font-mono text-sm leading-relaxed text-ink focus:outline-none"
              />
              <div className="mt-3 flex justify-end">
                <button
                  type="button"
                  onClick={handleCopyText}
                  className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-hover cursor-pointer"
                >
                  {copied ? (
                    <Check className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Copy className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>{copied ? "Copied" : "Copy Text"}</span>
                </button>
              </div>
            </div>
          )}

          {result.kind === "image" && (
            <div className="mt-4">
              <div className="overflow-hidden rounded-lg border border-border bg-surface">
                <img
                  ref={imageRef}
                  src={imageSrc}
                  alt={result.fileName || "Retrieved clipboard image"}
                  crossOrigin="anonymous"
                  className="max-h-96 w-full object-contain"
                />
              </div>
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  onClick={handleCopyImage}
                  className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface-elevated px-4 py-2 text-sm font-medium text-ink transition-colors hover:bg-surface-muted cursor-pointer"
                >
                  {copied ? (
                    <Check className="h-4 w-4 text-success" aria-hidden="true" />
                  ) : (
                    <Copy className="h-4 w-4 text-ink-muted" aria-hidden="true" />
                  )}
                  <span>{copied ? "Copied PNG" : "Copy Image"}</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadBinary}
                  className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-hover cursor-pointer"
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  <span>Download Image</span>
                </button>
              </div>
            </div>
          )}

          {result.kind === "file" && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border bg-surface p-4">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
                  <FileText className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-ink">
                    {result.fileName || "clipboard-file"}
                  </p>
                  <p className="text-xs text-ink-muted tabular-nums">
                    {result.mimeType} · {formatBytes(result.sizeBytes)}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleDownloadBinary}
                className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-hover cursor-pointer"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
                <span>Download File</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
