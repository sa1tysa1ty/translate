// Text extraction in the browser, so the server and the API never see the file.
//   PDF  -> pdf.js (vendor/pdf.min.mjs), one entry per page, with page labels
//   EPUB -> JSZip (vendor/jszip.min.js), one entry per chapter in reading order
import * as pdfjs from "./vendor/pdf.min.mjs";
pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.min.mjs", import.meta.url).href;

// ---------------- PDF ----------------

export async function extractPdf(file, onProgress) {
  const task = pdfjs.getDocument({ data: await file.arrayBuffer() });
  const pdf = await task.promise;
  let labels = null;
  try { labels = await pdf.getPageLabels(); } catch { /* no labels */ }
  const pages = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const tc = await page.getTextContent();
    pages.push({ n, label: (labels && labels[n - 1]) || String(n), text: pageText(tc.items) });
    page.cleanup();
    if (onProgress && (n % 5 === 0 || n === pdf.numPages)) onProgress(n, pdf.numPages);
  }
  await task.destroy();
  return pages;
}

// Rebuild lines from positioned text items, then paragraphs from vertical gaps.
function pageText(items) {
  const lines = [];
  let cur = null;
  for (const it of items) {
    if (!("str" in it)) continue;
    const y = it.transform[5];
    const h = Math.abs(it.transform[3]) || it.height || 10;
    if (!cur || Math.abs(y - cur.y) > h * 0.5) {
      if (cur) lines.push(cur);
      cur = { y, h, text: it.str };
    } else {
      const needsSpace = cur.text && !/\s$/.test(cur.text) && it.str && !/^\s/.test(it.str);
      cur.text += (needsSpace && it.str.length > 0 && cur.lastEnd !== undefined && it.transform[4] - cur.lastEnd > h * 0.15 ? " " : "") + it.str;
    }
    cur.lastEnd = it.transform[4] + (it.width || 0);
    if (it.hasEOL) { lines.push(cur); cur = null; }
  }
  if (cur) lines.push(cur);

  const clean = lines.map((l) => ({ ...l, text: l.text.replace(/\s+/g, " ").trim() })).filter((l) => l.text);
  // Drop bare page numbers (running folios); headers are left for the reader to check.
  const body = clean.filter((l) => !/^[\divxlcIVXLC]{1,6}$/.test(l.text));
  if (!body.length) return "";

  // Typical line spacing on this page = median gap between consecutive lines.
  const gaps = [];
  for (let i = 1; i < body.length; i++) { const g = body[i - 1].y - body[i].y; if (g > 0) gaps.push(g); }
  gaps.sort((a, b) => a - b);
  const typical = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;

  let out = body[0].text;
  for (let i = 1; i < body.length; i++) {
    const prev = body[i - 1], line = body[i];
    const gap = prev.y - line.y;
    const newPara = typical && (gap > typical * 1.45 || gap < 0 || Math.abs(line.h - prev.h) > prev.h * 0.25);
    if (newPara) out += "\n\n" + line.text;
    else if (/[A-Za-zÀ-ÿ]-$/.test(out) && /^[a-zà-ÿ]/.test(line.text)) out = out.slice(0, -1) + line.text; // de-hyphenate
    else out += " " + line.text;
  }
  return out;
}

// ---------------- EPUB ----------------

export async function extractEpub(file) {
  const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
  const read = async (p) => { const f = zip.file(p); return f ? f.async("string") : null; };
  const xml = (s, type = "application/xml") => new DOMParser().parseFromString(s, type);

  const container = xml(await read("META-INF/container.xml"));
  const opfPath = container.querySelector("rootfile").getAttribute("full-path");
  const base = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
  const opf = xml(await read(opfPath));

  const manifest = {};
  for (const it of opf.getElementsByTagNameNS("*", "item")) manifest[it.getAttribute("id")] = it.getAttribute("href");
  const chapters = [];
  for (const ref of opf.getElementsByTagNameNS("*", "itemref")) {
    const href = manifest[ref.getAttribute("idref")];
    if (!href) continue;
    const path = resolve(base, decodeURIComponent(href.split("#")[0]));
    const src = await read(path);
    if (!src) continue;
    const doc = xml(src, "application/xhtml+xml").querySelector("parsererror") ? xml(src, "text/html") : xml(src, "application/xhtml+xml");
    const text = htmlText(doc.body || doc.documentElement);
    if (!text.trim()) continue;
    const heading = (doc.querySelector("h1, h2, h3, h4")?.textContent || doc.querySelector("title")?.textContent || "").replace(/\s+/g, " ").trim();
    chapters.push({ title: heading || path.split("/").pop(), text });
  }
  return chapters;
}

function resolve(base, href) {
  const parts = (base + href).split("/");
  const out = [];
  for (const p of parts) { if (p === "..") out.pop(); else if (p !== ".") out.push(p); }
  return out.join("/");
}

const BLOCK = /^(p|div|h[1-6]|li|blockquote|section|article|aside|header|footer|nav|ul|ol|table|tbody|tr|td|th|figure|figcaption|pre|dl|dd|dt|body)$/i;
const SKIP = /^(script|style|head|title)$/i;

// Leaf blocks (no block children) become paragraphs; headings become "## ",
// blockquotes "> ", italics/bold Markdown emphasis, note references [n].
function htmlText(root) {
  const paras = [];
  const isBlock = (el) => el.nodeType === 1 && BLOCK.test(el.localName);

  const inline = (node) => {
    let out = "";
    for (const ch of node.childNodes) {
      if (ch.nodeType === 3) { out += ch.nodeValue; continue; }
      if (ch.nodeType !== 1 || SKIP.test(ch.localName)) continue;
      const tag = ch.localName.toLowerCase();
      if (tag === "br") { out += "\n"; continue; }
      const t = inline(ch);
      if (!t.trim()) { out += t; continue; }
      if (tag === "i" || tag === "em") out += "*" + t.trim() + "*";
      else if (tag === "b" || tag === "strong") out += "**" + t.trim() + "**";
      else if (tag === "sup") out += "[" + t.trim() + "]";
      else out += t;
    }
    return out;
  };

  const emit = (el, text) => {
    let t = text.replace(/[ \t\r ]+/g, " ").replace(/ *\n */g, "\n").trim();
    if (!t) return;
    const tag = el.localName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) t = "#".repeat(Math.min(Number(tag[1]) + 1, 4)) + " " + t.replace(/\n/g, " ");
    else if (el.closest && el.closest("blockquote")) t = t.split("\n").map((l) => "> " + l).join("\n");
    paras.push(t);
  };

  const walk = (el) => {
    if (SKIP.test(el.localName)) return;
    const blockKids = [...el.children].some(isBlock);
    if (!blockKids) { emit(el, inline(el)); return; }
    // Mixed content: loose inline runs between child blocks are paragraphs too.
    let run = "";
    for (const ch of el.childNodes) {
      if (isBlock(ch)) { if (run.trim()) emit(el, run); run = ""; walk(ch); }
      else if (ch.nodeType === 3) run += ch.nodeValue;
      else if (ch.nodeType === 1 && !SKIP.test(ch.localName)) run += inline({ childNodes: [ch] });
    }
    if (run.trim()) emit(el, run);
  };
  walk(root);
  return paras.join("\n\n");
}
