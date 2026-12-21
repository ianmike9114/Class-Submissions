// Extracts the file ID from a Drive file link, or null if it isn't one.
// Shared by toEmbedUrl() (iframe preview) and js/gemini.js (fetching the
// actual image bytes for vision input on "image" assignments).
// Matches /file/d/<id>, /open?id=<id> (what `rclone link` returns) and
// /uc?...id=<id>. Folder links return null so they reach the folder branch.
export function extractDriveFileId(link) {
  if (typeof link !== "string" || !/drive\.google\.com\//.test(link)) return null;
  if (/drive\.google\.com\/drive\//.test(link)) return null;
  const file = link.match(/drive\.google\.com\/file\/d\/([^/?#]+)/);
  if (file) return file[1];
  const q = link.match(/drive\.google\.com\/(?:open|uc)\?(?:[^#]*&)?id=([\w-]+)/);
  return q ? q[1] : null;
}

// Best-effort: turn a submission link into an iframe-able preview URL.
// Returns null when the link type doesn't embed cleanly (e.g. a GitHub
// Gist) - callers should fall back to a plain <a href> in that case.
export function toEmbedUrl(link) {
  if (!link) return null;

  const driveId = extractDriveFileId(link);
  if (driveId) return `https://drive.google.com/file/d/${driveId}/preview`;

  // A folder link (the standard way to share multiple files at once) -
  // #grid gives a thumbnail grid, better than #list for image/PDF worksheets.
  const folder = link.match(/drive\.google\.com\/drive\/folders\/([^/?#]+)/);
  if (folder) return `https://drive.google.com/embeddedfolderview?id=${folder[1]}#grid`;

  const doc = link.match(/docs\.google\.com\/(document|presentation|spreadsheets)\/d\/([^/]+)/);
  if (doc) return `https://docs.google.com/${doc[1]}/d/${doc[2]}/preview`;

  const ytWatch = link.match(/youtube\.com\/watch\?v=([\w-]+)/);
  if (ytWatch) return `https://www.youtube.com/embed/${ytWatch[1]}`;

  const ytShort = link.match(/youtu\.be\/([\w-]+)/);
  if (ytShort) return `https://www.youtube.com/embed/${ytShort[1]}`;

  const codepen = link.match(/codepen\.io\/([^/]+)\/pen\/([^/?#]+)/);
  if (codepen) return `https://codepen.io/${codepen[1]}/embed/${codepen[2]}?default-tab=result`;

  return null;
}

// Direct-download URL for a teacher's lesson file, so a student can save it
// while they have signal and read it offline. Only single Drive files and
// Google Docs/Slides/Sheets (exported as PDF) - folders, YouTube and other
// links return null (no Download button). The file must already be shared
// "anyone with link", same as for the inline preview.
export function toDownloadUrl(link) {
  if (!link) return null;

  const driveId = extractDriveFileId(link);
  if (driveId) return `https://drive.google.com/uc?export=download&id=${driveId}`;

  const doc = link.match(/docs\.google\.com\/(document|presentation|spreadsheets)\/d\/([^/?#]+)/);
  if (doc) {
    const [, kind, id] = doc;
    if (kind === "presentation") return `https://docs.google.com/presentation/d/${id}/export/pdf`;
    return `https://docs.google.com/${kind}/d/${id}/export?format=pdf`;
  }

  return null;
}

// Print-ready view of a module file. Browsers block cross-origin printing, so
// we open Drive's viewer (has a print icon, renders .docx as PDF) or the Docs
// PDF export; the teacher presses the printer icon / Ctrl+P there.
export function toPrintUrl(link) {
  if (!link) return null;

  const driveId = extractDriveFileId(link);
  if (driveId) return `https://drive.google.com/file/d/${driveId}/view`;

  if (/docs\.google\.com\/(document|presentation|spreadsheets)\/d\//.test(link)) return toDownloadUrl(link);

  return null;
}

// Scan a free-text string for the first URL that toEmbedUrl() can embed.
// Teachers routinely paste a Drive/Docs/Slides/YouTube link straight into
// an assignment's instructions text (not the dedicated "Instructions file"
// field), where it would otherwise render as plain, click-through text -
// this pulls it out so the caller can show the material inline instead.
export function extractFirstEmbeddableUrl(text) {
  if (!text) return null;
  const urls = text.match(/https?:\/\/[^\s<>"')]+/g);
  if (!urls) return null;
  for (const url of urls) {
    if (toEmbedUrl(url)) return url;
  }
  return null;
}

// Standard inline-preview block for a link: an <iframe> when the link
// embeds (toEmbedUrl() != null), otherwise a plain <a href> plus the
// Android "Open in Chrome" escape hatch. Centralizes the iframe-or-link
// fallback each call site used to hand-write. `variant` adds an extra
// sizing class on the iframe ("material" => the taller reading pane used
// for lesson material, "" => the default 400px box); `label` names the
// plain-link fallback.
export function embedBlockFor(link, { variant = "", label = "Open file", bare = false } = {}) {
  if (!link) return "";
  // Only http(s) links may become clickable; a stored javascript: link shows as plain text.
  if (!/^https?:\/\//i.test(String(link).trim())) return `<div class="muted">Link not shown (it must start with http:// or https://).</div>`;
  link = String(link).trim().replace(/"/g, "&quot;");
  const embed = toEmbedUrl(link);
  // iPhone/iPad: Safari (every iOS browser is WebKit) blocks Google's cookies
  // inside our page, so Drive's /preview frame often shows "Couldn't preview
  // file" (seen in the field, mostly uploaded .docx/.pptx and big PDFs) and we
  // can't detect it. For a single Drive file, show a first-page picture plus a
  // big Open button instead. Protected (bare) files keep the iframe - no link
  // may be handed out. Docs/Slides/Sheets, folders, YouTube keep the iframe.
  const iosDriveId = !bare && isIOS() ? extractDriveFileId(link) : null;
  if (iosDriveId) return iosFileCard(link, iosDriveId);
  if (embed) {
    const cls = variant ? `submission-preview ${variant}` : "submission-preview";
    // bare = protected file: the iframe only, no link that hands out the raw file.
    if (bare) return `<iframe src="${embed}" class="${cls}"></iframe>`;
    // The iframe shows an empty gray box (no error the page can detect) when
    // the file isn't shared "Anyone with the link" or the browser blocks
    // Google's viewer (Brave Shields, strict tracking protection) - so
    // always give a plain way to open it directly.
    return `<iframe src="${embed}" class="${cls}"></iframe>
      <div class="muted embed-fallback">Blank box? <a href="${link}" target="_blank" rel="noopener">Open in new tab</a>${openInChromeButton(link)} - the file must be shared "Anyone with the link can view".</div>`;
  }
  if (bare) return `<div class="muted">This file can't be shown here. Ask your teacher for it.</div>`;
  return `<div class="muted"><a href="${link}" target="_blank" rel="noopener">${label}</a>${openInChromeButton(link)}</div>`;
}

// iPhone, iPod or iPad. iPadOS 13+ reports a Mac user agent, so a "Macintosh"
// with a touch screen counts too (real Macs have no touch points).
export function isIOS() {
  const nav = typeof navigator !== "undefined" ? navigator : null;
  if (!nav) return false;
  const ua = nav.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return /Macintosh/i.test(ua) && (nav.maxTouchPoints || 0) > 1;
}

// True when embedBlockFor() would show the iPhone tap-to-open card for this
// link (so callers can skip their own duplicate "Open it directly" line).
export function usesIosFileCard(link) {
  return !!link && isIOS() && !!extractDriveFileId(link);
}

// The iPhone card: Drive's thumbnail endpoint (works for "Anyone with the link"
// files without cookies) as a first-page picture, hidden if it fails, and one
// big Open button. The id is from extractDriveFileId's [\w-] / [^/?#] match.
function iosFileCard(link, id) {
  const thumb = `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w1000`;
  return `<div class="ios-file-card">
      <a href="${link}" target="_blank" rel="noopener" class="ios-file-thumb"><img src="${thumb}" alt="First page of the file" loading="lazy" onerror="this.parentNode.remove()"></a>
      <a href="${link}" target="_blank" rel="noopener" class="button ios-file-open">&#128196; Open the file</a>
      <div class="muted">On iPhone, the file opens in Google Drive. Tap the button to read it.</div>
    </div>`;
}

// Android-only escape hatch for links that don't embed (toEmbedUrl() above
// returned null, so the caller fell back to a plain <a target="_blank">) -
// on some Android phones the OS hands that tap to whatever app claims the
// file type instead of Chrome (seen in the field: a "Document Viewer" app
// that can't parse it), with no in-page error. intent:// with an explicit
// package forces Chrome specifically. No iOS equivalent exists (Apple gives
// pages no way to pick the handler), so this renders nothing there.
export function openInChromeButton(url) {
  if (!/Android/i.test(navigator.userAgent || "")) return "";
  const bare = url.replace(/^https?:\/\//, "");
  return ` <button type="button" class="secondary open-in-chrome" data-open-chrome-bare="${encodeURIComponent(bare)}">Open in Chrome</button>`;
}

export function wireOpenInChromeButtons(container) {
  container.addEventListener("click", (e) => {
    const b = e.target.closest("[data-open-chrome-bare]");
    if (!b) return;
    const bare = decodeURIComponent(b.dataset.openChromeBare);
    window.location.href = `intent://${bare}#Intent;scheme=https;package=com.android.chrome;end`;
  });
}
