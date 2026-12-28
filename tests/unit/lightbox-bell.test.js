// Keyboard and screen-reader behaviour of the photo lightbox and the bell.
// The functions are lifted out of the source, as in html-escaping.test.js.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { parseAst } from "rollup/parseAst";

const src = (f) => readFileSync(new URL(`../../js/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
function lift(file, name, deps) {
  const m = src(file).match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`));
  if (!m) throw new Error(`${name} not found in js/${file}`);
  return new Function(...Object.keys(deps), `${m[0]}; return ${name};`)(...Object.values(deps));
}

function fakeElement() {
  const classes = new Set();
  const attrs = {};
  return {
    attrs,
    focused: 0,
    isConnected: true,
    focus() { this.focused++; },
    setAttribute(k, v) { attrs[k] = v; },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
    },
  };
}

describe.each(["teacher.js", "student.js"])("photo lightbox in %s", (file) => {
  function setup() {
    const boxes = {
      "photo-lightbox": fakeElement(),
      "photo-lightbox-img": fakeElement(),
      "photo-lightbox-close": fakeElement(),
    };
    boxes["photo-lightbox"].classList.add("hidden");
    const deps = { el: (id) => boxes[id], document: { getElementById: (id) => boxes[id] } };
    const close = lift(file, "closePhotoLightbox", deps);
    return {
      box: boxes["photo-lightbox"],
      button: boxes["photo-lightbox-close"],
      open: lift(file, "openPhotoLightbox", deps),
      close,
      key: lift(file, "onPhotoLightboxKey", { ...deps, closePhotoLightbox: close }),
    };
  }

  it("focuses the close button on open and the photo again on close", () => {
    const { box, button, open, close } = setup();
    const thumb = fakeElement();
    open("data:x", "page 1", thumb);
    expect(box.classList.contains("hidden")).toBe(false);
    expect(button.focused).toBe(1);
    close();
    expect(box.classList.contains("hidden")).toBe(true);
    expect(thumb.focused).toBe(1);
  });

  it("closes on Escape only while open", () => {
    const { box, open, key } = setup();
    const thumb = fakeElement();
    key({ key: "Escape" });
    open("data:x", "page 1", thumb);
    key({ key: "Enter" });
    expect(box.classList.contains("hidden")).toBe(false);
    key({ key: "Escape" });
    key({ key: "Escape" });
    expect(box.classList.contains("hidden")).toBe(true);
    expect(thumb.focused).toBe(1);
  });

  it("leaves a photo that is gone from the page alone", () => {
    const { open, close } = setup();
    const thumb = fakeElement();
    open("data:x", "page 1", thumb);
    thumb.isConnected = false;
    close();
    expect(thumb.focused).toBe(0);
  });

  it("remembers the clicked photo button", () => {
    const code = src(file);
    const handler = parseAst(code).body.map((n) => code.slice(n.start, n.end))
      .find((t) => t.startsWith(`document.addEventListener("click"`) && t.includes("[data-photo-src]"));
    let onClick;
    const calls = [];
    new Function("document", "openPhotoLightbox", handler)(
      { addEventListener: (_type, fn) => { onClick = fn; } }, (...args) => calls.push(args));
    const btn = { dataset: { photoSrc: "data:x" }, title: "page 1" };
    onClick({ target: { closest: (sel) => (sel === "[data-photo-src]" ? btn : null) } });
    onClick({ target: { closest: () => null } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(["data:x", "page 1", btn]);
    expect(calls[0][2]).toBe(btn);
  });

  it("is wired to the keyboard", () => {
    expect(src(file)).toContain(`document.addEventListener("keydown", onPhotoLightboxKey);`);
  });
});

describe("notification bell", () => {
  async function refresh(totalCount) {
    const boxes = { "notif-bell": fakeElement(), "notif-count": fakeElement() };
    const run = lift("teacher.js", "refreshNotifications", {
      getNotifications: async () => ({ totalCount }),
      lastNotifications: {},
      el: (id) => boxes[id],
    });
    await run();
    return boxes["notif-bell"].attrs["aria-label"];
  }

  it("says how many are unread", async () => {
    expect(await refresh(3)).toBe("Notifications, 3 unread");
    expect(await refresh(0)).toBe("Notifications");
  });

  it("hides the icon and the number from screen readers", () => {
    const html = readFileSync(new URL("../../teacher.html", import.meta.url), "utf8");
    const bell = html.match(/<button[^>]*id="notif-bell"[\s\S]*?<\/button>/)[0];
    expect(bell).toContain('<span aria-hidden="true">&#128276;</span>');
    expect(bell).toMatch(/<span id="notif-count"[^>]*aria-hidden="true"/);
  });
});
