"use strict";

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { promisify } = require("util");
const { createClient } = require("@supabase/supabase-js");

const scrypt = promisify(crypto.scrypt);

loadLocalEnv();

const app = express();

const SUPABASE_CONFIG = firstEnvWithKey(
  "DESORDEM_SUPABASE_URL",
  "SUPABASE_URL",
);
const SUPABASE_URL = SUPABASE_CONFIG.value;
const SUPABASE_KEY_CONFIG = firstEnvWithKey(
  "DESORDEM_SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "DESORDEM_SUPABASE_SECRET_KEY",
  "DESORDEM_SUPABASE_SERVICE_KEY",
  "DESORDEM_SUPABASE_ANON_KEY",
  "DESORDEM_SUPABASE_PUBLISHABLE_KEY",
  "NEXT_PUBLIC_DESORDEM_SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_ANON_KEY",
);
const SUPABASE_KEY = SUPABASE_KEY_CONFIG.value;
const PRIVILEGED_KEY =
  /SERVICE|SECRET/i.test(SUPABASE_KEY_CONFIG.name) ||
  SUPABASE_KEY.startsWith("sb_secret_") ||
  decodedJwtRole(SUPABASE_KEY) === "service_role";

const SESSION_COOKIE = "desordem_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const RECOVERY_TTL_SECONDS = 60 * 60;
const IMAGE_BUCKET = "character-images";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

let supabase = null;
let privilegedMode = PRIVILEGED_KEY;

function loadLocalEnv() {
  if (process.env.VERCEL) return;

  for (const fileName of [".env.local", ".env"]) {
    const filePath = path.join(__dirname, fileName);
    if (!fs.existsSync(filePath)) continue;

    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const equalsIndex = trimmed.indexOf("=");
      if (equalsIndex === -1) continue;

      const key = trimmed.slice(0, equalsIndex).trim();
      const value = trimmed.slice(equalsIndex + 1).trim().replace(/^['"]|['"]$/g, "");
      if (key && process.env[key] === undefined) process.env[key] = value;
    }
  }
}

function firstEnv(...keys) {
  return firstEnvWithKey(...keys).value;
}

function firstEnvWithKey(...keys) {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) return { name: key, value };
  }
  return { name: "", value: "" };
}

function decodedJwtRole(token) {
  try {
    const part = String(token).split(".")[1];
    if (!part) return "";
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return String(payload.role || "");
  } catch (_) {
    return "";
  }
}

function initSupabase() {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.warn(
      "Variáveis DESORDEM_SUPABASE_URL e DESORDEM_SUPABASE_SERVICE_ROLE_KEY/DESORDEM_SUPABASE_ANON_KEY não configuradas. Fichas não serão persistidas."
    );
    return null;
  }

  return createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function databaseReady() {
  return Boolean(supabase);
}

function authReady() {
  return Boolean(supabase && privilegedMode);
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await scrypt(password, salt, 64);
  return `scrypt$16384$8$1$${salt}$${derived.toString("hex")}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const salt = parts[4];
  const expected = Buffer.from(parts[5], "hex");
  const actual = await scrypt(password, salt, expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function normalizeLogin(value) {
  return String(value || "").trim().toLocaleLowerCase("pt-BR");
}

function validHandle(value) {
  return /^[a-z0-9][a-z0-9_.-]{2,31}$/i.test(String(value || ""));
}

function validEmail(value) {
  const email = String(value || "").trim();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function validPassword(value) {
  return typeof value === "string" && value.length >= 8 && value.length <= 128;
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    handle: row.handle,
    email: row.email,
    createdAt: row.created_at || row.createdAt || "",
  };
}

function cookieValue(value) {
  return String(value).replace(/[;,\s]/g, "");
}

function parseCookies(req) {
  const result = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (key) result[key] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return result;
}

function isSecureRequest(req) {
  return (
    process.env.NODE_ENV === "production" ||
    String(req.get("x-forwarded-proto") || "").split(",")[0] === "https"
  );
}

function setSessionCookie(res, req, token) {
  const flags = [
    `${SESSION_COOKIE}=${cookieValue(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (isSecureRequest(req)) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));
}

function clearSessionCookie(res, req) {
  const flags = [
    `${SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (isSecureRequest(req)) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));
}

async function createSession(req, res, userId) {
  const token = randomToken();
  const { error } = await supabase.from("desordem_sessions").insert({
    token_hash: sha256(token),
    user_id: userId,
    expires_at: new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString(),
  });
  if (error) throw new Error(error.message);
  setSessionCookie(res, req, token);
}

function generateRecoveryCode() {
  // randomToken usa base64url; remover '-' e '_' poderia gerar códigos curtos.
  // Amostragem com rejeição garante sempre 12 caracteres alfanuméricos.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let raw = "";
  while (raw.length < 12) {
    for (const byte of crypto.randomBytes(16)) {
      if (raw.length >= 12) break;
      if (byte < alphabet.length * 7) raw += alphabet[byte % alphabet.length];
    }
  }
  return `DES-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

async function issueRecoveryCode(userId) {
  const code = generateRecoveryCode();
  const { error } = await supabase.from("desordem_recovery_codes").insert({
    code_hash: sha256(normalizeLogin(code)),
    user_id: userId,
    expires_at: new Date(Date.now() + RECOVERY_TTL_SECONDS * 1000).toISOString(),
  });
  if (error) throw new Error(error.message);
  return code;
}

async function resolveUser(req) {
  if (Object.prototype.hasOwnProperty.call(req, "user")) return req.user;
  req.user = null;

  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token || !authReady()) return req.user;

  const tokenHash = sha256(token);
  const { data: session, error: sessionError } = await supabase
    .from("desordem_sessions")
    .select("user_id,expires_at")
    .eq("token_hash", tokenHash)
    .maybeSingle();

  if (sessionError || !session) return req.user;
  if (Date.parse(session.expires_at || "") <= Date.now()) {
    await supabase.from("desordem_sessions").delete().eq("token_hash", tokenHash);
    return req.user;
  }

  const { data: user, error: userError } = await supabase
    .from("desordem_users")
    .select("id,handle,email,created_at")
    .eq("id", session.user_id)
    .maybeSingle();

  if (!userError && user) {
    req.user = user;
    req.sessionHash = tokenHash;
  }
  return req.user;
}

function requireAuth(req, res) {
  if (!authReady()) {
    res.status(503).json({ error: "Autenticação requer a chave service_role do Supabase." });
    return null;
  }
  if (!req.user) {
    res.status(401).json({ error: "Entre na sua conta para continuar." });
    return null;
  }
  return req.user;
}

async function listSheets(req) {
  if (!supabase) throw new Error("Supabase não configurado");

  const { data, error } = await supabase
    .from("sheets")
    .select("id,data,owner_id,is_private,image_path,created_at,updated_at");

  if (error) throw new Error(error.message);

  const tombstoned = new Set(await listDeletedSheets());

  return (data || [])
    .filter((row) => !tombstoned.has(row.id))
    .filter((row) => isSheetVisible(row, req.user))
    .sort((left, right) => {
      return timestampValue(serializeSheetRow(right).updatedAt) - timestampValue(serializeSheetRow(left).updatedAt);
    });
}

async function listCampaigns() {
  if (!supabase) throw new Error("Supabase não configurado");
  const { data, error } = await supabase.from("campaigns").select("id,data,created_at,updated_at");
  if (error) throw new Error(error.message);
  return (data || []).map((row) => ({ ...(row.data || {}), id: row.id, createdAt: row.data?.createdAt || row.created_at || "", updatedAt: row.data?.updatedAt || row.updated_at || "" }));
}

async function writeCampaign(id, campaign) {
  if (!supabase) throw new Error("Supabase não configurado");
  if (!id || id !== campaign.id) throw new Error("ID inválido para gravação de campanha.");
  const { error } = await supabase.from("campaigns").upsert({ id, data: campaign }, { onConflict: "id" });
  if (error) throw new Error(error.message);
  return campaign;
}

async function deleteCampaignRecord(req, id) {
  if (!supabase) throw new Error("Supabase não configurado");
  const { data: rows, error: listError } = await supabase
    .from("sheets")
    .select("id,data,owner_id,is_private");
  if (listError) throw new Error(listError.message);
  for (const row of rows || []) {
    const sheet = row.data && typeof row.data === "object" ? { ...row.data } : {};
    if (sheet.campaignId !== id) continue;
    // Fichas privadas só podem ser alteradas pelo responsável; ao excluir uma
    // campanha compartilhada, elas ficam com o vínculo órfão, mas intactas.
    if (!isSheetVisible(row, req.user)) continue;
    sheet.campaignId = "";
    sheet.campaignName = "";
    const { error: updateError } = await supabase
      .from("sheets")
      .update({ data: sheet })
      .eq("id", row.id);
    if (updateError) throw new Error(updateError.message);
  }
  const { error } = await supabase.from("campaigns").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

async function listDeletedSheets() {
  if (!supabase) throw new Error("Supabase não configurado");

  const { data, error } = await supabase
    .from("deleted_sheets")
    .select("id");

  if (error) throw new Error(error.message);

  return (data || []).map((row) => row.id);
}

async function getSheetRow(id) {
  if (!supabase) throw new Error("Supabase não configurado");
  const { data, error } = await supabase
    .from("sheets")
    .select("id,data,owner_id,is_private,image_path,created_at,updated_at")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}

function isSheetVisible(row, user) {
  if (!row?.is_private) return true;
  return Boolean(user && row.owner_id && row.owner_id === user.id);
}

function canWriteSheet(row, user) {
  if (!row?.is_private) return true;
  return Boolean(user && row.owner_id && row.owner_id === user.id);
}

// A imagem é um dado pessoal do responsável pela ficha. Diferente da edição
// colaborativa de fichas públicas, enviar/substituir/remover retrato exige
// que a conta seja a dona. Fichas legadas sem owner_id continuam acessíveis.
function canWriteSheetImage(row, user) {
  if (!row) return false;
  if (!row.owner_id) return true;
  return Boolean(user && user.id === row.owner_id);
}

function assertSheetAccess(req, row) {
  if (!row) return null;
  if (!isSheetVisible(row, req.user)) {
    const error = new Error("Ficha não encontrada.");
    error.status = 404;
    throw error;
  }
  if (!canWriteSheet(row, req.user)) {
    const error = new Error("Você não tem permissão para alterar esta ficha.");
    error.status = 403;
    throw error;
  }
  return row;
}

async function getSheet(req, id) {
  const row = await getSheetRow(id);
  if (!row || !isSheetVisible(row, req.user)) {
    const error = new Error("Ficha não encontrada.");
    error.status = 404;
    throw error;
  }
  return row;
}

async function writeSheet(req, id, incoming) {
  if (!supabase) throw new Error("Supabase não configurado");
  if (!id || !incoming || typeof incoming !== "object" || id !== incoming.id) {
    throw new Error("ID inválido para gravação de ficha.");
  }

  const existing = await getSheetRow(id);
  if (existing) assertSheetAccess(req, existing);

  const { data: tombstone } = await supabase
    .from("deleted_sheets")
    .select("id")
    .eq("id", id)
    .maybeSingle();

  if (tombstone) {
    const error = new Error("Esta ficha foi excluída e não pode ser recriada.");
    error.status = 409;
    throw error;
  }

  const wantsPrivate = incoming.isPrivate === true || incoming.is_private === true;
  if (wantsPrivate && !req.user) {
    const error = new Error("Entre na sua conta para criar uma ficha privada.");
    error.status = 403;
    throw error;
  }

  const ownerId = existing?.owner_id || (req.user ? req.user.id : null);
  if (existing?.owner_id && req.user?.id !== existing.owner_id && wantsPrivate !== Boolean(existing.is_private)) {
    const error = new Error("Somente o responsável pela ficha pode alterar sua privacidade.");
    error.status = 403;
    throw error;
  }

  const wasPrivate = Boolean(existing?.is_private);
  const isPrivate = existing ? (req.user?.id === ownerId ? wantsPrivate : wasPrivate) : wantsPrivate;
  if (isPrivate && !ownerId) {
    const error = new Error("Ficha privada sem responsável.");
    error.status = 403;
    throw error;
  }

  const sheet = {
    ...incoming,
    id,
    ownerId: ownerId || "",
    isPrivate,
    // imagePath só é alterado pelos endpoints de imagem, nunca pelo payload da ficha.
    imagePath: existing?.image_path || "",
  };
  delete sheet.is_private;
  delete sheet.owner_id;

  const { error } = await supabase
    .from("sheets")
    .upsert({
      id,
      data: sheet,
      owner_id: ownerId || null,
      is_private: isPrivate,
    }, { onConflict: "id" });

  if (error) throw new Error(error.message);

  // Responde com a linha authoritative (owner/privacidade vindos do banco),
  // não com o payload enviado pelo navegador.
  return serializeSheetRow(await getSheetRow(id));
}

async function deleteSheetRecord(req, id) {
  if (!supabase) throw new Error("Supabase não configurado");
  const row = await getSheetRow(id);
  if (!row) {
    const error = new Error("Ficha não encontrada.");
    error.status = 404;
    throw error;
  }
  assertSheetAccess(req, row);

  const { error: tombstoneError } = await supabase
    .from("deleted_sheets")
    .upsert({ id }, { onConflict: "id" });

  if (tombstoneError) throw new Error(tombstoneError.message);

  if (row.image_path) await removeStoredImage(row.image_path);

  const { error } = await supabase
    .from("sheets")
    .delete()
    .eq("id", id);

  if (error) throw new Error(error.message);
}

async function removeStoredImage(imagePath) {
  if (!supabase || !imagePath) return;
  const { error } = await supabase.storage.from(IMAGE_BUCKET).remove([imagePath]);
  if (error) console.warn("Falha ao remover imagem antiga:", error.message);
}

function serializeSheetRow(row) {
  const sheet = row?.data && typeof row.data === "object" ? row.data : {};
  return {
    ...sheet,
    id: sheet.id || row.id,
    createdAt: sheet.createdAt || row.created_at || "",
    updatedAt: sheet.updatedAt || row.updated_at || "",
    ownerId: row?.owner_id || sheet.ownerId || "",
    isPrivate: row?.is_private ?? sheet.isPrivate ?? false,
    // image_path é authoritative quando a coluna existe. null significa
    // "sem imagem" e não pode cair no imagePath antigo guardado em data.
    imagePath: Object.prototype.hasOwnProperty.call(row || {}, "image_path")
      ? row.image_path || ""
      : sheet.imagePath || "",
  };
}

function timestampValue(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function imageExtension(mimeType) {
  return ALLOWED_IMAGE_TYPES[mimeType] || "";
}

function validImageSignature(buffer, mimeType) {
  if (mimeType === "image/png") {
    return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mimeType === "image/jpeg") {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === "image/webp") {
    return (
      buffer.length >= 12 &&
      buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP"
    );
  }
  return false;
}

function parseImageDataUrl(dataUrl) {
  const match = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || ""));
  if (!match) return null;
  const mimeType = match[1].toLocaleLowerCase("pt-BR");
  if (!imageExtension(mimeType)) return null;
  const buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) return null;
  if (!validImageSignature(buffer, mimeType)) return null;
  return { mimeType, buffer };
}

async function getOwnedSheetForImage(req, id, write = false) {
  const row = await getSheetRow(id);
  if (!row || !isSheetVisible(row, req.user)) {
    const error = new Error("Ficha não encontrada.");
    error.status = 404;
    throw error;
  }
  if (write && !canWriteSheetImage(row, req.user)) {
    const error = new Error("Somente o responsável pela ficha pode alterar o retrato.");
    error.status = 403;
    throw error;
  }
  return row;
}

app.use(express.json({ limit: "9mb" }));

const apiRouter = express.Router();

apiRouter.use(async (req, res, next) => {
  try {
    await resolveUser(req);

    if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.get("origin")) {
      let originHost = "";
      try {
        originHost = new URL(req.get("origin")).host;
      } catch (_) {
        originHost = "";
      }
      const requestHost = req.get("x-forwarded-host") || req.get("host") || "";
      if (originHost && requestHost && originHost.split(",")[0] !== requestHost.split(",")[0]) {
        return res.status(403).json({ error: "Requisição de origem não autorizada." });
      }
    }
    next();
  } catch (error) {
    next(error);
  }
});

apiRouter.get("/health", (req, res) => {
  res.json({
    database: supabase ? "connected" : "unconfigured",
    auth: authReady() ? "available" : "unavailable",
    storage: supabase ? "available" : "unavailable",
  });
});

// --- Autenticação ----------------------------------------------------------

apiRouter.get("/auth/me", (req, res) => {
  res.json({ user: publicUser(req.user), authAvailable: authReady() });
});

apiRouter.post("/auth/register", async (req, res) => {
  try {
    if (!authReady()) {
      return res.status(503).json({ error: "Autenticação requer a chave service_role do Supabase." });
    }
    const handle = String(req.body?.handle || "").trim();
    const email = String(req.body?.email || "").trim();
    const password = req.body?.password;

    if (!validHandle(handle)) {
      return res.status(400).json({ error: "Use um usuário de 3 a 32 letras, números, pontos, hífens ou underscore." });
    }
    if (!validEmail(email)) {
      return res.status(400).json({ error: "Informe um e-mail válido." });
    }
    if (!validPassword(password)) {
      return res.status(400).json({ error: "A senha deve ter entre 8 e 128 caracteres." });
    }

    const passwordHash = await hashPassword(password);
    const { data: user, error } = await supabase
      .from("desordem_users")
      .insert({ handle, email, password_hash: passwordHash })
      .select("id,handle,email,created_at")
      .single();

    if (error) {
      if (/unique|duplicate/i.test(error.message)) {
        return res.status(409).json({ error: "Usuário ou e-mail já cadastrado." });
      }
      throw new Error(error.message);
    }

    const recoveryCode = await issueRecoveryCode(user.id);
    await createSession(req, res, user.id);
    res.status(201).json({ user: publicUser(user), recoveryCode });
  } catch (error) {
    console.error(error);
    res.status(400).json({ error: error.message });
  }
});

const loginAttempts = new Map();

apiRouter.post("/auth/login", async (req, res) => {
  try {
    if (!authReady()) {
      return res.status(503).json({ error: "Autenticação requer a chave service_role do Supabase." });
    }
    const identifier = normalizeLogin(req.body?.identifier ?? req.body?.email);
    const password = req.body?.password;
    const ipKey = `${identifier}@${req.ip || "unknown"}`;
    const attempts = loginAttempts.get(ipKey) || { count: 0, firstAt: Date.now() };
    if (Date.now() - attempts.firstAt > 15 * 60 * 1000) {
      attempts.count = 0;
      attempts.firstAt = Date.now();
    }
    if (attempts.count >= 8) {
      return res.status(429).json({ error: "Muitas tentativas. Tente novamente em alguns minutos." });
    }
    if (!identifier || typeof password !== "string") {
      return res.status(400).json({ error: "Informe usuário/e-mail e senha." });
    }

    const handleResult = await supabase
      .from("desordem_users")
      .select("id,handle,email,password_hash,created_at")
      .ilike("handle", identifier)
      .maybeSingle();
    if (handleResult.error) throw new Error(handleResult.error.message);

    let user = handleResult.data;
    if (!user) {
      const emailResult = await supabase
        .from("desordem_users")
        .select("id,handle,email,password_hash,created_at")
        .ilike("email", identifier)
        .maybeSingle();
      if (emailResult.error) throw new Error(emailResult.error.message);
      user = emailResult.data;
    }

    if (!user || !(await verifyPassword(password, user.password_hash))) {
      attempts.count += 1;
      loginAttempts.set(ipKey, attempts);
      return res.status(401).json({ error: "Credenciais inválidas." });
    }

    loginAttempts.delete(ipKey);
    await createSession(req, res, user.id);
    await supabase.from("desordem_users").update({ last_login_at: new Date().toISOString() }).eq("id", user.id);
    res.json({ user: publicUser(user) });
  } catch (error) {
    console.error(error);
    res.status(400).json({ error: error.message });
  }
});

apiRouter.post("/auth/logout", async (req, res) => {
  try {
    if (req.sessionHash && supabase) {
      await supabase.from("desordem_sessions").delete().eq("token_hash", req.sessionHash);
    }
    clearSessionCookie(res, req);
    res.json({ ok: true });
  } catch (error) {
    console.error(error);
    res.status(400).json({ error: error.message });
  }
});

apiRouter.post("/auth/recover", async (req, res) => {
  try {
    if (!authReady()) {
      return res.status(503).json({ error: "Recuperação indisponível sem a chave service_role." });
    }
    const code = normalizeLogin(req.body?.code);
    const newPassword = req.body?.newPassword;
    if (!validPassword(newPassword)) {
      return res.status(400).json({ error: "A nova senha deve ter entre 8 e 128 caracteres." });
    }

    const { data: record, error } = await supabase
      .from("desordem_recovery_codes")
      .select("user_id,expires_at,used_at")
      .eq("code_hash", sha256(code))
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!record || record.used_at || Date.parse(record.expires_at || "") <= Date.now()) {
      return res.status(400).json({ error: "Código inválido ou expirado." });
    }

    const passwordHash = await hashPassword(newPassword);
    const { error: updateError } = await supabase
      .from("desordem_users")
      .update({ password_hash: passwordHash, updated_at: new Date().toISOString() })
      .eq("id", record.user_id);
    if (updateError) throw new Error(updateError.message);

    await supabase.from("desordem_recovery_codes").update({ used_at: new Date().toISOString() }).eq("code_hash", sha256(code));
    await supabase.from("desordem_sessions").delete().eq("user_id", record.user_id);
    clearSessionCookie(res, req);
    res.json({ ok: true });
  } catch (error) {
    console.error(error);
    res.status(400).json({ error: error.message });
  }
});

apiRouter.post("/auth/recovery-code", async (req, res) => {
  try {
    const user = requireAuth(req, res);
    if (!user) return;
    const code = await issueRecoveryCode(user.id);
    res.status(201).json({ recoveryCode: code });
  } catch (error) {
    console.error(error);
    res.status(400).json({ error: error.message });
  }
});

// --- Fichas ----------------------------------------------------------------

apiRouter.get("/sheets", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: "Banco de dados não disponível" });
    }
    res.json((await listSheets(req)).map(serializeSheetRow));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
});

apiRouter.get("/campaigns", async (req, res) => {
  try {
    if (!supabase) return res.status(503).json({ error: "Banco de dados não disponível" });
    res.json(await listCampaigns());
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/campaigns/:id", async (req, res) => {
  try {
    if (!supabase) return res.status(503).json({ error: "Banco de dados não disponível" });
    await writeCampaign(req.params.id, req.body);
    res.status(201).json(req.body);
  } catch (error) { res.status(400).json({ error: error.message }); }
});

apiRouter.put("/campaigns/:id", async (req, res) => {
  try {
    if (!supabase) return res.status(503).json({ error: "Banco de dados não disponível" });
    await writeCampaign(req.params.id, req.body);
    res.json(req.body);
  } catch (error) { res.status(400).json({ error: error.message }); }
});

apiRouter.delete("/campaigns/:id", async (req, res) => {
  try {
    if (!supabase) return res.status(503).json({ error: "Banco de dados não disponível" });
    await deleteCampaignRecord(req, req.params.id);
    res.status(204).end();
  } catch (error) { res.status(400).json({ error: error.message }); }
});

apiRouter.get("/deleted-sheets", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: "Banco de dados não disponível" });
    }
    res.json(await listDeletedSheets());
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
});

apiRouter.get("/sheets/:id", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: "Banco de dados não disponível" });
    }
    res.json(serializeSheetRow(await getSheet(req, req.params.id)));
  } catch (error) {
    res.status(error.status || 404).json({ error: error.message || "Ficha não encontrada." });
  }
});

apiRouter.post("/sheets/:id", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: "Banco de dados não disponível" });
    }
    res.status(201).json(await writeSheet(req, req.params.id, req.body));
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message });
  }
});

apiRouter.put("/sheets/:id", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: "Banco de dados não disponível" });
    }
    res.json(await writeSheet(req, req.params.id, req.body));
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message });
  }
});

apiRouter.delete("/sheets/:id", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: "Banco de dados não disponível" });
    }
    await deleteSheetRecord(req, req.params.id);
    res.status(204).end();
  } catch (error) {
    res.status(error.status || 404).json({ error: error.message || "Ficha não encontrada." });
  }
});

// --- Imagens dos personagens ----------------------------------------------

apiRouter.post("/images/:id", async (req, res) => {
  try {
    if (!supabase) return res.status(503).json({ error: "Banco de dados não disponível" });
    const row = await getOwnedSheetForImage(req, req.params.id, true);
    const parsed = parseImageDataUrl(req.body?.dataUrl);
    if (!parsed) {
      return res.status(400).json({ error: "Imagem inválida. Use PNG, JPG ou WEBP de até 5 MB." });
    }

    const extension = imageExtension(parsed.mimeType);
    const imagePath = `sheets/${row.id}/${randomToken(12)}.${extension}`;
    const previousImagePath = row.image_path;
    const { error: uploadError } = await supabase.storage
      .from(IMAGE_BUCKET)
      .upload(imagePath, parsed.buffer, { contentType: parsed.mimeType, upsert: false });
    if (uploadError) throw new Error(uploadError.message);

    // Não reescreve data aqui: um upload concluído durante o autosave de
    // anotações poderia sobrescrever a versão mais nova da ficha. A imagem
    // vive em image_path e é atualizada de forma atômica.
    const { error: pathError } = await supabase
      .from("sheets")
      .update({ image_path: imagePath })
      .eq("id", row.id);
    if (pathError) {
      // Não deixa arquivo órfão se o banco recusar o caminho novo.
      await removeStoredImage(imagePath);
      throw new Error(pathError.message);
    }

    // Usa o caminho capturado antes do update. Alguns clientes podem refletir
    // a atualização no objeto da linha, e remover `row.image_path` depois do
    // update apagaria a imagem recém-enviada.
    if (previousImagePath) await removeStoredImage(previousImagePath);
    res.status(201).json({ imagePath });
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message });
  }
});

apiRouter.get("/images/:id", async (req, res) => {
  try {
    if (!supabase) return res.status(503).json({ error: "Banco de dados não disponível" });
    const row = await getOwnedSheetForImage(req, req.params.id);
    if (!row.image_path) return res.status(404).json({ error: "Esta ficha não possui imagem." });

    const { data, error } = await supabase.storage.from(IMAGE_BUCKET).download(row.image_path);
    if (error) throw new Error(error.message);
    const bytes = Buffer.isBuffer(data)
      ? data
      : Buffer.from(typeof data.arrayBuffer === "function" ? await data.arrayBuffer() : data);
    const extension = String(row.image_path).split(".").pop().toLowerCase();
    const mimeType = Object.keys(ALLOWED_IMAGE_TYPES).find((key) => ALLOWED_IMAGE_TYPES[key] === extension) || "image/png";
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.type(mimeType).send(bytes);
  } catch (error) {
    res.status(error.status || 404).json({ error: error.message });
  }
});

apiRouter.delete("/images/:id", async (req, res) => {
  try {
    if (!supabase) return res.status(503).json({ error: "Banco de dados não disponível" });
    const row = await getOwnedSheetForImage(req, req.params.id, true);
    const previousImagePath = row.image_path;
    const { error } = await supabase.from("sheets").update({ image_path: null }).eq("id", row.id);
    if (error) throw new Error(error.message);
    // Só apaga o arquivo depois que o banco deixa de referenciá-lo. Se a
    // remoção do objeto falhar, sobra um arquivo privado sem referência, e
    // não uma ficha apontando para uma imagem inexistente.
    if (previousImagePath) await removeStoredImage(previousImagePath);
    res.status(204).end();
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message });
  }
});

app.use("/api", apiRouter);

app.use(express.static(path.join(__dirname)));

app.use((req, res) => {
  res.status(404).send("Not Found");
});

supabase = initSupabase();

module.exports = app;
module.exports.createApp = createTestApp;
module.exports.createTestApp = createTestApp;
module.exports.__testing = {
  hashPassword,
  verifyPassword,
  generateRecoveryCode,
  parseImageDataUrl,
  validHandle,
  validEmail,
  validPassword,
  normalizeLogin,
};

// Permite injetar um cliente Supabase em memória nos testes de integração.
function createTestApp(client, options = {}) {
  supabase = client;
  if (options.privileged !== undefined) privilegedMode = Boolean(options.privileged);
  return app;
}

if (require.main === module) {
  const PORT = process.env.PORT || 3000;

  app.listen(PORT, () => {
    console.log(`Servidor iniciado em http://localhost:${PORT}`);
    console.log(
      supabase
        ? "Conectado ao Supabase"
        : "Supabase não configurado - fichas não serão persistidas"
    );
  });
}
