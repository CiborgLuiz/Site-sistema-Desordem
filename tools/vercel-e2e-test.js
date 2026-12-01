"use strict";

// Teste ponta a ponta pelo roteamento por arquivo da Vercel.
//
// Diferente de tools/auth-isolation-test.js (que chama o Express direto),
// este teste passa por api/auth/*.js, api/sheets/*.js e api/images/[id].js,
// exatamente como a Vercel encaminha em produção. Usa o Supabase local
// simulado em memória/JSON; não toca em credenciais reais.
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const API_DIR = path.join(ROOT, "api");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "desordem-e2e-"));

const { createLocalSupabase } = require("./local-supabase.js");

// Mesma resolução observada na Vercel: estático > dinâmico > index > catch-all (1 nível).
function resolveHandler(requestUrl) {
  const segments = String(requestUrl).split("?")[0].split("/").filter(Boolean);
  if (segments[0] !== "api") return null;
  const rest = segments.slice(1);

  const exact = path.join(API_DIR, ...rest) + ".js";
  if (fs.existsSync(exact)) return exact;

  if (rest.length) {
    const dir = path.join(API_DIR, ...rest.slice(0, -1));
    if (fs.existsSync(dir)) {
      const dynamic = fs
        .readdirSync(dir)
        .filter((name) => /^\[[^\]]+\]\.js$/.test(name))
        .sort()[0];
      if (dynamic) return path.join(dir, dynamic);
    }
  }

  if (fs.existsSync(path.join(API_DIR, ...rest, "index.js"))) {
    return path.join(API_DIR, ...rest, "index.js");
  }

  if (rest.length === 1 && fs.existsSync(path.join(API_DIR, "[...path].js"))) {
    return path.join(API_DIR, "[...path].js");
  }

  return null;
}

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function main() {
  const mock = createLocalSupabase({ dataDir, port: 0 });
  const running = await mock.start();

  process.env.DESORDEM_SUPABASE_URL = `http://${running.host}:${running.port}`;
  process.env.DESORDEM_SUPABASE_SERVICE_ROLE_KEY = "sb_secret_local_test_only";
  delete process.env.DESORDEM_SUPABASE_ANON_KEY;
  process.env.VERCEL = "1";
  process.env.NODE_ENV = "test";

  require(path.join(ROOT, "server.js"));

  const site = http.createServer((req, res) => {
    const handler = resolveHandler(req.url);
    if (!handler) {
      res.statusCode = 404;
      res.end("NOT_FOUND");
      return;
    }
    require(handler)(req, res);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${site.address().port}`;

  let cookie = "";
  async function call(method, route, body) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0];
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      /* resposta binária */
    }
    return { status: response.status, json, text, headers: response.headers };
  }

  try {
    const health = await call("GET", "/api/health");
    assert.strictEqual(health.json.auth, "available", "auth deveria estar disponível no mock");

    const handle = "teste" + crypto.randomBytes(4).toString("hex");
    const register = await call("POST", "/api/auth/register", {
      handle,
      email: `${handle}@exemplo.com`,
      password: "senha-forte-123",
    });
    assert.strictEqual(register.status, 201, `cadastro: ${register.text}`);
    assert.ok(register.json.recoveryCode, "cadastro deveria trazer código de recuperação");

    const me = await call("GET", "/api/auth/me");
    assert.strictEqual(me.status, 200);
    assert.strictEqual(me.json.authAvailable, true);
    assert.strictEqual(me.json.user.handle, handle);

    const sheetId = crypto.randomUUID();
    const createSheet = await call("PUT", `/api/sheets/${sheetId}`, {
      id: sheetId,
      name: "Teste E2E",
      level: 1,
    });
    assert.ok([200, 201].includes(createSheet.status), `criar ficha: ${createSheet.text}`);

    const upload = await call("POST", `/api/images/${sheetId}`, {
      dataUrl: "data:image/png;base64," + PNG_1PX.toString("base64"),
    });
    assert.strictEqual(upload.status, 201, `upload: ${upload.text}`);
    assert.ok(upload.json.imagePath, "upload deveria retornar imagePath");

    const image = await call("GET", `/api/images/${sheetId}`);
    assert.strictEqual(image.status, 200, `baixar imagem: ${image.text}`);
    assert.strictEqual(image.headers.get("content-type"), "image/png");

    const sheet = await call("GET", `/api/sheets/${sheetId}`);
    assert.strictEqual(sheet.status, 200);
    assert.strictEqual(sheet.json.imagePath, upload.json.imagePath);

    const remove = await call("DELETE", `/api/images/${sheetId}`);
    assert.strictEqual(remove.status, 204, `remover imagem: ${remove.text}`);
    const after = await call("GET", `/api/sheets/${sheetId}`);
    assert.ok(!after.json.imagePath, "após remover, imagePath deve ficar vazio");

    const logout = await call("POST", "/api/auth/logout");
    assert.strictEqual(logout.json.ok, true);
    const afterLogout = await call("GET", "/api/auth/me");
    assert.strictEqual(afterLogout.json.user, null);

    console.log("E2E VERCEL ROUTES OK: cadastro, sessão, ficha, upload, download e remoção de retrato");
  } finally {
    await new Promise((resolve) => site.close(resolve));
    await running.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  console.error(error.stack || error.message);
  process.exit(1);
});
