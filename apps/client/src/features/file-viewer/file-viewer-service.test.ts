import { describe, it, expect } from "vitest";
import {
  getViewerKindLabel,
  inferViewerKindFromName,
} from "./file-viewer-service";

describe("file-viewer-service helpers", () => {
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
});
