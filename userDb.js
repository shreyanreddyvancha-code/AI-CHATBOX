import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { get as blobGet, put as blobPut } from "@vercel/blob";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOCAL_DB_ROOT = process.env.VERCEL
  ? "/tmp/novachat-db"
  : path.join(__dirname, ".novachat-db");
const LOCAL_USERS_AUTH_PATH = path.join(LOCAL_DB_ROOT, "auth-users.json");
const LEGACY_LOCAL_USERS_PATH = process.env.VERCEL
  ? "/tmp/novachat-users.json"
  : path.join(__dirname, ".novachat-users.json");
const LOCAL_USER_DBS_DIR = path.join(LOCAL_DB_ROOT, "users");

const BLOB_AUTH_USERS_PATH = "dbs/auth/email-users.json";
const MAX_DB_JSON_BYTES = 3 * 1024 * 1024; // Keep well under Vercel's 4.5 MB request limit

function hasBlobStorage() {
  return Boolean((process.env.BLOB_READ_WRITE_TOKEN || "").trim());
}

export function getStorageMode() {
  return hasBlobStorage() ? "vercel-blob" : "local-file";
}

function ensureDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
  } catch {
    // Ignore directory creation issues in read-only environments
  }
}

export function getUserKey(userId) {
  return crypto.createHash("sha256").update(`novachat-db:${String(userId)}`).digest("hex").slice(0, 32);
}

export function getDbId(userId) {
  return `db_${getUserKey(userId).slice(0, 12)}`;
}

function getUserDbBlobPath(userId) {
  return `dbs/users/${getUserKey(userId)}.json`;
}

function getUserDbLocalPath(userId) {
  return path.join(LOCAL_USER_DBS_DIR, `${getUserKey(userId)}.json`);
}

async function readBlobJson(pathname) {
  if (!hasBlobStorage()) return null;
  try {
    const result = await blobGet(pathname, {
      access: "private",
      useCache: false,
    });
    if (!result || !result.stream) return null;
    const text = await new Response(result.stream).text();
    if (!text) return null;
    return JSON.parse(text);
  } catch (err) {
    const msg = String(err?.message || "").toLowerCase();
    if (msg.includes("not found") || err?.statusCode === 404 || err?.status === 404) {
      return null;
    }
    throw err;
  }
}

async function writeBlobJson(pathname, data) {
  if (!hasBlobStorage()) return;
  await blobPut(pathname, JSON.stringify(data), {
    access: "private",
    allowOverwrite: true,
    addRandomSuffix: false,
    contentType: "application/json",
  });
}

function readLocalJson(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalJson(filePath, data) {
  try {
    ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  } catch {
    // Non-fatal if filesystem is read-only
  }
}

export function sanitizePreferences(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    model: typeof src.model === "string" && src.model.trim() ? src.model.trim().slice(0, 80) : "gemini-flash-lite-latest",
    persona: typeof src.persona === "string" && src.persona.trim() ? src.persona.trim().slice(0, 40) : "general",
    slideTheme: typeof src.slideTheme === "string" && src.slideTheme.trim() ? src.slideTheme.trim().slice(0, 40) : "dark",
    webSearch: Boolean(src.webSearch),
  };
}

export function sanitizeConversations(rawList) {
  if (!Array.isArray(rawList)) return [];
  const cleaned = [];
  for (const chat of rawList.slice(0, 200)) {
    if (!chat || typeof chat !== "object" || !Array.isArray(chat.messages)) continue;
    const messages = [];
    for (const msg of chat.messages.slice(0, 300)) {
      if (!msg || typeof msg !== "object") continue;
      const role = msg.role === "ai" || msg.role === "model" ? "ai" : "user";
      const item = {
        role,
        content: typeof msg.content === "string" ? msg.content.slice(0, 120000) : "",
      };
      if (typeof msg.preferredFormat === "string" && msg.preferredFormat) {
        item.preferredFormat = msg.preferredFormat.slice(0, 20);
      }
      if (Array.isArray(msg.sources) && msg.sources.length > 0) {
        item.sources = msg.sources
          .filter((s) => s && typeof s.uri === "string")
          .slice(0, 10)
          .map((s) => ({
            uri: s.uri.slice(0, 500),
            title: typeof s.title === "string" ? s.title.slice(0, 200) : s.uri.slice(0, 200),
          }));
      }
      if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        item.attachments = msg.attachments
          .filter((a) => a && typeof a === "object")
          .slice(0, 5)
          .map((a) => ({
            kind: typeof a.kind === "string" ? a.kind.slice(0, 30) : "file",
            name: typeof a.name === "string" ? a.name.slice(0, 160) : "attachment",
            mimeType: typeof a.mimeType === "string" ? a.mimeType.slice(0, 120) : "",
            ...(typeof a.data === "string" && a.data.length <= 1_400_000 ? { data: a.data } : {}),
            ...(typeof a.text === "string" ? { text: a.text.slice(0, 60000) } : {}),
          }));
      }
      messages.push(item);
    }
    if (messages.length === 0) continue;
    cleaned.push({
      id:
        typeof chat.id === "string" && chat.id.trim()
          ? chat.id.trim().slice(0, 80)
          : `chat_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      title: typeof chat.title === "string" && chat.title.trim() ? chat.title.trim().slice(0, 120) : "New Chat",
      updatedAt: Number(chat.updatedAt) || Date.now(),
      messages,
    });
  }

  // Enforce JSON payload cap by compacting base64 images if needed
  let json = JSON.stringify(cleaned);
  if (Buffer.byteLength(json, "utf8") > MAX_DB_JSON_BYTES) {
    for (const chat of cleaned) {
      for (const msg of chat.messages) {
        if (Array.isArray(msg.attachments)) {
          msg.attachments = msg.attachments.map((att) =>
            att.kind === "image"
              ? { kind: "image-ref", name: att.name, mimeType: att.mimeType }
              : att
          );
        }
      }
      json = JSON.stringify(cleaned);
      if (Buffer.byteLength(json, "utf8") <= MAX_DB_JSON_BYTES) break;
    }
  }
  return cleaned;
}

function createEmptyUserDb(user) {
  const now = Date.now();
  return {
    version: 1,
    dbId: getDbId(user.id),
    owner: {
      id: String(user.id || ""),
      fullName: String(user.fullName || ""),
      email: String(user.email || ""),
      provider: String(user.provider || "email"),
    },
    createdAt: now,
    updatedAt: now,
    preferences: sanitizePreferences({}),
    conversations: [],
  };
}

export async function ensureUserDatabase(user) {
  if (!user || !user.id) {
    throw new Error("Authenticated user is required.");
  }

  let db = null;
  if (hasBlobStorage()) {
    try {
      db = await readBlobJson(getUserDbBlobPath(user.id));
    } catch (err) {
      console.warn("Blob read failed, falling back to local user DB:", err?.message || err);
    }
  }
  if (!db) {
    db = readLocalJson(getUserDbLocalPath(user.id), null);
  }

  if (!db) {
    db = createEmptyUserDb(user);
    await saveUserDatabaseRecord(user.id, db);
  } else {
    db.dbId = db.dbId || getDbId(user.id);
    db.preferences = sanitizePreferences(db.preferences);
    db.conversations = sanitizeConversations(db.conversations);
  }

  return db;
}

async function saveUserDatabaseRecord(userId, db) {
  writeLocalJson(getUserDbLocalPath(userId), db);
  if (hasBlobStorage()) {
    await writeBlobJson(getUserDbBlobPath(userId), db);
  }
}

export async function updateUserDatabase(user, patch = {}) {
  const existing = await ensureUserDatabase(user);
  const next = {
    ...existing,
    version: 1,
    dbId: existing.dbId || getDbId(user.id),
    owner: {
      id: String(user.id || ""),
      fullName: String(user.fullName || existing.owner?.fullName || ""),
      email: String(user.email || existing.owner?.email || ""),
      provider: String(user.provider || existing.owner?.provider || "email"),
    },
    updatedAt: Date.now(),
    preferences:
      patch.preferences !== undefined
        ? sanitizePreferences({ ...existing.preferences, ...patch.preferences })
        : sanitizePreferences(existing.preferences),
    conversations:
      patch.conversations !== undefined
        ? sanitizeConversations(patch.conversations)
        : sanitizeConversations(existing.conversations),
  };

  await saveUserDatabaseRecord(user.id, next);
  return next;
}

export async function readEmailUsersRegistry() {
  const localNew = readLocalJson(LOCAL_USERS_AUTH_PATH, {});
  const localLegacy = readLocalJson(LEGACY_LOCAL_USERS_PATH, {});
  let merged = { ...localLegacy, ...localNew };

  if (hasBlobStorage()) {
    try {
      const remote = await readBlobJson(BLOB_AUTH_USERS_PATH);
      if (remote && typeof remote === "object") {
        merged = { ...merged, ...remote };
      }
    } catch (err) {
      console.warn("Could not read remote email user registry:", err?.message || err);
    }
  }
  return merged;
}

export async function writeEmailUserRecord(record) {
  const existing = await readEmailUsersRegistry();
  const updated = {
    ...existing,
    [record.email]: record,
  };
  writeLocalJson(LOCAL_USERS_AUTH_PATH, updated);
  if (hasBlobStorage()) {
    await writeBlobJson(BLOB_AUTH_USERS_PATH, updated);
  }
  return updated;
}
