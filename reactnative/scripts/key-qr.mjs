// Displays the project's OpenRouter key as a local QR. Never prints the key.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { parseEnv } from "node:util";
import { toQR } from "toqr";

const KEY_PATTERN = /^sk-or-[A-Za-z0-9_-]{16,2048}$/;
const KEY_ERROR =
  "OPENROUTER_API_KEY is missing or invalid in the project's .env.";
const EXPIRY_MILLIS = 300_000;
// Modules of quiet zone around the code.
const BORDER = 4;
// toqr's ECLevel.M, the error correction the Python qrcode library used.
const ERROR_CORRECTION_M = 0;

function readKey(path) {
  const value = parseEnv(readFileSync(path, "utf8")).OPENROUTER_API_KEY;
  const key = value?.trim();
  if (!key || !KEY_PATTERN.test(key)) throw new Error(KEY_ERROR);
  return key;
}

// The QR as SVG: one unit square per dark module.
function qrSvg(content) {
  const modules = toQR(content, ERROR_CORRECTION_M);
  const size = Math.sqrt(modules.length);
  const side = size + 2 * BORDER;
  let path = "";
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++)
      if (modules[y * size + x]) path += `M${x + BORDER} ${y + BORDER}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges"><path d="${path}" fill="#000"/></svg>`;
}

function qrPage(key) {
  const payload = JSON.stringify({
    type: "agyspeak.openrouter-key",
    version: 1,
    key,
  });
  return `<!doctype html><meta charset="utf-8"><title>AGSpeak key QR</title>
<meta name="referrer" content="no-referrer">
<style>body{font:18px system-ui;background:#faf9f6;color:#20211f;text-align:center;margin:48px auto;max-width:640px}svg{width:min(80vw,420px);height:auto;background:white}p{line-height:1.5}button{font:inherit;padding:12px}</style>
<h1>Connect AGSpeak</h1><p>On your phone: Settings → Scan QR → Save.</p>
<div id="qr">${qrSvg(payload)}</div><p>This QR contains your API key. Keep it private.</p>
<button onclick="document.getElementById('qr').replaceChildren()">Hide QR</button>
<script>setTimeout(()=>document.getElementById('qr').replaceChildren(),${EXPIRY_MILLIS})</script>`;
}

function openBrowser(url) {
  const [command, ...args] =
    process.platform === "darwin"
      ? ["open"]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", ""]
        : ["xdg-open"];
  execFile(command, [...args, url], () => {});
}

function main() {
  let page;
  try {
    page = qrPage(readKey(new URL("../../.env", import.meta.url)));
  } catch (error) {
    console.error(error.code === "ENOENT" ? KEY_ERROR : error.message);
    process.exit(1);
  }
  const server = createServer((request, response) => {
    if (request.url !== "/") {
      response.writeHead(404).end();
      return;
    }
    response
      .writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
      })
      .end(page);
  });
  server.listen(0, "127.0.0.1", () => {
    const url = `http://127.0.0.1:${server.address().port}/`;
    // No secret is written to disk, sent over the LAN, or included in this URL.
    openBrowser(url);
    console.log(`Key QR opened locally at ${url}`);
    console.log(
      "Scan it in AGSpeak Settings. Press Ctrl+C when finished (expires in 5 minutes).",
    );
  });
  setTimeout(() => {
    server.closeAllConnections();
    server.close();
  }, EXPIRY_MILLIS).unref();
}

export const testExports = { readKey, qrPage };

if (import.meta.main) main();
