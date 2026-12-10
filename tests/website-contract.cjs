const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const site = process.env.SITE_ROOT || path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(site, 'index.html'));
const qrHtml = fs.readFileSync(path.join(site, 'quoterescue.html'));
const qrIndexHtml = fs.readFileSync(path.join(site, 'quoterescue', 'index.html'));
const privacy = fs.readFileSync(path.join(site, 'privacy.html'));
const llms = fs.readFileSync(path.join(site, 'llms.txt'), 'utf8');

const BASE = 'https://answermyshop.com/';

const MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.mp3': 'audio/mpeg',
  '.html': 'text/html; charset=utf-8'
};

function fulfillSiteRoute(route, opts = {}) {
  const req = route.request();
  const url = new URL(req.url());
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
  }
  if (req.method() !== 'GET' || !req.url().startsWith(BASE)) {
    return route.abort();
  }
  const p = url.pathname;
  if (p === '/sample-assets/sample-call.mp3') {
    if (opts.onMedia) opts.onMedia();
    const bytes = fs.readFileSync(path.join(site, 'sample-assets', 'sample-call.mp3'));
    return route.fulfill({
      status: 200,
      contentType: 'audio/mpeg',
      headers: { 'Accept-Ranges': 'bytes', 'Content-Length': String(bytes.length) },
      body: bytes
    });
  }
  if (p.startsWith('/images/')) {
    const fp = path.join(site, p.slice(1));
    if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      const ext = path.extname(fp).toLowerCase();
      return route.fulfill({ status: 200, contentType: MIME[ext] || 'application/octet-stream', body: fs.readFileSync(fp) });
    }
  }
  if (p === '/' || p === '/index.html') {
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
  }
  if (p === '/quoterescue' || p === '/quoterescue.html') {
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: qrHtml });
  }
  if (p === '/quoterescue/' || p === '/quoterescue/index.html') {
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: qrIndexHtml });
  }
  if (p === '/privacy' || p === '/privacy.html') {
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: privacy });
  }
  return route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' });
}

function checkStaticHygiene() {
  for (const [name, buf] of [
    ['index.html', html],
    ['quoterescue.html', qrHtml],
    ['quoterescue/index.html', qrIndexHtml],
    ['privacy.html', privacy],
    ['llms.txt', Buffer.from(llms)]
  ]) {
    const s = buf.toString('utf8');
    assert.doesNotMatch(s, /mailto:/i, name + ' must contain zero mailto links');
    assert.doesNotMatch(s, /formsubmit/i, name + ' must contain zero FormSubmit references');
    assert.doesNotMatch(s, /2,?500/, name + ' must contain zero $2,500 pricing references');
    assert.doesNotMatch(s, /\$833|\$834|\$1,632|\$1,633/, name + ' must contain zero old setup split figures');
    assert.doesNotMatch(s, /tel:\+?[0-9]/i, name + ' must not contain any tel: phone links');
  }
  assert(!fs.existsSync(path.join(site, 'privacy', 'index.html')), 'Do not restore obsolete privacy stub');
}

async function fillForm(page, type) {
  if (type === 'qr') {
    await page.locator('#qr-name').fill('Alex Fixture');
    await page.locator('#qr-shop').fill('Fixture HVAC');
    await page.locator('#qr-trade').selectOption('HVAC');
    await page.locator('#qr-phone').fill('6105550192');
    await page.locator('#qr-email').fill('alex@fixture.example');
    await page.locator('#qr-count').selectOption('50–150');
    await page.locator('#qr-source').selectOption('Jobber');
    await page.locator('#qr-msg').fill('Spring quotes');
    return;
  }
  if (type === 'waitlist') {
    await page.locator('#wl-business').fill('Fixture Dental');
    await page.locator('#wl-name').fill('Fixture');
    await page.locator('#wl-email').fill('fixture@example.test');
    await page.locator('#wl-plan').selectOption('healthcare');
    await page.locator('#wl-type').fill('Dental / Medical Office');
    return;
  }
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

async function checkPublicFooters(browser) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.route('**/*', route => fulfillSiteRoute(route));
    const claims = [];
    for (const pathname of ['', 'quoterescue', 'quoterescue/', 'privacy']) {
      const resp = await page.goto(BASE + pathname, { waitUntil: 'domcontentloaded' });
      assert.equal(resp.status(), 200, pathname + ' must return 200');
      const footer = page.locator('footer.site');
      assert.equal(await footer.count(), 1, pathname + ': shared footer missing');
      assert.equal(await page.locator('a.skip-link').count(), 1, pathname + ': skip link missing');
      assert.equal(await page.locator('main:visible').count(), 1, pathname + ': must have exactly one visible <main> landmark');
      assert.equal(await page.locator('nav.switcher a').count(), 2, pathname + ': top switcher must exist on every public page');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, pathname + ': 390px horizontal overflow');
      const fine = footer.locator('.foot-fine');
      claims.push((await fine.innerText()).replace(/\s+/g, ' ').trim());
      assert.equal(await page.locator('meta[name="twitter:card"]').getAttribute('content'), 'summary_large_image');
    }
    assert.equal(claims[0], claims[1], 'Homepage and /quoterescue footer claims must match');
    assert.equal(claims[0], claims[2], 'Homepage and /quoterescue/ footer claims must match');
    assert.equal(claims[0], claims[3], 'Homepage and /privacy footer claims must match');
    assert.match(claims[0], /test call routing and backup before your line goes live/i);
  } finally {
    await page.close();
  }
}

async function checkSwitcherImagesAndPips(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, reducedMotion: 'reduce' });
  const errors = [];
  const consoleErrors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  try {
    await page.route('**/*', route => fulfillSiteRoute(route));

    const res = await page.goto(BASE + 'quoterescue', { waitUntil: 'networkidle' });
    assert.equal(res.status(), 200);
    assert.equal(await page.locator('#quoteRescuePage').isVisible(), true);
    assert.equal(await page.locator('#main').isVisible(), false);
    assert.equal(await page.locator('#swQr').getAttribute('aria-current'), 'page');
    assert.equal(await page.locator('#swAms').getAttribute('aria-current'), null);
    assert.match(await page.title(), /Quote Rescue/);

    // Trigger eager decode of lazy images so we verify all 3 Nano Banana files render cleanly
    await page.locator('#quoteRescuePage img').evaluateAll(imgs => imgs.forEach(i => { i.loading = 'eager'; }));
    await page.waitForFunction(() => Array.from(document.querySelectorAll('#quoteRescuePage img')).every(i => i.complete && i.naturalWidth > 0));
    const qrImgs = await page.locator('#quoteRescuePage img').evaluateAll(imgs =>
      imgs.map(i => ({ src: i.getAttribute('src'), w: i.naturalWidth, h: i.naturalHeight }))
    );
    assert.equal(qrImgs.length, 3, 'Expected 3 Nano Banana images on Quote Rescue');
    for (const im of qrImgs) {
      assert.ok(im.w >= 900 && im.h >= 600, 'QR image natural dimensions too small: ' + im.src);
    }
    assert.equal(await page.locator('#footLinks a[data-ctx-qr="#qr-pricing"]').getAttribute('href'), '#qr-pricing');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, width + 'px /quoterescue overflow');

    // Quote Rescue Pip answers in Quote Rescue context
    await page.locator('#pipBtn').click();
    const replies = page.locator('#pipMsgs .pip-bot:not(.pip-typing)');
    assert.match(await page.locator('#pipSub').innerText(), /Quote Rescue/i);
    assert.match(await replies.first().innerText(), /Quote Rescue hat/i);

    for (const [q, re] of [
      ['What does Quote Rescue cost?', /\$499[\s\S]*\$750[\s\S]*\$299/],
      ['What if it books zero jobs?', /\$499 is refunded in full/i],
      ['Do you contact strangers?', /Never.*already received an estimate/i]
    ]) {
      const c = await replies.count();
      await page.locator('#pipInput').fill(q);
      await page.locator('#pipInput').press('Enter');
      await replies.nth(c).waitFor({ timeout: 3000 });
      assert.match(await replies.nth(c).innerText(), re, 'QR Pip failed for: ' + q);
    }
    await page.locator('#pipClose').click();

    // Switch to Answering via top-left switcher
    await page.locator('#swAms').click();
    assert.equal(await page.locator('#main').isVisible(), true);
    assert.equal(await page.locator('#quoteRescuePage').isVisible(), false);
    assert.equal(await page.locator('main:visible').count(), 1, 'Answering view must have one visible <main> landmark');
    assert.equal(await page.locator('#swAms').getAttribute('aria-current'), 'page');
    assert.equal(await page.locator('#swQr').getAttribute('aria-current'), null);
    assert.equal(await page.evaluate(() => window.location.pathname), '/');
    assert.match(await page.title(), /Answering Service for Shops/, 'Switching /quoterescue -> / must restore Answering title');
    assert.equal(await page.locator('#footLinks a[data-ctx-ams="#pricing"]').getAttribute('href'), '#pricing');

    // Verify all 6 Answering Nano Banana documentary images render with valid natural sizes matching declared aspect ratio
    await page.locator('#main img').evaluateAll(imgs => imgs.forEach(i => { i.loading = 'eager'; }));
    await page.waitForFunction(() => Array.from(document.querySelectorAll('#main img')).every(i => i.complete && i.naturalWidth > 0));
    const amsImgs = await page.locator('#main img').evaluateAll(imgs =>
      imgs.map(i => ({
        src: i.getAttribute('src'),
        nw: i.naturalWidth,
        nh: i.naturalHeight,
        aw: Number(i.getAttribute('width')),
        ah: Number(i.getAttribute('height'))
      }))
    );
    assert.equal(amsImgs.length, 6, 'Expected 6 Nano Banana images on Answering (hero + dispatch + 4 trades)');
    for (const im of amsImgs) {
      assert.equal(im.nw, im.aw, 'Natural width must match width attr for ' + im.src);
      assert.equal(im.nh, im.ah, 'Natural height must match height attr for ' + im.src);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, width + 'px / overflow');

    // Answering Pip swaps context cleanly & has exact setup figures (no $2,500)
    await page.locator('#pipBtn').click();
    assert.match(await page.locator('#pipSub').innerText(), /Phone answering/i);
    for (const [q, re] of [
      ['What does setup cost?', /\$0 to start on a 12-month plan[\s\S]*\$1,250[\s\S]*\$500/],
      ['How does ServiceTitan booking work?', /stays pending until your dispatcher confirms/i],
      ['Do you offer Portuguese?', /Spanish phone service is not available yet/i],
      ['¿Hay cuota de instalación?', /\$0[\s\S]*\$1,250[\s\S]*\$500/]
    ]) {
      const c = await replies.count();
      await page.locator('#pipInput').fill(q);
      await page.locator('#pipInput').press('Enter');
      await replies.nth(c).waitFor({ timeout: 3000 });
      const txt = await replies.nth(c).innerText();
      assert.match(txt, re, 'AMS Pip failed for: ' + q);
      assert.doesNotMatch(txt, /2,?500/, 'AMS Pip leaked $2,500 for: ' + q);
    }
    await page.locator('#pipClose').click();

    // Switch back to Quote Rescue
    await page.locator('#swQr').click();
    assert.equal(await page.locator('#quoteRescuePage').isVisible(), true);
    assert.equal(await page.evaluate(() => window.location.pathname), '/quoterescue');
    assert.match(await page.title(), /Quote Rescue/);

    // Verify waitlist inline validation sets aria-invalid + visible .field-error on empty submit
    await page.locator('#swAms').click();
    await page.locator('#waitlistForm button[type="submit"]').evaluate(b => b.click());
    assert.equal(await page.locator('#wl-business').getAttribute('aria-invalid'), 'true');
    assert.equal(await page.locator('#err-wl-business.show').count(), 1);
    assert.equal(await page.locator('#wl-status.show.err').count(), 1);

    assert.deepEqual(errors, [], 'Page errors at ' + width + 'px');
    assert.deepEqual(consoleErrors, [], 'Console errors at ' + width + 'px');
  } finally {
    await page.close();
  }
}

async function checkPublicClaimsAndStructuredData(browser) {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => fulfillSiteRoute(route));
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    const normalize = text => text.replace(/\s+/g, ' ').trim();
    const tags = await page.locator('script[type="application/ld+json"]').allTextContents();
    const blocks = tags.map(JSON.parse);
    const catalog = blocks.find(b => b['@type'] === 'OfferCatalog');
    const faq = blocks.find(b => b['@type'] === 'FAQPage');

    const prices = Object.fromEntries(catalog.itemListElement.map(o => [o.name, o.priceSpecification.price]));
    assert.equal(prices['Quote Rescue — Pilot Sprint'], '499.00');
    assert.equal(prices['Quote Rescue — Reactivation Sprint'], '750.00');
    assert.equal(prices['Quote Rescue — Ongoing Follow-Up'], '299.00');
    assert.equal(prices['Core'], '799.00');
    assert.equal(prices['Growth'], '1149.00');
    assert.equal(prices['Volume'], '1599.00');
    assert.equal(prices['One-time setup — trade shops'], '1250.00');

    const faqSetup = faq.mainEntity.find(q => q.name.includes('setup fee')).acceptedAnswer.text;
    assert.match(faqSetup, /\$0 to start on a 12-month plan/);
    assert.match(faqSetup, /\$1,250/);
    assert.match(faqSetup, /\$500 total setup/);
    assert.doesNotMatch(faqSetup, /2,?500/);

    const bodyText = normalize(await page.locator('body').innerText());
    assert.doesNotMatch(bodyText, /sounds like a person|best-sounding voice|live on a demo call|demo line at/i);
  } finally {
    await page.close();
  }
}

async function checkWaitlistTradesAndSignupMath(browser, width) {
  const mappings = [
    ['Dental / Medical Office', 'healthcare'], ['Law Firm', 'legal'],
    ['Salon / Barbershop', 'lightweight'], ['Veterinary', ''], ['Property Management', '']
  ];
  const page = await browser.newPage({ viewport: { width, height: 844 }, reducedMotion: 'reduce' });
  try {
    let mint = 0, submitted = 0;
    await page.route('**/*', route => {
      const request = route.request();
      if (request.url().includes('/api/mint')) {
        mint++;
        return route.fulfill({ json: { url: BASE + '#test-card' } });
      }
      if (request.method() === 'POST') { submitted++; return route.abort(); }
      return fulfillSiteRoute(route);
    });
    for (const [trade, plan] of mappings) {
      await page.goto(BASE + '#signup', { waitUntil: 'domcontentloaded' });
      await page.locator('#su-plan').selectOption('core');
      await page.locator('#su-trade').selectOption(trade);
      await page.waitForURL('**/#waitlist', { timeout: 2000 });
      assert.equal(await page.locator('#wl-type').inputValue(), trade);
      assert.equal(await page.locator('#wl-plan').inputValue(), plan);
      assert.equal(mint, 0);
      assert.equal(submitted, 0);
    }

    await page.goto(BASE + '#signup', { waitUntil: 'domcontentloaded' });
    await page.locator('#su-trade').selectOption('HVAC');
    await page.locator('#su-plan').selectOption('core');
    await page.locator('#su-agree-12').check({ force: true });
    assert.match(await page.locator('#suSummaryText').innerText(), /\$0 to start on a 12-month plan[\s\S]*\$1,250[\s\S]*\$799/);
    await page.locator('#su-agree-mtm').check({ force: true });
    assert.match(await page.locator('#suSummaryText').innerText(), /\$1,216.*\$1,216.*\$1,215/);
    await page.locator('#su-pilot').fill('PILOT1');
    assert.match(await page.locator('#suSummaryText').innerText(), /\$500 total setup/);

    await page.locator('#suCardBtn').click();
    await page.waitForURL('**/#test-card', { timeout: 2000 });
    assert.equal(mint, 1);
  } finally {
    await page.close();
  }
}

async function checkAllForms(browser, width) {
  const scenarios = [
    { name: 'ok', status: 200, body: (t) => ({ ok: true, id: t === 'signup' ? 'in_test_01' : (t === 'waitlist' ? 'wl_test_01' : 'au_test_01'), service: t, email_status: 'sent' }) },
    { name: 'duplicate_changed', status: 409, body: () => ({ ok: false, error: 'duplicate_changed', id: 'au_existing_01', duplicate: true }) },
    { name: 'server_error', status: 500, body: () => ({ error: 'store_unavailable' }) },
    { name: 'network', status: null, body: null }
  ];

  let count = 0;
  for (const type of ['qr', 'audit', 'signup', 'waitlist']) {
    for (const sc of scenarios) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, reducedMotion: 'reduce' });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      try {
        let endpointHit = null;
        let payload = null;
        await page.route('**/*', route => {
          const req = route.request();
          if (req.method() === 'POST' && req.url().startsWith('https://checkout.answermyshop.com/api/')) {
            endpointHit = req.url();
            payload = req.postDataJSON();
            if (!sc.status) return route.abort();
            return route.fulfill({ status: sc.status, contentType: 'application/json', body: JSON.stringify(sc.body(type)) });
          }
          return fulfillSiteRoute(route);
        });

        const targetUrl = type === 'qr'
          ? BASE + 'quoterescue#qr-audit'
          : BASE + ({ audit: '#audit', signup: '#signup', waitlist: '#waitlist' }[type]);
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
        await fillForm(page, type);
        const formId = { qr: '#qrForm', audit: '#contactForm', signup: '#signupForm', waitlist: '#waitlistForm' }[type];
        const form = page.locator(formId);
        await form.locator('button[type="submit"]').evaluate(b => b.click());

        if (sc.name === 'ok') {
          const expectedRef = type === 'signup' ? 'in_test_01' : (type === 'waitlist' ? 'wl_test_01' : 'au_test_01');
          await form.getByText(expectedRef).waitFor({ timeout: 3000 });
          if (type === 'qr') {
            assert.equal(endpointHit, 'https://checkout.answermyshop.com/api/audit');
            assert.equal(payload.service, 'quote_rescue');
            assert.equal(payload.estimate_count, '50–150');
            assert.equal(payload.list_source, 'Jobber');
          } else if (type === 'audit') {
            assert.equal(endpointHit, 'https://checkout.answermyshop.com/api/audit');
            assert.equal(payload.service, 'answering');
          } else if (type === 'signup') {
            assert.equal(endpointHit, 'https://checkout.answermyshop.com/api/intake');
            assert.equal(payload.plan, 'core');
          } else if (type === 'waitlist') {
            assert.equal(endpointHit, 'https://checkout.answermyshop.com/api/audit');
            assert.equal(payload.service, 'waitlist');
          }
        } else {
          const statusSel = { qr: '#qrFormStatus', audit: '#formStatus', signup: '#suStatus', waitlist: '#wl-status' }[type];
          await page.locator(statusSel + '.show').waitFor({ timeout: 3000 });
          assert.equal(await form.locator('a[href^="mailto:"]').count(), 0, 'No mailto link allowed on error');
        }
        assert.deepEqual(errors, []);
        count++;
      } finally {
        await page.close();
      }
    }
  }
  return count;
}

async function checkSampleCall(browser) {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    try {
      let mediaRequests = 0;
      await page.route('**/*', route => fulfillSiteRoute(route, { onMedia: () => { mediaRequests++; } }));
      await page.goto(BASE, { waitUntil: 'networkidle' });
      const section = page.getByRole('region', { name: 'Hear an after-hours call' });
      const player = section.locator('audio');
      assert.equal(await player.getAttribute('preload'), 'none');
      assert.equal(mediaRequests, 0);
      assert.equal(await section.locator('a[href^="tel:"]').count(), 0, 'Demo phone line link must be removed');
      const disclosure = section.locator('summary');
      await disclosure.focus();
      await page.keyboard.press('Enter');
      assert.equal(await section.locator('details').evaluate(d => d.open), true);
    } finally {
      await page.close();
    }
  }
}

async function run() {
  checkStaticHygiene();
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
  });
  try {
    await checkPublicFooters(browser);
    await checkPublicClaimsAndStructuredData(browser);
    await checkSampleCall(browser);
    let formCases = 0;
    for (const width of [390, 1440]) {
      await checkSwitcherImagesAndPips(browser, width);
      await checkWaitlistTradesAndSignupMath(browser, width);
      formCases += await checkAllForms(browser, width);
    }
    console.log('ALL CONTRACT CHECKS PASSED: static hygiene, footers, structured data, sample call, switcher + Nano Banana images + dual Pips (390/1440), waitlist routing + signup math, and ' + formCases + ' form submission scenarios.');
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
