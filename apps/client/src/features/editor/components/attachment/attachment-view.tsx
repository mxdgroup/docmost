import { NodeViewProps, NodeViewWrapper } from "@tiptap/react";
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Group,
  Loader,
  Paper,
  Stack,
  Text,
  Tooltip,
} from "@mantine/core";
import { getFileUrl, getMxdFileViewerOrigin } from "@/lib/config.ts";
import {
  IconAlertTriangle,
  IconCode,
  IconDownload,
  IconExternalLink,
  IconEye,
  IconEyeOff,
  IconFileSpreadsheet,
  IconFileText,
  IconFileTypePdf,
  IconFileZip,
  IconMusic,
  IconPaperclip,
  IconPhoto,
  IconReplace,
  IconVideo,
} from "@tabler/icons-react";
import { formatBytes } from "@/lib";
import { useTranslation } from "react-i18next";
import { ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { notifications } from "@mantine/notifications";
import {
  ensureViewerOriginPreconnect,
  getFileViewerMetadata,
  getViewerKindLabel,
  inferViewerKindFromName,
  launchActiveFileViewer,
  replaceFileAttachment,
  submitLaunchTicketPost,
  ViewerKind,
  ViewerMetadata,
} from "@/features/file-viewer/file-viewer-service";
import { PassiveFileViewer } from "@/features/file-viewer/components/passive-file-viewer";
import { ActiveHtmlViewer } from "@/features/file-viewer/components/active-html-viewer";

function FileKindIcon({ kind }: { kind: ViewerKind }) {
  switch (kind) {
    case "html":
      return <IconCode size={18} style={{ flexShrink: 0 }} />;
    case "web_bundle":
      return <IconFileZip size={18} style={{ flexShrink: 0 }} />;
    case "pdf":
      return <IconFileTypePdf size={18} style={{ flexShrink: 0 }} />;
    case "csv":
    case "tsv":
      return <IconFileSpreadsheet size={18} style={{ flexShrink: 0 }} />;
    case "markdown":
    case "text":
    case "json":
      return <IconFileText size={18} style={{ flexShrink: 0 }} />;
    case "image":
      return <IconPhoto size={18} style={{ flexShrink: 0 }} />;
    case "audio":
      return <IconMusic size={18} style={{ flexShrink: 0 }} />;
    case "video":
      return <IconVideo size={18} style={{ flexShrink: 0 }} />;
    default:
      return <IconPaperclip size={18} style={{ flexShrink: 0 }} />;
  }
}

export default function AttachmentView(props: NodeViewProps) {
  const { t } = useTranslation();
  const { editor, node, getPos, updateAttributes } = props;
  const { url, name, size, mime, attachmentId, placeholder } = node.attrs;

  const isPublicShare =
    typeof window !== "undefined" &&
    window.location.pathname.startsWith("/share/");

  const [metadata, setMetadata] = useState<ViewerMetadata | null>(null);
  const [metadataError, setMetadataError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [launchingTab, setLaunchingTab] = useState(false);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

  const inferredKind = useMemo(
    () => inferViewerKindFromName(name, mime),
    [name, mime],
  );
  const effectiveKind: ViewerKind = metadata?.viewerKind ?? inferredKind;
  const downloadUrl = useMemo(
    () => (url ? getFileUrl(url) : ""),
    [url],
  );

  // Load server-authoritative metadata for authenticated workspace users (cached & deduped)
  useEffect(() => {
    if (!attachmentId || !url || isPublicShare) {
      setMetadata(null);
      setMetadataError(null);
      return;
    }

    let cancelled = false;
    const cacheVariant = `${url}|${size ?? ""}`;
    getFileViewerMetadata(attachmentId, cacheVariant)
      .then((res) => {
        if (!cancelled) {
          setMetadata(res);
          setMetadataError(null);
          if (res.canOpenActive) {
            ensureViewerOriginPreconnect(getMxdFileViewerOrigin());
          }
        }
      })
      .catch((err: any) => {
        if (!cancelled) {
          const status = err?.response?.status;
          if (status === 403 || status === 404) {
            setMetadataError("Access denied or file no longer available.");
          }
        }
      });

    return () => {
      cancelled = true;
    };
  }, [attachmentId, url, name, size, isPublicShare]);

  const isPdf = effectiveKind === "pdf";
  const canOpenActive = Boolean(
    !isPublicShare &&
      metadata?.canOpenActive &&
      (effectiveKind === "html" || effectiveKind === "web_bundle"),
  );
  const canPreviewPassive = Boolean(
    !isPublicShare && metadata?.canPreviewPassive,
  );
  const canPreviewNative = Boolean(
    url &&
      (effectiveKind === "pdf" ||
        effectiveKind === "image" ||
        effectiveKind === "audio" ||
        effectiveKind === "video"),
  );
  const canTogglePreview =
    canOpenActive || canPreviewPassive || canPreviewNative;

  const handleEmbedAsPdf = useCallback(() => {
    const pos = getPos();
    if (pos === undefined || !url) return;

    const nodeSize = node.nodeSize;

    editor
      .chain()
      .insertContentAt(
        { from: pos, to: pos + nodeSize },
        {
          type: "pdf",
          attrs: {
            src: url,
            name,
            attachmentId,
            size,
          },
        },
      )
      .run();
  }, [editor, getPos, node, url, name, attachmentId, size]);

  const handleOpenInTab = useCallback(async () => {
    if (!attachmentId) return;
    setLaunchingTab(true);
    const tabName = `mxd-viewer-tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const popup = window.open("about:blank", tabName);
    if (!popup) {
      setLaunchingTab(false);
      notifications.show({
        color: "yellow",
        message:
          "Pop-up blocked by your browser. Allow pop-ups for this site or use Preview.",
      });
      return;
    }
    try {
      const grant = await launchActiveFileViewer(attachmentId, "standalone");
      submitLaunchTicketPost(grant, tabName);
    } catch (err: any) {
      popup.close();
      const msg =
        err?.response?.data?.message ||
        err?.message ||
        "Unable to open isolated viewer tab.";
      notifications.show({
        color: "red",
        message: Array.isArray(msg) ? msg.join(", ") : String(msg),
      });
    } finally {
      setLaunchingTab(false);
    }
  }, [attachmentId]);

  const handleReplaceSelect = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file || !attachmentId) return;
      const pageId =
        metadata?.pageId || ((editor.storage as any)?.pageId as string);
      if (!pageId) return;

      setReplacing(true);
      try {
        const updated = await replaceFileAttachment(file, pageId, attachmentId);
        setMetadata(updated);
        updateAttributes({
          name: updated.fileName,
          size: updated.fileSize,
          mime: updated.mimeType,
          url:
            updated.downloadUrl ||
            `/api/files/${updated.attachmentId}/${encodeURIComponent(updated.fileName)}`,
        });
        notifications.show({
          color: "teal",
          message: `Replaced attachment with ${updated.fileName} (Rev ${updated.revisionNumber}).`,
        });
      } catch (err: any) {
        const msg =
          err?.response?.data?.message ||
          err?.message ||
          "Failed to replace attachment.";
        notifications.show({
          color: "red",
          message: Array.isArray(msg) ? msg.join(", ") : String(msg),
        });
      } finally {
        setReplacing(false);
      }
    },
    [attachmentId, metadata?.pageId, editor.storage, updateAttributes],
  );

  const statusNote = useMemo(() => {
    if (metadataError) return metadataError;
    if (metadata?.validationError) return metadata.validationError;
    if (
      isPublicShare &&
      (effectiveKind === "html" || effectiveKind === "web_bundle")
    ) {
      return "Interactive viewing is disabled on public shares. Download the file if permitted.";
    }
    if (
      !isPublicShare &&
      metadata &&
      !metadata.viewerEnabled &&
      (effectiveKind === "html" ||
        effectiveKind === "web_bundle" ||
        effectiveKind === "markdown" ||
        effectiveKind === "text" ||
        effectiveKind === "csv" ||
        effectiveKind === "tsv" ||
        effectiveKind === "json")
    ) {
      return "Inline file viewer is disabled; authorised download remains available.";
    }
    if (
      !isPublicShare &&
      metadata &&
      metadata.viewerEnabled &&
      !metadata.pilotAllowed &&
      (effectiveKind === "html" ||
        effectiveKind === "web_bundle" ||
        effectiveKind === "markdown" ||
        effectiveKind === "text" ||
        effectiveKind === "csv" ||
        effectiveKind === "tsv" ||
        effectiveKind === "json")
    ) {
      return "Inline viewer is limited to the enabled pilot scope; download remains available.";
    }
    return null;
  }, [metadataError, metadata, isPublicShare, effectiveKind]);

  return (
    <NodeViewWrapper>
      <Paper
        withBorder
        radius="sm"
        data-drag-handle
        data-testid="attachment-card"
        data-attachment-id={attachmentId || ""}
        data-viewer-kind={effectiveKind}
        style={{ overflow: "hidden" }}
      >
        <Group
          justify="space-between"
          gap="sm"
          px="xs"
          py={6}
          wrap="wrap"
        >
          <Group wrap="nowrap" gap="xs" style={{ minWidth: 0, flex: 1 }}>
            {!url && placeholder ? (
              <Loader size={18} style={{ flexShrink: 0 }} />
            ) : (
              <FileKindIcon kind={effectiveKind} />
            )}

            <Text
              component="span"
              size="sm"
              fw={500}
              truncate="end"
              style={{ minWidth: 0 }}
              data-testid="attachment-name"
            >
              {!url && placeholder ? t("Uploading {{name}}", { name }) : name}
            </Text>

            {size !== null && size !== undefined && (
              <Text component="span" size="xs" c="dimmed" style={{ flexShrink: 0 }}>
                {formatBytes(size)}
              </Text>
            )}

            {url && (
              <Badge
                size="xs"
                variant="light"
                color={
                  metadata?.validationError
                    ? "red"
                    : effectiveKind === "html" || effectiveKind === "web_bundle"
                      ? "teal"
                      : effectiveKind === "download_only"
                        ? "gray"
                        : "blue"
                }
                style={{ flexShrink: 0 }}
                data-testid="attachment-format-badge"
              >
                {metadata?.validationError
                  ? effectiveKind === "html"
                    ? "Invalid HTML"
                    : effectiveKind === "web_bundle"
                      ? "Invalid bundle"
                      : "Invalid file"
                  : getViewerKindLabel(effectiveKind)}
              </Badge>
            )}

            {metadata && metadata.revisionNumber > 1 && (
              <Badge size="xs" variant="outline" color="gray" style={{ flexShrink: 0 }}>
                Rev {metadata.revisionNumber}
              </Badge>
            )}
          </Group>

          {url && (
            <Group gap={6} wrap="wrap" style={{ flexShrink: 0 }}>
              {canTogglePreview && (
                <Button
                  size="compact-xs"
                  variant={previewOpen ? "light" : "default"}
                  leftSection={
                    previewOpen ? <IconEyeOff size={14} /> : <IconEye size={14} />
                  }
                  onClick={() => setPreviewOpen((v) => !v)}
                  data-testid="attachment-preview-btn"
                >
                  {previewOpen ? "Hide preview" : "Preview"}
                </Button>
              )}

              {canOpenActive && (
                <Button
                  size="compact-xs"
                  variant="default"
                  leftSection={<IconExternalLink size={14} />}
                  loading={launchingTab}
                  onClick={handleOpenInTab}
                  data-testid="attachment-open-btn"
                >
                  Open
                </Button>
              )}

              {isPdf && editor.isEditable && (
                <Tooltip label={t("Embed as PDF")} position="top" withinPortal={false}>
                  <ActionIcon
                    variant="default"
                    size="sm"
                    aria-label={t("Embed as PDF")}
                    onClick={handleEmbedAsPdf}
                  >
                    <IconFileTypePdf size={16} />
                  </ActionIcon>
                </Tooltip>
              )}

              {!isPublicShare &&
                editor.isEditable &&
                attachmentId &&
                (metadata?.canReplace ?? true) && (
                  <>
                    <input
                      ref={replaceInputRef}
                      type="file"
                      style={{ display: "none" }}
                      onChange={handleReplaceSelect}
                      data-testid="attachment-replace-input"
                    />
                    <Tooltip label="Replace file (new immutable revision)" withinPortal={false}>
                      <ActionIcon
                        variant="default"
                        size="sm"
                        aria-label="Replace file"
                        loading={replacing}
                        onClick={() => replaceInputRef.current?.click()}
                        data-testid="attachment-replace-btn"
                      >
                        <IconReplace size={15} />
                      </ActionIcon>
                    </Tooltip>
                  </>
                )}

              <Tooltip label="Download file" withinPortal={false}>
                <ActionIcon
                  component="a"
                  href={downloadUrl}
                  download={name || undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                  variant="default"
                  size="sm"
                  aria-label="download file"
                  data-testid="attachment-download-btn"
                >
                  <IconDownload size={16} />
                </ActionIcon>
              </Tooltip>
            </Group>
          )}
        </Group>

        {statusNote && (
          <Alert
            color={metadata?.validationError || metadataError ? "red" : "gray"}
            icon={<IconAlertTriangle size={14} />}
            py={6}
            px="xs"
            radius={0}
            data-testid="attachment-status-note"
          >
            <Text size="xs">{statusNote}</Text>
          </Alert>
        )}

        {previewOpen && url && attachmentId && (
          <Box style={{ borderTop: "1px solid var(--mantine-color-gray-3)" }}>
            {canOpenActive ? (
              <ActiveHtmlViewer
                attachmentId={attachmentId}
                fileName={metadata?.fileName || name || "document.html"}
                downloadUrl={downloadUrl}
                revisionId={metadata?.revisionId}
                revisionNumber={metadata?.revisionNumber}
              />
            ) : (
              <PassiveFileViewer
                attachmentId={attachmentId}
                viewerKind={effectiveKind}
                fileName={metadata?.fileName || name || "file"}
                downloadUrl={downloadUrl}
                revisionId={metadata?.revisionId}
              />
            )}
          </Box>
        )}
      </Paper>
    </NodeViewWrapper>
  );
}
