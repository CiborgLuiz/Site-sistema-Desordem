"use strict";

// Supabase local de testes.
//
// Implementa apenas o subconjunto usado por este projeto:
//   - REST  /rest/v1/<tabela>  (select, insert, upsert, update, delete, eq, ilike)
//   - Storage /storage/v1/object/<bucket>/<path> (upload, download, remove)
//
// Não é o Supabase real: não tem Postgres, RLS, Auth nem JWT. Serve para
// rodar o site localmente sem as chaves do projeto hospedado.
//
// Dados ficam em tools/.local-data (db.json + objects/). Esse diretório é
// ignorado pelo git.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const TABLES = [
  "sheets",
  "campaigns",
  "deleted_sheets",
  "desordem_users",
  "desordem_sessions",
  "desordem_recovery_codes",
];

const PRIMARY_KEY = {
  sheets: "id",
  campaigns: "id",
  deleted_sheets: "id",
  desordem_users: "id",
  desordem_sessions: "token_hash",
  desordem_recovery_codes: "code_hash",
};

const MAX_BODY_BYTES = 12 * 1024 * 1024;

function now() {
  return new Date().toISOString();
}

function uuid() {
  return crypto.randomUUID();
}

function normalize(value) {
  return String(value ?? "").toLocaleLowerCase("pt-BR");
}

function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbFile = path.join(dataDir, "db.json");
  const objectsDir = path.join(dataDir, "objects");
  fs.mkdirSync(objectsDir, { recursive: true });

  const state = { tables: {}, files: {} };

  if (fs.existsSync(dbFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(dbFile, "utf8"));
      if (parsed && typeof parsed === "object") {
        Object.assign(state, parsed);
      }
    } catch (error) {
      throw new Error(`Não foi possível ler ${dbFile}: ${error.message}`);
    }
  }

  state.tables = state.tables && typeof state.tables === "object" ? state.tables : {};
  state.files = state.files && typeof state.files === "object" ? state.files : {};
  for (const table of TABLES) {
    if (!Array.isArray(state.tables[table])) state.tables[table] = [];
  }

  function save() {
    const temp = `${dbFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state, null, 2));
    fs.renameSync(temp, dbFile);
  }

  return { state, save, dbFile, objectsDir };
}

function applyDefaults(table, row) {
  const stamp = now();
  if (table === "desordem_users") {
    if (!row.id) row.id = uuid();
    if (!row.created_at) row.created_at = stamp;
    if (!row.updated_at) row.updated_at = stamp;
  } else if (table === "desordem_sessions") {
    if (!row.created_at) row.created_at = stamp;
    if (!row.last_seen_at) row.last_seen_at = stamp;
  } else if (table === "desordem_recovery_codes") {
    if (!row.created_at) row.created_at = stamp;
  } else if (table === "sheets" || table === "campaigns") {
    if (!row.created_at) row.created_at = stamp;
    if (!row.updated_at) row.updated_at = stamp;
  } else if (table === "deleted_sheets") {
    if (!row.deleted_at) row.deleted_at = stamp;
  }
  return row;
}

function duplicateError(table, candidate, rows, ignore) {
  const primary = PRIMARY_KEY[table];
  if (primary && candidate[primary] != null) {
    const conflict = rows.some((row) => row !== ignore && row[primary] === candidate[primary]);
    if (conflict) return `duplicate key value violates unique constraint "${table}_pkey"`;
  }
  if (table === "desordem_users") {
    const handle = normalize(candidate.handle);
    const email = normalize(candidate.email);
    if (rows.some((row) => row !== ignore && normalize(row.handle) === handle)) {
      return 'duplicate key value violates unique constraint "idx_desordem_users_handle_lower"';
    }
    if (rows.some((row) => row !== ignore && normalize(row.email) === email)) {
      return 'duplicate key value violates unique constraint "idx_desordem_users_email_lower"';
    }
  }
  return null;
}

function parseFilters(searchParams) {
  const reserved = new Set(["select", "order", "limit", "offset", "on_conflict", "columns"]);
  const filters = [];

  for (const [key, raw] of searchParams.entries()) {
    if (reserved.has(key)) continue;
    const dot = raw.indexOf(".");
    if (dot === -1) continue;
    const operator = raw.slice(0, dot);
    const operand = raw.slice(dot + 1);
    filters.push({ key, operator, operand });
  }

  return filters;
}

function wildcardToRegExp(value) {
  const escaped = String(value)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/%/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function matchesFilters(row, filters) {
  return filters.every(({ key, operator, operand }) => {
    const actual = row[key];

    if (operator === "eq") return String(actual ?? "") === operand;
    if (operator === "neq") return String(actual ?? "") !== operand;
    if (operator === "is") return operand === "null" ? actual == null : String(actual) === operand;
    if (operator === "like") return wildcardToRegExp(operand).test(String(actual ?? ""));
    if (operator === "ilike") return wildcardToRegExp(operand).test(String(actual ?? ""));
    if (operator === "in") {
      const list = operand.replace(/^\(|\)$/g, "").split(",").map((item) => item.replace(/^"|"$/g, ""));
      return list.includes(String(actual ?? ""));
    }
    return false;
  });
}

function projectRow(row, select) {
  if (!select || select === "*") return { ...row };
  const columns = select.split(",").map((column) => column.trim()).filter(Boolean);
  const projected = {};
  for (const column of columns) {
    if (Object.prototype.hasOwnProperty.call(row, column)) projected[column] = row[column];
  }
  return projected;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Corpo da requisição grande demais."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, status, message, code) {
  sendJson(res, status, {
    code: code || String(status),
    details: null,
    hint: null,
    message,
  });
}

function objectFilePath(objectsDir, bucket, key) {
  const safeBucket = bucket.replace(/[^A-Za-z0-9._-]/g, "_");
  const safeKey = key
    .split("/")
    .filter((segment) => segment && segment !== "." && segment !== "..")
    .map((segment) => segment.replace(/[^A-Za-z0-9._-]/g, "_"))
    .join("/");
  return path.join(objectsDir, safeBucket, safeKey);
}

function createLocalSupabase({ dataDir, port = 54321, host = "127.0.0.1" } = {}) {
  const store = createStore(dataDir || path.join(__dirname, ".local-data"));
  const { state, save, objectsDir } = store;

  async function handleRest(req, res, url) {
    const table = url.pathname.slice("/rest/v1/".length).replace(/\/+$/, "");
    if (!/^[a-z_]+$/.test(table)) {
      return sendError(res, 404, `Tabela inválida: ${table}`);
    }

    if (!state.tables[table]) state.tables[table] = [];
    const rows = state.tables[table];
    const filters = parseFilters(url.searchParams);
    const select = url.searchParams.get("select") || "*";
    const limit = Number(url.searchParams.get("limit") || 0);
    const order = url.searchParams.get("order") || "";
    const wantsObject = String(req.headers.accept || "").includes("application/vnd.pgrst.object+json");
    const prefer = String(req.headers.prefer || "");
    const wantsRepresentation = /return=representation/i.test(prefer);
    const mergeDuplicates = /resolution=merge-duplicates/i.test(prefer);

    const matched = () => rows.filter((row) => matchesFilters(row, filters));

    if (req.method === "GET") {
      let result = matched();
      if (order) {
        const [column, direction = "asc"] = order.split(".");
        result = [...result].sort((left, right) => {
          const a = left[column];
          const b = right[column];
          const compare = String(a ?? "").localeCompare(String(b ?? ""));
          return direction.startsWith("desc") ? -compare : compare;
        });
      }
      if (limit > 0) result = result.slice(0, limit);
      const projected = result.map((row) => projectRow(row, select));
      if (wantsObject) {
        if (projected.length !== 1) {
          return sendError(
            res,
            406,
            "JSON object requested, multiple (or no) rows returned",
            "PGRST116",
          );
        }
        return sendJson(res, 200, projected[0]);
      }
      return sendJson(res, 200, projected);
    }

    if (req.method === "POST") {
      let body;
      try {
        body = JSON.parse((await readBody(req)).toString("utf8"));
      } catch (_) {
        return sendError(res, 400, "JSON inválido no corpo da requisição.", "PGRST102");
      }

      const incoming = Array.isArray(body) ? body : [body];
      const conflictKey = url.searchParams.get("on_conflict") || PRIMARY_KEY[table] || "id";
      const result = [];

      for (const item of incoming) {
        const raw = { ...item };

        if (mergeDuplicates) {
          const existing = rows.find((entry) => entry[conflictKey] === raw[conflictKey]);
          if (existing) {
            // No Postgres, colunas ausentes no upsert não são sobrescritas.
            Object.assign(existing, raw);
            if (Object.prototype.hasOwnProperty.call(existing, "updated_at")) {
              existing.updated_at = now();
            }
            result.push(existing);
            continue;
          }
        }

        const row = applyDefaults(table, raw);
        const duplicate = duplicateError(table, row, rows, null);
        if (duplicate) {
          return sendError(res, 409, duplicate, "23505");
        }

        rows.push(row);
        result.push(row);
      }

      save();

      if (wantsRepresentation) {
        const projected = result.map((row) => projectRow(row, select));
        return sendJson(res, 201, wantsObject ? projected[0] : projected);
      }
      res.writeHead(201).end();
      return undefined;
    }

    if (req.method === "PATCH") {
      let body;
      try {
        body = JSON.parse((await readBody(req)).toString("utf8"));
      } catch (_) {
        return sendError(res, 400, "JSON inválido no corpo da requisição.", "PGRST102");
      }

      const changed = matched();
      for (const row of changed) {
        Object.assign(row, body);
        if (Object.prototype.hasOwnProperty.call(row, "updated_at")) row.updated_at = now();
      }
      save();

      if (wantsRepresentation) {
        const projected = changed.map((row) => projectRow(row, select));
        return sendJson(res, 200, wantsObject ? projected[0] || null : projected);
      }
      res.writeHead(204).end();
      return undefined;
    }

    if (req.method === "DELETE") {
      const removed = new Set(matched());
      state.tables[table] = rows.filter((row) => !removed.has(row));
      save();

      if (wantsRepresentation) {
        const projected = [...removed].map((row) => projectRow(row, select));
        return sendJson(res, 200, wantsObject ? projected[0] || null : projected);
      }
      res.writeHead(204).end();
      return undefined;
    }

    return sendError(res, 405, `Método ${req.method} não suportado.`);
  }

  async function handleStorage(req, res, url) {
    const objectPath = decodeURIComponent(url.pathname.slice("/storage/v1/object/".length));
    const slash = objectPath.indexOf("/");
    const bucket = slash === -1 ? objectPath : objectPath.slice(0, slash);
    const key = slash === -1 ? "" : objectPath.slice(slash + 1);

    if (!bucket) return sendError(res, 400, "Bucket ausente.");

    if (req.method === "GET") {
      if (!key) return sendError(res, 400, "Caminho do objeto ausente.");
      const meta = state.files[`${bucket}/${key}`];
      const filePath = objectFilePath(objectsDir, bucket, key);
      if (!meta || !fs.existsSync(filePath)) {
        return sendError(res, 404, "Object not found", "not_found");
      }
      const bytes = fs.readFileSync(filePath);
      res.writeHead(200, {
        "Content-Type": meta.contentType || "application/octet-stream",
        "Content-Length": bytes.length,
      });
      res.end(bytes);
      return undefined;
    }

    if (req.method === "POST" || req.method === "PUT") {
      if (!key) return sendError(res, 400, "Caminho do objeto ausente.");
      const bytes = await readBody(req);
      const filePath = objectFilePath(objectsDir, bucket, key);
      const alreadyExists = fs.existsSync(filePath);
      const upsert = String(req.headers["x-upsert"] || "").toLowerCase() === "true";

      if (alreadyExists && !upsert) {
        return sendError(res, 409, "The resource already exists", "Duplicate");
      }

      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, bytes);
      state.files[`${bucket}/${key}`] = {
        contentType: req.headers["content-type"] || "application/octet-stream",
        size: bytes.length,
        createdAt: now(),
      };
      save();

      return sendJson(res, 200, {
        Id: uuid(),
        Key: `${bucket}/${key}`,
      });
    }

    if (req.method === "DELETE") {
      let prefixes = key ? [key] : [];
      if (!key) {
        try {
          const body = JSON.parse((await readBody(req)).toString("utf8"));
          prefixes = Array.isArray(body?.prefixes) ? body.prefixes : [];
        } catch (_) {
          prefixes = [];
        }
      }

      const removed = [];
      for (const prefix of prefixes) {
        const storageKey = `${bucket}/${prefix}`;
        if (!state.files[storageKey]) continue;
        delete state.files[storageKey];
        fs.rmSync(objectFilePath(objectsDir, bucket, prefix), { force: true });
        removed.push({ name: prefix });
      }
      save();
      return sendJson(res, 200, removed);
    }

    return sendError(res, 405, `Método ${req.method} não suportado.`);
  }

  const server = http.createServer((req, res) => {
    (async () => {
      const url = new URL(req.url, `http://${host}:${port}`);

      if (url.pathname === "/health" || url.pathname === "/") {
        return sendJson(res, 200, {
          ok: true,
          local: true,
          tables: Object.fromEntries(TABLES.map((table) => [table, state.tables[table].length])),
          files: Object.keys(state.files).length,
        });
      }
      if (url.pathname.startsWith("/rest/v1/")) return handleRest(req, res, url);
      if (url.pathname.startsWith("/storage/v1/object/")) return handleStorage(req, res, url);
      if (url.pathname.startsWith("/storage/v1/")) return sendJson(res, 200, {});
      return sendError(res, 404, "Not Found");
    })().catch((error) => {
      console.error("[local-supabase]", error);
      if (!res.headersSent) sendError(res, 500, error.message);
    });
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve({
          server,
          port: server.address().port,
          host,
          dataDir: path.dirname(store.dbFile),
          close: () => new Promise((done) => server.close(done)),
        });
      });
    });
  }

  return { server, start, state, store };
}

async function main() {
  const port = Number(process.env.LOCAL_SUPABASE_PORT || 54321);
  const dataDir = process.env.LOCAL_DATA_DIR || path.join(__dirname, ".local-data");
  const instance = createLocalSupabase({ dataDir, port });
  const running = await instance.start();

  console.log(`Supabase local (teste) em http://${running.host}:${running.port}`);
  console.log(`Dados persistidos em ${running.dataDir}`);
  console.log("Ctrl+C para parar.");

  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { createLocalSupabase, TABLES };
