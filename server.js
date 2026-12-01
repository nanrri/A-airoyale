const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const pixKeyHandler = require("./api/pix-key");

const projectRoot = __dirname;
const imagesRoot = path.join(projectRoot, "images");
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

http.createServer((req, res) => {
  const requestUrl = new URL(req.url, "http://localhost");
  if (requestUrl.pathname === "/api/pix-key") {
    pixKeyHandler(req, res);
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }

  const filePath = pathname === "/"
    ? path.join(projectRoot, "index.html")
    : path.resolve(projectRoot, `.${pathname}`);
  const isIndex = filePath === path.join(projectRoot, "index.html");
  const isImageAsset = filePath.startsWith(`${imagesRoot}${path.sep}`);
  if (!isIndex && !isImageAsset) {
    res.writeHead(404).end("Not found");
    return;
  }

  fs.stat(filePath, (statError, fileStat) => {
    if (statError || !fileStat.isFile()) {
      res.writeHead(404).end("Not found");
      return;
    }

    res.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
    });
    fs.createReadStream(filePath).pipe(res);
  });
}).listen(Number(process.env.PORT || 4173), "0.0.0.0", () => {
  process.stdout.write(`Açaí Royale preview listening on port ${process.env.PORT || 4173}\n`);
});
