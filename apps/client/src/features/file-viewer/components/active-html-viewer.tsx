import { useCallback, useEffect, useId, useState } from "react";
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Group,
  Loader,
  Modal,
  Stack,
  Text,
  Tooltip,
} from "@mantine/core";
import {
  IconAlertTriangle,
  IconDownload,
  IconExternalLink,
  IconMaximize,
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
  revisionId,
  revisionNumber,
  height = 680,
}: ActiveHtmlViewerProps) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const inlineFrameName = `mxd-viewer-inline-${reactId}`;
  const modalFrameName = `mxd-viewer-modal-${reactId}`;

  const [grant, setGrant] = useState<ViewerLaunchGrant | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [launchingTab, setLaunchingTab] = useState(false);

  const launchIntoFrame = useCallback(
    async (frameName: string) => {
      setLoading(true);
      setError(null);
      try {
        const nextGrant = await launchActiveFileViewer(attachmentId, "embedded");
        setGrant(nextGrant);
        // Wait a frame so the named iframe is mounted in DOM before form POST
        requestAnimationFrame(() => {
          submitLaunchTicketPost(nextGrant, frameName);
        });
      } catch (err: any) {
        const msg =
          err?.response?.data?.message ||
          err?.message ||
          "Could not start isolated viewer session.";
        setError(Array.isArray(msg) ? msg.join(", ") : String(msg));
      } finally {
        setLoading(false);
      }
    },
    [attachmentId],
  );

  useEffect(() => {
    launchIntoFrame(expanded ? modalFrameName : inlineFrameName);
  }, [attachmentId, revisionId, expanded, launchIntoFrame, inlineFrameName, modalFrameName]);

  const handleOpenIsolatedTab = useCallback(async () => {
    setLaunchingTab(true);
    setError(null);
    const tabName = `mxd-viewer-tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // Open synchronously in the click handler so browsers do not treat it as a popup
    const popup = window.open("about:blank", tabName);
    try {
      const standaloneGrant = await launchActiveFileViewer(
        attachmentId,
        "standalone",
      );
      submitLaunchTicketPost(standaloneGrant, tabName);
    } catch (err: any) {
      popup?.close();
      const msg =
        err?.response?.data?.message ||
        err?.message ||
        "Could not open isolated tab.";
      setError(Array.isArray(msg) ? msg.join(", ") : String(msg));
    } finally {
      setLaunchingTab(false);
    }
  }, [attachmentId]);

  const toolbar = (
    <Group
      justify="space-between"
      px="sm"
      py={6}
      style={{
        borderBottom: "1px solid var(--mantine-color-gray-3)",
        background: "var(--mantine-color-gray-0)",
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
        {revisionNumber && (
          <Badge size="xs" color="gray" variant="light">
            Rev {revisionNumber}
          </Badge>
        )}
      </Group>

      <Group gap={6} wrap="nowrap">
        <Tooltip label="Reload isolated viewer" withinPortal>
          <ActionIcon
            size="sm"
            variant="default"
            aria-label="Reload viewer"
            onClick={() =>
              launchIntoFrame(expanded ? modalFrameName : inlineFrameName)
            }
            disabled={loading}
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

        {!expanded && (
          <Tooltip label="Expand viewer" withinPortal>
            <ActionIcon
              size="sm"
              variant="default"
              aria-label="Expand viewer"
              onClick={() => setExpanded(true)}
            >
              <IconMaximize size={14} />
            </ActionIcon>
          </Tooltip>
        )}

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

  const renderFrameArea = (frameName: string, frameHeight: number | string) => (
    <Box style={{ position: "relative", width: "100%", height: frameHeight }}>
      {loading && (
        <Group
          justify="center"
          align="center"
          style={{
            position: "absolute",
            inset: 0,
            background: "rgba(255,255,255,0.85)",
            zIndex: 2,
          }}
        >
          <Loader size="sm" />
          <Text size="sm" c="dimmed">
            Starting isolated viewer…
          </Text>
        </Group>
      )}
      <iframe
        name={frameName}
        title={`Isolated viewer: ${fileName}`}
        sandbox="allow-scripts allow-same-origin allow-downloads allow-modals allow-forms"
        allow="clipboard-write"
        referrerPolicy="no-referrer"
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
                onClick={() =>
                  launchIntoFrame(expanded ? modalFrameName : inlineFrameName)
                }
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
    <Box data-testid="active-html-viewer">
      {!expanded && (
        <>
          {toolbar}
          {renderFrameArea(inlineFrameName, height)}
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
        </>
      )}

      <Modal
        opened={expanded}
        onClose={() => setExpanded(false)}
        title={fileName}
        size="95%"
        padding={0}
        centered
      >
        {toolbar}
        {renderFrameArea(modalFrameName, "80vh")}
      </Modal>
    </Box>
  );
}
