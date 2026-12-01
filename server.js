import "dotenv/config";
import dns from "node:dns";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { GoogleGenAI } from "@google/genai";

// Prefer IPv4 on Windows to prevent transient Node fetch/undici IPv6 timeouts
dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 5500;
const HOST = process.env.HOST || "0.0.0.0";
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-flash-lite-latest").trim();
const FALLBACK_MODELS = [
  GEMINI_MODEL,
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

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

const app = express();
app.use(express.json({ limit: "1mb" }));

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
  res.json({
    ok: true,
    configured: Boolean(getApiKey()),
    model: GEMINI_MODEL,
  });
});

app.post("/api/chat", async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    return res.status(400).json({
      error: "GEMINI_API_KEY is not set. Add your API key to the .env file and restart the server.",
    });
  }

  const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const contents = rawMessages
    .filter((m) => m && typeof m.content === "string" && m.content.trim().length > 0)
    .map((m) => ({
      role: m.role === "ai" || m.role === "model" ? "model" : "user",
      parts: [{ text: m.content.trim() }],
    }));

  if (contents.length === 0) {
    return res.status(400).json({ error: "Please provide at least one message." });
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
  // Retry primary model once before moving to fallbacks
  const attempts = [GEMINI_MODEL, ...FALLBACK_MODELS];
  let lastError = null;
  let emittedAnyChunk = false;

  for (let i = 0; i < attempts.length; i += 1) {
    if (clientClosed) break;
    const modelName = attempts[i];

    try {
      const stream = await ai.models.generateContentStream({
        model: modelName,
        contents,
        config: {
          systemInstruction:
            "You are Nova AI, a helpful, concise, and clear AI assistant. Format code using fenced markdown code blocks when helpful.",
        },
      });

      for await (const chunk of stream) {
        if (clientClosed) break;
        const text = chunk.text;
        if (text) {
          emittedAnyChunk = true;
          sendEvent({ text });
        }
      }

      sendEvent({ done: true });
      res.end();
      return;
    } catch (err) {
      lastError = err;
      console.warn(
        `Gemini attempt ${i + 1} (${modelName}) failed (${err?.status || err?.cause?.code || "error"}):`,
        err?.message || err
      );

      if (emittedAnyChunk || !isRetryableError(err)) {
        break;
      }

      await sleep(350);
    }
  }

  sendEvent({ error: formatErrorMessage(lastError) });
  res.end();
});

if (!process.env.VERCEL) {
  app.listen(PORT, HOST, () => {
    console.log(`NovaChat server running at http://localhost:${PORT}/ (model: ${GEMINI_MODEL})`);
  });
}

export default app;
