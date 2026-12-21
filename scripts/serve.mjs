// docs/を静的ファイルとして配信する開発用サーバー (Node.js 標準モジュールのみ使用)。
// 使い方: node scripts/serve.mjs [ポート番号] (既定は 8000)
// 待ち受けアドレスは環境変数 SERVE_HOST で指定できます。既定は 127.0.0.1 です。

import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../docs/", import.meta.url)));
const PORT = Number(process.argv[2] ?? 8000);
const HOST = process.env.SERVE_HOST || "127.0.0.1";

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".geojson": "application/geo+json; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".bin": "application/octet-stream",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

function sendError(res, status, message) {
  res.writeHead(status, { "Content-Type": CONTENT_TYPES[".txt"] }).end(message);
}

const server = createServer(async (req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    return sendError(res, 400, "リクエストの URI が不正です。");
  }
  let filePath = normalize(join(ROOT, urlPath));
  if (filePath !== ROOT && !filePath.startsWith(ROOT + sep)) {
    return sendError(res, 403, "アクセスできません。");
  }
  try {
    let info = await stat(filePath);
    if (info.isDirectory()) {
      filePath = join(filePath, "index.html");
      info = await stat(filePath);
    }
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
      "Content-Length": info.size,
      "Cache-Control": "no-cache",
    });
    createReadStream(filePath).pipe(res);
  } catch {
    sendError(res, 404, "ファイルが見つかりません。");
  }
  console.log(`${req.method} ${urlPath} ${res.statusCode}`);
});

server.listen(PORT, HOST, () => {
  const { address, port } = server.address();
  console.log(`待ち受けアドレスは ${address}、ポートは ${port} です。配信元は ${ROOT} です。`);
});
