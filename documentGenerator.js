import { createRequire } from "node:module";
import { AlignmentType, Document, HeadingLevel, ImageRun, Packer, Paragraph, TextRun } from "docx";
import PDFDocument from "pdfkit";

const require = createRequire(import.meta.url);
const PptxGenJS = require("pptxgenjs");

const PptxGen = PptxGenJS?.default || PptxGenJS;
const PdfDoc = PDFDocument?.default || PDFDocument;

function cleanInline(text) {
  return String(text || "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function parseBoldRuns(text, baseOptions = {}) {
  const parts = String(text || "").split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts
    .filter((p) => p.length > 0)
    .map((part) => {
      if (part.startsWith("**") && part.endsWith("**")) {
        return new TextRun({ text: part.slice(2, -2), bold: true, ...baseOptions });
      }
      if (part.startsWith("`") && part.endsWith("`")) {
        return new TextRun({
          text: part.slice(1, -1),
          font: "Consolas",
          ...baseOptions,
        });
      }
      return new TextRun({ text: part.replace(/\*([^*]+)\*/g, "$1"), ...baseOptions });
    });
}

function getJpegDimensions(buf) {
  let offset = 2;
  while (offset + 8 < buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2;
      continue;
    }
    const len = buf.readUInt16BE(offset + 2);
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc &&
      offset + 8 < buf.length
    ) {
      return {
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    if (len < 2) break;
    offset += 2 + len;
  }
  return { width: 800, height: 600 };
}

function inspectImageBinary(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;

  // PNG signature
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf.length >= 24) {
    return {
      ext: "png",
      mimeType: "image/png",
      docxType: "png",
      pdfSupported: true,
      width: buf.readUInt32BE(16) || 800,
      height: buf.readUInt32BE(20) || 600,
    };
  }

  // JPEG signature
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    const dims = getJpegDimensions(buf);
    return {
      ext: "jpg",
      mimeType: "image/jpeg",
      docxType: "jpg",
      pdfSupported: true,
      width: dims.width || 800,
      height: dims.height || 600,
    };
  }

  // GIF signature
  const header = buf.subarray(0, 6).toString("ascii");
  if (header === "GIF87a" || header === "GIF89a") {
    return {
      ext: "gif",
      mimeType: "image/gif",
      docxType: "gif",
      pdfSupported: false,
      width: buf.readUInt16LE(6) || 800,
      height: buf.readUInt16LE(8) || 600,
    };
  }

  return null;
}

function decodeExportImages(images) {
  if (!Array.isArray(images)) return [];
  return images.map((img) => {
    if (!img || typeof img.data !== "string" || !img.data.trim()) return null;
    const rawB64 = img.data.includes(",") ? img.data.slice(img.data.indexOf(",") + 1) : img.data;
    const buffer = Buffer.from(rawB64.trim(), "base64");
    const info = inspectImageBinary(buffer);
    if (!info) return null;
    return {
      ...info,
      buffer,
      base64: buffer.toString("base64"),
      name: cleanInline(img.name || ""),
    };
  });
}

function fitDimensions(origW, origH, maxW, maxH, maxUpscale = 2) {
  const safeW = Math.max(1, origW || 800);
  const safeH = Math.max(1, origH || 600);
  const scale = Math.min(maxW / safeW, maxH / safeH, maxUpscale);
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

/**
 * Parse markdown into structured blocks:
 * heading | numbered | bullet | paragraph | code | image
 */
function parseMarkdownBlocks(markdown, imageCount = 0) {
  const blocks = [];
  const raw = String(markdown || "").replace(/\r\n/g, "\n");
  const codeBlocks = [];
  const imageRefs = [];

  const withoutCode = raw.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || "", text: code.replace(/\n$/, "") });
    return `\n__DOC_CODE_${idx}__\n`;
  });

  const withoutImages = withoutCode.replace(
    /!\[([^\]]*)\]\((?:attachment|image):(\d+)\)/gi,
    (_, caption, num) => {
      const idx = imageRefs.length;
      imageRefs.push({ index: Number(num) - 1, caption: cleanInline(caption) });
      return `\n__DOC_IMAGE_${idx}__\n`;
    }
  );

  const lines = withoutImages.split("\n");
  let paragraphBuf = [];

  const flushParagraph = () => {
    if (paragraphBuf.length === 0) return;
    blocks.push({ type: "paragraph", text: paragraphBuf.join(" ") });
    paragraphBuf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed) {
      flushParagraph();
      continue;
    }

    const codeMatch = trimmed.match(/^__DOC_CODE_(\d+)__$/);
    if (codeMatch) {
      flushParagraph();
      const cb = codeBlocks[Number(codeMatch[1])];
      blocks.push({ type: "code", lang: cb.lang, text: cb.text });
      continue;
    }

    const imgMatch = trimmed.match(/^__DOC_IMAGE_(\d+)__$/);
    if (imgMatch) {
      flushParagraph();
      const ref = imageRefs[Number(imgMatch[1])];
      blocks.push({ type: "image", index: ref.index, caption: ref.caption });
      continue;
    }

    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      flushParagraph();
      continue;
    }

    if (/^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed)) {
      flushParagraph();
      continue;
    }

    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      flushParagraph();
      const cells = trimmed
        .slice(1, -1)
        .split("|")
        .map((c) => cleanInline(c))
        .filter(Boolean);
      if (cells.length > 0) {
        blocks.push({ type: "paragraph", text: cells.join("  —  ") });
      }
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      flushParagraph();
      blocks.push({
        type: "heading",
        level: headingMatch[1].length,
        text: cleanInline(headingMatch[2]),
      });
      continue;
    }

    const numberedMatch = trimmed.match(/^(\d+\.)\s+(.+)$/);
    if (numberedMatch) {
      flushParagraph();
      blocks.push({ type: "numbered", number: numberedMatch[1], text: numberedMatch[2] });
      continue;
    }

    const bulletMatch = trimmed.match(/^[-*+]\s+(.+)$/);
    if (bulletMatch) {
      flushParagraph();
      blocks.push({ type: "bullet", text: bulletMatch[1] });
      continue;
    }

    paragraphBuf.push(trimmed);
  }

  flushParagraph();

  // Ensure any attached images not explicitly referenced in text are still included
  if (imageCount > 0) {
    const used = new Set(blocks.filter((b) => b.type === "image").map((b) => b.index));
    const missingIndices = [];
    for (let i = 0; i < imageCount; i += 1) {
      if (!used.has(i)) missingIndices.push(i);
    }
    if (missingIndices.length > 0) {
      if (blocks.length > 0 && !blocks.some((b) => b.type === "image")) {
        blocks.push({ type: "heading", level: 2, text: "Attached Images" });
      }
      for (const idx of missingIndices) {
        blocks.push({ type: "image", index: idx, caption: "" });
      }
    }
  }

  return blocks;
}

function inferTitle(blocks, fallbackTitle) {
  const h1 = blocks.find((b) => b.type === "heading" && b.level === 1);
  if (h1?.text) return h1.text;
  const anyHeading = blocks.find((b) => b.type === "heading");
  if (anyHeading?.text) return anyHeading.text;
  return cleanInline(fallbackTitle) || "NovaChat Document";
}

// ============================================================================
// Word (.docx) Generator
// ============================================================================

export async function generateDocxBuffer({ title, content, images = [] }) {
  const decodedImages = decodeExportImages(images);
  const blocks = parseMarkdownBlocks(content, decodedImages.length);
  const docTitle = inferTitle(blocks, title);
  const children = [];

  const firstIsH1 = blocks[0]?.type === "heading" && blocks[0]?.level === 1;
  if (!firstIsH1) {
    children.push(
      new Paragraph({
        text: docTitle,
        heading: HeadingLevel.TITLE,
        spacing: { after: 220 },
      })
    );
  }

  for (const block of blocks) {
    if (block.type === "heading") {
      const levelMap = {
        1: HeadingLevel.HEADING_1,
        2: HeadingLevel.HEADING_2,
        3: HeadingLevel.HEADING_3,
        4: HeadingLevel.HEADING_4,
      };
      children.push(
        new Paragraph({
          text: block.text,
          heading: levelMap[block.level] || HeadingLevel.HEADING_2,
          spacing: { before: 200, after: 100 },
        })
      );
    } else if (block.type === "numbered") {
      children.push(
        new Paragraph({
          children: [
            new TextRun({ text: `${block.number} `, bold: true, size: 22 }),
            ...parseBoldRuns(block.text, { size: 22 }),
          ],
          spacing: { before: 100, after: 80 },
        })
      );
    } else if (block.type === "bullet") {
      children.push(
        new Paragraph({
          children: parseBoldRuns(block.text, { size: 22 }),
          bullet: { level: 0 },
          spacing: { after: 80 },
        })
      );
    } else if (block.type === "image") {
      const img = decodedImages[block.index];
      if (img) {
        const dims = fitDimensions(img.width, img.height, 460, 340, 2);
        const captionText = block.caption || img.name;
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 120, after: captionText ? 60 : 160 },
            children: [
              new ImageRun({
                data: img.buffer,
                transformation: { width: dims.width, height: dims.height },
                type: img.docxType,
              }),
            ],
          })
        );
        if (captionText) {
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { after: 160 },
              children: [
                new TextRun({ text: captionText, italics: true, size: 18, color: "6B7280" }),
              ],
            })
          );
        }
      }
    } else if (block.type === "code") {
      for (const codeLine of block.text.split("\n")) {
        children.push(
          new Paragraph({
            children: [
              new TextRun({
                text: codeLine || " ",
                font: "Consolas",
                size: 19,
              }),
            ],
            indent: { left: 360 },
            spacing: { after: 40 },
          })
        );
      }
    } else {
      children.push(
        new Paragraph({
          children: parseBoldRuns(block.text, { size: 22 }),
          spacing: { after: 140 },
        })
      );
    }
  }

  const doc = new Document({
    sections: [{ properties: {}, children }],
  });

  return Packer.toBuffer(doc);
}

// ============================================================================
// PowerPoint (.pptx) Generator
// ============================================================================

export async function generatePptxBuffer({ title, content, images = [] }) {
  const decodedImages = decodeExportImages(images);
  const blocks = parseMarkdownBlocks(content, decodedImages.length);
  const deckTitle = inferTitle(blocks, title);

  const pptx = new PptxGen();
  pptx.layout = "LAYOUT_16x9";
  pptx.title = deckTitle;
  pptx.author = "NovaChat AI";

  const BG = "0F1117";
  const CARD = "171A23";
  const ACCENT = "10B981";
  const TEXT = "EEF1F7";
  const MUTED = "9CA3B5";

  // Cover slide
  const cover = pptx.addSlide();
  cover.background = { color: BG };
  cover.addShape(pptx.ShapeType.rect, {
    x: 0.7,
    y: 1.9,
    w: 0.1,
    h: 1.7,
    fill: { color: ACCENT },
  });
  cover.addText(deckTitle, {
    x: 1.0,
    y: 1.85,
    w: 8.3,
    h: 1.4,
    fontSize: 34,
    bold: true,
    color: TEXT,
    fontFace: "Arial",
    valign: "middle",
  });
  cover.addText("Generated with NovaChat AI", {
    x: 1.0,
    y: 3.35,
    w: 8.3,
    h: 0.5,
    fontSize: 15,
    color: MUTED,
    fontFace: "Arial",
  });

  // Group remaining blocks into sections for slides
  const sections = [];
  let currentSection = null;
  const skipFirstH1 = blocks[0]?.type === "heading" && blocks[0]?.level === 1;

  blocks.forEach((block, idx) => {
    if (idx === 0 && skipFirstH1) return;

    if (block.type === "heading" && block.level <= 3) {
      if (
        currentSection &&
        (currentSection.items.length > 0 || currentSection.images.length > 0 || currentSection.title)
      ) {
        sections.push(currentSection);
      }
      currentSection = { title: block.text, items: [], images: [] };
      return;
    }

    if (!currentSection) {
      currentSection = { title: deckTitle, items: [], images: [] };
    }

    if (block.type === "bullet") {
      currentSection.items.push({ text: cleanInline(block.text), bullet: true });
    } else if (block.type === "numbered") {
      currentSection.items.push({ text: `${block.number} ${cleanInline(block.text)}`, bullet: false });
    } else if (block.type === "image") {
      const img = decodedImages[block.index];
      if (img) {
        currentSection.images.push({ img, caption: block.caption || img.name });
      }
    } else if (block.type === "code") {
      currentSection.items.push({ text: block.text.slice(0, 420), bullet: false, code: true });
    } else if (block.type === "paragraph") {
      currentSection.items.push({ text: cleanInline(block.text), bullet: false });
    }
  });

  if (
    currentSection &&
    (currentSection.items.length > 0 || currentSection.images.length > 0 || currentSection.title)
  ) {
    sections.push(currentSection);
  }

  if (sections.length === 0) {
    sections.push({
      title: "Overview",
      items: [{ text: cleanInline(content).slice(0, 600) || "No content", bullet: false }],
      images: [],
    });
  }

  // Render each section across 1 or more slides
  const MAX_ITEMS_PER_SLIDE = 6;
  let slideNum = 1;

  const createStyledSlide = (headingText) => {
    slideNum += 1;
    const slide = pptx.addSlide();
    slide.background = { color: BG };
    slide.addShape(pptx.ShapeType.rect, {
      x: 0,
      y: 0,
      w: 10,
      h: 0.08,
      fill: { color: ACCENT },
    });
    slide.addText(headingText, {
      x: 0.65,
      y: 0.4,
      w: 8.7,
      h: 0.65,
      fontSize: 24,
      bold: true,
      color: TEXT,
      fontFace: "Arial",
    });
    slide.addShape(pptx.ShapeType.roundRect, {
      x: 0.6,
      y: 1.2,
      w: 8.8,
      h: 3.9,
      fill: { color: CARD },
      line: { color: "262B3B", width: 1 },
      rectRadius: 0.12,
    });
    slide.addText(`${deckTitle}  •  Slide ${slideNum}`, {
      x: 0.65,
      y: 5.22,
      w: 8.7,
      h: 0.25,
      fontSize: 10,
      color: MUTED,
      align: "right",
      fontFace: "Arial",
    });
    return slide;
  };

  const addFittedSlideImage = (slide, imgEntry, boxX, boxY, boxW, boxH) => {
    const imgHCap = imgEntry.caption ? boxH - 0.35 : boxH;
    const ratio = (imgEntry.img.width || 800) / Math.max(1, imgEntry.img.height || 600);
    let drawW = boxW;
    let drawH = drawW / ratio;
    if (drawH > imgHCap) {
      drawH = imgHCap;
      drawW = drawH * ratio;
    }
    const drawX = boxX + (boxW - drawW) / 2;
    const drawY = boxY + (imgHCap - drawH) / 2;
    slide.addImage({
      data: `${imgEntry.img.mimeType};base64,${imgEntry.img.base64}`,
      x: drawX,
      y: drawY,
      w: drawW,
      h: drawH,
    });
    if (imgEntry.caption) {
      slide.addText(imgEntry.caption, {
        x: boxX,
        y: drawY + drawH + 0.06,
        w: boxW,
        h: 0.28,
        fontSize: 10,
        italic: true,
        color: MUTED,
        align: "center",
        fontFace: "Arial",
      });
    }
  };

  for (const section of sections) {
    const chunks = [];
    if (section.items.length === 0 && section.images.length === 0) {
      chunks.push([]);
    } else {
      for (let i = 0; i < section.items.length; i += MAX_ITEMS_PER_SLIDE) {
        chunks.push(section.items.slice(i, i + MAX_ITEMS_PER_SLIDE));
      }
    }

    let imgCursor = 0;

    chunks.forEach((itemsChunk, chunkIdx) => {
      const headingText = chunkIdx === 0 ? section.title : `${section.title} (cont.)`;
      const slide = createStyledSlide(headingText);
      const pairedImage = imgCursor < section.images.length ? section.images[imgCursor++] : null;

      if (itemsChunk.length > 0) {
        const textRuns = itemsChunk.map((item) => ({
          text: item.text,
          options: {
            bullet: item.bullet ? { code: "2022", color: ACCENT } : false,
            fontSize: item.code ? 12 : pairedImage ? 13.5 : 15,
            fontFace: item.code ? "Courier New" : "Arial",
            color: item.code ? "6EE7B7" : "D8DEE9",
            paraSpaceAfter: 9,
          },
        }));

        slide.addText(textRuns, {
          x: 0.9,
          y: 1.4,
          w: pairedImage ? 4.65 : 8.2,
          h: 3.5,
          valign: "top",
        });

        if (pairedImage) {
          addFittedSlideImage(slide, pairedImage, 5.75, 1.4, 3.35, 3.45);
        }
      } else if (pairedImage) {
        addFittedSlideImage(slide, pairedImage, 1.1, 1.4, 7.8, 3.45);
      }
    });

    while (imgCursor < section.images.length) {
      const imgEntry = section.images[imgCursor++];
      const slide = createStyledSlide(
        chunks.length === 0 && imgCursor === 1 ? section.title : `${section.title} (Visual)`
      );
      addFittedSlideImage(slide, imgEntry, 1.1, 1.4, 7.8, 3.45);
    }
  }

  return pptx.write({ outputType: "nodebuffer" });
}

// ============================================================================
// PDF (.pdf) Generator
// ============================================================================

export function generatePdfBuffer({ title, content, images = [] }) {
  return new Promise((resolve, reject) => {
    const decodedImages = decodeExportImages(images);
    const blocks = parseMarkdownBlocks(content, decodedImages.length);
    const docTitle = inferTitle(blocks, title);

    const doc = new PdfDoc({
      size: "A4",
      margins: { top: 54, bottom: 54, left: 54, right: 54 },
      info: {
        Title: docTitle,
        Author: "NovaChat AI",
      },
    });

    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const firstIsH1 = blocks[0]?.type === "heading" && blocks[0]?.level === 1;
    if (!firstIsH1) {
      doc.font("Helvetica-Bold").fontSize(20).fillColor("#111827").text(docTitle);
      doc.moveDown(0.4);
    }

    for (const block of blocks) {
      if (block.type === "heading") {
        const sizeMap = { 1: 18, 2: 14.5, 3: 12.5, 4: 11.5 };
        doc.moveDown(0.5);
        doc
          .font("Helvetica-Bold")
          .fontSize(sizeMap[block.level] || 13)
          .fillColor("#0F172A")
          .text(block.text);
        if (block.level === 1) {
          doc
            .moveTo(doc.page.margins.left, doc.y + 3)
            .lineTo(doc.page.width - doc.page.margins.right, doc.y + 3)
            .strokeColor("#10B981")
            .lineWidth(1.5)
            .stroke();
          doc.moveDown(0.4);
        } else {
          doc.moveDown(0.2);
        }
      } else if (block.type === "numbered") {
        doc
          .font("Helvetica-Bold")
          .fontSize(11)
          .fillColor("#111827")
          .text(`${block.number} `, { continued: true, lineGap: 3 });
        doc
          .font("Helvetica")
          .fontSize(11)
          .fillColor("#1F2937")
          .text(cleanInline(block.text), { lineGap: 3 });
        doc.moveDown(0.2);
      } else if (block.type === "bullet") {
        doc
          .font("Helvetica")
          .fontSize(11)
          .fillColor("#1F2937")
          .text(`•  ${cleanInline(block.text)}`, {
            indent: 14,
            lineGap: 3,
          });
        doc.moveDown(0.2);
      } else if (block.type === "image") {
        const img = decodedImages[block.index];
        if (img && img.pdfSupported) {
          const maxW = doc.page.width - doc.page.margins.left - doc.page.margins.right;
          const dims = fitDimensions(img.width, img.height, maxW, 280, 2);
          const captionText = block.caption || img.name;
          const neededHeight = dims.height + (captionText ? 28 : 12);
          const remaining = doc.page.height - doc.page.margins.bottom - doc.y;
          if (remaining < neededHeight) {
            doc.addPage();
          }
          const imgX = doc.page.margins.left + (maxW - dims.width) / 2;
          const imgY = doc.y + 4;
          doc.image(img.buffer, imgX, imgY, { width: dims.width, height: dims.height });
          doc.y = imgY + dims.height + 6;
          if (captionText) {
            doc
              .font("Helvetica-Oblique")
              .fontSize(9.5)
              .fillColor("#6B7280")
              .text(captionText, { width: maxW, align: "center" });
          }
          doc.moveDown(0.4);
        }
      } else if (block.type === "code") {
        doc.moveDown(0.2);
        doc
          .font("Courier")
          .fontSize(9.5)
          .fillColor("#065F46")
          .text(block.text, {
            indent: 14,
            lineGap: 2,
          });
        doc.moveDown(0.35);
      } else {
        doc
          .font("Helvetica")
          .fontSize(11)
          .fillColor("#1F2937")
          .text(cleanInline(block.text), {
            lineGap: 3.5,
          });
        doc.moveDown(0.35);
      }
    }

    doc.end();
  });
}

export async function generateDocumentBuffer({ format, title, content, images = [] }) {
  const normalized = String(format || "").toLowerCase();
  if (normalized === "docx") {
    return {
      buffer: await generateDocxBuffer({ title, content, images }),
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ext: "docx",
    };
  }
  if (normalized === "pptx") {
    return {
      buffer: await generatePptxBuffer({ title, content, images }),
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ext: "pptx",
    };
  }
  if (normalized === "pdf") {
    return {
      buffer: await generatePdfBuffer({ title, content, images }),
      mimeType: "application/pdf",
      ext: "pdf",
    };
  }
  throw new Error(`Unsupported export format: ${format}`);
}
