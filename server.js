import "dotenv/config";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { GoogleGenAI } from "@google/genai";
import { extractTextFromDocx, generateDocumentBuffer } from "./documentGenerator.js";
import {
  ensureUserDatabase,
  getDbId,
  getStorageMode,
  readEmailUsersRegistry,
  updateUserDatabase,
  writeEmailUserRecord,
} from "./userDb.js";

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

const SESSION_COOKIE = "novachat_session";
const OAUTH_STATE_COOKIE = "novachat_oauth_state";
const VAULT_COOKIE = "novachat_vault";

function getSessionSecret() {
  const seed = (
    process.env.AUTH_SESSION_SECRET ||
    process.env.GOOGLE_CLIENT_SECRET ||
    process.env.GITHUB_CLIENT_SECRET ||
    process.env.GEMINI_API_KEY ||
    "novachat-local-session-seed"
  ).trim();
  return crypto.createHash("sha256").update(`novachat-auth-v1:${seed}`).digest();
}

function signToken(payload) {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", getSessionSecret()).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

function verifyToken(token) {
  if (typeof token !== "string" || !token.includes(".")) return null;
  const dotIdx = token.lastIndexOf(".");
  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!encoded || !sig) return null;

  const expected = crypto.createHmac("sha256", getSessionSecret()).update(encoded).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (parsed?.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers?.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isSecureRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return Boolean(req.secure || proto === "https");
}

function getBaseUrl(req) {
  const explicit = (process.env.APP_BASE_URL || "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "http")
    .split(",")[0]
    .trim();
  const host = String(req.headers["x-forwarded-host"] || req.get("host") || `localhost:${PORT}`)
    .split(",")[0]
    .trim();
  return `${proto}://${host}`;
}

function getOAuthConfig(req) {
  const baseUrl = getBaseUrl(req);
  const googleClientId = (process.env.GOOGLE_CLIENT_ID || "").trim();
  const googleClientSecret = (process.env.GOOGLE_CLIENT_SECRET || "").trim();
  const githubClientId = (process.env.GITHUB_CLIENT_ID || "").trim();
  const githubClientSecret = (process.env.GITHUB_CLIENT_SECRET || "").trim();

  return {
    google: {
      enabled: Boolean(googleClientId && googleClientSecret),
      clientId: googleClientId,
      clientSecret: googleClientSecret,
      redirectUri: `${baseUrl}/api/auth/google/callback`,
    },
    github: {
      enabled: Boolean(githubClientId && githubClientSecret),
      clientId: githubClientId,
      clientSecret: githubClientSecret,
      redirectUri: `${baseUrl}/api/auth/github/callback`,
    },
  };
}

function setSignedSession(res, req, user) {
  const userId = String(user.id || "");
  const cleanUser = {
    id: userId,
    dbId: userId ? getDbId(userId) : "",
    fullName: String(user.fullName || user.email || "NovaChat User"),
    email: String(user.email || ""),
    provider: String(user.provider || "email"),
    imageUrl: String(user.imageUrl || ""),
  };
  const token = signToken({
    user: cleanUser,
    exp: Date.now() + 14 * 24 * 60 * 60 * 1000,
  });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/",
    maxAge: 14 * 24 * 60 * 60 * 1000,
  });
  return cleanUser;
}

function getSessionUser(req) {
  const cookies = parseCookies(req);
  const verified = verifyToken(cookies[SESSION_COOKIE]);
  return verified?.user || null;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const actual = crypto.scryptSync(String(password), String(salt), 64);
  const expected = Buffer.from(String(expectedHash), "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function getVaultUsers(req) {
  const cookies = parseCookies(req);
  const verified = verifyToken(cookies[VAULT_COOKIE]);
  return verified?.accounts && typeof verified.accounts === "object" ? verified.accounts : {};
}

function saveVaultUser(res, req, existingVault, record) {
  const updated = { ...existingVault, [record.email]: record };
  const keys = Object.keys(updated);
  if (keys.length > 5) {
    delete updated[keys[0]];
  }
  const token = signToken({ accounts: updated, exp: Date.now() + 90 * 24 * 60 * 60 * 1000 });
  res.cookie(VAULT_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/",
    maxAge: 90 * 24 * 60 * 60 * 1000,
  });
}

const app = express();
app.use(express.json({ limit: "4.4mb" }));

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

function renderLegalPage(title, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} — NovaChat</title>
  <link rel="stylesheet" href="/style.css" />
</head>
<body style="overflow:auto;background:#060913;color:#f4f7ff;font-family:Inter,-apple-system,sans-serif;padding:40px 20px;">
  <main style="max-width:720px;margin:0 auto;padding:28px;border-radius:20px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);">
    <h1 style="margin:0 0 14px;font-size:24px;">${title}</h1>
    ${bodyHtml}
    <p style="margin-top:24px;"><a href="/" style="color:#34d399;text-decoration:none;font-weight:600;">← Back to NovaChat</a></p>
  </main>
</body>
</html>`;
}

app.get("/privacy", (_req, res) => {
  res.type("html").send(
    renderLegalPage(
      "Privacy Policy",
      `<p>NovaChat respects your privacy. When you sign in with Google, GitHub, or Email, NovaChat only requests your basic profile details (name, email address, and profile avatar) to display your signed-in account inside the app.</p>
       <p>Guest chats remain stored locally in your browser's storage. Signed-in users receive their own isolated private chat database keyed to their account, and messages are sent only to the configured AI model API to generate responses when you submit a message.</p>
       <p>For questions or data deletion requests, contact <a href="mailto:shreyanreddyvancha@gmail.com" style="color:#34d399;">shreyanreddyvancha@gmail.com</a>.</p>`
    )
  );
});

app.get("/terms", (_req, res) => {
  res.type("html").send(
    renderLegalPage(
      "Terms of Service",
      `<p>NovaChat is an AI chat and document export assistant powered by Google Gemini. You may use NovaChat as a guest or sign in using Google, GitHub, or Email.</p>
       <p>Please do not submit unlawful, harmful, or abusive content. AI responses and generated documents are provided as-is for informational and productivity purposes.</p>
       <p>Contact: <a href="mailto:shreyanreddyvancha@gmail.com" style="color:#34d399;">shreyanreddyvancha@gmail.com</a>.</p>`
    )
  );
});

app.get("/api/health", (req, res) => {
  const oauth = getOAuthConfig(req);
  res.json({
    ok: true,
    configured: Boolean(getApiKey()),
    authProviders: {
      google: oauth.google.enabled,
      github: oauth.github.enabled,
      email: true,
    },
    model: GEMINI_MODEL,
    models: ALLOWED_MODELS,
  });
});

app.get("/api/auth/config", (req, res) => {
  const oauth = getOAuthConfig(req);
  const user = getSessionUser(req);
  res.json({
    providers: {
      google: oauth.google.enabled,
      github: oauth.github.enabled,
      email: true,
    },
    callbacks: {
      google: oauth.google.redirectUri,
      github: oauth.github.redirectUri,
    },
    storageMode: getStorageMode(),
    authenticated: Boolean(user),
    user,
  });
});

app.get("/api/auth/me", (req, res) => {
  const user = getSessionUser(req);
  res.json({
    storageMode: getStorageMode(),
    authenticated: Boolean(user),
    user,
  });
});

app.post("/api/auth/register", async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Please enter a valid email address." });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters." });
  }

  try {
    const registryUsers = await readEmailUsersRegistry();
    const vaultUsers = getVaultUsers(req);
    if (registryUsers[email] || vaultUsers[email]) {
      return res.status(409).json({ error: "An account with this email already exists. Please sign in." });
    }

    const fullName = name.length >= 2 ? name.slice(0, 60) : email.split("@")[0];
    const { salt, hash } = hashPassword(password);
    const record = {
      id: `email:${crypto.createHash("sha256").update(email).digest("hex").slice(0, 16)}`,
      email,
      fullName,
      salt,
      hash,
      createdAt: Date.now(),
    };

    await writeEmailUserRecord(record);
    saveVaultUser(res, req, vaultUsers, record);

    const user = setSignedSession(res, req, {
      id: record.id,
      fullName: record.fullName,
      email: record.email,
      provider: "email",
      imageUrl: "",
    });
    const db = await ensureUserDatabase(user);

    return res.json({
      ok: true,
      user,
      db: {
        dbId: db.dbId,
        storageMode: getStorageMode(),
        preferences: db.preferences,
        conversations: db.conversations,
      },
    });
  } catch (err) {
    console.error("Email registration error:", err);
    return res.status(500).json({ error: "Could not create account database. Please try again." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";

  if (!email || !password) {
    return res.status(400).json({ error: "Please enter both email and password." });
  }

  try {
    const registryUsers = await readEmailUsersRegistry();
    const vaultUsers = getVaultUsers(req);
    const record = registryUsers[email] || vaultUsers[email];

    if (!record || !verifyPassword(password, record.salt, record.hash)) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const user = setSignedSession(res, req, {
      id: record.id,
      fullName: record.fullName,
      email: record.email,
      provider: "email",
      imageUrl: "",
    });
    const db = await ensureUserDatabase(user);

    return res.json({
      ok: true,
      user,
      db: {
        dbId: db.dbId,
        storageMode: getStorageMode(),
        preferences: db.preferences,
        conversations: db.conversations,
      },
    });
  } catch (err) {
    console.error("Email login error:", err);
    return res.status(500).json({ error: "Could not load account database. Please try again." });
  }
});

app.get("/api/user-db", async (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.id) {
    return res.status(401).json({ error: "Sign in required to access your personal database." });
  }

  try {
    const db = await ensureUserDatabase(user);
    return res.json({
      ok: true,
      dbId: db.dbId,
      storageMode: getStorageMode(),
      createdAt: db.createdAt,
      updatedAt: db.updatedAt,
      preferences: db.preferences,
      conversations: db.conversations,
    });
  } catch (err) {
    console.error("Load user DB error:", err);
    return res.status(500).json({ error: "Failed to load user database." });
  }
});

app.put("/api/user-db", async (req, res) => {
  const user = getSessionUser(req);
  if (!user || !user.id) {
    return res.status(401).json({ error: "Sign in required to save to your personal database." });
  }

  try {
    const patch = {};
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, "conversations")) {
      patch.conversations = req.body.conversations;
    }
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, "preferences")) {
      patch.preferences = req.body.preferences;
    }
    const db = await updateUserDatabase(user, patch);
    return res.json({
      ok: true,
      dbId: db.dbId,
      storageMode: getStorageMode(),
      updatedAt: db.updatedAt,
    });
  } catch (err) {
    console.error("Save user DB error:", err);
    return res.status(500).json({ error: "Failed to save user database." });
  }
});

app.post("/api/auth/logout", (req, res) => {
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/",
  });
  return res.json({ ok: true });
});

app.get("/api/auth/google", (req, res) => {
  const { google } = getOAuthConfig(req);
  if (!google.enabled) {
    return res.redirect("/?auth_error=google_not_configured");
  }

  const state = crypto.randomBytes(24).toString("hex");
  const stateCookie = signToken({ state, provider: "google", exp: Date.now() + 10 * 60 * 1000 });
  res.cookie(OAUTH_STATE_COOKIE, stateCookie, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/",
    maxAge: 10 * 60 * 1000,
  });

  const params = new URLSearchParams({
    client_id: google.clientId,
    redirect_uri: google.redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  return res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

app.get("/api/auth/google/callback", async (req, res) => {
  const cookies = parseCookies(req);
  const stateToken = verifyToken(cookies[OAUTH_STATE_COOKIE]);
  res.clearCookie(OAUTH_STATE_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/",
  });

  const code = typeof req.query?.code === "string" ? req.query.code : "";
  const state = typeof req.query?.state === "string" ? req.query.state : "";

  if (req.query?.error) {
    return res.redirect(`/?auth_error=${encodeURIComponent(String(req.query.error))}`);
  }
  if (!code || !stateToken || stateToken.provider !== "google" || stateToken.state !== state) {
    return res.redirect("/?auth_error=google_state_mismatch");
  }

  try {
    const { google } = getOAuthConfig(req);
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: google.clientId,
        client_secret: google.clientSecret,
        redirect_uri: google.redirectUri,
        grant_type: "authorization_code",
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      throw new Error(tokenData.error_description || tokenData.error || "Google token exchange failed");
    }

    const userRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const profile = await userRes.json();
    if (!userRes.ok || !profile?.sub) {
      throw new Error("Could not load Google profile");
    }

    const user = setSignedSession(res, req, {
      id: `google:${profile.sub}`,
      fullName: profile.name || profile.email || "Google User",
      email: profile.email || "",
      provider: "google",
      imageUrl: profile.picture || "",
    });
    await ensureUserDatabase(user);
    return res.redirect("/");
  } catch (err) {
    console.error("Google OAuth callback error:", err);
    return res.redirect("/?auth_error=google_login_failed");
  }
});

app.get("/api/auth/github", (req, res) => {
  const { github } = getOAuthConfig(req);
  if (!github.enabled) {
    return res.redirect("/?auth_error=github_not_configured");
  }

  const state = crypto.randomBytes(24).toString("hex");
  const stateCookie = signToken({ state, provider: "github", exp: Date.now() + 10 * 60 * 1000 });
  res.cookie(OAUTH_STATE_COOKIE, stateCookie, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/",
    maxAge: 10 * 60 * 1000,
  });

  const params = new URLSearchParams({
    client_id: github.clientId,
    redirect_uri: github.redirectUri,
    scope: "read:user user:email",
    state,
  });
  return res.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
});

app.get("/api/auth/github/callback", async (req, res) => {
  const cookies = parseCookies(req);
  const stateToken = verifyToken(cookies[OAUTH_STATE_COOKIE]);
  res.clearCookie(OAUTH_STATE_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/",
  });

  const code = typeof req.query?.code === "string" ? req.query.code : "";
  const state = typeof req.query?.state === "string" ? req.query.state : "";

  if (req.query?.error) {
    return res.redirect(`/?auth_error=${encodeURIComponent(String(req.query.error))}`);
  }
  if (!code || !stateToken || stateToken.provider !== "github" || stateToken.state !== state) {
    return res.redirect("/?auth_error=github_state_mismatch");
  }

  try {
    const { github } = getOAuthConfig(req);
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: github.clientId,
        client_secret: github.clientSecret,
        code,
        redirect_uri: github.redirectUri,
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      throw new Error(tokenData.error_description || tokenData.error || "GitHub token exchange failed");
    }

    const ghHeaders = {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "NovaChat-App",
    };

    const userRes = await fetch("https://api.github.com/user", { headers: ghHeaders });
    const profile = await userRes.json();
    if (!userRes.ok || !profile?.id) {
      throw new Error("Could not load GitHub profile");
    }

    let email = profile.email || "";
    if (!email) {
      const emailRes = await fetch("https://api.github.com/user/emails", { headers: ghHeaders });
      if (emailRes.ok) {
        const emails = await emailRes.json();
        const primary = Array.isArray(emails)
          ? emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified) || emails[0]
          : null;
        email = primary?.email || "";
      }
    }

    const user = setSignedSession(res, req, {
      id: `github:${profile.id}`,
      fullName: profile.name || profile.login || "GitHub User",
      email,
      provider: "github",
      imageUrl: profile.avatar_url || "",
    });
    await ensureUserDatabase(user);
    return res.redirect("/");
  } catch (err) {
    console.error("GitHub OAuth callback error:", err);
    return res.redirect("/?auth_error=github_login_failed");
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
