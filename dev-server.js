// Local development server: serves ./public and the /api/proxy function, like Vercel does.
// Usage: npm run dev   (then open http://localhost:3000)
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import proxy from './api/proxy.js';

process.env.ALLOW_PRIVATE_HOSTS ??= '1'; // allow calling localhost APIs during local development

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const port = Number(process.env.PORT) || 3000;
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname === '/api/proxy') return proxy(req, res);
  const file = path.join(root, path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(root)) { res.statusCode = 403; return res.end(); }
  try {
    const target = (await fs.stat(file)).isDirectory() ? path.join(file, 'index.html') : file;
    const data = await fs.readFile(target);
    res.setHeader('Content-Type', types[path.extname(target)] || 'application/octet-stream');
    res.end(data);
  } catch {
    res.statusCode = 404; res.end('Not found');
  }
}).listen(port, () => console.log(`QuickRequest running at http://localhost:${port}`));
