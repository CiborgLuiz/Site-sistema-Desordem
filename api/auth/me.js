"use strict";

const path = require("path");
const app = require(path.join(__dirname, "..", "..", "server"));

module.exports = (req, res) => {
  // A Vercel não encaminha /api/auth/me para api/[...path].js, então cada
  // rota de dois níveis precisa de um arquivo próprio. Normalizamos o caminho
  // para que o Express encontre a rota /api/auth/me declarada em server.js.
  if (!req.url.startsWith("/api")) {
    req.url = `/api${req.url}`;
  }

  return app(req, res);
};
