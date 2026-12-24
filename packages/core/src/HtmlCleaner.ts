import dns from "node:dns/promises";
import net from "node:net";
import { Data, Effect, Option } from "effect";
import { type HttpClient, HttpClientRequest } from "effect/http";
import { DOMParser } from "linkedom";
import { isPrivateIp } from "./WebSubHub.js";

export const EMAIL_CLIENT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";

const MAX_TRACKING_PIXELS_PER_EMAIL = 10;

const LAYOUT_CONTAINER_TAGS = new Set([
  "TABLE",
  "TBODY",
  "TFOOT",
  "TR",
  "TD",
  "DIV",
  "CENTER",
  "FIGURE",
]);

const LAYOUT_HTML_ATTRS = [
  "width",
  "bgcolor",
  "cellpadding",
  "cellspacing",
  "border",
  "valign",
] as const;

const MEDIA_OR_VOID_SELECTOR = "img, svg, video, audio, hr, iframe, input, button, canvas, picture";

// Invisible characters commonly used for email preheader padding
const INVISIBLE_TEXT_RE = /(?:\s|[\u00a0\u00ad\u200b-\u200f\u2060\ufeff]|\u034f)+/g;

interface MinimalNode {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly textContent: string | null;
  readonly parentNode: MinimalNode | null;
  readonly childNodes: Iterable<MinimalNode>;
  remove?: () => void;
  insertBefore?: (node: MinimalNode, ref: MinimalNode | null) => MinimalNode;
  appendChild?: (node: MinimalNode) => MinimalNode;
}

interface MinimalElement extends MinimalNode {
  readonly tagName: string;
  innerHTML: string;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  querySelector: (selector: string) => MinimalElement | null;
  querySelectorAll: (selector: string) => Iterable<MinimalElement>;
  closest?: (selector: string) => MinimalElement | null;
}

const parseStyleDeclarations = (
  style: string,
): Array<{ readonly prop: string; readonly value: string }> => {
  const out: Array<{ readonly prop: string; readonly value: string }> = [];
  for (const part of style.split(";")) {
    const colonIdx = part.indexOf(":");
    if (colonIdx === -1) continue;
    const prop = part.slice(0, colonIdx).trim().toLowerCase();
    const value = part.slice(colonIdx + 1).trim();
    if (prop.length > 0 && value.length > 0) {
      out.push({ prop, value });
    }
  }
  return out;
};

const parsePixelDimension = (raw: string | null | undefined): number | null => {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/!important$/i, "")
    .trim();
  const match = cleaned.match(/^(\d+(?:\.\d+)?)(?:px)?$/);
  if (!match?.[1]) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : null;
};

const getStyleValue = (
  decls: ReadonlyArray<{ readonly prop: string; readonly value: string }>,
  prop: string,
): string | undefined => {
  for (let i = decls.length - 1; i >= 0; i--) {
    if (decls[i]!.prop === prop) return decls[i]!.value;
  }
  return undefined;
};

const isHiddenElement = (el: MinimalElement): boolean => {
  const styleAttr = el.getAttribute("style");
  if (!styleAttr) return false;
  const decls = parseStyleDeclarations(styleAttr);
  const display = getStyleValue(decls, "display")
    ?.toLowerCase()
    .replace(/!important/g, "")
    .trim();
  if (display === "none") return true;

  const visibility = getStyleValue(decls, "visibility")
    ?.toLowerCase()
    .replace(/!important/g, "")
    .trim();
  if (visibility === "hidden") return true;

  const maxHeight = parsePixelDimension(getStyleValue(decls, "max-height"));
  const overflow = getStyleValue(decls, "overflow")
    ?.toLowerCase()
    .replace(/!important/g, "")
    .trim();
  if (maxHeight !== null && maxHeight === 0 && overflow === "hidden") {
    return true;
  }

  return false;
};

const isTrackingPixelImg = (img: MinimalElement): boolean => {
  const styleAttr = img.getAttribute("style") ?? "";
  const decls = parseStyleDeclarations(styleAttr);
  const width =
    parsePixelDimension(img.getAttribute("width")) ??
    parsePixelDimension(getStyleValue(decls, "width"));
  const height =
    parsePixelDimension(img.getAttribute("height")) ??
    parsePixelDimension(getStyleValue(decls, "height"));

  if (width !== null && height !== null && width <= 1 && height <= 1) {
    return true;
  }
  return false;
};

const pickBestBodyRoot = (doc: {
  readonly body: unknown;
  readonly documentElement: unknown;
  querySelectorAll: (selector: string) => Iterable<unknown>;
}): MinimalElement | null => {
  const bodies = Array.from(doc.querySelectorAll("body")) as Array<MinimalElement>;
  if (bodies.length > 0) {
    let best = bodies[0]!;
    let bestLen = best.innerHTML.length;
    for (let i = 1; i < bodies.length; i++) {
      const candidate = bodies[i]!;
      if (candidate.innerHTML.length > bestLen) {
        best = candidate;
        bestLen = candidate.innerHTML.length;
      }
    }
    return best;
  }
  return (doc.body ?? doc.documentElement) as MinimalElement | null;
};

export const extractTrackingPixelUrls = (html: string): ReadonlyArray<string> => {
  const wrapped = html.trim().toLowerCase().startsWith("<!doctype")
    ? html
    : `<!doctype html><html><body>${html}</body></html>`;
  const doc = new DOMParser().parseFromString(wrapped, "text/html");
  const root = pickBestBodyRoot(doc);
  if (!root) return [];

  const urls: Array<string> = [];
  const seen = new Set<string>();

  for (const img of root.querySelectorAll("img")) {
    if (!isTrackingPixelImg(img)) continue;
    const rawSrc = img.getAttribute("src")?.trim();
    if (!rawSrc) continue;
    try {
      const parsed = new URL(rawSrc);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (!seen.has(parsed.href)) {
        seen.add(parsed.href);
        urls.push(parsed.href);
        if (urls.length >= MAX_TRACKING_PIXELS_PER_EMAIL) break;
      }
    } catch {
      // Ignore relative or malformed URLs
    }
  }

  return urls;
};

const isAutoCenteringMargin = (prop: string, value: string): boolean => {
  const norm = value
    .toLowerCase()
    .replace(/!important/g, "")
    .trim();
  if (prop === "margin-left" || prop === "margin-right") {
    return norm === "auto";
  }
  if (prop === "margin") {
    return norm.includes("auto");
  }
  return false;
};

const stripLayoutInlineStyles = (styleAttr: string): string => {
  const decls = parseStyleDeclarations(styleAttr);
  const kept: Array<string> = [];
  for (const { prop, value } of decls) {
    if (
      prop === "width" ||
      prop === "min-width" ||
      prop === "max-width" ||
      prop.startsWith("mso-") ||
      prop === "-webkit-text-size-adjust" ||
      prop === "-ms-text-size-adjust" ||
      isAutoCenteringMargin(prop, value)
    ) {
      continue;
    }
    kept.push(`${prop}: ${value}`);
  }
  return kept.join("; ");
};

type Alignment = "left" | "center" | "right" | "justify";

const normalizeAlignment = (
  raw: string | null | undefined,
  isRtl: boolean,
): Alignment | undefined => {
  const value = raw
    ?.toLowerCase()
    .replace(/!important/g, "")
    .trim()
    .replace(/^-(?:webkit|moz)-/, "");
  switch (value) {
    case "left":
    case "right":
    case "center":
    case "justify":
      return value;
    case "middle":
      return "center";
    case "start":
      return isRtl ? "right" : "left";
    case "end":
      return isRtl ? "left" : "right";
    default:
      return undefined;
  }
};

const getCssAlignment = (el: MinimalElement, isRtl: boolean): Alignment | undefined =>
  normalizeAlignment(
    getStyleValue(parseStyleDeclarations(el.getAttribute("style") ?? ""), "text-align"),
    isRtl,
  );

/**
 * Makes text alignment explicit as `align` attributes before layout tables are unwrapped.
 *
 * Browsers reset alignment from `<center>` and `align` at each nested `<table>`, but let CSS
 * `text-align` inherit through it. Unwrapping a table removes that reset, so a cell whose table
 * blocked an outer alignment needs its own `align`. Attributes are used because common feed
 * readers (e.g. FreshRSS) drop inline styles but keep `align`.
 *
 * Returns the alignment to place on the replacement `<div>` for each layout table cell.
 */
const resolveCellAlignments = (
  root: MinimalElement,
  semanticTables: ReadonlySet<MinimalElement>,
): ReadonlyMap<MinimalElement, Alignment> => {
  const cellAlignments = new Map<MinimalElement, Alignment>();

  const visit = (
    node: MinimalElement,
    // Set only while the inherited alignment is one that a nested table would reset
    resettable: Alignment | undefined,
    // Alignment established by the enclosing table, tbody, or tr
    tableAlignment: Alignment | undefined,
    parentIsRtl: boolean,
  ): void => {
    for (const child of node.childNodes) {
      if (child.nodeType !== 1) continue;
      const el = child as MinimalElement;
      const tag = el.tagName.toUpperCase();
      const dir = el.getAttribute("dir")?.toLowerCase();
      const isRtl = dir === "rtl" || (dir !== "ltr" && parentIsRtl);
      const css = getCssAlignment(el, isRtl);

      if (tag === "TABLE") {
        if (semanticTables.has(el)) continue;
        const reset = resettable === undefined ? undefined : isRtl ? "right" : "left";
        // On a table, `align` positions the table itself; left/right would float it
        if (normalizeAlignment(el.getAttribute("align"), isRtl) !== "center") {
          el.removeAttribute("align");
        }
        visit(el, undefined, css ?? reset, isRtl);
        continue;
      }

      const isContainer = LAYOUT_CONTAINER_TAGS.has(tag);
      const legacy =
        tag === "CENTER"
          ? "center"
          : isContainer
            ? normalizeAlignment(el.getAttribute("align"), isRtl)
            : undefined;
      const own = css ?? legacy;
      if (isContainer && own !== undefined) {
        el.setAttribute("align", own);
      }

      const nextResettable = css !== undefined ? undefined : (legacy ?? resettable);
      if (tag === "TBODY" || tag === "TR") {
        visit(el, nextResettable, own ?? tableAlignment, isRtl);
        continue;
      }
      if (tag === "TD") {
        const alignment = own ?? tableAlignment;
        if (alignment !== undefined) cellAlignments.set(el, alignment);
      }
      visit(el, nextResettable, undefined, isRtl);
    }
  };

  visit(root, undefined, undefined, root.getAttribute("dir")?.toLowerCase() === "rtl");
  return cellAlignments;
};

const isSemanticDataTable = (table: MinimalElement): boolean =>
  table.querySelector("th, thead, caption, tfoot") !== null;

const getDirectTableRows = (table: MinimalElement): Array<MinimalElement> => {
  const rows: Array<MinimalElement> = [];
  for (const child of table.childNodes) {
    if (child.nodeType !== 1) continue;
    const el = child as MinimalElement;
    const tag = el.tagName?.toUpperCase();
    if (tag === "TR") {
      rows.push(el);
    } else if (tag === "TBODY") {
      for (const grandChild of el.childNodes) {
        if (grandChild.nodeType !== 1) continue;
        const gEl = grandChild as MinimalElement;
        if (gEl.tagName?.toUpperCase() === "TR") {
          rows.push(gEl);
        }
      }
    }
  }
  return rows;
};

const getDirectRowCells = (row: MinimalElement): Array<MinimalElement> => {
  const cells: Array<MinimalElement> = [];
  for (const child of row.childNodes) {
    if (child.nodeType !== 1) continue;
    const el = child as MinimalElement;
    const tag = el.tagName?.toUpperCase();
    if (tag === "TD" || tag === "TH") {
      cells.push(el);
    }
  }
  return cells;
};

const isEmptyCell = (cell: MinimalElement): boolean => {
  if (cell.querySelector(MEDIA_OR_VOID_SELECTOR) !== null) return false;
  const text = (cell.textContent ?? "").replace(INVISIBLE_TEXT_RE, "");
  return text.length === 0;
};

const removeCommentNodes = (node: MinimalNode): void => {
  const children = Array.from(node.childNodes);
  for (const child of children) {
    if (child.nodeType === 8) {
      child.remove?.();
    } else if (child.nodeType === 1) {
      removeCommentNodes(child);
    }
  }
};

export const stripEmailWrapperFormatting = (html: string): string => {
  const wrapped = html.trim().toLowerCase().startsWith("<!doctype")
    ? html
    : `<!doctype html><html><body>${html}</body></html>`;
  const doc = new DOMParser().parseFromString(wrapped, "text/html");
  const root = pickBestBodyRoot(doc);
  if (!root) return html;

  // 1. Remove non-body metadata/style/script tags that shouldn't live inside Atom HTML fragments
  for (const el of Array.from(root.querySelectorAll("style, script, meta, link, title"))) {
    el.remove?.();
  }

  // 2. Remove HTML comments (including Outlook <!--[if mso]> conditionals)
  removeCommentNodes(root);

  // 3. Remove hidden preheader elements that contain no <img>
  //    (elements with <img> are preserved so tracking pixels aren't silently dropped)
  for (const el of Array.from(root.querySelectorAll("[style]"))) {
    if (!el.parentNode) continue;
    if (isHiddenElement(el) && el.querySelector("img") === null) {
      el.remove?.();
    }
  }

  // 4. Identify semantic data tables so we never strip or unwrap them
  const semanticTables = new Set<MinimalElement>();
  for (const table of Array.from(root.querySelectorAll("table"))) {
    if (isSemanticDataTable(table)) {
      semanticTables.add(table);
    }
  }

  const isInsideSemanticTable = (el: MinimalElement): boolean => {
    let cur: MinimalNode | null = el;
    while (cur && cur !== root) {
      if (cur.nodeType === 1 && semanticTables.has(cur as MinimalElement)) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  };

  const cellAlignments = resolveCellAlignments(root, semanticTables);

  // 5. Strip fixed-width & email-client layout attributes/styles from non-data layout containers
  for (const el of Array.from(
    root.querySelectorAll("table, tbody, tfoot, tr, td, div, center, figure"),
  )) {
    if (!LAYOUT_CONTAINER_TAGS.has(el.tagName?.toUpperCase())) continue;
    if (isInsideSemanticTable(el)) continue;

    for (const attr of LAYOUT_HTML_ATTRS) {
      el.removeAttribute(attr);
    }

    const styleAttr = el.getAttribute("style");
    if (styleAttr !== null) {
      const cleaned = stripLayoutInlineStyles(styleAttr);
      if (cleaned.length > 0) {
        el.setAttribute("style", cleaned);
      } else {
        el.removeAttribute("style");
      }
    }
  }

  // 6. Conservatively unwrap unambiguous layout tables (innermost-first)
  const tables = Array.from(root.querySelectorAll("table")).toReversed();
  for (const table of tables) {
    if (!table.parentNode) continue;
    if (semanticTables.has(table) || isSemanticDataTable(table)) continue;

    const rows = getDirectTableRows(table);
    const nonEmptyCells: Array<MinimalElement> = [];
    let canUnwrap = true;

    for (const row of rows) {
      const cells = getDirectRowCells(row);
      const populated = cells.filter((cell) => !isEmptyCell(cell));
      if (populated.length > 1) {
        canUnwrap = false;
        break;
      }
      if (populated.length === 1) {
        nonEmptyCells.push(populated[0]!);
      }
    }

    if (!canUnwrap) continue;

    const parent = table.parentNode;
    for (const cell of nonEmptyCells) {
      const div = doc.createElement("div", undefined) as unknown as MinimalElement;
      const cellStyle = cell.getAttribute("style");
      if (cellStyle) {
        div.setAttribute("style", cellStyle);
      }
      const alignment = cellAlignments.get(cell);
      if (alignment !== undefined) {
        div.setAttribute("align", alignment);
      }
      for (const child of Array.from(cell.childNodes)) {
        div.appendChild?.(child);
      }
      parent.insertBefore?.(div, table);
    }
    table.remove?.();
  }

  const cleaned = root.innerHTML.trim();
  return cleaned.length > 0 || html.trim().length === 0 ? cleaned : html;
};

class PixelDnsLookupError extends Data.TaggedError("PixelDnsLookupError")<{
  readonly host: string;
  readonly cause: unknown;
}> {}

const isSafeExternalPixelUrl = (
  rawUrl: string,
  ownHostname: string,
): Effect.Effect<boolean, never> =>
  Effect.gen(function* () {
    const parsedOpt = yield* Effect.option(Effect.try(() => new URL(rawUrl)));
    if (Option.isNone(parsedOpt)) {
      return false;
    }
    const parsed = parsedOpt.value;
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }

    const rawHost = parsed.hostname.toLowerCase();
    const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;

    if (
      host === ownHostname.toLowerCase() ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local")
    ) {
      return false;
    }

    if (net.isIP(host) !== 0) {
      return !isPrivateIp(host);
    }

    const resolved = yield* Effect.tryPromise({
      try: () => dns.lookup(host, { all: true }),
      catch: (cause) => new PixelDnsLookupError({ host, cause }),
    }).pipe(Effect.catch(() => Effect.succeed([] as const)));

    if (resolved.length === 0 || resolved.some((r) => isPrivateIp(r.address))) {
      return false;
    }

    return true;
  });

export const fetchTrackingPixels = (params: {
  readonly urls: ReadonlyArray<string>;
  readonly ownHostname: string;
  readonly httpClient: HttpClient.HttpClient;
}): Effect.Effect<void, never> =>
  Effect.forEach(
    params.urls.slice(0, MAX_TRACKING_PIXELS_PER_EMAIL),
    (url) =>
      Effect.gen(function* () {
        const safe = yield* isSafeExternalPixelUrl(url, params.ownHostname);
        if (!safe) {
          yield* Effect.logDebug("Skipped disallowed tracking pixel URL").pipe(
            Effect.annotateLogs({ url }),
          );
          return;
        }

        const req = HttpClientRequest.get(url).pipe(
          HttpClientRequest.setHeader("user-agent", EMAIL_CLIENT_USER_AGENT),
          HttpClientRequest.setHeader(
            "accept",
            "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          ),
        );

        const res = yield* params.httpClient.execute(req).pipe(Effect.timeout("5 seconds"));

        yield* Effect.logDebug("Fetched tracking pixel").pipe(
          Effect.annotateLogs({ url, status: res.status }),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Tracking pixel fetch failed").pipe(
            Effect.annotateLogs({ url, cause: String(cause) }),
          ),
        ),
      ),
    { concurrency: 4 },
  ).pipe(Effect.asVoid);
