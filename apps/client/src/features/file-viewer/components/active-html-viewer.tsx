import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Group,
  Loader,
  Stack,
  Text,
  Tooltip,
} from "@mantine/core";
import {
  IconAlertTriangle,
  IconDownload,
  IconExternalLink,
  IconMaximize,
  IconMinimize,
  IconRefresh,
  IconShieldLock,
} from "@tabler/icons-react";
import {
  launchActiveFileViewer,
  submitLaunchTicketPost,
  ViewerLaunchGrant,
} from "../file-viewer-service";

interface ActiveHtmlViewerProps {
  attachmentId: string;
  fileName: string;
  downloadUrl: string;
  revisionId?: string;
  revisionNumber?: number;
  height?: number;
}

export function ActiveHtmlViewer({
  attachmentId,
  fileName,
  downloadUrl,
  revisionNumber,
  height = 680,
}: ActiveHtmlViewerProps) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const frameName = `mxd-viewer-frame-${reactId}`;

  const [grant, setGrant] = useState<ViewerLaunchGrant | null>(null);
  const [launching, setLaunching] = useState(true);
  const [frameReady, setFrameReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [launchingTab, setLaunchingTab] = useState(false);
  const launchSeqRef = useRef(0);
  const awaitingFrameLoadRef = useRef(false);
  const loadFallbackTimerRef = useRef<number | null>(null);

  const clearFallbackTimer = useCallback(() => {
    if (loadFallbackTimerRef.current !== null) {
      window.clearTimeout(loadFallbackTimerRef.current);
      loadFallbackTimerRef.current = null;
    }
  }, []);

  const launchIntoFrame = useCallback(async () => {
    const seq = ++launchSeqRef.current;
    clearFallbackTimer();
    setLaunching(true);
    setFrameReady(false);
    setError(null);
    awaitingFrameLoadRef.current = false;

    try {
      const nextGrant = await launchActiveFileViewer(attachmentId, "embedded");
      if (seq !== launchSeqRef.current) return;
      setGrant(nextGrant);
      awaitingFrameLoadRef.current = true;
      // Wait a frame so the named iframe is mounted in DOM before form POST
      requestAnimationFrame(() => {
        if (seq !== launchSeqRef.current) return;
        submitLaunchTicketPost(nextGrant, frameName);
        // Safety net so spinner never sticks if a browser suppresses cross-origin load events
        loadFallbackTimerRef.current = window.setTimeout(() => {
          if (seq === launchSeqRef.current) {
            setFrameReady(true);
          }
        }, 10_000);
      });
    } catch (err: any) {
      if (seq !== launchSeqRef.current) return;
      const msg =
        err?.response?.data?.message ||
        err?.message ||
        "Could not start isolated viewer session.";
      setError(Array.isArray(msg) ? msg.join(", ") : String(msg));
    } finally {
      if (seq === launchSeqRef.current) {
        setLaunching(false);
      }
    }
  }, [attachmentId, frameName, clearFallbackTimer]);

  // Re-launch ONLY when the attachment or its revision number changes — NEVER on expand/collapse
  useEffect(() => {
    launchIntoFrame();
    return () => {
      clearFallbackTimer();
    };
  }, [attachmentId, revisionNumber, launchIntoFrame, clearFallbackTimer]);

  // Allow Escape key to collapse fullscreen view cleanly
  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  const handleFrameLoad = useCallback(() => {
    if (!awaitingFrameLoadRef.current) return;
    clearFallbackTimer();
    setFrameReady(true);
  }, [clearFallbackTimer]);

  const handleOpenIsolatedTab = useCallback(async () => {
    setLaunchingTab(true);
    setError(null);
    const tabName = `mxd-viewer-tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // Open synchronously in the click handler so browsers do not treat it as a popup
    const popup = window.open("about:blank", tabName);
    if (!popup) {
      setLaunchingTab(false);
      setError(
        "Your browser blocked opening a new tab. Allow pop-ups for this site or continue using the inline viewer.",
      );
      return;
    }
    try {
      const standaloneGrant = await launchActiveFileViewer(
        attachmentId,
        "standalone",
      );
      submitLaunchTicketPost(standaloneGrant, tabName);
    } catch (err: any) {
      popup.close();
      const msg =
        err?.response?.data?.message ||
        err?.message ||
        "Could not open isolated tab.";
      setError(Array.isArray(msg) ? msg.join(", ") : String(msg));
    } finally {
      setLaunchingTab(false);
    }
  }, [attachmentId]);

  const showOverlay = launching || !frameReady;

  const toolbar = (
    <Group
      justify="space-between"
      px="sm"
      py={6}
      style={{
        borderBottom: "1px solid var(--mantine-color-gray-3)",
        background: "var(--mantine-color-gray-0)",
        flexShrink: 0,
      }}
      wrap="wrap"
      gap="xs"
    >
      <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
        <IconShieldLock size={15} style={{ flexShrink: 0 }} />
        <Text size="xs" fw={600} truncate="end">
          {fileName}
        </Text>
        <Badge size="xs" color="teal" variant="light">
          Isolated renderer
        </Badge>
        {(grant?.revisionNumber ?? revisionNumber) && (
          <Badge size="xs" color="gray" variant="light">
            Rev {grant?.revisionNumber ?? revisionNumber}
          </Badge>
        )}
      </Group>

      <Group gap={6} wrap="nowrap">
        <Tooltip label="Reload isolated viewer" withinPortal>
          <ActionIcon
            size="sm"
            variant="default"
            aria-label="Reload viewer"
            onClick={() => launchIntoFrame()}
            disabled={launching}
          >
            <IconRefresh size={14} />
          </ActionIcon>
        </Tooltip>

        <Button
          size="compact-xs"
          variant="default"
          leftSection={<IconExternalLink size={13} />}
          loading={launchingTab}
          onClick={handleOpenIsolatedTab}
          data-testid="open-isolated-tab-btn"
        >
          Open in isolated tab
        </Button>

        <Tooltip
          label={expanded ? "Exit expanded view (Esc)" : "Expand viewer"}
          withinPortal
        >
          <ActionIcon
            size="sm"
            variant="default"
            aria-label={expanded ? "Collapse viewer" : "Expand viewer"}
            onClick={() => setExpanded((v) => !v)}
            data-testid="toggle-expand-viewer-btn"
          >
            {expanded ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
          </ActionIcon>
        </Tooltip>

        <Tooltip label="Download original file" withinPortal>
          <ActionIcon
            component="a"
            href={downloadUrl}
            download={fileName}
            size="sm"
            variant="default"
            aria-label="Download original file"
          >
            <IconDownload size={14} />
          </ActionIcon>
        </Tooltip>
      </Group>
    </Group>
  );

  if (error) {
    return (
      <Stack gap="xs" p="sm" data-testid="active-viewer-error">
        <Alert
          color="red"
          icon={<IconAlertTriangle size={16} />}
          title="Isolated viewer unavailable"
        >
          <Stack gap="xs">
            <Text size="sm">{error}</Text>
            <Group gap="xs">
              <Button
                size="xs"
                variant="default"
                leftSection={<IconRefresh size={14} />}
                onClick={() => launchIntoFrame()}
              >
                Retry
              </Button>
              <Button
                component="a"
                href={downloadUrl}
                download={fileName}
                size="xs"
                variant="default"
                leftSection={<IconDownload size={14} />}
              >
                Download original
              </Button>
            </Group>
          </Stack>
        </Alert>
      </Stack>
    );
  }

  return (
    <Box data-testid="active-html-viewer" data-expanded={expanded ? "true" : "false"}>
      {expanded && (
        <Box
          onClick={() => setExpanded(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            zIndex: 999,
          }}
        />
      )}

      {/* Keep ONE persistent iframe mounted across inline <-> expanded transitions so
          expanding never destroys in-memory interactive state or re-fetches from the server. */}
      <Box
        style={
          expanded
            ? {
                position: "fixed",
                inset: 20,
                zIndex: 1000,
                display: "flex",
                flexDirection: "column",
                background: "var(--mantine-color-body)",
                borderRadius: 8,
                overflow: "hidden",
                boxShadow: "0 20px 50px rgba(0, 0, 0, 0.35)",
                border: "1px solid var(--mantine-color-gray-4)",
              }
            : {
                display: "flex",
                flexDirection: "column",
              }
        }
      >
        {toolbar}

        <Box
          style={{
            position: "relative",
            width: "100%",
            height: expanded ? "100%" : height,
            flex: expanded ? 1 : undefined,
            minHeight: 0,
          }}
        >
          {showOverlay && (
            <Group
              justify="center"
              align="center"
              style={{
                position: "absolute",
                inset: 0,
                background: "rgba(255,255,255,0.88)",
                zIndex: 2,
              }}
              data-testid="active-viewer-loading"
            >
              <Loader size="sm" />
              <Text size="sm" c="dimmed">
                {launching
                  ? "Starting isolated viewer…"
                  : "Loading isolated document…"}
              </Text>
            </Group>
          )}
          <iframe
            name={frameName}
            title={`Isolated viewer: ${fileName}`}
            sandbox="allow-scripts allow-same-origin allow-downloads allow-modals allow-forms"
            allow="clipboard-write"
            referrerPolicy="no-referrer"
            onLoad={handleFrameLoad}
            data-testid="active-viewer-iframe"
            data-slot-origin={grant?.slotOrigin || ""}
            style={{
              width: "100%",
              height: "100%",
              border: 0,
              display: "block",
              background: "#fff",
            }}
          />
        </Box>

        {!expanded && (
          <Group
            justify="space-between"
            px="sm"
            py={4}
            style={{
              borderTop: "1px solid var(--mantine-color-gray-3)",
              background: "var(--mantine-color-gray-0)",
            }}
          >
            <Text size="xs" c="dimmed">
              Browser state is isolated per user and file. If your browser limits
              embedded storage, use “Open in isolated tab”.
            </Text>
          </Group>
        )}
      </Box>
    </Box>
  );
}
