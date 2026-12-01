"use strict";

// Teste de rotas da Vercel.
//
// Motivo: em produção (Vercel), o catch-all api/[...path].js só recebe
// caminhos de UM nível depois de /api. Rotas de dois níveis como
// /api/auth/me e /api/images/:id precisam de arquivo próprio, senão a
// Vercel responde "The page could not be found" antes do Express.
//
// Este teste:
//  1. Confere estaticamente que cada rota de 2+ níveis em server.js tem
//     arquivo correspondente em api/.
//  2. Simula o roteamento da Vercel e faz requisições HTTP reais aos
//     arquivos de rota, verificando que o Express responde (e não a
//     Vercel com 404). Não usa Supabase real.
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");

// Garante que o server.js não tente usar o Supabase do .env.local.
// loadLocalEnv() não sobrescreve variáveis já definidas (mesmo vazias).
for (const key of [
  "DESORDEM_SUPABASE_URL",
  "DESORDEM_SUPABASE_SERVICE_ROLE_KEY",
  "DESORDEM_SUPABASE_ANON_KEY",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
]) {
  process.env[key] = "";
}
process.env.VERCEL = "1";

const ROOT = path.join(__dirname, "..");
const API_DIR = path.join(ROOT, "api");
const CATCH_ALL = path.join(API_DIR, "[...path].js");

function apiFile(routePath) {
  const segments = routePath.split("/").filter(Boolean).map((segment) =>
    segment.startsWith(":") ? `[${segment.slice(1)}]` : segment
  );
  return path.join(API_DIR, ...segments) + ".js";
}

function serverRoutes() {
  const source = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const routes = [];
  const pattern = /apiRouter\.(get|post|put|delete)\(\s*"([^"]+)"/g;
  let match;
  while ((match = pattern.exec(source))) {
    routes.push({ method: match[1].toUpperCase(), path: match[2] });
  }
  return routes;
}

function assertStaticCoverage() {
  const routes = serverRoutes();
  assert(routes.length > 0, "Nenhuma rota encontrada em server.js");

  const missing = [];
  for (const route of routes) {
    const depth = route.path.split("/").filter(Boolean).length;
    if (depth >= 2) {
      const file = apiFile(route.path);
      if (!fs.existsSync(file)) missing.push(`${route.method} ${route.path} -> ${path.relative(ROOT, file)}`);
    } else if (!fs.existsSync(apiFile(route.path)) && !fs.existsSync(CATCH_ALL)) {
      missing.push(`${route.method} ${route.path} -> api${route.path}.js (nem catch-all)`);
    }
  }

  assert.deepStrictEqual(
    missing,
    [],
    `Rotas sem arquivo na Vercel:\n${missing.join("\n")}`
  );
  console.log(`OK: ${routes.length} rotas do server.js têm arquivo correspondente em api/`);
}

// Reproduz a resolução de rotas que observamos na Vercel:
// estático > dinâmico [x].js > index.js > catch-all (apenas 1 nível).
function resolveHandler(requestUrl) {
  const pathname = String(requestUrl || "").split("?")[0];
  const segments = pathname.split("/").filter(Boolean);
  if (segments[0] !== "api") return null;
  const rest = segments.slice(1);

  const exact = path.join(API_DIR, ...rest) + ".js";
  if (fs.existsSync(exact)) return exact;

  if (rest.length >= 1) {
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

  // O catch-all da Vercel não casa caminhos aninhados (2+ níveis).
  if (rest.length === 1 && fs.existsSync(CATCH_ALL)) return CATCH_ALL;

  return null;
}

function startVercelLikeServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const handler = resolveHandler(req.url);
      if (!handler) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("The page could not be found\n\nNOT_FOUND");
        return;
      }
      try {
        require(handler)(req, res);
      } catch (error) {
        res.statusCode = 500;
        res.end(error.message);
      }
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function call(base, method, route, body) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    /* resposta não-JSON */
  }
  return { status: response.status, text, json };
}

async function assertRuntimeRouting() {
  const server = await startVercelLikeServer();
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // Casos determinísticos sem Supabase configurado. O importante é que a
  // resposta venha do Express (JSON) e não do 404 de roteamento da Vercel.
  const cases = [
    { method: "GET", route: "/api/health", status: 200, expect: (r) => r.json && "auth" in r.json },
    {
      method: "GET",
      route: "/api/auth/me",
      status: 200,
      expect: (r) => r.json && r.json.authAvailable === false && r.json.user === null,
      label: "auth/me responde authAvailable",
    },
    { method: "POST", route: "/api/auth/login", body: {}, status: 503 },
    { method: "POST", route: "/api/auth/register", body: {}, status: 503 },
    { method: "POST", route: "/api/auth/recover", body: {}, status: 503 },
    { method: "POST", route: "/api/auth/recovery-code", status: 503 },
    { method: "POST", route: "/api/auth/logout", status: 200, expect: (r) => r.json && r.json.ok === true },
    { method: "PUT", route: "/api/campaigns/teste", body: {}, status: 503 },
    { method: "DELETE", route: "/api/campaigns/teste", status: 503 },
    { method: "POST", route: "/api/images/teste", body: {}, status: 503 },
    { method: "GET", route: "/api/images/teste", status: 503 },
    { method: "DELETE", route: "/api/images/teste", status: 503 },
    { method: "GET", route: "/api/sheets/teste", status: 503 },
  ];

  const failures = [];
  for (const testCase of cases) {
    const result = await call(base, testCase.method, testCase.route, testCase.body);
    const label = testCase.label || `${testCase.method} ${testCase.route}`;
    if (result.status !== testCase.status) {
      failures.push(`${label}: esperado ${testCase.status}, recebido ${result.status} (${result.text.slice(0, 80)})`);
      continue;
    }
    if (testCase.expect && !testCase.expect(result)) {
      failures.push(`${label}: resposta inesperada ${result.text.slice(0, 120)}`);
    }
  }

  // Sanidade: a simulação ainda precisa reproduzir o bug original.
  const unknown = await call(base, "GET", "/api/nao-existe/mesmo");
  if (unknown.status !== 404 || !unknown.text.includes("NOT_FOUND")) {
    failures.push(`simulação não reproduziu o 404 da Vercel (status ${unknown.status})`);
  }

  server.close();

  assert.deepStrictEqual(failures, [], `Falhas de roteamento:\n${failures.join("\n")}`);
  console.log(`OK: ${cases.length} rotas de 2 níveis respondem pelo Express e não pelo 404 da Vercel`);
}

(async () => {
  assertStaticCoverage();
  await assertRuntimeRouting();
  console.log("VERCEL ROUTES OK");
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
