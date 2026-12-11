const EXT_MIME_MAP: Record<string, string> = {
  // Archives & packages
  rar: "application/vnd.rar",
  zip: "application/zip",
  "7z": "application/x-7z-compressed",
  tar: "application/x-tar",
  gz: "application/gzip",
  tgz: "application/gzip",
  apk: "application/vnd.android.package-archive",
  // Documents & text
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  md: "text/markdown",
  xml: "application/xml",
  // Images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  // Video & Audio
  mp4: "video/mp4",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
};

export function inferMimeType(fileName: string, providedMime?: string): string {
  const cleaned = providedMime?.trim();
  if (cleaned && cleaned !== "application/octet-stream") {
    return cleaned;
  }
  const baseName = fileName.split(/[/\\]/).pop() || "";
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < baseName.length - 1) {
    const ext = baseName.slice(dotIdx + 1).toLowerCase();
    if (EXT_MIME_MAP[ext]) {
      return EXT_MIME_MAP[ext];
    }
  }
  return "application/octet-stream";
}

export function createBlobUploadPath(fileName: string): string {
  const safeName =
    (fileName.split(/[/\\]/).pop() || "file")
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .slice(0, 120) || "file";

  const uploadId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  return `clips/u/${uploadId}/${safeName}`;
}
