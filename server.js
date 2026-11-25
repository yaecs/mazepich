/* Минимальный статический сервер без зависимостей (только Node.js). */
const http = require("http");
const fs = require("fs");
const path = require("path");

const root = __dirname;
const port = Number(process.env.PORT) || 8080;

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function send(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  } catch {
    return send(res, 400, "Bad request");
  }
  if (urlPath === "/") urlPath = "/index.html";

  const file = path.resolve(root, "." + urlPath);
  if (file !== root && !file.startsWith(root + path.sep)) {
    return send(res, 403, "Forbidden");
  }

  fs.readFile(file, (err, data) => {
    if (!err) {
      return send(res, 200, data, mime[path.extname(file).toLowerCase()] || "application/octet-stream");
    }
    // SPA-фолбэк: адреса без расширения отдаём на index.html
    if (!path.extname(urlPath)) {
      return fs.readFile(path.join(root, "index.html"), (e2, html) => {
        if (e2) return send(res, 404, "Not found");
        send(res, 200, html, mime[".html"]);
      });
    }
    return send(res, 404, "Not found");
  });
}).listen(port, () => {
  console.log(`Почта·Энерго: http://localhost:${port}`);
  console.log("Остановка: Ctrl+C");
});
