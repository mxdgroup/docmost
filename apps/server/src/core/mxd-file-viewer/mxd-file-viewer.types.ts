export type ViewerKind =
  | 'html'
  | 'web_bundle'
  | 'markdown'
  | 'text'
  | 'csv'
  | 'tsv'
  | 'json'
  | 'pdf'
  | 'image'
  | 'audio'
  | 'video'
  | 'download_only';

export type ViewerLaunchMode = 'embedded' | 'standalone';

export interface WebBundleFileEntry {
  path: string;
  zipEntryName: string;
  size: number;
  compressedSize: number;
  mimeType: string;
}

export interface WebBundleManifestSummary {
  entry: string;
  rootPrefix: string;
  fileCount: number;
  totalUnpackedBytes: number;
  explicitSource: 'manifest' | 'filename';
  files: WebBundleFileEntry[];
}

export interface ClassificationResult {
  viewerKind: ViewerKind;
  manifest: WebBundleManifestSummary | null;
  validationError: string | null;
}

export interface AttachmentRevisionRecord {
  id: string;
  attachmentId: string;
  workspaceId: string;
  revisionNumber: number;
  filePath: string;
  fileName: string;
  fileSize: number;
  fileExt: string;
  mimeType: string;
  sha256: string;
  viewerKind: ViewerKind;
  manifestJson: WebBundleManifestSummary | null;
  validationError: string | null;
  creatorId: string | null;
  createdAt: Date;
}

export interface ViewerMetadataResponse {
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

export interface PassivePreviewResponse {
  attachmentId: string;
  revisionId: string;
  revisionNumber: number;
  fileName: string;
  fileSize: number;
  viewerKind: 'markdown' | 'text' | 'csv' | 'tsv' | 'json';
  truncated: boolean;
  maxPreviewBytes: number;
  textContent?: string;
  json?: {
    valid: boolean;
    formatted: string | null;
    parseError: string | null;
  };
  table?: {
    delimiter: ',' | '\t';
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

export interface LaunchGrantResponse {
  launchUrl: string;
  launchTicket: string;
  slotOrigin: string;
  attachmentId: string;
  revisionId: string;
  revisionNumber: number;
  expiresAt: string;
  mode: ViewerLaunchMode;
}

export const WEB_BUNDLE_LIMITS = {
  MAX_ARCHIVE_BYTES: 25 * 1024 * 1024, // 25 MB compressed archive
  MAX_TOTAL_UNPACKED_BYTES: 50 * 1024 * 1024, // 50 MB total expanded
  MAX_ENTRY_UNPACKED_BYTES: 15 * 1024 * 1024, // 15 MB per single entry
  MAX_COMPRESSION_RATIO: 100, // zip-bomb guard for entries > RATIO_MIN_UNPACKED_BYTES
  RATIO_MIN_UNPACKED_BYTES: 4096,
  MAX_ENTRIES: 500,
  MAX_DEPTH: 8,
  MANIFEST_FILENAME: 'mxd-bundle.json',
} as const;

export const PASSIVE_PREVIEW_LIMITS = {
  MAX_PREVIEW_BYTES: 2 * 1024 * 1024, // 2 MB
  MAX_TABLE_ROWS: 500,
  MAX_TABLE_COLUMNS: 100,
} as const;

export const VIEWER_GRANT_TTLS = {
  TICKET_TTL_SECONDS: 30,
  SESSION_TTL_SECONDS: 600,
} as const;
