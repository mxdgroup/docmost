import bytes from "bytes";
import { castToBoolean } from "@/lib/utils.tsx";
import { AvatarIconType } from "@/features/attachments/types/attachment.types.ts";
import { sanitizeUrl } from "@docmost/editor-ext";

declare global {
  interface Window {
    CONFIG?: Record<string, string>;
  }
}

export function getAppName(): string {
  return "Docmost";
}

export function getAppUrl(): string {
  return `${window.location.protocol}//${window.location.host}`;
}

export function getServerAppUrl(): string {
  return getConfigValue("APP_URL");
}

export function getBackendUrl(): string {
  return getAppUrl() + "/api";
}

export function getCollaborationUrl(): string {
  const baseUrl =
    getConfigValue("COLLAB_URL") ||
    (import.meta.env.DEV ? process.env.APP_URL : getAppUrl());

  const collabUrl = new URL("/collab", baseUrl);
  collabUrl.protocol = collabUrl.protocol === "https:" ? "wss:" : "ws:";
  return collabUrl.toString();
}

export function getSubdomainHost(): string {
  return getConfigValue("SUBDOMAIN_HOST");
}

export function isCloud(): boolean {
  return castToBoolean(getConfigValue("CLOUD"));
}

// MXD fork flags. UI-visibility only — the server enforces.
export function isShareEditEnabled(): boolean {
  if (import.meta.env.DEV) {
    return castToBoolean(process.env.SHARE_EDIT_ENABLED ?? "true");
  }
  return castToBoolean(getConfigValue("SHARE_EDIT_ENABLED"));
}

export function isShareGuestCommentsEnabled(): boolean {
  if (import.meta.env.DEV) {
    return castToBoolean(process.env.SHARE_GUEST_COMMENTS_ENABLED ?? "true");
  }
  return castToBoolean(getConfigValue("SHARE_GUEST_COMMENTS_ENABLED"));
}

export function isMxdDataPlatformEnabled(): boolean {
  if (import.meta.env.DEV) {
    return castToBoolean(process.env.MXD_DATA_PLATFORM_ENABLED);
  }
  return castToBoolean(getConfigValue("MXD_DATA_PLATFORM_ENABLED"));
}

export function isMxdFileViewerEnabled(): boolean {
  if (import.meta.env.DEV) {
    return castToBoolean(process.env.MXD_FILE_VIEWER_ENABLED);
  }
  return castToBoolean(getConfigValue("MXD_FILE_VIEWER_ENABLED"));
}

export function getMxdFileViewerOrigin(): string {
  if (import.meta.env.DEV) {
    return process.env.MXD_FILE_VIEWER_ORIGIN || "";
  }
  return getConfigValue("MXD_FILE_VIEWER_ORIGIN", "");
}

export function getAvatarUrl(
  avatarUrl: string,
  type: AvatarIconType = AvatarIconType.AVATAR,
) {
  if (!avatarUrl) return null;
  if (avatarUrl?.startsWith("http")) return avatarUrl;

  return getBackendUrl() + `/attachments/img/${type}/` + encodeURI(avatarUrl);
}

export function getSpaceUrl(spaceSlug: string) {
  return "/s/" + spaceSlug;
}

export function getFileUrl(src: string) {
  if (!src) return src;
  const shareKey = window.location.pathname.match(/^\/share\/([^/]+)\//)?.[1];
  // Resolve at render time only: never write share credentials into the Yjs doc.
  if (shareKey && /^\/(?:api\/)?files\/[0-9a-f-]+\//i.test(src)) {
    const filePath = src.replace(/^\/(?:api\/)?files\//, "/files/shared/");
    const separator = filePath.includes("?") ? "&" : "?";
    return (
      getBackendUrl() +
      filePath +
      separator +
      `shareId=${encodeURIComponent(decodeURIComponent(shareKey))}`
    );
  }
  if (src.startsWith("http")) return src;
  if (src.startsWith("/api/")) {
    // Remove the '/api' prefix
    return getBackendUrl() + src.substring(4);
  }
  if (src.startsWith("/files/")) {
    return getBackendUrl() + src;
  }
  return sanitizeUrl(src);
}

export function getFileUploadSizeLimit() {
  const limit = getConfigValue("FILE_UPLOAD_SIZE_LIMIT", "50mb");
  return bytes(limit);
}

export function getFileImportSizeLimit() {
  const limit = getConfigValue("FILE_IMPORT_SIZE_LIMIT", "200mb");
  return bytes(limit);
}

export function getDrawioUrl() {
  return getConfigValue("DRAWIO_URL", "https://embed.diagrams.net");
}

export function getBillingTrialDays() {
  return getConfigValue("BILLING_TRIAL_DAYS");
}

export function getPostHogHost() {
  return getConfigValue("POSTHOG_HOST");
}

export function isPostHogEnabled(): boolean {
  return Boolean(getPostHogHost() && getPostHogKey());
}

export function getPostHogKey() {
  return getConfigValue("POSTHOG_KEY");
}

function getConfigValue(key: string, defaultValue: string = undefined): string {
  const rawValue = import.meta.env.DEV
    ? process?.env?.[key]
    : window?.CONFIG?.[key];
  return rawValue ?? defaultValue;
}
