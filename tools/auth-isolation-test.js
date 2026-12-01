"use strict";

// Teste de integração simulado: executa as rotas reais do Express com um
// cliente Supabase em memória. Não usa credenciais nem dados remotos.
const assert = require("assert");
const crypto = require("crypto");
const { createTestApp, __testing } = require("../server.js");

function now() {
  return new Date().toISOString();
}

function createMemoryClient() {
  const db = {
    desordem_users: [],
    desordem_sessions: [],
    desordem_recovery_codes: [],
    sheets: [],
    deleted_sheets: [],
    campaigns: [],
  };

  function matches(row, filters) {
    return filters.every((filter) => {
      const [key, expected, mode] = filter;
      const actual = row[key];
      if (mode === "ilike") return String(actual ?? "").toLocaleLowerCase("pt-BR") === String(expected).toLocaleLowerCase("pt-BR");
      return actual === expected;
    });
  }

  function uniqueId(table) {
    if (table === "desordem_sessions") return "token_hash";
    if (table === "desordem_recovery_codes") return "code_hash";
    return "id";
  }

  class Query {
    constructor(table) {
      this.table = table;
      this.filters = [];
      this.mode = "select";
      this.payload = null;
      this.singleMode = "";
    }

    select() { return this; }
    eq(key, value) { this.filters.push([key, value, "eq"]); return this; }
    ilike(key, value) { this.filters.push([key, value, "ilike"]); return this; }
    insert(payload) { this.mode = "insert"; this.payload = payload; return this; }
    upsert(payload) { this.mode = "upsert"; this.payload = payload; return this; }
    update(payload) { this.mode = "update"; this.payload = payload; return this; }
    delete() { this.mode = "delete"; return this; }
    maybeSingle() { this.singleMode = "maybe"; return this; }
    single() { this.singleMode = "single"; return this; }

    then(resolve, reject) {
      return Promise.resolve().then(() => this.execute()).then(resolve, reject);
    }

    execute() {
      const rows = db[this.table] || (db[this.table] = []);
      const matched = rows.filter((row) => matches(row, this.filters));

      if (this.mode === "select") return this.finish(matched);
      if (this.mode === "insert") {
        const incoming = (Array.isArray(this.payload) ? this.payload : [this.payload]).map((row) => ({ ...row }));
        if (this.table === "desordem_users") {
          for (const row of incoming) {
            const duplicate = rows.some((existing) =>
              existing.handle.toLocaleLowerCase("pt-BR") === String(row.handle).toLocaleLowerCase("pt-BR") ||
              existing.email.toLocaleLowerCase("pt-BR") === String(row.email).toLocaleLowerCase("pt-BR")
            );
            if (duplicate) return { data: null, error: { message: "duplicate key value violates unique constraint" } };
          }
        }
        for (const row of incoming) {
          if (!row.id) row.id = crypto.randomUUID();
          if (!row.created_at) row.created_at = now();
          rows.push(row);
        }
        return this.finish(incoming);
      }
      if (this.mode === "upsert") {
        const result = [];
        const idKey = uniqueId(this.table);
        for (const item of Array.isArray(this.payload) ? this.payload : [this.payload]) {
          const row = matched.find((entry) => entry[idKey] === item[idKey]);
          if (row) Object.assign(row, item);
          else {
            const inserted = { ...item };
            if (!inserted.created_at) inserted.created_at = now();
            rows.push(inserted);
            result.push(inserted);
          }
          result.push(row || (rows[rows.length - 1]));
        }
        return this.finish(result);
      }
      if (this.mode === "update") {
        for (const row of matched) Object.assign(row, this.payload);
        return this.finish(matched);
      }
      if (this.mode === "delete") {
        const removed = new Set(matched);
        db[this.table] = rows.filter((row) => !removed.has(row));
        return this.finish(matched);
      }
      return { data: null, error: { message: `modo desconhecido: ${this.mode}` } };
    }

    finish(result) {
      const data = this.singleMode === "single" ? result[0] || null : this.singleMode === "maybe" ? result[0] || null : result;
      if (this.singleMode === "single" && !result.length) {
        return { data: null, error: { message: "no rows returned" } };
      }
      return { data, error: null };
    }
  }

  const files = new Map();

  return {
    from(table) { return new Query(table); },
    storage: {
      from(bucket) {
        return {
          async upload(path, data, options = {}) {
            files.set(`${bucket}:${path}`, { bytes: Buffer.from(data), contentType: options.contentType || "" });
            return { error: null };
          },
          async download(path) {
            const file = files.get(`${bucket}:${path}`);
            return file ? { data: file.bytes, error: null } : { data: null, error: { message: "object not found" } };
          },
          async remove(paths) {
            for (const path of paths || []) files.delete(`${bucket}:${path}`);
            return { error: null };
          },
        };
      },
    },
    __db: db,
    __files: files,
  };
}

function httpClient(baseUrl) {
  const state = { cookie: "" };
  return {
    state,
    async request(method, path, body) {
      const headers = {};
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (state.cookie) headers.Cookie = state.cookie;
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const setCookie = response.headers.get("set-cookie");
      if (setCookie) {
        const pair = setCookie.split(";")[0];
        state.cookie = pair.endsWith("=") ? "" : pair;
      }
      const text = await response.text();
      let payload = null;
      if (text) {
        try { payload = JSON.parse(text); } catch (_) { payload = text; }
      }
      return { status: response.status, payload };
    },
  };
}

async function main() {
  const db = createMemoryClient();
  const app = createTestApp(db, { privileged: true });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const suffix = crypto.randomBytes(3).toString("hex");
  const handleA = `conta_a_${suffix}`;
  const handleB = `conta_b_${suffix}`;
  const handleC = `conta_c_${suffix}`;
  const a = httpClient(baseUrl);
  const b = httpClient(baseUrl);
  const anon = httpClient(baseUrl);

  try {
    for (let index = 0; index < 500; index += 1) {
      assert.match(__testing.generateRecoveryCode(), /^DES-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    }

    const health = await anon.request("GET", "/api/health");
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.payload.auth, "available");

    const registerA = await a.request("POST", "/api/auth/register", {
      handle: handleA,
      email: `${handleA}@teste.local`,
      password: "SenhaSegura123",
    });
    assert.strictEqual(registerA.status, 201, JSON.stringify(registerA.payload));
    assert.ok(registerA.payload.user.id, "register não devolveu usuário");
    assert.match(registerA.payload.recoveryCode, /^DES-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.ok(!JSON.stringify(registerA.payload).includes("scrypt$"), "hash de senha vazou na resposta");
    assert.ok(a.state.cookie.startsWith("desordem_session="), "cookie de sessão não foi definido");

    const registerB = await b.request("POST", "/api/auth/register", {
      handle: handleB,
      email: `${handleB}@teste.local`,
      password: "SenhaSegura123",
    });
    assert.strictEqual(registerB.status, 201, JSON.stringify(registerB.payload));

    const meA = await a.request("GET", "/api/auth/me");
    assert.strictEqual(meA.payload.user.handle, handleA, "sessão A não persistiu");
    const meB = await b.request("GET", "/api/auth/me");
    assert.strictEqual(meB.payload.user.handle, handleB, "sessão B não persistiu");

    const privateA = {
      id: crypto.randomUUID(),
      name: "Ficha privada A",
      isPrivate: true,
      ownerId: "owner-forjado-pelo-cliente",
      updatedAt: now(),
    };
    const createdA = await a.request("POST", `/api/sheets/${privateA.id}`, privateA);
    assert.strictEqual(createdA.status, 201, JSON.stringify(createdA.payload));
    assert.strictEqual(createdA.payload.ownerId, registerA.payload.user.id, "backend não corrigiu o owner_id enviado");
    assert.strictEqual(createdA.payload.isPrivate, true);

    const publicA = {
      id: crypto.randomUUID(),
      name: "Ficha pública A",
      isPrivate: false,
      ownerId: registerA.payload.user.id,
      updatedAt: now(),
    };
    assert.strictEqual((await a.request("POST", `/api/sheets/${publicA.id}`, publicA)).status, 201);

    const listA = await a.request("GET", "/api/sheets");
    assert.ok(listA.payload.some((sheet) => sheet.id === privateA.id), "A não vê sua ficha privada");

    const listB = await b.request("GET", "/api/sheets");
    assert.ok(!listB.payload.some((sheet) => sheet.id === privateA.id), "B recebeu ficha privada de A na listagem");
    assert.ok(listB.payload.some((sheet) => sheet.id === publicA.id), "B não vê ficha pública existente");

    const listAnon = await anon.request("GET", "/api/sheets");
    assert.ok(!listAnon.payload.some((sheet) => sheet.id === privateA.id), "anônimo recebeu ficha privada");
    assert.ok(listAnon.payload.some((sheet) => sheet.id === publicA.id), "anônimo não vê ficha pública");

    const getAsB = await b.request("GET", `/api/sheets/${privateA.id}`);
    assert.strictEqual(getAsB.status, 404, "B conseguiu ler ficha privada de A");
    const putAsB = await b.request("PUT", `/api/sheets/${privateA.id}`, { ...privateA, name: "Sequestrada" });
    assert.strictEqual(putAsB.status, 404, "B conseguiu editar ficha privada de A");
    const deleteAsB = await b.request("DELETE", `/api/sheets/${privateA.id}`);
    assert.strictEqual(deleteAsB.status, 404, "B conseguiu excluir ficha privada de A");
    const getAnon = await anon.request("GET", `/api/sheets/${privateA.id}`);
    assert.strictEqual(getAnon.status, 404, "anônimo conseguiu ler ficha privada");

    const backdoor = await b.request("POST", `/api/sheets/${privateA.id}`, { ...privateA, name: "Sobrescrita" });
    assert.strictEqual(backdoor.status, 404, "B conseguiu recriar/sobrescrever ID privado de A");

    const editA = await a.request("PUT", `/api/sheets/${privateA.id}`, {
      ...privateA,
      name: "Ficha privada A editada",
      ownerId: registerB.payload.user.id,
    });
    assert.strictEqual(editA.status, 200, JSON.stringify(editA.payload));
    assert.strictEqual(editA.payload.ownerId, registerA.payload.user.id, "owner_id foi alterado pelo payload");
    assert.strictEqual(editA.payload.name, "Ficha privada A editada");

    // --- Imagens: bucket privado, autorização de escrita e troca de arquivo --
    const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n0kAAAAASUVORK5CYII=";
    const imageBody = { dataUrl: PNG_DATA_URL };
    assert.strictEqual(
      (await b.request("POST", `/api/images/${publicA.id}`, imageBody)).status,
      403,
      "B conseguiu enviar retrato para ficha pública de A"
    );
    assert.strictEqual(
      (await anon.request("POST", `/api/images/${publicA.id}`, imageBody)).status,
      403,
      "anônimo conseguiu enviar retrato para ficha pública de A"
    );
    assert.strictEqual(
      (await b.request("DELETE", `/api/images/${publicA.id}`)).status,
      403,
      "B conseguiu remover retrato de ficha pública de A"
    );
    assert.strictEqual(
      (await b.request("POST", `/api/images/${privateA.id}`, imageBody)).status,
      404,
      "B conseguiu enviar retrato para ficha privada de A"
    );
    assert.strictEqual(
      (await a.request("POST", `/api/images/${publicA.id}`, { dataUrl: "data:image/png;base64,AAAA" })).status,
      400,
      "assinatura inválida de PNG foi aceita"
    );
    assert.strictEqual(
      (await a.request("POST", `/api/images/${publicA.id}`, { dataUrl: "data:image/gif;base64,R0lGODlhAQABAAAAACw=" })).status,
      400,
      "formato de imagem não permitido foi aceito"
    );
    const oversize = Buffer.alloc(5 * 1024 * 1024 + 1);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversize);
    assert.strictEqual(
      (await a.request("POST", `/api/images/${publicA.id}`, { dataUrl: `data:image/png;base64,${oversize.toString("base64")}` })).status,
      400,
      "imagem acima de 5 MB foi aceita pelo backend"
    );
    assert.strictEqual(
      (await b.request("GET", `/api/images/${privateA.id}`)).status,
      404,
      "B conseguiu ler retrato de ficha privada de A"
    );

    const jpegDataUrl = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString("base64")}`;
    const uploadJpeg = await a.request("POST", `/api/images/${publicA.id}`, { dataUrl: jpegDataUrl });
    assert.strictEqual(uploadJpeg.status, 201, JSON.stringify(uploadJpeg.payload));
    const jpegPath = uploadJpeg.payload.imagePath;
    assert.match(jpegPath, new RegExp(`^sheets/${publicA.id}/[A-Za-z0-9_-]+\\.jpg$`), "JPEG não gerou extensão jpg");
    assert.ok(db.__files.has(`character-images:${jpegPath}`), "JPEG não foi gravado no bucket");

    const uploadOne = await a.request("POST", `/api/images/${publicA.id}`, imageBody);
    assert.strictEqual(uploadOne.status, 201, JSON.stringify(uploadOne.payload));
    assert.ok(!db.__files.has(`character-images:${jpegPath}`), "JPEG anterior não foi removido na substituição");
    const firstImagePath = uploadOne.payload.imagePath;
    assert.match(firstImagePath, new RegExp(`^sheets/${publicA.id}/[A-Za-z0-9_-]+\\.png$`), "caminho da imagem fora do padrão");
    assert.ok(db.__files.has(`character-images:${firstImagePath}`), "imagem não foi gravada no bucket character-images");

    const readAsB = await b.request("GET", `/api/images/${publicA.id}`);
    assert.strictEqual(readAsB.status, 200, "B não conseguiu ler retrato de ficha pública");
    const readAnon = await anon.request("GET", `/api/images/${publicA.id}`);
    assert.strictEqual(readAnon.status, 200, "anônimo não conseguiu ler retrato de ficha pública");

    const privateUpload = await a.request("POST", `/api/images/${privateA.id}`, imageBody);
    assert.strictEqual(privateUpload.status, 201, JSON.stringify(privateUpload.payload));
    assert.strictEqual((await a.request("GET", `/api/images/${privateA.id}`)).status, 200, "dona não leu o próprio retrato privado");
    assert.strictEqual((await b.request("GET", `/api/images/${privateA.id}`)).status, 404, "B leu retrato de ficha privada");
    assert.strictEqual((await anon.request("GET", `/api/images/${privateA.id}`)).status, 404, "anônimo leu retrato de ficha privada");

    const forgedPath = await a.request("PUT", `/api/sheets/${publicA.id}`, {
      ...publicA,
      name: "Ficha pública A editada",
      imagePath: "sheets/forjado/arquivo.png",
    });
    assert.strictEqual(forgedPath.status, 200, JSON.stringify(forgedPath.payload));
    assert.strictEqual(forgedPath.payload.imagePath, firstImagePath, "payload da ficha conseguiu forjar imagePath");

    const uploadTwo = await a.request("POST", `/api/images/${publicA.id}`, imageBody);
    assert.strictEqual(uploadTwo.status, 201, JSON.stringify(uploadTwo.payload));
    assert.notStrictEqual(uploadTwo.payload.imagePath, firstImagePath, "substituição não trocou o caminho");
    assert.ok(!db.__files.has(`character-images:${firstImagePath}`), "arquivo antigo não foi removido do bucket");

    assert.strictEqual((await b.request("DELETE", `/api/images/${publicA.id}`)).status, 403, "B removeu retrato de A");
    assert.strictEqual((await a.request("DELETE", `/api/images/${publicA.id}`)).status, 204, "A não removeu o próprio retrato");
    assert.strictEqual((await a.request("GET", `/api/images/${publicA.id}`)).status, 404, "retrato removido continuou acessível");
    const sheetAfterImageRemoval = await a.request("GET", `/api/sheets/${publicA.id}`);
    assert.strictEqual(sheetAfterImageRemoval.status, 200);
    assert.strictEqual(
      sheetAfterImageRemoval.payload.imagePath,
      "",
      "ficha continuou apontando para o retrato removido"
    );

    const logoutA = await a.request("POST", "/api/auth/logout");
    assert.strictEqual(logoutA.status, 200);
    const meAfterLogout = await a.request("GET", "/api/auth/me");
    assert.strictEqual(meAfterLogout.payload.user, null, "logout não encerrou a sessão");
    assert.strictEqual((await a.request("GET", `/api/sheets/${privateA.id}`)).status, 404, "ficha privada continuou acessível após logout");
    assert.strictEqual((await a.request("GET", `/api/images/${privateA.id}`)).status, 404, "retrato privado continuou acessível após logout");
    assert.strictEqual((await a.request("PUT", `/api/sheets/${privateA.id}`, privateA)).status, 404, "write privado continuou permitido após logout");

    const reloginA = await a.request("POST", "/api/auth/login", {
      identifier: handleA.toUpperCase(),
      password: "SenhaSegura123",
    });
    assert.strictEqual(reloginA.status, 200, JSON.stringify(reloginA.payload));
    assert.strictEqual((await a.request("GET", `/api/sheets/${privateA.id}`)).status, 200, "login não restaurou acesso à própria ficha");

    const badLogin = await anon.request("POST", "/api/auth/login", { identifier: handleA, password: "errada" });
    assert.strictEqual(badLogin.status, 401, "login com senha errada não foi bloqueado");

    const recoveryCodeWithoutAuth = await anon.request("POST", "/api/auth/recovery-code");
    assert.strictEqual(recoveryCodeWithoutAuth.status, 401, "código de recuperação sem sessão foi permitido");
    const recoveryCodeB = await b.request("POST", "/api/auth/recovery-code");
    assert.strictEqual(recoveryCodeB.status, 201);
    assert.match(recoveryCodeB.payload.recoveryCode, /^DES-/);

    const c = httpClient(baseUrl);
    const registerC = await c.request("POST", "/api/auth/register", {
      handle: handleC,
      email: `${handleC}@teste.local`,
      password: "SenhaAntiga123",
    });
    assert.strictEqual(registerC.status, 201);
    const codeC = registerC.payload.recoveryCode;
    assert.strictEqual((await c.request("POST", "/api/auth/logout")).status, 200);
    const recovery = await anon.request("POST", "/api/auth/recover", {
      code: codeC.toLowerCase(),
      newPassword: "SenhaNova123",
    });
    assert.strictEqual(recovery.status, 200, JSON.stringify(recovery.payload));
    assert.strictEqual((await anon.request("POST", "/api/auth/recover", { code: codeC, newPassword: "OutraSenha123" })).status, 400, "código de recuperação foi reutilizado");
    assert.strictEqual((await anon.request("POST", "/api/auth/login", { identifier: handleC, password: "SenhaAntiga123" })).status, 401);
    assert.strictEqual((await anon.request("POST", "/api/auth/login", { identifier: handleC, password: "SenhaNova123" })).status, 200, "nova senha não funcionou");

    console.log("AUTH/ISOLATION OK: contas, sessões, recovery, owner_id, 401/403 e fichas públicas/privadas");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => {
  console.error("AUTH/ISOLATION FAIL:", error.message);
  process.exit(1);
});
