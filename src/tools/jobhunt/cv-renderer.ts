/**
 * FounderOS — ATS-safe CV Renderer
 * =================================
 * Converts Markdown resume content into ATS-optimized HTML and PDF.
 *
 * ATS Formatting Principles:
 *  - Single-column layout (no sidebars or flexbox columns)
 *  - Standard typography (Arial / System sans-serif)
 *  - High contrast black text on white background
 *  - Clean semantic HTML structure (h1, h2, p, ul, li)
 *  - No letter-spacing: Greenhouse lists spaces between letters as a cause of failed parses
 *  - Contact addresses printed as text, never only behind a link label
 *  - Selectable text layer (rendered via Playwright Headless Chromium)
 */

import { chromium } from "playwright";
import { childLogger } from "../../infra/logger.js";

const log = childLogger({ module: "tool:cv_renderer" });

const ENTITY_SAFE_AMP_RE = /&(?!#?\w+;)/g;
/** Layout tags a CV file may carry. They were never visible, so they are dropped rather than printed as text. */
const LAYOUT_TAG_RE = /<\/?(?:div|span|p|center|b|i|u|strong|em|sub|sup|small|font|a)(?:\s[^<>]*)?>/gi;

const squash = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * A parser reads the text of a PDF, not the target behind a label, so in the contact block (everything above the
 * first section) the address itself is printed: "[Email](mailto:a@b.nl)" becomes "a@b.nl". Below it a label
 * stays a label, except for an email address.
 */
function linkHtml(label: string, href: string, inContact: boolean): string {
  const mail = /^mailto:/i.test(href);
  const address = href.replace(/^(?:mailto:|tel:|https?:\/\/(?:www\.)?)/i, "").replace(/\?subject=.*$/i, "").replace(/\/$/, "");
  const hasAddress = squash(label).includes(squash(address));
  let text = label;
  if (!hasAddress && (inContact || mail)) {
    text = mail || squash(address).includes(squash(label)) ? address : `${label}: ${address}`;
  }
  return `<a href="${href.replace(/"/g, "&quot;")}">${text}</a>`;
}

function inlineHtml(line: string, inContact: boolean): string {
  return line
    .replace(/<((?:https?:\/\/|mailto:)?[^\s<>]+@?[^\s<>]*\.[^\s<>]+)>/g, "$1")
    .replace(LAYOUT_TAG_RE, "")
    .replace(/<br\s*\/?>/gi, "\u0000")
    .replace(ENTITY_SAFE_AMP_RE, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\u0000/g, "<br>")
    .replace(/\[([^\]]*)\]\(([^)\s]*)\)/g, (_m, label: string, href: string) => linkHtml(label, href, inContact))
    .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(\S(?:.*?\S)?)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "$1");
}

/**
 * Basic markdown to HTML converter tailored for resume structure.
 * Handles headings, bold/italic, links, bullet lists, and paragraphs. Everything else is escaped.
 */
export function markdownToAtsHtml(markdown: string): string {
  const lines = markdown.replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const name = lines.find((l) => /^#\s+\S/.test(l.trim()));
  const title = name ? inlineHtml(name.trim().slice(2), false).replace(/<[^>]*>/g, "").trim() : "Resume";
  const htmlLines: string[] = [];
  let inList = false;
  let inContact = true;

  const closeListIfNeeded = () => {
    if (inList) {
      htmlLines.push("</ul>");
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (line.length === 0) {
      closeListIfNeeded();
      continue;
    }

    // A horizontal rule is layout, not text a parser should read.
    if (/^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(line)) {
      closeListIfNeeded();
      continue;
    }
    if (line.startsWith("## ")) inContact = false;

    const bullet = /^[-*•]\s+/.exec(line)?.[0];
    const formattedLine = bullet
      ? `- ${inlineHtml(line.slice(bullet.length), inContact)}`
      : inlineHtml(line, inContact);

    if (formattedLine.startsWith("# ")) {
      closeListIfNeeded();
      htmlLines.push(`<h1>${formattedLine.slice(2)}</h1>`);
    } else if (formattedLine.startsWith("## ")) {
      closeListIfNeeded();
      htmlLines.push(`<h2>${formattedLine.slice(3)}</h2>`);
    } else if (formattedLine.startsWith("### ")) {
      closeListIfNeeded();
      htmlLines.push(`<h3>${formattedLine.slice(4)}</h3>`);
    } else if (formattedLine.startsWith("#### ")) {
      closeListIfNeeded();
      htmlLines.push(`<h4>${formattedLine.slice(5)}</h4>`);
    } else if (inList && !bullet && /^\s/.test(rawLine)) {
      // An indented line continues the bullet above it.
      htmlLines.push(htmlLines.pop()!.replace(/<\/li>$/, ` ${formattedLine}</li>`));
    } else if (bullet) {
      if (!inList) {
        htmlLines.push("<ul>");
        inList = true;
      }
      htmlLines.push(`  <li>${formattedLine.slice(2)}</li>`);
    } else {
      closeListIfNeeded();
      htmlLines.push(`<p>${formattedLine}</p>`);
    }
  }
  closeListIfNeeded();

  const bodyContent = htmlLines.join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${title}</title>
  <style>
    @page {
      size: A4;
      margin: 15mm 15mm 15mm 15mm;
    }
    body {
      font-family: Arial, "Helvetica Neue", Helvetica, sans-serif;
      color: #111111;
      background: #ffffff;
      line-height: 1.4;
      font-size: 10.5pt;
      font-variant-ligatures: none;
      margin: 0;
      padding: 0;
    }
    h1 {
      font-size: 18pt;
      margin: 0 0 4px 0;
      color: #000000;
    }
    h2 {
      font-size: 12pt;
      border-bottom: 1px solid #333333;
      padding-bottom: 2px;
      margin: 14px 0 6px 0;
      text-transform: uppercase;
      color: #111111;
    }
    h1, h2, h3, h4 {
      break-after: avoid;
    }
    li {
      break-inside: avoid;
    }
    h3, h4 {
      font-size: 11pt;
      margin: 8px 0 2px 0;
      font-weight: bold;
    }
    p {
      margin: 0 0 4px 0;
    }
    ul {
      margin: 0 0 6px 0;
      padding-left: 18px;
    }
    li {
      margin-bottom: 3px;
    }
    strong {
      color: #000000;
    }
    a {
      color: #111111;
      text-decoration: none;
    }
  </style>
</head>
<body>
${bodyContent}
</body>
</html>`;
}

export interface RenderResult {
  readonly pdfBuffer: Buffer;
  readonly htmlString: string;
}

/**
 * Render Markdown CV to ATS-friendly PDF buffer using Playwright headless Chromium.
 */
export async function renderCvToPdf(markdown: string): Promise<RenderResult> {
  const htmlString = markdownToAtsHtml(markdown);

  log.info("Rendering CV to PDF via Playwright");

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(htmlString, { waitUntil: "networkidle" });
    const pdfBuffer = await page.pdf({
      format: "A4",
      printBackground: true,
      tagged: true,
      margin: {
        top: "15mm",
        bottom: "15mm",
        left: "15mm",
        right: "15mm",
      },
    });
    return { pdfBuffer, htmlString };
  } finally {
    await browser.close();
  }
}
