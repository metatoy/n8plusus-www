// N8+US site — serves the static site + POST /api/contact → Migadu SMTP → hello@n8plusus.com.
// JS only, Node 20, ESM. Env: SMTP_USER, SMTP_PASS (required to send); CONTACT_TO, SMTP_HOST/PORT (optional).
import express from 'express';
import morgan from 'morgan';
import nodemailer from 'nodemailer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mintToken, verifyToken, rateLimit, checkContent, logContact } from './contact-guard.mjs';
import { privateDemo, PRIVATE_DEMOS } from './private-demo.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const {
  PORT = 3000,
  SMTP_HOST = 'smtp.migadu.com',
  SMTP_PORT = 587, // 587/STARTTLS: the Hetzner host blocks outbound 465 (implicit SSL); 587 is open.
  SMTP_USER,
  SMTP_PASS,
  CONTACT_TO = 'hello@n8plusus.com',
} = process.env;

const app = express();
app.disable('x-powered-by');

// Behind Coolify's Traefik proxy → trust X-Forwarded-For so req.ip is the real client IP.
app.set('trust proxy', true);
// HTTP access log (Apache "combined": IP, timestamp, method+path, status, size, referrer, user-agent)
// → stdout → docker/Coolify logs. Skip the health-check pings so they don't flood the log.
app.use(morgan('combined', { skip: (req) => req.path === '/health' }));

app.use(express.urlencoded({ extended: true, limit: '32kb' }));
app.use(express.json({ limit: '32kb' }));

const transporter =
  SMTP_USER && SMTP_PASS
    ? nodemailer.createTransport({ host: SMTP_HOST, port: Number(SMTP_PORT), secure: Number(SMTP_PORT) === 465, auth: { user: SMTP_USER, pass: SMTP_PASS } })
    : null;

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

app.get('/health', (_req, res) => res.status(200).send('ok'));

// Short resume links: /design and /engineering open the portfolio filtered to that track.
// 302 (not 301) so the target can change later without browsers caching the old one.
for (const track of ['design', 'engineering']) {
  app.get([`/${track}`, `/${track}/`], (req, res) => {
    const extra = new URLSearchParams(req.query);
    extra.set('track', track);
    res.redirect(302, `/portfolio/?${extra.toString()}`);
  });
}

// Minted by the page's JS when the visitor first touches the form; required by POST /api/contact.
// A client that doesn't run JS (every spam POST we've logged) can't get one.
app.get('/api/contact-token', (req, res) => {
  const limit = rateLimit('token', req.ip);
  if (!limit.ok) {
    logContact('reject', req, { why: 'token_rate_limited' });
    return res.status(429).set('Retry-After', String(limit.retryAfterSec)).json({ ok: false, error: 'Too many requests — try again later.' });
  }
  res.set('Cache-Control', 'no-store').json({ ok: true, token: mintToken() });
});

app.post('/api/contact', async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const email = String(b.email || '').trim();
  const message = String(b.message || '').trim();
  const company = String(b.company || '').trim(); // honeypot (hidden field)

  if (company) {
    logContact('drop', req, { why: 'honeypot' });
    return res.status(200).json({ ok: true }); // bot — silently accept + drop
  }

  // Rate limits before any work: per-IP hourly/daily, plus a global cap so a distributed
  // flood can't run up the SMTP account.
  for (const bucket of ['postHour', 'postDay']) {
    const limit = rateLimit(bucket, req.ip);
    if (!limit.ok) {
      logContact('reject', req, { why: bucket === 'postHour' ? 'rate_limited_hour' : 'rate_limited_day' });
      return res.status(429).set('Retry-After', String(limit.retryAfterSec)).json({ ok: false, error: "That's a few messages already — I'll be in touch. Try again later if it's urgent." });
    }
  }
  const global = rateLimit('postGlobal', 'all');
  if (!global.ok) {
    logContact('reject', req, { why: 'rate_limited_global' });
    return res.status(429).set('Retry-After', String(global.retryAfterSec)).json({ ok: false, error: 'Busy right now — please try again shortly.' });
  }

  const token = verifyToken(b.token);
  if (!token.ok) {
    logContact('reject', req, { why: token.reason });
    return res.status(400).json({ ok: false, error: 'Session expired — refresh the page and send again.' });
  }

  if (!name || !email || !message) return res.status(400).json({ ok: false, error: 'All fields are required.' });
  if (!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ ok: false, error: 'Enter a valid email.' });
  if (message.length > 5000) return res.status(400).json({ ok: false, error: 'Message too long.' });

  const content = checkContent({ name, email, message });
  if (!content.ok) {
    logContact('reject', req, { why: content.reason });
    return res.status(400).json({ ok: false, error: content.error });
  }

  if (!transporter) {
    console.error('[contact] SMTP not configured (SMTP_USER/SMTP_PASS missing)');
    return res.status(500).json({ ok: false, error: 'Mail is not configured yet.' });
  }

  try {
    await transporter.sendMail({
      from: `"N8+US Site" <${SMTP_USER}>`,
      to: CONTACT_TO,
      replyTo: `"${name.replace(/"/g, '')}" <${email}>`,
      subject: `New project inquiry — ${name}`,
      text: `Name:  ${name}\nEmail: ${email}\n\n${message}\n\n— n8plusus.com contact form`,
    });
    logContact('sent', req, { from: email });
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('[contact] sendMail failed:', e.message);
    return res.status(502).json({ ok: false, error: 'Could not send right now — try again shortly.' });
  }
});

// Private, password-protected demo pages (not for search engines): before the static files.
const servePrivate = privateDemo(path.join(__dirname, 'private-demos'));
for (const slug of Object.keys(PRIVATE_DEMOS)) {
  app.get([`/demo/:slug(${slug})`, `/demo/:slug(${slug})/`, `/demo/:slug(${slug})/index.html`], servePrivate);
}

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`n8plusus-www listening on :${PORT}`));
