"use client";

/* eslint-disable @next/next/no-img-element */

import { uploadPresigned as uploadToVercelBlob } from "@vercel/blob/client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Check,
  ClipboardPaste,
  Copy,
  FileUp,
  Flame,
  Image as ImageIcon,
  Link2,
  Loader2,
  RotateCcw,
  Send,
  Type,
  X,
} from "lucide-react";
import {
  computeBytesSha256Hex,
  computeSha256Hex,
  getSyncedNow,
  solvePow,
  syncServerClock,
} from "@/lib/anti-abuse";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import { createBlobUploadPath, inferMimeType } from "@/lib/mime";
import type { ClipKind, CreateClipResponse, StorageStatus } from "@/lib/types";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRemaining(seconds: number): string {
  if (seconds <= 0) return "Expired";
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

interface SendPanelProps {
  storage?: StorageStatus | null;
  onSuccessCode?: (code: string) => void;
}

function uploadWithProgress(
  uploadUrl: string,
  file: File,
  contentType: string,
  onProgress: (percent: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        resolve();
      } else {
        reject(new Error(`Direct upload failed with status ${xhr.status}. Check R2 CORS settings.`));
      }
    };
    xhr.onerror = () => {
      reject(new Error("Direct upload to R2 failed. Check R2 CORS settings."));
    };
    xhr.send(file);
  });
}

export function SendPanel({ storage, onSuccessCode }: SendPanelProps) {
  const [mode, setMode] = useState<ClipKind>("text");
  const [text, setText] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [ttlSeconds, setTtlSeconds] = useState<number>(CLIPBOARD_CONFIG.defaultTtlSeconds);
  const [burnAfterRead, setBurnAfterRead] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadLabel, setUploadLabel] = useState("Uploading...");
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreateClipResponse | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const maxImageBytes = storage?.maxImageBytes ?? CLIPBOARD_CONFIG.limits.maxImageBytes;
  const maxFileBytes = storage?.maxFileBytes ?? CLIPBOARD_CONFIG.limits.maxFileBytes;

  const fileInputRef = useRef<HTMLInputElement>(null);

  const supportsClipboardRead = useSyncExternalStore(
    () => () => {},
    () => Boolean(navigator.clipboard && typeof navigator.clipboard.read === "function"),
    () => false
  );

  const imagePreviewUrl = useMemo(() => {
    if (!selectedFile || mode !== "image") return null;
    return URL.createObjectURL(selectedFile);
  }, [selectedFile, mode]);

  useEffect(() => {
    if (!imagePreviewUrl) return;
    return () => URL.revokeObjectURL(imagePreviewUrl);
  }, [imagePreviewUrl]);

  useEffect(() => {
    if (!created) return;
    const update = () => {
      const rem = Math.max(
        0,
        Math.ceil((created.expiresAt - getSyncedNow()) / 1000)
      );
      setRemainingSeconds(rem);
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [created]);

  const attachBinaryFile = useCallback(
    (file: File, targetMode: "image" | "file") => {
      setError(null);
      if (
        targetMode === "image" &&
        !inferMimeType(file.name, file.type).startsWith("image/")
      ) {
        setError("Please select an image file (PNG, JPG, WebP, or GIF).");
        return;
      }
      const limit = targetMode === "image" ? maxImageBytes : maxFileBytes;
      if (file.size > limit) {
        setError(`File exceeds the ${formatBytes(limit)} limit.`);
        return;
      }
      setMode(targetMode);
      setSelectedFile(file);
    },
    [maxFileBytes, maxImageBytes]
  );

  // Support Ctrl+V image paste when in image mode (or globally when no text is focused)
  useEffect(() => {
    const handlePaste = (event: ClipboardEvent) => {
      if (created) return;
      const items = event.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith("image/")) {
          const blob = item.getAsFile();
          if (blob) {
            event.preventDefault();
            attachBinaryFile(blob, "image");
            return;
          }
        }
      }
    };
    window.addEventListener("paste", handlePaste);
    return () => window.removeEventListener("paste", handlePaste);
  }, [attachBinaryFile, created]);

  const textByteLength = useMemo(
    () => new TextEncoder().encode(text).byteLength,
    [text]
  );

  const submitText = async (contentToSend: string) => {
    if (!contentToSend.trim()) {
      setError("Please enter or paste some text before sending.");
      return;
    }
    const byteLen = new TextEncoder().encode(contentToSend).byteLength;
    if (byteLen > CLIPBOARD_CONFIG.limits.maxTextBytes) {
      setError(
        `Text is ${formatBytes(byteLen)}, above the ${formatBytes(
          CLIPBOARD_CONFIG.limits.maxTextBytes
        )} limit.`
      );
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const contentHash = CLIPBOARD_CONFIG.antiAbuse.enablePow
        ? await computeSha256Hex(contentToSend)
        : "";
      let data: CreateClipResponse | null = null;

      for (let attempt = 0; attempt < 2; attempt++) {
        const pow = CLIPBOARD_CONFIG.antiAbuse.enablePow
          ? await solvePow(contentHash)
          : undefined;

        const res = await fetch("/api/clips", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind: "text",
            text: contentToSend,
            ttlSeconds,
            burnAfterRead,
            pow,
          }),
        });
        const body = await res.json();
        if (res.ok) {
          data = body as CreateClipResponse;
          break;
        }
        if (res.status === 403 && attempt === 0) {
          await syncServerClock(true);
          continue;
        }
        throw new Error(body.error || "Failed to send text.");
      }

      if (!data) {
        throw new Error("Failed to send text.");
      }
      setCreated(data);
      setText("");
      onSuccessCode?.(data.code);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setSubmitting(false);
    }
  };

  const submitBinary = async (fileToSend: File, kind: "image" | "file") => {
    setSubmitting(true);
    setUploadProgress(null);
    setError(null);
    try {
      const mime = inferMimeType(fileToSend.name, fileToSend.type);

      if (storage?.fileBackend === "r2") {
        setUploadLabel("Uploading directly to R2...");
        setUploadProgress(0);
        const presignPow = CLIPBOARD_CONFIG.antiAbuse.enablePow
          ? await solvePow(
              await computeSha256Hex(
                `${kind}:${fileToSend.name}:${fileToSend.size}:${mime}`
              )
            )
          : undefined;

        const presignRes = await fetch("/api/clips/presign", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind,
            fileName: fileToSend.name,
            mimeType: mime,
            sizeBytes: fileToSend.size,
            pow: presignPow,
          }),
        });
        const presignData = await presignRes.json();
        if (!presignRes.ok) {
          throw new Error(presignData.error || "Failed to initialize R2 upload.");
        }

        await uploadWithProgress(
          presignData.uploadUrl as string,
          fileToSend,
          mime,
          setUploadProgress
        );

        const completePow = CLIPBOARD_CONFIG.antiAbuse.enablePow
          ? await solvePow(
              await computeSha256Hex(`r2:${presignData.r2Key}:${fileToSend.size}`)
            )
          : undefined;

        const completeRes = await fetch("/api/clips", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind: "r2-complete",
            clipKind: kind,
            r2Key: presignData.r2Key,
            fileName: fileToSend.name,
            mimeType: mime,
            sizeBytes: fileToSend.size,
            ttlSeconds,
            burnAfterRead,
            pow: completePow,
          }),
        });
        const data = await completeRes.json();
        if (!completeRes.ok) {
          throw new Error(data.error || "Failed to register uploaded file.");
        }
        setCreated(data as CreateClipResponse);
        setSelectedFile(null);
        onSuccessCode?.(data.code);
        return;
      }

      if (storage?.fileBackend === "blob") {
        setUploadLabel("Uploading directly to Vercel Blob...");
        setUploadProgress(0);
        const blobPow = CLIPBOARD_CONFIG.antiAbuse.enablePow
          ? await solvePow(
              await computeSha256Hex(
                `${kind}:${fileToSend.name}:${fileToSend.size}:${mime}`
              )
            )
          : undefined;

        const blob = await uploadToVercelBlob(
          createBlobUploadPath(fileToSend.name),
          fileToSend,
          {
            access: storage.blobAccess ?? "private",
            handleUploadUrl: "/api/clips/blob",
            contentType: mime,
            multipart: fileToSend.size > CLIPBOARD_CONFIG.blob.multipartThresholdBytes,
            clientPayload: JSON.stringify({
              kind,
              fileName: fileToSend.name,
              mimeType: mime,
              sizeBytes: fileToSend.size,
              pow: blobPow,
            }),
            onUploadProgress: ({ percentage }) => {
              setUploadProgress(Math.min(100, Math.round(percentage)));
            },
          }
        );

        const completePow = CLIPBOARD_CONFIG.antiAbuse.enablePow
          ? await solvePow(
              await computeSha256Hex(`blob:${blob.url}:${fileToSend.size}`)
            )
          : undefined;

        const completeRes = await fetch("/api/clips", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind: "blob-complete",
            clipKind: kind,
            blobUrl: blob.url,
            blobPathname: blob.pathname,
            fileName: fileToSend.name,
            mimeType: mime,
            sizeBytes: fileToSend.size,
            ttlSeconds,
            burnAfterRead,
            pow: completePow,
          }),
        });
        const data = await completeRes.json();
        if (!completeRes.ok) {
          throw new Error(data.error || "Failed to register uploaded file.");
        }
        setCreated(data as CreateClipResponse);
        setSelectedFile(null);
        onSuccessCode?.(data.code);
        return;
      }

      const buffer = new Uint8Array(await fileToSend.arrayBuffer());
      const bytesHash = CLIPBOARD_CONFIG.antiAbuse.enablePow
        ? await computeBytesSha256Hex(buffer)
        : "";
      let data: CreateClipResponse | null = null;

      for (let attempt = 0; attempt < 2; attempt++) {
        const pow = CLIPBOARD_CONFIG.antiAbuse.enablePow
          ? await solvePow(bytesHash)
          : undefined;

        const formData = new FormData();
        formData.append("kind", kind);
        formData.append("ttlSeconds", String(ttlSeconds));
        formData.append("burnAfterRead", String(burnAfterRead));
        if (pow) {
          formData.append("pow", JSON.stringify(pow));
        }
        formData.append("file", fileToSend);

        const res = await fetch("/api/clips", {
          method: "POST",
          body: formData,
        });
        const body = await res.json();
        if (res.ok) {
          data = body as CreateClipResponse;
          break;
        }
        if (res.status === 403 && attempt === 0) {
          await syncServerClock(true);
          continue;
        }
        throw new Error(body.error || "Failed to upload.");
      }

      if (!data) {
        throw new Error("Failed to upload.");
      }
      setCreated(data);
      setSelectedFile(null);
      onSuccessCode?.(data.code);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setSubmitting(false);
      setUploadProgress(null);
    }
  };

  const handleSendClipboard = async () => {
    setError(null);
    try {
      const items = await navigator.clipboard.read();
      if (!items.length) {
        setError("Your clipboard appears to be empty.");
        return;
      }
      const item = items[0];
      const imageType = item.types.find((t) => t.startsWith("image/"));
      if (imageType) {
        const blob = await item.getType(imageType);
        const ext = imageType.split("/")[1] || "png";
        const file = new File([blob], `clipboard-image.${ext}`, { type: imageType });
        attachBinaryFile(file, "image");
        await submitBinary(file, "image");
        return;
      }
      const textType = item.types.find((t) => t.startsWith("text/plain")) || item.types[0];
      if (textType && textType.startsWith("text/")) {
        const blob = await item.getType(textType);
        const clipText = await blob.text();
        setMode("text");
        setText(clipText);
        await submitText(clipText);
        return;
      }
      setError("Clipboard item type is not supported. Try pasting into the editor.");
    } catch (err) {
      setError(
        err instanceof Error
          ? `Could not read clipboard: ${err.message}`
          : "Clipboard permission denied."
      );
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === "text") {
      await submitText(text);
    } else if (selectedFile) {
      await submitBinary(selectedFile, mode);
    } else {
      setError(`Please select ${mode === "image" ? "an image" : "a file"} first.`);
    }
  };

  const handleCopyCode = async () => {
    if (!created) return;
    await navigator.clipboard.writeText(created.code);
    setCopiedCode(true);
    window.setTimeout(() => setCopiedCode(false), 1800);
  };

  const handleCopyLink = async () => {
    if (!created) return;
    const url = `${window.location.origin}/${created.code}`;
    await navigator.clipboard.writeText(url);
    setCopiedLink(true);
    window.setTimeout(() => setCopiedLink(false), 1800);
  };

  const resetForm = () => {
    setCreated(null);
    setError(null);
    setSelectedFile(null);
  };

  if (created) {
    return (
      <div className="rounded-xl border border-border bg-surface-elevated p-6 shadow-sm">
        <div className="flex flex-col items-center text-center">
          <div className="inline-flex items-center gap-1.5 rounded-full bg-success-soft px-3 py-1 text-xs font-medium text-success">
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Ready to retrieve on any device</span>
          </div>

          <p className="mt-4 text-xs font-medium uppercase tracking-wider text-ink-subtle">
            6-Digit Retrieval Code
          </p>
          <div className="mt-1.5 font-mono text-4xl font-bold tracking-[0.22em] text-ink tabular-nums sm:text-5xl">
            {created.code}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-center gap-2 text-xs text-ink-muted tabular-nums">
            <span>Expires in {formatRemaining(remainingSeconds)}</span>
            <span aria-hidden="true">·</span>
            <span>{formatBytes(created.sizeBytes)}</span>
            {created.burnAfterRead && (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1 font-medium text-danger">
                  <Flame className="h-3.5 w-3.5" aria-hidden="true" />
                  Burn after reading
                </span>
              </>
            )}
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={handleCopyCode}
              className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-hover cursor-pointer"
            >
              {copiedCode ? (
                <Check className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Copy className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{copiedCode ? "Code Copied" : "Copy Code"}</span>
            </button>

            <button
              type="button"
              onClick={handleCopyLink}
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface-elevated px-4 py-2.5 text-sm font-medium text-ink transition-colors hover:bg-surface-muted cursor-pointer"
            >
              {copiedLink ? (
                <Check className="h-4 w-4 text-success" aria-hidden="true" />
              ) : (
                <Link2 className="h-4 w-4 text-ink-muted" aria-hidden="true" />
              )}
              <span>{copiedLink ? "Link Copied" : "Copy Direct Link"}</span>
            </button>

            <button
              type="button"
              onClick={resetForm}
              className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2.5 text-sm font-medium text-ink-muted transition-colors hover:bg-surface-muted hover:text-ink cursor-pointer"
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              <span>Send another</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="rounded-xl border border-border bg-surface-elevated p-5 shadow-sm sm:p-6"
    >
      {/* Payload type selector */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="inline-flex rounded-lg border border-border bg-surface p-1"
          role="tablist"
          aria-label="Content type"
        >
          {(
            [
              { id: "text", label: "Text", Icon: Type },
              { id: "image", label: "Image", Icon: ImageIcon },
              { id: "file", label: "File", Icon: FileUp },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = mode === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setMode(id);
                  setError(null);
                  setSelectedFile(null);
                }}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                  active
                    ? "bg-surface-elevated text-ink shadow-xs"
                    : "text-ink-muted hover:text-ink"
                }`}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        {mode === "text" && (
          <span className="font-mono text-xs text-ink-subtle tabular-nums">
            {formatBytes(textByteLength)} / {formatBytes(CLIPBOARD_CONFIG.limits.maxTextBytes)}
          </span>
        )}
      </div>

      {/* Input body */}
      <div className="mt-4">
        {mode === "text" ? (
          <div>
            <label htmlFor="clip-text-input" className="sr-only">
              Clipboard text content
            </label>
            <textarea
              id="clip-text-input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={7}
              spellCheck={false}
              placeholder="Paste or type text, code snippets, or links here..."
              className="w-full resize-y rounded-lg border border-border bg-surface px-3.5 py-3 font-mono text-sm leading-relaxed text-ink placeholder:text-ink-subtle focus:border-accent focus:bg-surface-elevated focus:outline-none"
            />
          </div>
        ) : (
          <div>
            <input
              ref={fileInputRef}
              type="file"
              accept={mode === "image" ? "image/*" : undefined}
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) attachBinaryFile(f, mode);
              }}
            />

            {!selectedFile ? (
              <div
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const f = e.dataTransfer.files?.[0];
                  if (f) attachBinaryFile(f, mode);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                className="flex min-h-44 flex-col items-center justify-center rounded-lg border border-dashed border-border-strong bg-surface px-4 py-8 text-center transition-colors hover:border-accent hover:bg-accent-soft/30 cursor-pointer"
              >
                {mode === "image" ? (
                  <ImageIcon className="h-7 w-7 text-ink-subtle" aria-hidden="true" />
                ) : (
                  <FileUp className="h-7 w-7 text-ink-subtle" aria-hidden="true" />
                )}
                <p className="mt-2.5 text-sm font-medium text-ink">
                  {mode === "image"
                    ? "Click to choose an image, drag & drop, or press Ctrl+V"
                    : "Click to choose a file or drag & drop"}
                </p>
                <p className="mt-1 text-xs text-ink-subtle">
                  Max size: {formatBytes(mode === "image" ? maxImageBytes : maxFileBytes)}
                </p>
              </div>
            ) : (
              <div className="rounded-lg border border-border bg-surface p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-ink">
                      {selectedFile.name}
                    </p>
                    <p className="mt-0.5 text-xs text-ink-muted tabular-nums">
                      {selectedFile.type || "application/octet-stream"} ·{" "}
                      {formatBytes(selectedFile.size)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFile(null);
                      if (fileInputRef.current) fileInputRef.current.value = "";
                    }}
                    aria-label="Remove selected file"
                    className="rounded-md p-1 text-ink-subtle transition-colors hover:bg-surface-muted hover:text-ink cursor-pointer"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>

                {imagePreviewUrl && (
                  <div className="mt-3 overflow-hidden rounded-md border border-border bg-surface-elevated">
                    <img
                      src={imagePreviewUrl}
                      alt="Selected preview"
                      className="max-h-64 w-full object-contain"
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Expiration & Burn-After-Read options */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs font-medium text-ink-muted">Expires:</span>
          {CLIPBOARD_CONFIG.ttlOptions.map((opt) => {
            const selected = ttlSeconds === opt.seconds;
            return (
              <button
                key={opt.seconds}
                type="button"
                onClick={() => setTtlSeconds(opt.seconds)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  selected
                    ? "bg-accent-soft text-accent-hover ring-1 ring-inset ring-accent/30"
                    : "bg-surface text-ink-muted hover:bg-surface-muted hover:text-ink"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <label className="inline-flex items-center gap-2 text-xs font-medium text-ink-muted cursor-pointer select-none">
          <input
            type="checkbox"
            checked={burnAfterRead}
            onChange={(e) => setBurnAfterRead(e.target.checked)}
            className="h-4 w-4 rounded border-border-strong accent-accent cursor-pointer"
          />
          <Flame className="h-3.5 w-3.5 text-ink-subtle" aria-hidden="true" />
          <span>Burn after reading</span>
        </label>
      </div>

      {error && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-danger/25 bg-danger-soft px-3.5 py-2.5 text-xs font-medium text-danger"
        >
          {error}
        </div>
      )}

      {submitting && uploadProgress !== null && (
        <div className="mt-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-ink-muted tabular-nums">
            <span>{uploadLabel}</span>
            <span>{uploadProgress}%</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-surface-muted">
            <div
              className="h-full bg-accent transition-[width] duration-150"
              style={{ width: `${uploadProgress}%` }}
            />
          </div>
        </div>
      )}

      {/* Primary actions */}
      <div className="mt-4 flex flex-wrap items-center gap-2.5">
        <button
          type="submit"
          disabled={submitting}
          className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-60 cursor-pointer sm:flex-none"
        >
          {submitting ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Send className="h-4 w-4" aria-hidden="true" />
          )}
          <span>
            {submitting
              ? "Sending..."
              : mode === "text"
              ? "Send Text"
              : mode === "image"
              ? "Send Image"
              : "Send File"}
          </span>
        </button>

        {supportsClipboardRead && (
          <button
            type="button"
            disabled={submitting}
            onClick={handleSendClipboard}
            className="inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-surface-elevated px-4 py-2.5 text-sm font-medium text-ink transition-colors hover:bg-surface-muted disabled:opacity-60 cursor-pointer"
          >
            <ClipboardPaste className="h-4 w-4 text-ink-muted" aria-hidden="true" />
            <span>Send Clipboard</span>
          </button>
        )}
      </div>
    </form>
  );
}
