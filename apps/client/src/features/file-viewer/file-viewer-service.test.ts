import { describe, it, expect, vi, beforeEach } from "vitest";
import api from "@/lib/api-client";
import {
  getFileViewerMetadata,
  getViewerKindLabel,
  inferViewerKindFromName,
  invalidateFileViewerMetadataCache,
} from "./file-viewer-service";

describe("file-viewer-service helpers", () => {
  beforeEach(() => {
    invalidateFileViewerMetadataCache();
    vi.restoreAllMocks();
  });

  it("classifies interactive, passive, native and download-only file extensions", () => {
    expect(inferViewerKindFromName("playbook.html")).toBe("html");
    expect(inferViewerKindFromName("demo.HTM")).toBe("html");
    expect(inferViewerKindFromName("app.webbundle.zip")).toBe("web_bundle");
    expect(inferViewerKindFromName("app.bundle.zip")).toBe("web_bundle");
    expect(inferViewerKindFromName("notes.md")).toBe("markdown");
    expect(inferViewerKindFromName("readme.txt")).toBe("text");
    expect(inferViewerKindFromName("export.csv")).toBe("csv");
    expect(inferViewerKindFromName("data.tsv")).toBe("tsv");
    expect(inferViewerKindFromName("config.json")).toBe("json");
    expect(inferViewerKindFromName("spec.pdf")).toBe("pdf");
    expect(inferViewerKindFromName("photo.webp")).toBe("image");
    expect(inferViewerKindFromName("clip.mp3")).toBe("audio");
    expect(inferViewerKindFromName("demo.mp4")).toBe("video");
    expect(inferViewerKindFromName("archive.zip")).toBe("download_only");
    expect(inferViewerKindFromName("report.docx")).toBe("download_only");
    expect(inferViewerKindFromName("sheet.xlsx")).toBe("download_only");
    expect(inferViewerKindFromName("deck.pptx")).toBe("download_only");
    expect(inferViewerKindFromName("vector.svg")).toBe("download_only");
  });

  it("formats human-readable labels for all viewer kinds", () => {
    expect(getViewerKindLabel("html")).toBe("Interactive HTML");
    expect(getViewerKindLabel("web_bundle")).toBe("Web bundle");
    expect(getViewerKindLabel("markdown")).toBe("Markdown");
    expect(getViewerKindLabel("text")).toBe("Plain text");
    expect(getViewerKindLabel("csv")).toBe("CSV");
    expect(getViewerKindLabel("tsv")).toBe("TSV");
    expect(getViewerKindLabel("json")).toBe("JSON");
    expect(getViewerKindLabel("pdf")).toBe("PDF");
    expect(getViewerKindLabel("image")).toBe("Image");
    expect(getViewerKindLabel("audio")).toBe("Audio");
    expect(getViewerKindLabel("video")).toBe("Video");
    expect(getViewerKindLabel("download_only")).toBe("Download only");
  });

  it("deduplicates concurrent metadata requests and invalidates on replace", async () => {
    const postSpy = vi.spyOn(api, "post").mockResolvedValue({
      data: {
        attachmentId: "att-1",
        viewerKind: "html",
        revisionNumber: 1,
      },
    } as any);

    const [a, b] = await Promise.all([
      getFileViewerMetadata("att-1", "v1"),
      getFileViewerMetadata("att-1", "v1"),
    ]);
    const c = await getFileViewerMetadata("att-1", "v1");

    expect(a.attachmentId).toBe("att-1");
    expect(b.attachmentId).toBe("att-1");
    expect(c.attachmentId).toBe("att-1");
    expect(postSpy).toHaveBeenCalledTimes(1);

    invalidateFileViewerMetadataCache("att-1");
    await getFileViewerMetadata("att-1", "v1");
    expect(postSpy).toHaveBeenCalledTimes(2);
  });
});
