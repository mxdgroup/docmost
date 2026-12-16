import api from "@/lib/api-client";

export type ViewerKind =
  | "html"
  | "web_bundle"
  | "markdown"
  | "text"
  | "csv"
  | "tsv"
  | "json"
  | "pdf"
  | "image"
  | "audio"
  | "video"
  | "download_only";

export interface ViewerMetadata {
  attachmentId: string;
  pageId: string;
  fileName: string;
  fileSize: number;
  fileExt: string;
  mimeType: string;
  revisionId: string;
  revisionNumber: number;
  sha256: string;
  viewerKind: ViewerKind;
  viewerEnabled: boolean;
  pilotAllowed: boolean;
  canPreviewPassive: boolean;
  canOpenActive: boolean;
  canPreviewNative: boolean;
  canDownload: boolean;
  canReplace: boolean;
  validationError: string | null;
  manifestSummary: {
    entry: string;
    fileCount: number;
    totalUnpackedBytes: number;
  } | null;
  downloadUrl: string;
}

export interface PassivePreviewData {
  attachmentId: string;
  revisionId: string;
  revisionNumber: number;
  fileName: string;
  fileSize: number;
  viewerKind: "markdown" | "text" | "csv" | "tsv" | "json";
  truncated: boolean;
  maxPreviewBytes: number;
  textContent?: string;
  json?: {
    valid: boolean;
    formatted: string | null;
    parseError: string | null;
  };
  table?: {
    delimiter: "," | "\t";
    headers: string[];
    rows: string[][];
    totalRows: number;
    totalColumns: number;
    truncatedRows: boolean;
    truncatedColumns: boolean;
    parseError: string | null;
    formulaCellCount: number;
  };
}

export interface ViewerLaunchGrant {
  launchUrl: string;
  launchTicket: string;
  slotOrigin: string;
  attachmentId: string;
  revisionId: string;
  revisionNumber: number;
  expiresAt: string;
  mode: "embedded" | "standalone";
}

export function inferViewerKindFromName(fileName?: string, mime?: string): ViewerKind {
  const lower = (fileName || "").toLowerCase();
  const ext = lower.includes(".") ? "." + lower.split(".").pop() : "";

  if (ext === ".html" || ext === ".htm") return "html";
  if (lower.endsWith(".webbundle.zip") || lower.endsWith(".bundle.zip")) {
    return "web_bundle";
  }
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (ext === ".txt" || ext === ".log") return "text";
  if (ext === ".csv") return "csv";
  if (ext === ".tsv") return "tsv";
  if (ext === ".json") return "json";
  if (ext === ".pdf" || mime === "application/pdf") return "pdf";
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) return "image";
  if ([".mp3", ".wav", ".ogg", ".m4a"].includes(ext)) return "audio";
  if ([".mp4", ".mov", ".webm"].includes(ext)) return "video";
  return "download_only";
}

export function getViewerKindLabel(kind: ViewerKind): string {
  switch (kind) {
    case "html":
      return "Interactive HTML";
    case "web_bundle":
      return "Web bundle";
    case "markdown":
      return "Markdown";
    case "text":
      return "Plain text";
    case "csv":
      return "CSV";
    case "tsv":
      return "TSV";
    case "json":
      return "JSON";
    case "pdf":
      return "PDF";
    case "image":
      return "Image";
    case "audio":
      return "Audio";
    case "video":
      return "Video";
    default:
      return "Download only";
  }
}

const METADATA_CACHE_TTL_MS = 30_000;
const metadataCache = new Map<
  string,
  { data: ViewerMetadata; expiresAt: number }
>();
const metadataInFlight = new Map<string, Promise<ViewerMetadata>>();
const preconnectedOrigins = new Set<string>();

export function ensureViewerOriginPreconnect(origin?: string): void {
  if (!origin || typeof document === "undefined") return;
  const trimmed = origin.trim();
  if (!trimmed || preconnectedOrigins.has(trimmed)) return;
  try {
    const parsed = new URL(trimmed);
    const key = parsed.origin;
    if (preconnectedOrigins.has(key)) return;
    preconnectedOrigins.add(key);
    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = key;
    document.head.appendChild(link);
  } catch {
    // Ignore malformed origin strings
  }
}

export function invalidateFileViewerMetadataCache(attachmentId?: string): void {
  if (!attachmentId) {
    metadataCache.clear();
    metadataInFlight.clear();
    return;
  }
  const prefix = `${attachmentId}:`;
  for (const key of metadataCache.keys()) {
    if (key === attachmentId || key.startsWith(prefix)) {
      metadataCache.delete(key);
    }
  }
  for (const key of metadataInFlight.keys()) {
    if (key === attachmentId || key.startsWith(prefix)) {
      metadataInFlight.delete(key);
    }
  }
}

export async function getFileViewerMetadata(
  attachmentId: string,
  cacheVariant = "",
): Promise<ViewerMetadata> {
  const key = cacheVariant ? `${attachmentId}:${cacheVariant}` : attachmentId;
  const cached = metadataCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const pending = metadataInFlight.get(key);
  if (pending) return pending;

  const request = api
    .post<ViewerMetadata>("/mxd/file-viewer/metadata", {
      attachmentId,
    })
    .then((res) => {
      metadataCache.set(key, {
        data: res.data,
        expiresAt: Date.now() + METADATA_CACHE_TTL_MS,
      });
      return res.data;
    })
    .finally(() => {
      metadataInFlight.delete(key);
    });

  metadataInFlight.set(key, request);
  return request;
}

export async function getFilePassivePreview(
  attachmentId: string,
): Promise<PassivePreviewData> {
  const res = await api.post<PassivePreviewData>("/mxd/file-viewer/preview", {
    attachmentId,
  });
  return res.data;
}

export async function launchActiveFileViewer(
  attachmentId: string,
  mode: "embedded" | "standalone",
): Promise<ViewerLaunchGrant> {
  const res = await api.post<ViewerLaunchGrant>("/mxd/file-viewer/launch", {
    attachmentId,
    mode,
  });
  return res.data;
}

export async function replaceFileAttachment(
  file: File,
  pageId: string,
  attachmentId: string,
): Promise<ViewerMetadata> {
  const formData = new FormData();
  formData.append("pageId", pageId);
  formData.append("attachmentId", attachmentId);
  formData.append("file", file);

  const res = await api.post<ViewerMetadata>(
    "/mxd/file-viewer/replace",
    formData,
    {
      headers: {
        "Content-Type": "multipart/form-data",
      },
    },
  );
  invalidateFileViewerMetadataCache(attachmentId);
  return res.data;
}

export async function revokeFileViewerGrants(
  attachmentId: string,
): Promise<void> {
  await api.post("/mxd/file-viewer/revoke", { attachmentId });
}

/**
 * Submit a one-time launch ticket to the isolated renderer via a transient
 * POST form so the ticket never appears in URLs, history, referrers or logs.
 */
export function submitLaunchTicketPost(
  grant: ViewerLaunchGrant,
  targetName: string,
): void {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = grant.launchUrl;
  form.target = targetName;
  form.style.display = "none";

  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "ticket";
  input.value = grant.launchTicket;
  form.appendChild(input);

  document.body.appendChild(form);
  try {
    form.submit();
  } finally {
    // Defer removal by one macrotask so WebKit/Firefox finish dispatching the POST
    window.setTimeout(() => form.remove(), 0);
  }
}
