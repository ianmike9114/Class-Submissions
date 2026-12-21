// Unit tests for js/embed.js - the link -> embeddable-URL parsing that decides
// whether a student/teacher sees a submission inline or as a plain link. A
// silent break here quietly degrades every embed in the app, so it's the
// highest-value pure module to lock down.
//
// Pure, no Firebase, no DOM. openInChromeButton() reads navigator.userAgent,
// which we stub per-case.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  extractDriveFileId,
  toEmbedUrl,
  toDownloadUrl,
  extractFirstEmbeddableUrl,
  embedBlockFor,
  openInChromeButton,
  isIOS,
  usesIosFileCard,
} from "../../js/embed.js";

describe("extractDriveFileId", () => {
  it("pulls the id from a Drive file link", () => {
    expect(
      extractDriveFileId("https://drive.google.com/file/d/ABC123xyz/view?usp=sharing")
    ).toBe("ABC123xyz");
  });

  it("returns null for a non-Drive link", () => {
    expect(extractDriveFileId("https://example.com/foo")).toBeNull();
  });

  it("pulls the id from open?id= and uc?...id= links", () => {
    expect(extractDriveFileId("https://drive.google.com/open?id=1AbC_d-9")).toBe("1AbC_d-9");
    expect(extractDriveFileId("https://drive.google.com/uc?export=download&id=1AbC_d-9")).toBe("1AbC_d-9");
    expect(extractDriveFileId("https://drive.google.com/uc?id=1AbC_d-9&export=view")).toBe("1AbC_d-9");
  });

  it("returns null for folder links and embeds open?id= as a preview", () => {
    expect(extractDriveFileId("https://drive.google.com/drive/folders/FOLD1")).toBeNull();
    expect(toEmbedUrl("https://drive.google.com/drive/folders/FOLD1")).toContain("embeddedfolderview?id=FOLD1");
    expect(toEmbedUrl("https://drive.google.com/open?id=1AbC_d-9")).toBe("https://drive.google.com/file/d/1AbC_d-9/preview");
  });

  it("returns null (no throw) for null/undefined input", () => {
    expect(extractDriveFileId(null)).toBeNull();
    expect(extractDriveFileId(undefined)).toBeNull();
  });
});

describe("toEmbedUrl", () => {
  it("returns null for empty input", () => {
    expect(toEmbedUrl("")).toBeNull();
    expect(toEmbedUrl(null)).toBeNull();
  });

  it("embeds a Drive file as /preview", () => {
    expect(toEmbedUrl("https://drive.google.com/file/d/FILE1/view")).toBe(
      "https://drive.google.com/file/d/FILE1/preview"
    );
  });

  it("embeds a Drive folder as a #grid thumbnail view", () => {
    expect(
      toEmbedUrl("https://drive.google.com/drive/folders/FOLDER1?usp=sharing")
    ).toBe("https://drive.google.com/embeddedfolderview?id=FOLDER1#grid");
  });

  it("embeds Google Docs / Slides / Sheets as /preview keeping the type", () => {
    expect(toEmbedUrl("https://docs.google.com/document/d/DOC1/edit")).toBe(
      "https://docs.google.com/document/d/DOC1/preview"
    );
    expect(
      toEmbedUrl("https://docs.google.com/presentation/d/PRES1/edit#slide=1")
    ).toBe("https://docs.google.com/presentation/d/PRES1/preview");
    expect(
      toEmbedUrl("https://docs.google.com/spreadsheets/d/SHEET1/edit")
    ).toBe("https://docs.google.com/spreadsheets/d/SHEET1/preview");
  });

  it("embeds a YouTube watch URL and a youtu.be short URL", () => {
    expect(toEmbedUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(
      "https://www.youtube.com/embed/dQw4w9WgXcQ"
    );
    expect(toEmbedUrl("https://youtu.be/dQw4w9WgXcQ")).toBe(
      "https://www.youtube.com/embed/dQw4w9WgXcQ"
    );
  });

  it("embeds a CodePen pen with the result tab", () => {
    expect(toEmbedUrl("https://codepen.io/jdoe/pen/abcDEF")).toBe(
      "https://codepen.io/jdoe/embed/abcDEF?default-tab=result"
    );
  });

  it("returns null for a link that doesn't embed cleanly (GitHub Gist)", () => {
    expect(toEmbedUrl("https://gist.github.com/jdoe/123abc")).toBeNull();
  });
});

describe("extractFirstEmbeddableUrl", () => {
  it("finds the first embeddable URL inside free text", () => {
    const text =
      "See the notes and this https://gist.github.com/x/1 then watch https://youtu.be/VID9 ok";
    expect(extractFirstEmbeddableUrl(text)).toBe("https://youtu.be/VID9");
  });

  it("returns null when no URL is embeddable", () => {
    expect(
      extractFirstEmbeddableUrl("just plain text, no links here")
    ).toBeNull();
    expect(extractFirstEmbeddableUrl("")).toBeNull();
  });
});

describe("embedBlockFor", () => {
  // embedBlockFor's plain-link fallback calls openInChromeButton, which reads
  // navigator.userAgent. In a real browser navigator always exists; under Node
  // it only exists on v21+, so stub a non-Android UA to keep this deterministic
  // across Node versions (the button is Android-only, so it stays absent here).
  beforeEach(() => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0)" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns an iframe for an embeddable link", () => {
    const html = embedBlockFor("https://youtu.be/VID9");
    expect(html).toContain("<iframe");
    expect(html).toContain("https://www.youtube.com/embed/VID9");
    expect(html).toContain('class="submission-preview"');
  });

  it("adds the variant class when given one", () => {
    const html = embedBlockFor("https://youtu.be/VID9", { variant: "material" });
    expect(html).toContain('class="submission-preview material"');
  });

  it("falls back to a plain link (with the given label) for non-embeddable links", () => {
    const html = embedBlockFor("https://gist.github.com/x/1", { label: "Open gist" });
    expect(html).toContain("<a href=");
    expect(html).toContain("Open gist");
    expect(html).not.toContain("<iframe");
  });

  it("iPhone: a Drive file gets the picture + Open card, not the iframe", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" });
    const link = "https://drive.google.com/file/d/ABC123/view?usp=sharing";
    const html = embedBlockFor(link, { variant: "material" });
    expect(html).not.toContain("<iframe");
    expect(html).toContain("ios-file-card");
    expect(html).toContain("drive.google.com/thumbnail?id=ABC123");
    expect(html).toContain(`href="${link}"`);
    expect(usesIosFileCard(link)).toBe(true);
  });

  it("iPhone: Docs links and protected Drive files keep the iframe", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" });
    expect(embedBlockFor("https://docs.google.com/document/d/DOC1/edit")).toContain("<iframe");
    const bare = embedBlockFor("https://drive.google.com/file/d/ABC123/view", { bare: true });
    expect(bare).toContain("<iframe");
    expect(bare).not.toContain("ios-file-card");
    expect(usesIosFileCard("https://docs.google.com/document/d/DOC1/edit")).toBe(false);
  });

  it("isIOS: iPadOS (Mac UA + touch) yes, real Mac and Android no", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 5 });
    expect(isIOS()).toBe(true);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 });
    expect(isIOS()).toBe(false);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 14)" });
    expect(isIOS()).toBe(false);
    expect(embedBlockFor("https://drive.google.com/file/d/ABC123/view")).toContain("<iframe");
  });

  it("returns empty string for no link", () => {
    expect(embedBlockFor("")).toBe("");
    expect(embedBlockFor(null)).toBe("");
  });

  // Protected files (assignment.protectFile): iframe only, nothing that hands
  // out the raw file.
  it("bare: embeddable link gives only the iframe, no open/download links", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 13)" });
    const html = embedBlockFor("https://drive.google.com/file/d/ABC/view", { variant: "material", bare: true });
    expect(html).toContain('<iframe src="https://drive.google.com/file/d/ABC/preview"');
    expect(html).toContain("submission-preview material");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("Open in Chrome");
    expect(html).not.toContain("Blank box");
  });
  it("bare: non-embeddable link shows no href, only a short message", () => {
    const html = embedBlockFor("https://gist.github.com/x/1", { bare: true });
    expect(html).not.toContain("gist.github.com");
    expect(html).not.toContain("<a ");
    expect(html).toContain("Ask your teacher");
  });
  it("bare: empty link still returns an empty string", () => {
    expect(embedBlockFor("", { bare: true })).toBe("");
  });
});

describe("openInChromeButton (UA-dependent)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders nothing off Android", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone)" });
    expect(openInChromeButton("https://example.com/x")).toBe("");
  });

  it("renders an Open-in-Chrome button on Android", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 13)" });
    const html = openInChromeButton("https://example.com/x");
    expect(html).toContain("Open in Chrome");
    expect(html).toContain("data-open-chrome-bare=");
    // the scheme is stripped before it's stored (re-added as intent:// on click)
    expect(html).toContain(encodeURIComponent("example.com/x"));
  });
});

describe("toDownloadUrl", () => {
  it("turns a Drive file link into a direct download", () => {
    expect(toDownloadUrl("https://drive.google.com/file/d/ABC123/view?usp=sharing"))
      .toBe("https://drive.google.com/uc?export=download&id=ABC123");
  });
  it("exports Google Docs and Sheets as PDF", () => {
    expect(toDownloadUrl("https://docs.google.com/document/d/DOC1/edit"))
      .toBe("https://docs.google.com/document/d/DOC1/export?format=pdf");
    expect(toDownloadUrl("https://docs.google.com/spreadsheets/d/SH1/edit#gid=0"))
      .toBe("https://docs.google.com/spreadsheets/d/SH1/export?format=pdf");
  });
  it("exports Google Slides as PDF", () => {
    expect(toDownloadUrl("https://docs.google.com/presentation/d/PR1/edit?usp=sharing"))
      .toBe("https://docs.google.com/presentation/d/PR1/export/pdf");
  });
  it("returns null for folders, YouTube, other links and empty input", () => {
    expect(toDownloadUrl("https://drive.google.com/drive/folders/F1")).toBeNull();
    expect(toDownloadUrl("https://www.youtube.com/watch?v=xyz")).toBeNull();
    expect(toDownloadUrl("https://gist.github.com/a/b")).toBeNull();
    expect(toDownloadUrl("")).toBeNull();
    expect(toDownloadUrl(null)).toBeNull();
  });
});

describe("embedBlockFor unsafe links", () => {
  it("never renders a javascript: link as a clickable href", () => {
    const html = embedBlockFor("javascript:alert(1)");
    expect(html).not.toMatch(/href=/i);
  });
  it("escapes a double quote so a link cannot break out of the href", () => {
    const html = embedBlockFor('https://example.com/x" onmouseover="alert(1)');
    expect(html).not.toContain('" onmouseover=');
  });
});
