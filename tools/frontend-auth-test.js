"use strict";

// Executa o app.js real em um DOM mínimo contra uma API simulada.
// Não substitui um navegador: valida inicialização, auth UI, propriedade,
// visibilidade e persistência local com duas contas.
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");

function json(res, status, payload, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(payload));
}

async function createMockApi() {
  const users = {
    ua: { id: "ua", handle: "ana", email: "ana@teste.local", password: "Senha123" },
    ub: { id: "ub", handle: "bruno", email: "bruno@teste.local", password: "Senha123" },
  };
  const tokens = new Map();
  const sheets = new Map();
  const deleted = new Set();
  const images = new Map();
  const flags = { sheetsStatus: 0, failSheets: false };
  let imageSeq = 0;

  const privateAId = "sheet-private-a";
  const publicId = "sheet-public";
  sheets.set(privateAId, {
    id: privateAId,
    name: "Privada da Ana",
    isPrivate: true,
    ownerId: "ua",
    imagePath: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  sheets.set(publicId, {
    id: publicId,
    name: "Pública",
    isPrivate: false,
    ownerId: "ua",
    imagePath: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  function userFromCookie(req) {
    const raw = String(req.headers.cookie || "");
    const match = /(?:^|;\s*)desordem_session=([^;]+)/.exec(raw);
    const userId = match ? tokens.get(match[1]) : null;
    return userId ? users[userId] : null;
  }

  function visible(row, user) {
    if (!row.isPrivate) return true;
    return Boolean(user && row.ownerId === user.id);
  }

  function publicUser(user) {
    return user ? { id: user.id, handle: user.handle, email: user.email, createdAt: "" } : null;
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        try { resolve(JSON.parse(body || "{}")); } catch (_) { resolve({}); }
      });
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;
    const user = userFromCookie(req);

    if (pathname === "/api/health") return json(res, 200, { database: "connected", auth: "available", storage: "available" });
    if (pathname === "/api/auth/me") return json(res, 200, { user: publicUser(user), authAvailable: true });

    if (pathname === "/api/auth/login" && req.method === "POST") {
      const body = await readBody(req);
      const found = Object.values(users).find((entry) =>
        entry.handle.toLowerCase() === String(body.identifier || "").toLowerCase() ||
        entry.email.toLowerCase() === String(body.identifier || "").toLowerCase()
      );
      if (!found || found.password !== body.password) return json(res, 401, { error: "Credenciais inválidas." });
      const token = `token-${found.id}`;
      tokens.set(token, found.id);
      res.setHeader("Set-Cookie", `desordem_session=${token}; Path=/; HttpOnly; SameSite=Lax`);
      return json(res, 200, { user: publicUser(found) });
    }

    if (pathname === "/api/auth/logout" && req.method === "POST") {
      const match = /(?:^|;\s*)desordem_session=([^;]+)/.exec(String(req.headers.cookie || ""));
      if (match) tokens.delete(match[1]);
      res.setHeader("Set-Cookie", "desordem_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
      return json(res, 200, { ok: true });
    }

    if (pathname === "/api/deleted-sheets") return json(res, 200, [...deleted]);

    if (pathname === "/api/sheets") {
      if (flags.failSheets) return json(res, 503, { error: "Banco indisponível" });
      if (flags.sheetsStatus) return json(res, flags.sheetsStatus, { error: "Sessão expirada." });
      return json(res, 200, [...sheets.values()].filter((row) => !deleted.has(row.id) && visible(row, user)));
    }

    if (pathname === "/api/campaigns") return json(res, 200, []);
    if (pathname.startsWith("/api/campaigns/")) return json(res, 200, {});

    const imageMatch = /^\/api\/images\/([^/]+)$/.exec(pathname);
    if (imageMatch) {
      const id = decodeURIComponent(imageMatch[1]);
      const row = sheets.get(id);
      if (!row || deleted.has(id) || !visible(row, user)) return json(res, 404, { error: "Ficha não encontrada." });
      const canWriteImage = !row.ownerId || Boolean(user && row.ownerId === user.id);
      if (req.method === "GET") {
        const file = row.imagePath ? images.get(row.imagePath) : null;
        if (!file) return json(res, 404, { error: "Esta ficha não possui imagem." });
        res.writeHead(200, { "Content-Type": file.type, "Cache-Control": "private, max-age=3600" });
        return res.end(file.bytes);
      }
      if (!canWriteImage) return json(res, 403, { error: "Somente o responsável pela ficha pode alterar o retrato." });
      if (req.method === "DELETE") {
        if (row.imagePath) images.delete(row.imagePath);
        row.imagePath = "";
        res.statusCode = 204;
        return res.end();
      }
      if (req.method === "POST") {
        const body = await readBody(req);
        const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.dataUrl || ""));
        if (!match) return json(res, 400, { error: "Imagem inválida. Use PNG, JPG ou WEBP de até 5 MB." });
        imageSeq += 1;
        const extension = match[1] === "image/jpeg" ? "jpg" : match[1].split("/")[1];
        const imagePath = `sheets/${id}/img-${imageSeq}.${extension}`;
        images.set(imagePath, { type: match[1], bytes: Buffer.from(match[2], "base64") });
        if (row.imagePath) images.delete(row.imagePath);
        row.imagePath = imagePath;
        return json(res, 201, { imagePath });
      }
    }

    const sheetMatch = /^\/api\/sheets\/([^/]+)$/.exec(pathname);
    if (sheetMatch) {
      const id = decodeURIComponent(sheetMatch[1]);
      const row = sheets.get(id);
      if (req.method === "GET") {
        if (!row || deleted.has(id) || !visible(row, user)) return json(res, 404, { error: "Ficha não encontrada." });
        return json(res, 200, row);
      }
      if (req.method === "DELETE") {
        if (!row || !visible(row, user)) return json(res, 404, { error: "Ficha não encontrada." });
        sheets.delete(id);
        deleted.add(id);
        res.statusCode = 204;
        return res.end();
      }
      if (req.method === "PUT" || req.method === "POST") {
        const body = await readBody(req);
        if (deleted.has(id)) return json(res, 409, { error: "Ficha excluída." });
        if (row && !visible(row, user)) return json(res, 404, { error: "Ficha não encontrada." });
        if (body.isPrivate === true && !user) return json(res, 403, { error: "Entre na sua conta." });
        const ownerId = row?.ownerId || (user ? user.id : "");
        const isPrivate = body.isPrivate === true;
        if (row?.ownerId && row.ownerId !== user?.id && isPrivate !== row.isPrivate) {
          return json(res, 403, { error: "Somente o responsável pode alterar a privacidade." });
        }
        const saved = {
          ...body,
          id,
          ownerId,
          isPrivate,
          imagePath: row?.imagePath || "",
          updatedAt: new Date().toISOString(),
        };
        sheets.set(id, saved);
        return json(res, req.method === "POST" ? 201 : 200, saved);
      }
    }

    // Arquivos estáticos usados pelo app (wiki-search.js, índice, CSS etc.).
    const decodedPath = decodeURIComponent(pathname);
    const safePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const filePath = path.join(root, safePath);
    if (!filePath.startsWith(root) || !fs.existsSync(filePath)) return json(res, 404, { error: "Not Found" });
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    return res.end(fs.readFileSync(filePath));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    base: `http://127.0.0.1:${server.address().port}`,
    flags,
    privateAId,
    publicId,
    sheets,
    images,
    snapshot() { return new Map([...sheets].map(([id, row]) => [id, { ...row }])); },
  };
}

function syncFromAppHtml(html, elements) {
  const results = html.match(/<div id="wiki-search-results"[^>]*>([\s\S]*?)<section class="wiki-summary"/);
  if (results) elements("wiki-search-results").innerHTML = results[1];
  const nav = html.match(/<nav id="wiki-nav-links"[^>]*>([\s\S]*?)<\/nav>/);
  if (nav) elements("wiki-nav-links").innerHTML = nav[1];
}

function createDomHarness(apiBase) {
  const logs = [];
  const errors = [];
  const timers = [];
  const clickHandlers = [];
  const inputHandlers = [];
  const changeHandlers = [];
  const storage = new Map();
  const elements = new Map();

  function makeElement(id = "") {
    let html = "";
    const el = {
      id,
      dataset: {},
      value: "",
      textContent: "",
      checked: false,
      disabled: false,
      style: { setProperty() {} },
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      getAttribute() { return null; },
      appendChild() {},
      remove() {},
      scrollIntoView() { el.scrolled = true; },
      getBoundingClientRect: () => ({ width: 300, height: 300, top: 0, left: 0 }),
      getContext: () => ({
        clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {},
        arc() {}, closePath() {}, fillRect() {}, save() {}, restore() {}, translate() {}, rotate() {},
        createRadialGradient: () => ({ addColorStop() {} }),
        measureText: () => ({ width: 10 }), fillText() {}, setTransform() {},
      }),
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    Object.defineProperty(el, "innerHTML", {
      get: () => html,
      set: (value) => {
        html = String(value);
        if (el.id === "app") syncFromAppHtml(html, element);
      },
    });
    return el;
  }

  function element(id) {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  }

  function querySelector(selector) {
    if (selector === "[data-save-status]") return element("save-status");
    if (selector === "[data-auth-message]") return element("auth-message");
    if (selector === '[data-action="auth-submit"]') return element("action:auth-submit");
    if (selector.startsWith("#")) return element(selector.slice(1));
    const compound = /^\[data-([a-z-]+)="([^"]+)"\]\[data-([a-z-]+)="([^"]+)"\]$/.exec(selector);
    if (compound) return element(`${compound[1]}:${compound[2]}:${compound[3]}:${compound[4]}`);
    const match = /^\[data-([a-z-]+)="([^"]+)"\]$/.exec(selector);
    if (match) {
      if (match[1] === "auth-field") return element(`auth:${match[2]}`);
      if (match[1] === "home-field") return element(`home:${match[2]}`);
      if (match[1] === "action") return element(`action:${match[2]}`);
      return element(`${match[1]}:${match[2]}`);
    }
    return null;
  }

  let cookie = "";
  const context = {
    console: {
      log: (...args) => logs.push(["log", ...args]),
      warn: (...args) => logs.push(["warn", ...args]),
      error: (...args) => {
        const parts = args.map((value) => (value instanceof Error ? `${value.name}: ${value.message}` : String(value)));
        errors.push(parts);
        logs.push(["error", ...parts]);
      },
    },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 99,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    addEventListener: () => {},
    fetch: async (url, options = {}) => {
      const absolute = String(url).startsWith("http") ? String(url) : `${apiBase}/${String(url).replace(/^\/+/, "")}`;
      const headers = new Headers(options.headers || {});
      if (cookie) headers.set("Cookie", cookie);
      const response = await fetch(absolute, { ...options, headers });
      const setCookie = response.headers.get("set-cookie");
      if (setCookie) {
        const pair = setCookie.split(";")[0];
        cookie = pair.endsWith("=") ? "" : pair;
      }
      return response;
    },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    FileReader: class {
      constructor() {
        this.result = null;
        this.onload = null;
        this.onerror = null;
      }
      readAsDataURL(file) {
        if (file && file.__error) {
          if (this.onerror) this.onerror(new Error("falha simulada"));
          return;
        }
        this.result = file?.dataUrl || `data:${file?.type || "image/png"};base64,iVBORw0KGgo=`;
        if (this.onload) this.onload();
      }
    },
    DOMParser: class {
      parseFromString(text) {
        const titleMatch = String(text).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const articleMatch = String(text).match(/<article[^>]*>([\s\S]*?)<\/article>/i);
        const article = makeElement("article");
        article.innerHTML = articleMatch ? articleMatch[1] : String(text);
        const doc = {
          title: titleMatch ? titleMatch[1].trim() : "",
          body: article,
          querySelector: (selector) => (selector === "article" ? article : null),
          createElement: () => makeElement(),
        };
        article.ownerDocument = doc;
        return doc;
      }
    },
    URL, Date, Math, JSON, Map, Set, Promise, Error, Array, Object, String, Number, Boolean, RegExp, Intl,
    crypto: { randomUUID: () => `local-${Math.random().toString(16).slice(2)}` },
    devicePixelRatio: 1,
    print() {},
    confirm: () => true,
    alert() {},
  };
  context.window = context;
  context.globalThis = context;
  context.location = { href: `${apiBase}/` };
  context.document = {
    getElementById: (id) => element(id),
    querySelector,
    querySelectorAll: (selector) => (selector === "[data-note-save-status]" ? [element("note-save-status")] : []),
    addEventListener: (type, fn) => {
      if (type === "click") clickHandlers.push(fn);
      if (type === "input") inputHandlers.push(fn);
      if (type === "change") changeHandlers.push(fn);
    },
    createElement: () => makeElement(),
    createTreeWalker: () => ({ nextNode: () => null }),
  };
  context.NodeFilter = { SHOW_TEXT: 4 };
  context.__setCookie = (value) => { cookie = value; };

  const sandbox = vm.createContext(context);
  const get = (expr) => vm.runInContext(expr, sandbox);
  const run = (code) => vm.runInContext(code, sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "wiki-search.js"), "utf8"), sandbox, { filename: "wiki-search.js" });
  vm.runInContext(fs.readFileSync(path.join(root, "app.js"), "utf8"), sandbox, { filename: "app.js" });

  return { context, get, run, element, querySelector, storage, logs, errors, timers, clickHandlers, inputHandlers, changeHandlers };
}

async function main() {
  const api = await createMockApi();
  const h = createDomHarness(api.base);
  const wait = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));
  const camel = (name) => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

  function makeTarget(dataset, props = {}) {
    const target = { dataset, value: "", checked: false, files: [], ...props };
    target.matches = (selector) => {
      const single = /^\[data-([a-z-]+)\]$/.exec(selector);
      if (single) return Object.prototype.hasOwnProperty.call(dataset, camel(single[1]));
      const pair = /^\[data-([a-z-]+)="([^"]+)"\]$/.exec(selector);
      if (pair) return String(dataset[camel(pair[1])] ?? "") === pair[2];
      return false;
    };
    return target;
  }

  function fireInput(dataset, props = {}) {
    for (const handler of h.inputHandlers) handler({ target: makeTarget(dataset, props) });
  }

  function fireChange(dataset, props = {}) {
    for (const handler of h.changeHandlers) handler({ target: makeTarget(dataset, props) });
  }

  function fireClick(action, dataset = {}) {
    const button = { dataset: { action, ...dataset } };
    const target = { closest: (selector) => (selector === "[data-action]" ? button : null) };
    for (const handler of h.clickHandlers) handler({ target });
  }

  // PNG 1x1 válido (assinatura PNG + IEND) para os testes de imagem.
  const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n0kAAAAASUVORK5CYII=";

  try {
    await wait(250);
    assert.strictEqual(h.get("state.authUser"), null, "sem sessão deveria iniciar deslogado");
    assert.strictEqual(h.get("state.authAvailable"), true);
    assert.strictEqual(h.errors.length, 0, `erros ao iniciar: ${JSON.stringify(h.errors)}`);

    // Login pela UI.
    h.run('state.view = "auth"; state.authTab = "login";');
    h.element("auth:identifier").value = "ana";
    h.element("auth:password").value = "Senha123";
    await h.context.submitAuthForm();
    await wait();
    assert.strictEqual(h.get("state.authUser")?.id, "ua", "login pela UI falhou");
    assert.ok(h.get("state.sheets").some((sheet) => sheet.id === api.privateAId), "ficha privada não apareceu para a dona");
    assert.strictEqual(h.get("state.view"), "home");

    // Criação de ficha privada com owner automático.
    h.run('state.view = "home";');
    h.element("home:name").value = "Privada criada na UI";
    h.element("home:className").value = "Mago";
    h.element("home:description").value = "";
    h.element("home:isPrivate").checked = true;
    h.element("home:localOnly").checked = false;
    h.context.createSheetFromForm();
    await wait(120);
    const createdId = h.get("state.activeId");
    const createdRow = api.sheets.get(createdId);
    assert.ok(createdRow, "ficha criada não chegou ao servidor simulado");
    assert.strictEqual(createdRow.isPrivate, true);
    assert.strictEqual(createdRow.ownerId, "ua", "owner_id não foi associado à conta");
    assert.ok(!JSON.stringify(createdRow).includes("owner-forjado"), "owner forjado vazou para o servidor");

    // Tentativa de alterar ownerId por um campo injetado no DOM.
    const injected = h.element("bind:ownerId");
    injected.dataset.bind = "ownerId";
    injected.value = "ub";
    // O handler real só é acionado por eventos; a proteção também está em
    // buildServerSheetPayload, verificada abaixo.
    const payload = h.context.buildServerSheetPayload({ id: createdId, ownerId: "ub", isPrivate: true });
    assert.ok(!Object.prototype.hasOwnProperty.call(payload, "ownerId"), "payload ainda envia ownerId editável");

    // Segunda conta: login e isolamento.
    h.run('state.view = "auth"; state.authTab = "login";');
    h.element("auth:identifier").value = "bruno";
    h.element("auth:password").value = "Senha123";
    await h.context.submitAuthForm();
    await wait();
    assert.strictEqual(h.get("state.authUser")?.id, "ub", "login da conta B falhou");
    assert.ok(!h.get("state.sheets").some((sheet) => sheet.id === api.privateAId), "conta B viu ficha privada de A");
    assert.ok(h.get("state.hiddenSheets").some((sheet) => sheet.id === api.privateAId), "ficha de A não foi preservada como oculta");
    assert.ok(h.get("state.sheets").some((sheet) => sheet.id === api.publicId), "ficha pública deixou de ser visível");
    const publicSheetForB = h.get("state.sheets").find((sheet) => sheet.id === api.publicId);
    assert.strictEqual(h.context.canEditPortrait(publicSheetForB), false, "conta B recebeu controles de retrato da ficha de A");

    const storedMain = JSON.parse(h.storage.get("desordem.fichas.v1") || "{}");
    const storedHidden = JSON.parse(h.storage.get("desordem.fichas.ocultas.v1") || "{}");
    assert.ok(!storedMain.sheets.some((sheet) => sheet.id === api.privateAId), "ficha privada de A ficou no storage principal de B");
    const hiddenCopy = storedHidden.hiddenSheets.find((sheet) => sheet.id === api.privateAId);
    assert.ok(hiddenCopy, "cópia oculta não foi preservada");
    assert.ok(!JSON.stringify(hiddenCopy).includes("Privada da Ana"), "conteúdo privado alheio ficou em texto puro no cache oculto");
    assert.ok(!("notes" in hiddenCopy), "anotações privadas alheias ficaram no cache oculto");
    assert.ok(hiddenCopy.hiddenOnly === true, "metadado oculto perdeu a trava de visibilidade");
    assert.strictEqual(storedMain.authUser, null, "dados da conta foram persistidos no localStorage");
    assert.strictEqual(storedMain.authRecoveryCode, "", "código de recuperação foi persistido");

    // Abrir/excluir por ID alterado precisa ser barrado no frontend e no backend.
    const before = api.snapshot();
    await h.context.openSheetById(api.privateAId);
    await wait();
    assert.notStrictEqual(h.get("state.activeId"), api.privateAId, "ID alterado abriu ficha privada alheia");
    await h.context.deleteSheet(api.privateAId);
    await wait();
    assert.ok(api.sheets.has(api.privateAId), "conta B excluiu ficha privada de A");
    assert.deepStrictEqual([...api.snapshot().keys()].sort(), [...before.keys()].sort(), "operações de B alteraram o servidor");

    // Logout oculta privadas e mantém públicas.
    await h.context.logoutAccount();
    await wait();
    assert.strictEqual(h.get("state.authUser"), null, "logout não limpou a conta");
    assert.ok(!h.get("state.sheets").some((sheet) => sheet.id === api.privateAId), "ficha privada voltou a aparecer após logout");
    assert.ok(h.get("state.sheets").some((sheet) => sheet.id === api.publicId), "logout removeu ficha pública");

    // 401: sessão inválida deve limpar a conta e atualizar a interface.
    h.run('state.authUser = { id: "ua", handle: "ana" }; state.authStatus = "ready";');
    api.flags.sheetsStatus = 401;
    await h.context.refreshSheetsFromServer();
    await wait(120);
    api.flags.sheetsStatus = 0;
    assert.strictEqual(h.get("state.authUser"), null, "401 não encerrou a sessão no frontend");
    assert.match(h.get("state.authNotice") || "", /Sessão expirada/);

    // Falha de conexão não deve apagar fichas locais.
    const beforeFailure = h.get("state.sheets").map((sheet) => sheet.id);
    api.flags.failSheets = true;
    await h.context.refreshSheetsFromServer();
    api.flags.failSheets = false;
    assert.deepStrictEqual(h.get("state.sheets").map((sheet) => sheet.id), beforeFailure, "falha de rede removeu fichas locais");

    // --- Fase 3: anotações -------------------------------------------------
    h.run('state.view = "auth"; state.authTab = "login";');
    h.element("auth:identifier").value = "ana";
    h.element("auth:password").value = "Senha123";
    await h.context.submitAuthForm();
    await wait(120);
    assert.strictEqual(h.get("state.authUser")?.id, "ua", "login da Ana para os testes de notas falhou");
    await h.context.openSheetById(createdId);
    await wait(80);
    let sheet = h.get("state.sheets").find((entry) => entry.id === createdId);
    assert.ok(sheet, "ficha criada não reabriu para a dona");

    const aliased = h.context.normalizeNote({ title: "Título antigo", text: "Texto antigo", extra: 1 });
    assert.strictEqual(aliased.titulo, "Título antigo", "alias title não foi aceito");
    assert.strictEqual(aliased.texto, "Texto antigo", "alias text não foi aceito");
    assert.strictEqual(aliased.extra, 1, "campo extra da nota foi descartado");
    assert.strictEqual(h.context.normalizeNote("nota em string").texto, "nota em string");
    assert.strictEqual(h.context.normalizeNote({ titulo: "x".repeat(500) }).titulo.length, 500, "normalização truncou conteúdo antigo");
    assert.strictEqual(h.context.canGrowNotes({ notes: [{ titulo: "", texto: "x".repeat(250000) }] }, 1), false, "limite total de notas não foi aplicado");
    assert.strictEqual(h.context.normalizeSheet({ id: "legacy-sem-notes" }).notes.length, 0, "ficha antiga sem notes quebrou");
    assert.strictEqual(h.context.normalizeSheet({ id: "notes-objeto", notes: { a: { titulo: "A" } } }).notes.length, 1, "notes em objeto não foi convertido");

    fireClick("add-note");
    sheet = h.get("state.sheets").find((entry) => entry.id === createdId);
    assert.strictEqual(sheet.notes.length, 1, "botão de nova anotação não criou bloco");
    fireInput({ noteField: "titulo", index: "0" }, { value: "y".repeat(500) });
    assert.strictEqual(sheet.notes[0].titulo.length, 200, "título digitado não foi limitado a 200 caracteres");
    sheet.notes[0].titulo = "z".repeat(300);
    fireInput({ noteField: "titulo", index: "0" }, { value: "z".repeat(301) });
    assert.strictEqual(sheet.notes[0].titulo.length, 300, "edição truncou título legado acima do limite");
    sheet.notes[0].titulo = "";
    fireInput({ noteField: "titulo", index: "0" }, { value: "Pistas da sessão" });
    sheet.notes[0].texto = "w".repeat(250000);
    fireInput({ noteField: "texto", index: "0" }, { value: "w".repeat(250001) });
    assert.strictEqual(sheet.notes[0].texto.length, 250000, "edição truncou anotação legada acima do teto total");
    fireInput({ noteField: "texto", index: "0" }, { value: "O informante estava mentindo." });
    await h.context.flushPendingSaves();
    await wait(80);
    let saved = api.sheets.get(createdId);
    assert.strictEqual(saved.notes[0].titulo, "Pistas da sessão", "título da nota não chegou ao servidor");
    assert.strictEqual(saved.notes[0].texto, "O informante estava mentindo.", "texto da nota não chegou ao servidor");

    // Anotações pertencem a uma única ficha.
    await h.context.openSheetById(api.publicId);
    await wait(80);
    const otherSheet = h.get("state.sheets").find((entry) => entry.id === api.publicId);
    assert.strictEqual(otherSheet.notes.length, 0, "anotações vazaram para outra ficha");
    await h.context.openSheetById(createdId);
    await wait(80);

    const localReload = h.context.loadLocalState();
    const localSheet = localReload.sheets.find((entry) => entry.id === createdId);
    assert.strictEqual(localSheet.notes[0].texto, "O informante estava mentindo.", "anotação não voltou do localStorage");
    const serverReload = h.context.normalizeSheet(JSON.parse(JSON.stringify(api.sheets.get(createdId))));
    assert.strictEqual(serverReload.notes[0].titulo, "Pistas da sessão", "anotação não voltou do payload do servidor");

    // Edição posterior, como depois de reabrir a ficha.
    sheet = h.get("state.sheets").find((entry) => entry.id === createdId);
    fireInput({ noteField: "texto", index: "0" }, { value: "O informante confessou." });
    await h.context.flushPendingSaves();
    await wait(80);
    assert.strictEqual(api.sheets.get(createdId).notes[0].texto, "O informante confessou.", "edição da anotação não foi persistida");

    fireClick("delete-note", { index: "0" });
    await h.context.flushPendingSaves();
    await wait(80);
    assert.strictEqual(api.sheets.get(createdId).notes.length, 0, "exclusão de anotação não foi persistida");

    // --- Fase 3: retratos --------------------------------------------------
    sheet = h.get("state.sheets").find((entry) => entry.id === createdId);
    fireChange({ portraitInput: "" }, { files: [{ type: "image/png", size: 68, name: "retrato.png", dataUrl: PNG_DATA_URL }] });
    await wait();
    assert.ok(h.get("imageDraft")?.dataUrl.startsWith("data:image/png"), "prévia da imagem não foi gerada");
    await h.context.confirmPortraitUpload(sheet);
    await wait(120);
    saved = api.sheets.get(createdId);
    assert.match(saved.imagePath, /^sheets\//, "upload não devolveu caminho no bucket");
    assert.strictEqual(sheet.imagePath, saved.imagePath, "estado local não adotou o caminho autoritativo");
    assert.ok(api.images.has(saved.imagePath), "arquivo não chegou ao storage simulado");
    assert.ok(h.context.portraitUrl(sheet).includes("?v="), "URL do retrato não tem cache-buster");
    assert.ok(!h.storage.get("desordem.fichas.v1").includes("data:image"), "base64 da imagem vazou para o localStorage");

    const firstPath = saved.imagePath;
    fireChange({ portraitInput: "" }, { files: [{ type: "image/webp", size: 68, name: "novo.webp", dataUrl: "data:image/webp;base64,UklGRg==" }] });
    await wait();
    await h.context.confirmPortraitUpload(sheet);
    await wait(120);
    saved = api.sheets.get(createdId);
    assert.notStrictEqual(saved.imagePath, firstPath, "substituição não trocou o caminho da imagem");
    assert.ok(!api.images.has(firstPath), "imagem antiga não foi removida no storage simulado");

    h.context.handlePortraitSelection(sheet, { type: "image/gif", size: 20, name: "x.gif" });
    assert.strictEqual(h.get("imageDraft"), null, "GIF foi aceito no frontend");
    assert.match(h.get("imageMessage").text, /Formato inválido/);
    h.context.handlePortraitSelection(sheet, { type: "image/png", size: 5 * 1024 * 1024 + 1, name: "grande.png" });
    assert.strictEqual(h.get("imageDraft"), null, "arquivo acima de 5 MB foi aceito");
    assert.match(h.get("imageMessage").text, /5 MB/);

    await h.context.removePortrait(sheet);
    await wait(120);
    assert.strictEqual(api.sheets.get(createdId).imagePath, "", "remoção não limpou o caminho no servidor");
    assert.strictEqual(sheet.imagePath, "", "remoção não limpou o caminho local");

    // Outra conta não pode enviar nem remover retrato de ficha pública de A.
    h.context.handlePortraitSelection(sheet, { type: "image/png", size: 68, name: "pendente.png", dataUrl: PNG_DATA_URL });
    await wait();
    assert.ok(h.get("imageDraft"), "prévia não foi criada antes da troca de conta");
    h.run('state.view = "auth"; state.authTab = "login";');
    h.element("auth:identifier").value = "bruno";
    h.element("auth:password").value = "Senha123";
    await h.context.submitAuthForm();
    await wait(120);
    assert.strictEqual(h.get("imageDraft"), null, "prévia de imagem sobreviveu à troca de conta");
    await assert.rejects(
      () => h.context.apiRequest(`/images/${api.publicId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dataUrl: PNG_DATA_URL }),
      }),
      (error) => error.status === 403,
      "conta B conseguiu enviar retrato para ficha pública da conta A"
    );
    await assert.rejects(
      () => h.context.apiRequest(`/images/${api.publicId}`, { method: "DELETE" }),
      (error) => error.status === 403,
      "conta B conseguiu remover retrato de ficha pública da conta A"
    );

    // Chave oculta corrompida não pode apagar as fichas da chave principal.
    const mainBeforeCorruption = h.storage.get("desordem.fichas.v1");
    const hiddenBeforeCorruption = h.storage.get("desordem.fichas.ocultas.v1");
    const errorsBeforeCorruption = h.errors.length;
    h.storage.set("desordem.fichas.ocultas.v1", "{invalido");
    const isolatedLoad = h.get("loadLocalState()");
    assert.ok(isolatedLoad.sheets.length > 0, "JSON corrompido na chave oculta apagou as fichas principais");
    assert.strictEqual(h.errors.length, errorsBeforeCorruption + 1, "falha de parse da chave oculta não foi isolada");
    h.errors.splice(errorsBeforeCorruption, 1);
    h.storage.set("desordem.fichas.ocultas.v1", hiddenBeforeCorruption);
    h.storage.set("desordem.fichas.v1", mainBeforeCorruption);

    // Metadados remotos expiram; rascunho local (única cópia) é preservado.
    h.storage.set("desordem.fichas.ocultas.v1", JSON.stringify({
      hiddenSheets: [
        { id: "remoto-antigo", ownerId: "outra-conta", isPrivate: true, localOnly: false, hiddenOnly: true, hiddenAt: "2020-01-01T00:00:00.000Z" },
        { id: "rascunho-local", isPrivate: true, localOnly: true, hiddenOnly: true, hiddenAt: "2020-01-01T00:00:00.000Z", name: "Rascunho" },
      ],
    }));
    const ttlLoad = h.get("loadLocalState()");
    assert.ok(!ttlLoad.hiddenSheets.some((entry) => entry.id === "remoto-antigo"), "metadado antigo não expirou");
    assert.ok(ttlLoad.hiddenSheets.some((entry) => entry.id === "rascunho-local"), "rascunho local foi apagado pela TTL");
    h.storage.set("desordem.fichas.ocultas.v1", hiddenBeforeCorruption);
    h.storage.set("desordem.fichas.v1", mainBeforeCorruption);

    // Limpeza explícita remove metadados remotos e preserva rascunhos locais.
    h.run(`state.hiddenSheets = [
      { id: "remoto-limpar", ownerId: "ua", isPrivate: true, localOnly: false, hiddenOnly: true, hiddenAt: new Date().toISOString() },
      { id: "rascunho-manter", ownerId: "ua", isPrivate: true, localOnly: true, hiddenOnly: true, hiddenAt: new Date().toISOString(), name: "Rascunho local" }
    ];`);
    h.context.clearHiddenCache();
    const hiddenAfterClear = JSON.parse(h.storage.get("desordem.fichas.ocultas.v1")).hiddenSheets;
    assert.ok(!hiddenAfterClear.some((entry) => entry.id === "remoto-limpar"), "limpeza não removeu metadado remoto");
    assert.ok(hiddenAfterClear.some((entry) => entry.id === "rascunho-manter"), "limpeza apagou rascunho local");

    assert.strictEqual(h.errors.length, 0, `erros de runtime: ${JSON.stringify(h.errors)}`);
    console.log("FRONTEND AUTH OK: login, criação privada, owner, isolamento, logout, 401, notas, imagens e cache oculto");
  } finally {
    await new Promise((resolve) => api.server.close(resolve));
  }
}

main().catch((error) => {
  console.error("FRONTEND AUTH FAIL:", error.message);
  if (error.stack) console.error(error.stack);
  process.exit(1);
});
