// Private demo pages: NOT FOR SEARCH ENGINES. Do not index, do not link.
// Every response sends X-Robots-Tag noindex, robots.txt disallows each private path, and each page carries a noindex meta tag.
//
// Simple server-side auth prompt (HTTP Basic). Pages are stored encrypted in private-demos/<slug>.json
// (AES-256-GCM, key from the password with scrypt), so this public repo holds no readable content and no secret.
// The password is the key: a wrong password fails to decrypt and gets the prompt again.
// Passwords live only in the founder's macOS Keychain (service metatoy-demo-<slug>).
import { readFileSync } from 'node:fs';
import { scrypt, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import path from 'node:path';

const scryptAsync = promisify(scrypt);
const NOINDEX = 'noindex, nofollow, noarchive';
export const PRIVATE_DEMOS = { '20261224el': 'nate' }; // slug -> username

function prompt(res) {
  res.status(401).set({ 'WWW-Authenticate': 'Basic realm="Private", charset="UTF-8"', 'X-Robots-Tag': NOINDEX, 'Cache-Control': 'no-store' }).send('Authentication required.');
}

export function privateDemo(dir) {
  const blobs = Object.fromEntries(Object.keys(PRIVATE_DEMOS).map((s) => [s, JSON.parse(readFileSync(path.join(dir, `${s}.json`), 'utf8'))]));
  return async (req, res) => {
    const slug = req.params.slug;
    const auth = req.get('authorization') || '';
    if (!auth.startsWith('Basic ')) return prompt(res);
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    if (i < 0) return prompt(res);
    const user = Buffer.from(decoded.slice(0, i)), want = Buffer.from(PRIVATE_DEMOS[slug]);
    if (user.length !== want.length || !timingSafeEqual(user, want)) return prompt(res);
    const b = blobs[slug];
    try {
      const key = await scryptAsync(decoded.slice(i + 1), Buffer.from(b.salt, 'base64'), 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(b.iv, 'base64'));
      d.setAuthTag(Buffer.from(b.tag, 'base64'));
      const html = Buffer.concat([d.update(Buffer.from(b.data, 'base64')), d.final()]).toString('utf8');
      res.set({ 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': NOINDEX, 'Cache-Control': 'private, no-store' }).send(html);
    } catch {
      prompt(res);
    }
  };
}
