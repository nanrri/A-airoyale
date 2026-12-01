function sendJson(res, statusCode, payload) {
  if (typeof res.status === "function" && typeof res.json === "function") {
    return res.status(statusCode).json(payload);
  }
  res.statusCode = statusCode;
  return res.end(JSON.stringify(payload));
}

module.exports = function pixKeyHandler(req, res) {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return sendJson(res, 405, { error: "Método não permitido." });
  }

  const pixKey = (process.env.PIX_CPF_KEY || "").replace(/\D/g, "");
  if (pixKey.length !== 11) {
    return sendJson(res, 503, { error: "Pix ainda não está configurado." });
  }

  return sendJson(res, 200, { key: pixKey });
};
