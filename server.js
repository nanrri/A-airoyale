const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { and, desc, eq, ne } = require("drizzle-orm");
const pixKeyHandler = require("./api/pix-key");
const { db } = require("./db");
const { royaleOrders } = require("./schema");

const projectRoot = __dirname;
const imagesRoot = path.join(projectRoot, "images");
const OWNER_COOKIE = "royale_owner_session";
const SESSION_DURATION_SECONDS = 8 * 60 * 60;
const PIX_UNREPORTED = "Pix não informado";
const PIX_PENDING = "Aguardando confirmação do Pix";
const PAID = "Pagamento confirmado";
const CANCELLED = "Cancelado";
const PRODUCTS = {
  classico: "Açaí Clássico",
  morango: "Açaí com Morango",
  maracuja: "Açaí com Mousse de Maracujá",
};
const UNIT_PRICE_CENTS = 2000;
const loginAttempts = new Map();
const orderAttempts = new Map();
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function setSecurityHeaders(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Cache-Control", "no-store");
  if (req.headers["x-forwarded-proto"] === "https" || process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=63072000");
  }
}

function sendJson(res, statusCode, payload) {
  if (typeof res.status === "function" && typeof res.json === "function") {
    return res.status(statusCode).json(payload);
  }
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJson(req, limit = 16_384) {
  if (req.body && typeof req.body === "object") return Promise.resolve(req.body);
  if (typeof req.body === "string") {
    try {
      return Promise.resolve(JSON.parse(req.body || "{}"));
    } catch {
      return Promise.reject(Object.assign(new Error("Invalid JSON"), { statusCode: 400 }));
    }
  }
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > limit) {
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(Object.assign(new Error("Invalid JSON"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function hashToken(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function getCookie(req, name) {
  const cookieHeader = req.headers.cookie || "";
  for (const entry of cookieHeader.split(";")) {
    const separator = entry.indexOf("=");
    if (separator < 0) continue;
    if (entry.slice(0, separator).trim() === name) return decodeURIComponent(entry.slice(separator + 1).trim());
  }
  return "";
}

function signSession(payload) {
  const secret = process.env.OWNER_SESSION_SECRET || "";
  if (secret.length < 32 || !process.env.OWNER_ADMIN_PASSWORD) return "";
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

function isOwner(req) {
  const token = getCookie(req, OWNER_COOKIE);
  const separator = token.lastIndexOf(".");
  if (separator < 1) return false;
  const encoded = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  const expected = crypto.createHmac("sha256", process.env.OWNER_SESSION_SECRET || "missing").update(encoded).digest("base64url");
  if (!safeEqual(signature, expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return payload.owner === true && Number.isFinite(payload.exp) && payload.exp > Date.now();
  } catch {
    return false;
  }
}

function setSessionCookie(req, res, token) {
  const secure = req.headers["x-forwarded-proto"] === "https" || process.env.NODE_ENV === "production";
  const sameSite = secure ? "None" : "Lax";
  res.setHeader("Set-Cookie", `${OWNER_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=${SESSION_DURATION_SECONDS}${secure ? "; Secure" : ""}`);
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || !req.headers.host) return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function updateRateLimit(store, key, maxAttempts, windowMs) {
  const now = Date.now();
  const entry = store.get(key);
  if (!entry || entry.expiresAt <= now) {
    store.set(key, { count: 1, expiresAt: now + windowMs });
    return false;
  }
  entry.count += 1;
  return entry.count > maxAttempts;
}

function requestIp(req) {
  return req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket?.remoteAddress || "unknown";
}

function loginRateLimit(req) {
  return updateRateLimit(loginAttempts, requestIp(req), 8, 15 * 60 * 1000);
}

function orderRateLimit(req) {
  return updateRateLimit(orderAttempts, requestIp(req), 10, 10 * 60 * 1000);
}

function serializeOrder(order) {
  return {
    id: order.id,
    customerName: order.customerName,
    customerContact: order.customerContact,
    items: order.items,
    totalCents: order.totalCents,
    createdAt: order.createdAt,
    paymentStatus: order.paymentStatus,
    orderStatus: order.orderStatus,
  };
}

function publicOrderStatus(order) {
  return { id: order.id, paymentStatus: order.paymentStatus, orderStatus: order.orderStatus };
}

async function handleApi(req, res, pathname, searchParams) {
  if (pathname === "/api/pix-key") {
    pixKeyHandler(req, res);
    return true;
  }

  if (pathname === "/api/admin/login" && req.method === "POST") {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: "Origem não permitida." }), true;
    if (loginRateLimit(req)) return sendJson(res, 429, { error: "Muitas tentativas. Aguarde alguns minutos." }), true;
    const ownerPassword = process.env.OWNER_ADMIN_PASSWORD || "";
    if ((process.env.OWNER_SESSION_SECRET || "").length < 32 || ownerPassword.length < 12) {
      return sendJson(res, 503, { error: "Acesso administrativo ainda não configurado." }), true;
    }
    const body = await readJson(req);
    const candidate = typeof body.password === "string" ? body.password : "";
    const expected = crypto.createHmac("sha256", process.env.OWNER_SESSION_SECRET).update(ownerPassword).digest();
    const provided = crypto.createHmac("sha256", process.env.OWNER_SESSION_SECRET).update(candidate).digest();
    if (!safeEqual(provided, expected)) return sendJson(res, 401, { error: "Senha incorreta." }), true;
    const token = signSession({ owner: true, exp: Date.now() + SESSION_DURATION_SECONDS * 1000 });
    setSessionCookie(req, res, token);
    sendJson(res, 200, { authenticated: true });
    return true;
  }

  if (pathname === "/api/admin/logout" && req.method === "POST") {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: "Origem não permitida." }), true;
    setSessionCookie(req, res, "");
    res.setHeader("Set-Cookie", `${OWNER_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""}`);
    sendJson(res, 200, { authenticated: false });
    return true;
  }

  if (pathname === "/api/admin/orders" && req.method === "GET") {
    if (!isOwner(req)) return sendJson(res, 401, { error: "Autenticação necessária." }), true;
    const orders = await db.select().from(royaleOrders).orderBy(desc(royaleOrders.createdAt));
    sendJson(res, 200, { orders: orders.map(serializeOrder) });
    return true;
  }

  const adminStatusMatch = pathname.match(/^\/api\/admin\/orders\/(\d+)\/status$/);
  if (adminStatusMatch && req.method === "POST") {
    if (!isOwner(req)) return sendJson(res, 401, { error: "Autenticação necessária." }), true;
    if (!sameOrigin(req)) return sendJson(res, 403, { error: "Origem não permitida." }), true;
    const body = await readJson(req);
    const orderId = Number(adminStatusMatch[1]);
    if (!Number.isSafeInteger(orderId)) return sendJson(res, 400, { error: "Pedido inválido." }), true;
    let updated;
    if (body.action === "confirm") {
      updated = await db.update(royaleOrders).set({ paymentStatus: PAID, orderStatus: PAID })
        .where(and(
          eq(royaleOrders.id, orderId),
          ne(royaleOrders.paymentStatus, PAID),
          ne(royaleOrders.paymentStatus, CANCELLED),
          ne(royaleOrders.orderStatus, PAID),
          ne(royaleOrders.orderStatus, CANCELLED),
        ))
        .returning();
    } else if (body.action === "cancel") {
      updated = await db.update(royaleOrders).set({ paymentStatus: CANCELLED, orderStatus: CANCELLED })
        .where(and(eq(royaleOrders.id, orderId), ne(royaleOrders.paymentStatus, PAID), ne(royaleOrders.orderStatus, PAID)))
        .returning();
    } else {
      return sendJson(res, 400, { error: "Ação inválida." }), true;
    }
    if (!updated.length) return sendJson(res, 409, { error: "O status atual não permite essa alteração." }), true;
    sendJson(res, 200, { order: serializeOrder(updated[0]) });
    return true;
  }

  if (pathname === "/api/orders" && req.method === "POST") {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: "Origem não permitida." }), true;
    if (orderRateLimit(req)) return sendJson(res, 429, { error: "Muitos pedidos em pouco tempo. Aguarde antes de tentar novamente." }), true;
    const body = await readJson(req);
    const customerName = typeof body.customerName === "string" ? body.customerName.trim().slice(0, 100) : "";
    const customerContact = typeof body.customerContact === "string" ? body.customerContact.trim().slice(0, 80) : "";
    if (customerName.length < 2 || customerContact.length < 5) return sendJson(res, 400, { error: "Informe seu nome e um contato válido." }), true;
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 3) return sendJson(res, 400, { error: "Confira os itens do pedido." }), true;
    const items = [];
    let totalQuantity = 0;
    for (const item of body.items) {
      const productId = typeof item?.productId === "string" ? item.productId : "";
      const quantity = Number(item?.quantity);
      if (!PRODUCTS[productId] || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) return sendJson(res, 400, { error: "Produto ou quantidade inválida." }), true;
      totalQuantity += quantity;
      items.push({ productId, name: PRODUCTS[productId], quantity, unitPriceCents: UNIT_PRICE_CENTS });
    }
    if (totalQuantity > 30) return sendJson(res, 400, { error: "O limite deste pedido é de 30 unidades." }), true;
    const pixReported = body.pixReported === true;
    const accessToken = crypto.randomBytes(32).toString("base64url");
    const [created] = await db.insert(royaleOrders).values({
      customerName,
      customerContact,
      items,
      totalCents: totalQuantity * UNIT_PRICE_CENTS,
      paymentStatus: pixReported ? PIX_PENDING : PIX_UNREPORTED,
      orderStatus: pixReported ? PIX_PENDING : "Novo pedido",
      publicTokenHash: hashToken(accessToken),
    }).returning();
    sendJson(res, 201, { order: publicOrderStatus(created), accessToken });
    return true;
  }

  const reportPixMatch = pathname.match(/^\/api\/orders\/(\d+)\/report-pix$/);
  if (reportPixMatch && req.method === "POST") {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: "Origem não permitida." }), true;
    const body = await readJson(req);
    const orderId = Number(reportPixMatch[1]);
    const accessToken = typeof body.accessToken === "string" ? body.accessToken : "";
    if (!Number.isSafeInteger(orderId) || accessToken.length < 32) return sendJson(res, 404, { error: "Pedido não encontrado." }), true;
    const tokenHash = hashToken(accessToken);
    const [updated] = await db.update(royaleOrders).set({ paymentStatus: PIX_PENDING, orderStatus: PIX_PENDING })
      .where(and(eq(royaleOrders.id, orderId), eq(royaleOrders.publicTokenHash, tokenHash), eq(royaleOrders.paymentStatus, PIX_UNREPORTED), eq(royaleOrders.orderStatus, "Novo pedido")))
      .returning();
    const order = updated || (await db.select().from(royaleOrders).where(and(eq(royaleOrders.id, orderId), eq(royaleOrders.publicTokenHash, tokenHash))).limit(1))[0];
    if (!order) return sendJson(res, 404, { error: "Pedido não encontrado." }), true;
    if (order.paymentStatus === CANCELLED) return sendJson(res, 409, { error: "Este pedido foi cancelado." }), true;
    sendJson(res, 200, { order: publicOrderStatus(order) });
    return true;
  }

  const publicOrderMatch = pathname.match(/^\/api\/orders\/(\d+)$/);
  if (publicOrderMatch && req.method === "GET") {
    const orderId = Number(publicOrderMatch[1]);
    const accessToken = searchParams.get("token") || "";
    if (!Number.isSafeInteger(orderId) || accessToken.length < 32) return sendJson(res, 404, { error: "Pedido não encontrado." }), true;
    const [order] = await db.select({ id: royaleOrders.id, paymentStatus: royaleOrders.paymentStatus, orderStatus: royaleOrders.orderStatus })
      .from(royaleOrders).where(and(eq(royaleOrders.id, orderId), eq(royaleOrders.publicTokenHash, hashToken(accessToken)))).limit(1);
    if (!order) return sendJson(res, 404, { error: "Pedido não encontrado." }), true;
    sendJson(res, 200, { order: publicOrderStatus(order) });
    return true;
  }

  return false;
}

function serveFile(req, res, requestUrl) {
  const pathname = requestUrl.pathname;
  let filePath;
  if (pathname === "/") filePath = path.join(projectRoot, "index.html");
  else if (pathname === "/admin" || pathname === "/admin/") filePath = path.join(projectRoot, "admin.html");
  else {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    filePath = path.resolve(projectRoot, `.${decoded}`);
    if (!filePath.startsWith(`${imagesRoot}${path.sep}`)) {
      res.writeHead(404).end("Not found");
      return;
    }
  }

  fs.stat(filePath, (statError, fileStat) => {
    if (statError || !fileStat.isFile()) {
      res.writeHead(404).end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  });
}

async function routeApi(req, res) {
  setSecurityHeaders(req, res);
  const requestUrl = new URL(req.url, req.headers.origin || `http://${req.headers.host || "localhost"}`);
  try {
    const handled = await handleApi(req, res, requestUrl.pathname, requestUrl.searchParams);
    if (!handled) sendJson(res, 404, { error: "Rota não encontrada." });
  } catch (error) {
    if (!res.headersSent) sendJson(res, error.statusCode || 500, { error: error.statusCode === 413 ? "Solicitação muito grande." : "Não foi possível concluir a solicitação." });
  }
}

if (require.main === module) {
  http.createServer(async (req, res) => {
    setSecurityHeaders(req, res);
    const requestUrl = new URL(req.url, "http://localhost");
    if (requestUrl.pathname.startsWith("/api/")) {
      await routeApi(req, res);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    serveFile(req, res, requestUrl);
  }).listen(Number(process.env.PORT || 4173), "0.0.0.0", () => {
    process.stdout.write(`Açaí Royale preview listening on port ${process.env.PORT || 4173}\\n`);
  });
}

module.exports = { routeApi };
