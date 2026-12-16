import { useDeferredValue, useEffect, useMemo, useState } from "react";
import {
  Alert,
  Badge,
  Box,
  Button,
  Code,
  Group,
  Loader,
  ScrollArea,
  Stack,
  Switch,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import {
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconDownload,
  IconSearch,
} from "@tabler/icons-react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import {
  getFilePassivePreview,
  PassivePreviewData,
  ViewerKind,
} from "../file-viewer-service";

interface PassiveFileViewerProps {
  attachmentId: string;
  viewerKind: ViewerKind;
  fileName: string;
  downloadUrl: string;
  revisionId?: string;
}

function sanitizeMarkdownToHtml(markdown: string): string {
  const rawHtml = marked.parse(markdown, { async: false, gfm: true, breaks: false }) as string;
  const clean = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "input", "textarea", "button"],
    FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "srcdoc"],
  });
  return clean;
}

const TABLE_PAGE_SIZE = 100;

export function PassiveFileViewer({
  attachmentId,
  viewerKind,
  fileName,
  downloadUrl,
  revisionId,
}: PassiveFileViewerProps) {
  const [data, setData] = useState<PassivePreviewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wrapLines, setWrapLines] = useState(true);
  const [tableQuery, setTableQuery] = useState("");
  const deferredTableQuery = useDeferredValue(tableQuery);
  const [tablePage, setTablePage] = useState(1);
  const [copied, setCopied] = useState(false);

  const isNative =
    viewerKind === "pdf" ||
    viewerKind === "image" ||
    viewerKind === "audio" ||
    viewerKind === "video";

  useEffect(() => {
    if (isNative) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    getFilePassivePreview(attachmentId)
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((err: any) => {
        if (!cancelled) {
          const msg =
            err?.response?.data?.message ||
            err?.message ||
            "Unable to load file preview.";
          setError(Array.isArray(msg) ? msg.join(", ") : String(msg));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId, revisionId, isNative]);

  const sanitizedMarkdown = useMemo(() => {
    if (data?.viewerKind !== "markdown" || !data.textContent) return "";
    return sanitizeMarkdownToHtml(data.textContent);
  }, [data]);

  const filteredRows = useMemo(() => {
    if (!data?.table) return [];
    const q = deferredTableQuery.trim().toLowerCase();
    if (!q) return data.table.rows;
    return data.table.rows.filter((row) =>
      row.some((cell) => cell.toLowerCase().includes(q)),
    );
  }, [data, deferredTableQuery]);

  const totalTablePages = Math.max(
    1,
    Math.ceil(filteredRows.length / TABLE_PAGE_SIZE),
  );
  const safeTablePage = Math.min(tablePage, totalTablePages);
  const pagedRows = useMemo(() => {
    const start = (safeTablePage - 1) * TABLE_PAGE_SIZE;
    return filteredRows.slice(start, start + TABLE_PAGE_SIZE);
  }, [filteredRows, safeTablePage]);

  useEffect(() => {
    setTablePage(1);
  }, [deferredTableQuery, data]);

  const handleCopy = (text: string) => {
    if (!navigator.clipboard) return;
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => undefined);
  };

  if (isNative) {
    return (
      <Box p="sm" data-testid="native-file-preview">
        {viewerKind === "pdf" && (
          <iframe
            title={fileName}
            src={downloadUrl}
            referrerPolicy="no-referrer"
            style={{
              width: "100%",
              height: 540,
              border: "1px solid var(--mantine-color-gray-3)",
              borderRadius: 6,
            }}
          />
        )}
        {viewerKind === "image" && (
          <Box style={{ textAlign: "center" }}>
            <img
              src={downloadUrl}
              alt={fileName}
              style={{
                maxWidth: "100%",
                maxHeight: 540,
                objectFit: "contain",
                borderRadius: 6,
              }}
            />
          </Box>
        )}
        {viewerKind === "audio" && (
          <audio
            controls
            preload="metadata"
            src={downloadUrl}
            style={{ width: "100%" }}
            data-testid="native-audio-player"
          />
        )}
        {viewerKind === "video" && (
          <video
            controls
            preload="metadata"
            src={downloadUrl}
            style={{ width: "100%", maxHeight: 540, borderRadius: 6 }}
            data-testid="native-video-player"
          />
        )}
      </Box>
    );
  }

  if (loading) {
    return (
      <Group justify="center" p="lg" gap="sm" data-testid="passive-preview-loading">
        <Loader size="sm" />
        <Text size="sm" c="dimmed">
          Loading preview…
        </Text>
      </Group>
    );
  }

  if (error) {
    return (
      <Alert
        color="red"
        icon={<IconAlertTriangle size={16} />}
        title="Preview unavailable"
        m="sm"
        data-testid="passive-preview-error"
      >
        <Stack gap="xs">
          <Text size="sm">{error}</Text>
          <Group>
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
    );
  }

  if (!data) return null;

  return (
    <Stack gap="xs" p="sm" data-testid={`passive-preview-${data.viewerKind}`}>
      {data.truncated && (
        <Alert color="yellow" icon={<IconAlertTriangle size={16} />} py="xs">
          <Text size="xs">
            Preview truncated to the first{" "}
            {Math.round(data.maxPreviewBytes / (1024 * 1024))} MB. Download the
            original file to view the full contents.
          </Text>
        </Alert>
      )}

      {data.viewerKind === "markdown" && (
        <>
          {!data.textContent?.trim() ? (
            <Text size="sm" c="dimmed" fs="italic">
              This Markdown file is empty.
            </Text>
          ) : (
            <ScrollArea.Autosize mah={520} type="auto">
              <Box
                p="sm"
                style={{
                  border: "1px solid var(--mantine-color-gray-3)",
                  borderRadius: 6,
                  background: "var(--mantine-color-body)",
                }}
                data-testid="markdown-preview-content"
                dangerouslySetInnerHTML={{ __html: sanitizedMarkdown }}
              />
            </ScrollArea.Autosize>
          )}
        </>
      )}

      {data.viewerKind === "text" && (
        <Stack gap="xs">
          <Group justify="space-between">
            <Switch
              size="xs"
              label="Wrap lines"
              checked={wrapLines}
              onChange={(e) => setWrapLines(e.currentTarget.checked)}
            />
            <Button
              size="xs"
              variant="subtle"
              leftSection={copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
              onClick={() => handleCopy(data.textContent || "")}
            >
              {copied ? "Copied" : "Copy text"}
            </Button>
          </Group>
          {!data.textContent ? (
            <Text size="sm" c="dimmed" fs="italic">
              This text file is empty.
            </Text>
          ) : (
            <ScrollArea.Autosize mah={480} type="auto">
              <Code
                block
                style={{
                  whiteSpace: wrapLines ? "pre-wrap" : "pre",
                  wordBreak: wrapLines ? "break-word" : "normal",
                }}
                data-testid="text-preview-content"
              >
                {data.textContent}
              </Code>
            </ScrollArea.Autosize>
          )}
        </Stack>
      )}

      {data.viewerKind === "json" && data.json && (
        <Stack gap="xs">
          <Group justify="space-between">
            <Badge color={data.json.valid ? "green" : "red"} size="sm" variant="light">
              {data.json.valid ? "Valid JSON" : "Invalid JSON"}
            </Badge>
            <Button
              size="xs"
              variant="subtle"
              leftSection={copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
              onClick={() => handleCopy(data.json?.formatted || data.textContent || "")}
            >
              {copied ? "Copied" : "Copy JSON"}
            </Button>
          </Group>
          {data.json.parseError && (
            <Alert
              color="red"
              icon={<IconAlertTriangle size={16} />}
              title="JSON parse error"
              py="xs"
              data-testid="json-parse-error"
            >
              <Text size="xs">{data.json.parseError}</Text>
            </Alert>
          )}
          <ScrollArea.Autosize mah={480} type="auto">
            <Code
              block
              style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}
              data-testid="json-preview-content"
            >
              {data.json.formatted ?? data.textContent ?? ""}
            </Code>
          </ScrollArea.Autosize>
        </Stack>
      )}

      {(data.viewerKind === "csv" || data.viewerKind === "tsv") && data.table && (
        <Stack gap="xs">
          <Group justify="space-between" wrap="wrap" gap="xs">
            <Group gap="xs">
              <Badge size="sm" variant="light">
                {data.table.totalRows} rows × {data.table.totalColumns} cols
              </Badge>
              {data.table.formulaCellCount > 0 && (
                <Badge size="sm" color="blue" variant="light" data-testid="formula-data-badge">
                  {data.table.formulaCellCount} formula cell(s) shown as plain data
                </Badge>
              )}
            </Group>
            <TextInput
              size="xs"
              placeholder="Filter rows…"
              leftSection={<IconSearch size={13} />}
              value={tableQuery}
              onChange={(e) => setTableQuery(e.currentTarget.value)}
              aria-label="Filter table rows"
            />
          </Group>

          {data.table.parseError && (
            <Alert
              color="red"
              icon={<IconAlertTriangle size={16} />}
              title="Table parse error"
              py="xs"
              data-testid="table-parse-error"
            >
              <Text size="xs">{data.table.parseError}</Text>
            </Alert>
          )}

          {(data.table.truncatedRows || data.table.truncatedColumns) && (
            <Alert color="yellow" icon={<IconAlertTriangle size={16} />} py="xs">
              <Text size="xs">
                Showing a bounded preview ({data.table.rows.length} of{" "}
                {data.table.totalRows} rows, {data.table.headers.length} of{" "}
                {data.table.totalColumns} columns). Download the original file for
                complete data.
              </Text>
            </Alert>
          )}

          {data.table.headers.length === 0 ? (
            <Text size="sm" c="dimmed" fs="italic">
              This {data.viewerKind.toUpperCase()} file is empty.
            </Text>
          ) : (
            <>
              <ScrollArea h={Math.min(460, Math.max(160, (pagedRows.length + 2) * 34))} type="auto">
                <Table
                  striped
                  highlightOnHover
                  withTableBorder
                  withColumnBorders
                  stickyHeader
                  data-testid="delimited-preview-table"
                >
                  <Table.Thead>
                    <Table.Tr>
                      {data.table.headers.map((header, i) => (
                        <Table.Th key={i} style={{ whiteSpace: "nowrap" }}>
                          {header}
                        </Table.Th>
                      ))}
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {pagedRows.map((row, rIdx) => (
                      <Table.Tr key={rIdx}>
                        {row.map((cell, cIdx) => (
                          <Table.Td key={cIdx} style={{ maxWidth: 320, overflowWrap: "anywhere" }}>
                            {cell}
                          </Table.Td>
                        ))}
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </ScrollArea>
              {totalTablePages > 1 && (
                <Group justify="space-between" pt={4} data-testid="delimited-table-pagination">
                  <Text size="xs" c="dimmed">
                    Showing rows {(safeTablePage - 1) * TABLE_PAGE_SIZE + 1}–
                    {Math.min(safeTablePage * TABLE_PAGE_SIZE, filteredRows.length)} of{" "}
                    {filteredRows.length}
                  </Text>
                  <Group gap="xs">
                    <Button
                      size="compact-xs"
                      variant="default"
                      disabled={safeTablePage <= 1}
                      onClick={() => setTablePage((p) => Math.max(1, p - 1))}
                    >
                      Previous
                    </Button>
                    <Text size="xs">
                      Page {safeTablePage} / {totalTablePages}
                    </Text>
                    <Button
                      size="compact-xs"
                      variant="default"
                      disabled={safeTablePage >= totalTablePages}
                      onClick={() =>
                        setTablePage((p) => Math.min(totalTablePages, p + 1))
                      }
                    >
                      Next
                    </Button>
                  </Group>
                </Group>
              )}
            </>
          )}
        </Stack>
      )}
    </Stack>
  );
}
