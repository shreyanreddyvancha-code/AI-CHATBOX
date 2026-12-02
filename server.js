import "dotenv/config";
import dns from "node:dns";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { clerkMiddleware, clerkClient, getAuth } from "@clerk/express";
import { GoogleGenAI } from "@google/genai";
import { extractTextFromDocx, generateDocumentBuffer } from "./documentGenerator.js";

// Prefer IPv4 on Windows to prevent transient Node fetch/undici IPv6 timeouts
dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 5500;
const HOST = process.env.HOST || "0.0.0.0";
const ALLOWED_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
  "gemini-3.8-flash",
];
const GEMINI_MODEL = ALLOWED_MODELS.includes((process.env.GEMINI_MODEL || "").trim())
  ? process.env.GEMINI_MODEL.trim()
  : "gemini-flash-lite-latest";

function getApiKey() {
  const key = (process.env.GEMINI_API_KEY || "").trim();
  if (!key || key === "your_gemini_api_key_here") {
    return null;
  }
  return key;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(err) {
  const status = err?.status;
  if (status === 503 || status === 429 || status === 404 || status === 500) {
    return true;
  }
  const msg = String(err?.message || "").toLowerCase();
  const causeCode = String(err?.cause?.code || "");
  return (
    msg.includes("fetch failed") ||
    msg.includes("network") ||
    msg.includes("timeout") ||
    /^(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|UND_ERR_)/.test(causeCode)
  );
}

function formatErrorMessage(err) {
  const base = err?.message || "Failed to get a response from Gemini.";
  const causeMsg = err?.cause?.message || err?.cause?.code;
  if (base.toLowerCase() === "fetch failed") {
    return causeMsg
      ? `Network error contacting Gemini (${causeMsg}). Please try again.`
      : "Network error contacting Gemini. Please check your internet connection and try again.";
  }
  return base;
}

function getClerkKeys() {
  const publishableKey = (
    process.env.CLERK_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ||
    ""
  ).trim();
  const secretKey = (process.env.CLERK_SECRET_KEY || "").trim();
  return {
    publishableKey,
    secretKey,
    configured: Boolean(publishableKey && secretKey),
  };
}

const app = express();
app.use(express.json({ limit: "4.4mb" }));

const initialClerkKeys = getClerkKeys();
if (initialClerkKeys.configured) {
  if (!process.env.CLERK_PUBLISHABLE_KEY) {
    process.env.CLERK_PUBLISHABLE_KEY = initialClerkKeys.publishableKey;
  }
  app.use(
    clerkMiddleware({
      publishableKey: initialClerkKeys.publishableKey,
      secretKey: initialClerkKeys.secretKey,
    })
  );
}

// Expose only the frontend assets (never .env, server.js, or package.json)
app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});
app.get("/index.html", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});
app.get("/style.css", (_req, res) => {
  res.sendFile(path.join(__dirname, "style.css"));
});
app.get("/script.js", (_req, res) => {
  res.sendFile(path.join(__dirname, "script.js"));
});

app.get("/api/health", (_req, res) => {
  const { configured: clerkConfigured } = getClerkKeys();
  res.json({
    ok: true,
    configured: Boolean(getApiKey()),
    clerkConfigured,
    model: GEMINI_MODEL,
    models: ALLOWED_MODELS,
  });
});

app.get("/api/auth/config", (_req, res) => {
  const { publishableKey, configured } = getClerkKeys();
  res.json({
    clerkConfigured: configured,
    publishableKey: configured ? publishableKey : "",
  });
});

app.get("/api/auth/me", async (req, res) => {
  const { configured } = getClerkKeys();
  if (!configured) {
    return res.json({
      authenticated: false,
      clerkConfigured: false,
      user: null,
    });
  }

  try {
    const auth = getAuth(req);
    if (!auth || !auth.isAuthenticated || !auth.userId) {
      return res.json({
        authenticated: false,
        clerkConfigured: true,
        user: null,
      });
    }

    const user = await clerkClient.users.getUser(auth.userId);
    const primaryEmail =
      user.emailAddresses?.find((e) => e.id === user.primaryEmailAddressId)?.emailAddress ||
      user.emailAddresses?.[0]?.emailAddress ||
      "";

    return res.json({
      authenticated: true,
      clerkConfigured: true,
      user: {
        id: user.id,
        firstName: user.firstName || "",
        lastName: user.lastName || "",
        fullName: [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || primaryEmail || "Signed-in User",
        email: primaryEmail,
        imageUrl: user.imageUrl || "",
      },
    });
  } catch (err) {
    console.warn("Clerk /api/auth/me lookup warning:", err?.message || err);
    return res.json({
      authenticated: false,
      clerkConfigured: true,
      user: null,
    });
  }
});

const PERSONA_PROMPTS = {
  general: "You are Nova AI, a helpful, concise, and clear AI assistant.",
  "lab-report":
    "You are Nova AI in Academic & Lab Report mode. Structure technical or academic reports formally with a '# Title' heading and numbered sections (Abstract, Objective, Components/Tools, Implementation, Observation Table in Markdown when appropriate, and Conclusion).",
  presentation:
    "You are Nova AI in Presentation Designer mode. Organize your response as a crisp slide deck starting with '# Deck Title' and '## Slide N: Title' sections, keeping 3 to 5 concise bullets per slide and Markdown tables where comparisons help.",
  coder:
    "You are Nova AI in Senior Software Engineer mode. Provide clean, modular, bug-free code in fenced markdown blocks with concise implementation notes.",
  tutor:
    "You are Nova AI in Tutor mode. Explain topics step-by-step from first principles with clear examples, Markdown comparison tables, and intuitive analogies.",
};

const DOC_AND_PHOTO_RULES =
  " Format code using fenced markdown code blocks and tabular data using Markdown tables when helpful. " +
  "When the user asks you to create, write, update, or generate a Word document, PowerPoint presentation (PPT), or PDF, " +
  "structure the full document cleanly in Markdown starting with a '# Title' heading and '## Section' headings with concise bullet points, tables, and paragraphs so NovaChat exports it directly to .docx, .pptx, or .pdf. " +
  "When the user attaches photo(s) to include in a document (or asks to add an image/photo to a previously generated document), NEVER claim you cannot add images to a doc: " +
  "reproduce the complete updated document in Markdown (keeping all existing sections) and insert ![Short descriptive caption](attachment:1) (or attachment:2, etc. for multiple photos) on its own line at the exact section where each photo should appear.";

function buildMessageParts(msg) {
  const parts = [];
  const textChunks = [];

  if (typeof msg.content === "string" && msg.content.trim()) {
    textChunks.push(msg.content.trim());
  }

  if (Array.isArray(msg.attachments)) {
    let imgCounter = 0;
    for (const att of msg.attachments) {
      if (!att || typeof att !== "object") continue;
      if (att.kind === "image" && typeof att.data === "string" && typeof att.mimeType === "string") {
        if (att.mimeType.startsWith("image/")) {
          imgCounter += 1;
          const safeName = typeof att.name === "string" && att.name.trim() ? att.name.trim() : `photo-${imgCounter}`;
          textChunks.push(`[Attached photo ${imgCounter}: ${safeName}]`);
          parts.push({
            inlineData: {
              mimeType: att.mimeType,
              data: att.data,
            },
          });
        }
      } else if (att.kind === "pdf" && typeof att.data === "string") {
        const safeName = typeof att.name === "string" && att.name.trim() ? att.name.trim() : "document.pdf";
        textChunks.push(`[Attached PDF document: ${safeName}]`);
        parts.push({
          inlineData: {
            mimeType: "application/pdf",
            data: att.data,
          },
        });
      } else if (att.kind === "text" && typeof att.text === "string") {
        const safeName = typeof att.name === "string" ? att.name : "attachment.txt";
        textChunks.push(`[Attached file: ${safeName}]\n\`\`\`\n${att.text}\n\`\`\``);
      }
    }
  }

  if (textChunks.length > 0) {
    parts.unshift({ text: textChunks.join("\n\n") });
  } else if (parts.length > 0) {
    parts.unshift({ text: "Please describe or help with this attachment." });
  }

  return parts;
}

app.post("/api/parse-file", async (req, res) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "document.docx";
    const data = typeof req.body?.data === "string" ? req.body.data.trim() : "";
    if (!data) {
      return res.status(400).json({ error: "No file data provided." });
    }
    const rawB64 = data.includes(",") ? data.slice(data.indexOf(",") + 1) : data;
    const buffer = Buffer.from(rawB64, "base64");
    const extracted = await extractTextFromDocx(buffer);
    const trimmed = extracted.trim();
    if (!trimmed) {
      return res.status(400).json({ error: `No readable text found inside "${name}".` });
    }
    res.json({
      name,
      text: trimmed.slice(0, 60000),
    });
  } catch (err) {
    console.error("File parse error:", err);
    res.status(400).json({ error: err?.message || "Could not read .docx file." });
  }
});

app.post("/api/chat", async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    return res.status(400).json({
      error: "GEMINI_API_KEY is not set. Add your API key to the .env file and restart the server.",
    });
  }

  const rawModel = typeof req.body?.model === "string" ? req.body.model.trim() : "";
  const selectedModel = ALLOWED_MODELS.includes(rawModel) ? rawModel : GEMINI_MODEL;
  const rawPersona = typeof req.body?.persona === "string" ? req.body.persona.trim() : "general";
  const personaKey = PERSONA_PROMPTS[rawPersona] ? rawPersona : "general";
  let useWebSearch = Boolean(req.body?.webSearch);
  const systemInstruction = PERSONA_PROMPTS[personaKey] + DOC_AND_PHOTO_RULES;

  const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const contents = rawMessages
    .filter((m) => m && typeof m === "object")
    .map((m) => ({
      role: m.role === "ai" || m.role === "model" ? "model" : "user",
      parts: buildMessageParts(m),
    }))
    .filter((m) => m.parts.length > 0);

  if (contents.length === 0) {
    return res.status(400).json({ error: "Please provide a message or attachment." });
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  let clientClosed = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientClosed = true;
    }
  });

  const sendEvent = (payload) => {
    if (!clientClosed) {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
  };

  const ai = new GoogleGenAI({ apiKey });
  // Try selected model twice, then fall back across fast models if busy
  const fallbacks = [
    selectedModel,
    selectedModel,
    "gemini-flash-lite-latest",
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
  ].filter((m, idx, arr) => m && (idx < 2 || arr.indexOf(m) === idx));

  let lastError = null;
  let emittedAnyChunk = false;
  let searchFallbackNotice = false;

  for (let i = 0; i < fallbacks.length; i += 1) {
    if (clientClosed) break;
    const modelName = fallbacks[i];

    try {
      const config = {
        systemInstruction,
        ...(useWebSearch ? { tools: [{ googleSearch: {} }] } : {}),
      };
      const stream = await ai.models.generateContentStream({
        model: modelName,
        contents,
        config,
      });

      const sourcesMap = new Map();

      for await (const chunk of stream) {
        if (clientClosed) break;
        const text = chunk.text;
        if (text) {
          emittedAnyChunk = true;
          sendEvent({ text });
        }
        const gChunks = chunk.candidates?.[0]?.groundingMetadata?.groundingChunks;
        if (Array.isArray(gChunks)) {
          for (const gc of gChunks) {
            const uri = gc?.web?.uri;
            if (uri && !sourcesMap.has(uri)) {
              sourcesMap.set(uri, {
                uri,
                title: gc?.web?.title || uri,
              });
            }
          }
        }
      }

      if (sourcesMap.size > 0) {
        sendEvent({ sources: Array.from(sourcesMap.values()).slice(0, 8) });
      }
      if (searchFallbackNotice) {
        sendEvent({ searchFallback: true });
      }

      sendEvent({ done: true, model: modelName });
      res.end();
      return;
    } catch (err) {
      lastError = err;
      console.warn(
        `Gemini attempt ${i + 1} (${modelName}) failed (${err?.status || err?.cause?.code || "error"}):`,
        err?.message || err
      );

      // If Web Search grounding hit quota/plan limits, fall back cleanly to standard Gemini
      if (!emittedAnyChunk && useWebSearch && (err?.status === 429 || err?.status === 400 || err?.status === 403)) {
        useWebSearch = false;
        searchFallbackNotice = true;
        i -= 1; // retry current model without search tool
        await sleep(250);
        continue;
      }

      if (emittedAnyChunk || !isRetryableError(err)) {
        break;
      }

      await sleep(350);
    }
  }

  sendEvent({ error: formatErrorMessage(lastError) });
  res.end();
});

app.post("/api/export", async (req, res) => {
  try {
    const format = String(req.body?.format || "").toLowerCase().trim();
    const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";
    const title = typeof req.body?.title === "string" ? req.body.title.trim() : "NovaChat Document";
    const images = Array.isArray(req.body?.images) ? req.body.images : [];
    const theme = String(req.body?.theme || "dark").toLowerCase().trim();

    if (!["docx", "pptx", "pdf"].includes(format)) {
      return res.status(400).json({ error: "Format must be docx, pptx, or pdf." });
    }
    if (!content) {
      return res.status(400).json({ error: "No content provided to export." });
    }

    const { buffer, mimeType, ext } = await generateDocumentBuffer({ format, title, content, images, theme });
    const safeSlug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 40) || "novachat-document";

    res.setHeader("Content-Type", mimeType);
    res.setHeader("Content-Disposition", `attachment; filename="${safeSlug}.${ext}"`);
    res.send(buffer);
  } catch (err) {
    console.error("Document export error:", err);
    res.status(500).json({ error: err?.message || "Failed to generate document." });
  }
});

if (!process.env.VERCEL) {
  app.listen(PORT, HOST, () => {
    console.log(`NovaChat server running at http://localhost:${PORT}/ (model: ${GEMINI_MODEL})`);
  });
}

export default app;
