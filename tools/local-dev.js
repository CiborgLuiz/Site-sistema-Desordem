"use strict";

// Sobe o Supabase local de testes e o site na mesma processo.
//
// Uso:
//   npm run dev:local
//
// Endereços:
//   site        http://localhost:3000
//   supabase    http://127.0.0.1:54321
//
// Os dados persistem em tools/.local-data. Para zerar, apague essa pasta.

const path = require("path");
const { createLocalSupabase } = require("./local-supabase");

async function main() {
  const mockPort = Number(process.env.LOCAL_SUPABASE_PORT || 54321);
  const sitePort = Number(process.env.PORT || 3000);
  const dataDir = process.env.LOCAL_DATA_DIR || path.join(__dirname, ".local-data");

  const mock = createLocalSupabase({ dataDir, port: mockPort });
  const running = await mock.start();

  // Definir antes de carregar o server.js: ele lê estas variáveis na
  // inicialização e não sobrescreve valores já presentes no ambiente.
  process.env.DESORDEM_SUPABASE_URL = `http://${running.host}:${running.port}`;
  process.env.DESORDEM_SUPABASE_SERVICE_ROLE_KEY = "sb_secret_local_test_only";
  delete process.env.DESORDEM_SUPABASE_ANON_KEY;
  process.env.NODE_ENV = process.env.NODE_ENV || "development";
  process.env.PORT = String(sitePort);

  const app = require("../server.js");
  const site = app.listen(sitePort, () => {
    console.log("");
    console.log(`Site:      http://localhost:${sitePort}`);
    console.log(`Supabase:  http://${running.host}:${running.port} (local, dados em ${running.dataDir})`);
    console.log("");
    console.log("Cadastre uma conta na tela de login. Os dados ficam em tools/.local-data.");
    console.log("Ctrl+C para parar.");
    console.log("");
  });

  const shutdown = async () => {
    await new Promise((resolve) => site.close(resolve));
    await running.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
