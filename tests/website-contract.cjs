const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');

const site = process.env.SITE_ROOT || path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(site, 'index.html'));
const privacy = fs.readFileSync(path.join(site, 'privacy.html'));
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' || !['/', '/privacy', '/privacy.html'].includes(url.pathname)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(url.pathname === '/' ? html : privacy);
});

const responses = {
  positive: [200, '{"success":true}'],
  positiveString: [200, '{"success":"true"}'],
  negative: [200, '{"success":false}'],
  missing: [200, '{}'],
  invalid: [200, 'not JSON'],
  http: [503, '{"success":true}'],
  network: null
};

async function fill(page, type) {
  const fields = type === 'audit'
    ? ['f-name', 'f-shop', 'f-phone', 'f-email']
    : ['su-legal', 'su-shop', 'su-owner', 'su-email', 'su-phone', 'su-street', 'su-city', 'su-state', 'su-zip'];
  for (const id of fields) {
    await page.locator('#' + id).fill(id.endsWith('email') ? 'fixture@example.test' : id.endsWith('phone') ? '2025550143' : 'Fixture');
  }
  const selects = type === 'audit' ? ['f-trade'] : ['su-trade', 'su-software', 'su-carrier', 'su-forwarding'];
  for (const id of selects) await page.locator('#' + id).selectOption({ index: 1 });
  if (type === 'signup') {
    await page.locator('#su-plan').selectOption('core');
    for (const id of ['su-agree-12', 'su-text-no', 'su-ack']) await page.locator('#' + id).check({ force: true });
  }
}

async function checkBooking(page) {
  const step = page.locator('.step').filter({ hasText: /ServiceTitan/i });
  await step.waitFor({ timeout: 2000 });
  const copy = await step.innerText();
  assert.match(copy, /ServiceTitan.*request.*pending.*dispatcher confirms/is);
  assert.doesNotMatch(copy, /ServiceTitan.*(?:books directly|confirmed automatically)/i);
  assert.match(copy, /Housecall Pro MAX.*lead/i);
}

async function checkPublicFooters(browser, base) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.route('**/*', route => route.request().url().startsWith(base)
      && route.request().method() === 'GET' ? route.continue() : route.abort());
    const claims = [];
    for (const pathname of ['', 'privacy']) {
      await page.goto(base + pathname, { waitUntil: 'domcontentloaded' });
      const footer = page.locator('footer.site');
      assert.equal(await footer.count(), 1, pathname + ': shared footer missing');
      const fullText = (await footer.innerText()).replace(/\s+/g, ' ');
      assert.doesNotMatch(fullText, /\b99(?:\.\d+)?\s*%|built on two phone networks|checked around the clock/i);
      const fine = footer.locator('.foot-fine');
      assert.equal(await fine.count(), 1, pathname + ': shared claim block missing');
      claims.push((await fine.innerText()).replace(/\s+/g, ' ').trim());
      assert.equal(await page.locator('meta[name="twitter:card"]').getAttribute('content'), 'summary_large_image');
    }
    assert.equal(claims[0], claims[1], 'Homepage and privacy footer claims must match');
    assert.match(claims[0], /test call routing and backup before your line goes live/i);
  } finally {
    await page.close();
  }
}

async function run() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
  });
  try {
    await checkPublicFooters(browser, base);
    console.log("Homepage and privacy footer claims and social cards match.");
    let passed = 0;
    for (const width of [390, 1440]) {
      for (const type of ['audit', 'signup']) {
        for (const [key, response] of Object.entries(responses)) {
          const page = await browser.newPage({ viewport: { width, height: 844 }, reducedMotion: 'reduce' });
          try {
            let calls = 0;
            let payload;
            const errors = [];
            page.on('pageerror', error => errors.push(error.message));
            await page.route('**/*', route => {
              const req = route.request();
              if (req.method() === 'GET' && req.url().startsWith(base)) return route.continue();
              if (req.method() === 'POST' && req.url() === 'https://formsubmit.co/ajax/hello@answermyshop.com') {
                calls++;
                payload = req.postDataJSON();
                if (!response) return route.abort();
                return route.fulfill({ status: response[0], contentType: 'application/json', body: response[1] });
              }
              return route.abort();
            });
            if (type === 'signup') await page.addInitScript(() => sessionStorage.setItem('amsCardReturn', 'core'));
            await page.goto(base + (type === 'signup' ? '#signup' : '#audit'), { waitUntil: 'domcontentloaded' });
            if (type === 'audit' && key === 'positive') {
              await checkBooking(page);
              assert(!fs.existsSync(path.join(site, 'privacy', 'index.html')), 'Do not restore the obsolete privacy stub');
              const response = await page.request.get(base + 'privacy');
              assert.equal(response.status(), 200);
              assert.match(await response.text(), /<title>Privacy Policy/i);
            }
            const form = page.locator(type === 'audit' ? '#contactForm' : '#signupForm');
            const note = form.locator('.form-note').filter({ hasText: 'FormSubmit, a form-delivery provider' });
            await note.waitFor({ timeout: 2000 });
            assert.equal(await note.getByRole('link', { name: 'Privacy Policy' }).getAttribute('href'), '/privacy');
            await fill(page, type);
            if (type === 'signup') {
              await page.locator('#su-pilot').fill('FIXTURE');
              const summary = await page.locator('#suSummaryText').innerText();
              assert.match(summary, /confirm pilot eligibility and your first bill/i);
              assert.doesNotMatch(summary, /\$1,250/);
              await page.getByRole('button', { name: 'I finished the card step' }).click({ force: true });
              assert.match(await page.locator('#suCardNote').innerText(), /Card setup not yet verified/i);
            }
            await form.locator('button[type=submit]').evaluate(button => button.click());
            const ok = key.startsWith('positive');
            await form.getByText(ok
              ? (type === 'audit' ? 'Request received' : 'Signup request received')
              : 'We couldn’t confirm receipt', { exact: ok }).waitFor({ timeout: 5000 });
            assert.equal(calls, 1);
            if (ok) {
              assert.equal(await form.locator('input').count(), 0);
              assert.doesNotMatch(await form.innerText(), /you.re signed up|order confirmed|your card is saved/i);
              assert.equal(await form.locator('audio[autoplay], video[autoplay]').count(), 0);
            } else {
              assert.equal(await form.locator(type === 'audit' ? '#f-name' : '#su-legal').inputValue(), 'Fixture');
              assert.equal(await form.locator('button[type=submit]').isEnabled(), true);
              if (type === 'audit') {
                // An unconfirmed receipt must not dead-end the visitor: the
                // audit form falls back to the visitor's email app, addressed
                // to hello@answermyshop.com, with the failure stated plainly.
                const statusText = await page.locator('#formStatus').innerText();
                assert.match(statusText, /couldn’t confirm receipt/i);
                assert.match(statusText, /email app should open/i);
                assert.match(statusText, /hello@answermyshop\.com/);
              }
            }
            if (type === 'signup') assert.equal(payload.card_saved, 'reported — not verified');
            assert.deepEqual(errors, []);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
            passed++;
          } catch (error) {
            throw new Error(width + 'px ' + type + ' ' + key + ': ' + error.message, { cause: error });
          } finally {
            await page.close();
          }
        }
      }
    }
    console.log(passed + ' browser cases passed; provider responses were simulated.');
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => server.close());
