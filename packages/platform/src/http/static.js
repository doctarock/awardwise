/**
 * Static file serving for the vanilla HTML/CSS/JS frontends.
 * Path traversal is prevented by resolving inside the root and re-checking the prefix.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/** Resolve a URL pathname to a file inside root, or null if it escapes root or is malformed. */
export function resolveStaticPath(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rootResolved = path.resolve(root);
  const target = path.resolve(rootResolved, '.' + path.posix.normalize('/' + decoded));
  if (target !== rootResolved && !target.startsWith(rootResolved + path.sep)) return null;
  return target;
}

/**
 * Try to serve `pathname` from `root`. Returns true if a response was sent.
 * Directory requests resolve to index.html. Dotfiles are never served.
 */
export async function serveStatic(req, res, root, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (pathname.split('/').some((seg) => seg.startsWith('.'))) return false;
  let file = resolveStaticPath(root, pathname);
  if (!file) return false;
  // Check again after decoding, so /%2eenv cannot reach a dotfile.
  if (path.relative(path.resolve(root), file).split(path.sep).some((seg) => seg.startsWith('.'))) return false;
  let info;
  try {
    info = await stat(file);
    if (info.isDirectory()) {
      file = path.join(file, 'index.html');
      info = await stat(file);
    }
  } catch {
    return false;
  }
  if (!info.isFile()) return false;
  const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  res.statusCode = 200;
  res.setHeader('content-type', type);
  res.setHeader('content-length', info.size);
  res.setHeader('cache-control', type.startsWith('text/html') ? 'no-cache' : 'public, max-age=300');
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('error', reject);
    res.on('finish', resolve);
    res.on('close', resolve);
    stream.pipe(res);
  });
  return true;
}
