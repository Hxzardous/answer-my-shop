const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');

const site = process.env.SITE_ROOT || path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(site, 'index.html'));
const privacy = fs.readFileSync(path.join(site, 'privacy.html'));
const llms = fs.readFileSync(path.join(site, 'llms.txt'), 'utf8');
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/sample-assets/sample-call.mp3') {
    const bytes = fs.readFileSync(path.join(site, 'sample-assets', 'sample-call.mp3'));
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      const first = Number(range[1]), last = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      if (first > last) { res.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length }).end(); return; }
      res.writeHead(206, { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes ' + first + '-' + last + '/' + bytes.length, 'Content-Length': last - first + 1 });
      res.end(bytes.subarray(first, last + 1));
    } else {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': bytes.length, 'Accept-Ranges': 'bytes' });
      res.end(bytes);
    }
    return;
  }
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
  providerDown: [521, 'provider offline'],
  network: null
};

const intakeUrl = 'https://checkout.answermyshop.com/api/intake';
const intakeResponses = {
  ...responses,
  positive: [200, '{"ok":true,"id":"in_fixture_123","type":"order"}'],
  positiveString: [200, '{"ok":true,"id":"in_fixture_123","type":"order","duplicate":true,"exact_replay":true}'],
  positiveWaitlist: [200, '{"ok":true,"id":"in_fixture_123","type":"waitlist"}'],
  existingOrder: [200, '{"ok":true,"id":"in_old_core","type":"order","duplicate":true}'],
  existingWaitlist: [200, '{"ok":true,"id":"in_old_salon","type":"waitlist","duplicate":true}'],
  changedRequest: [409, '{"error":"duplicate_changed"}'],
  legacyReceipt: [200, '{"success":true}'],
  noRecord: [200, '{"ok":true,"type":"order"}'],
  unexpectedType: [200, '{"ok":true,"id":"in_fixture_123","type":"other"}'],
  rateLimited: [429, '{"error":"rate_limited"}'],
  validation: [400, '{"error":"invalid_phone"}'],
  noFetch: null
};

async function fill(page, type) {
  if (type === 'waitlist') {
    await page.locator('#wl-business').fill('Fixture & Shop');
    await page.locator('#wl-name').fill('Fixture');
    await page.locator('#wl-email').fill('fixture@example.test');
    await page.locator('#wl-plan').selectOption('healthcare');
    await page.locator('#wl-type').fill('Fixture practice');
    await page.locator('#wl-notes').fill('EXCLUDE-NOTES');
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

async function checkWaitlistTrades(browser, base, width) {
  const mappings = [
    ['Dental / Medical Office', 'healthcare'], ['Law Firm', 'legal'],
    ['Salon / Barbershop', 'lightweight'], ['Veterinary', ''], ['Property Management', '']
  ];
  const page = await browser.newPage({ viewport: { width, height: 844 }, reducedMotion: 'reduce' });
  try {
    let mint = 0, submitted = 0;
    await page.route('**/*', route => {
      const request = route.request();
      if (request.method() === 'GET' && request.url().startsWith(base)) return route.continue();
      if (request.url().includes('/api/mint')) {
        mint++;
        return route.fulfill({ json: { url: base + '#test-card' } });
      }
      if (request.method() === 'POST') submitted++;
      return route.abort();
    });
    for (const [trade, plan] of mappings) {
      await page.goto(base + '#signup', { waitUntil: 'domcontentloaded' });
      await page.locator('#su-plan').selectOption('core');
      await page.locator('#su-trade').selectOption(trade);
      await page.waitForURL('**/#waitlist', { timeout: 2000 });
      assert.equal(await page.locator('#wl-type').inputValue(), trade);
      assert.equal(await page.locator('#wl-plan').inputValue(), plan);
      assert.equal(await page.locator('#wl-heading').evaluate(el => el === document.activeElement), true);
      await page.locator('#suCardBtn').evaluate(el => el.click());
      await page.locator('#signupForm').evaluate(el => el.requestSubmit());
      assert.equal(mint, 0, trade + ' opened checkout');
      assert.equal(submitted, 0, trade + ' sent an unintended signup');
    }

    await page.goto(base + '#signup');
    await page.locator('#su-trade').selectOption('');
    await page.locator('#su-plan').selectOption('core');
    await page.locator('#suCardBtn').click();
    assert.match(await page.locator('#suCardNote').innerText(), /choose your trade/i);
    assert.equal(mint, 0);
    await page.locator('#su-trade').selectOption('HVAC');
    await page.locator('#suCardBtn').click();
    await page.waitForURL('**/#test-card', { timeout: 2000 });
    assert.equal(mint, 1);

    await page.evaluate(() => {
      sessionStorage.setItem('amsSignupDraft', JSON.stringify({ plan: 'core', fields: { 'su-trade': 'Veterinary' } }));
      sessionStorage.setItem('amsCardReturn', 'core');
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForURL('**/#waitlist', { timeout: 2000 });
    assert.equal(await page.locator('#wl-type').inputValue(), 'Veterinary');
    assert.equal(await page.locator('#wl-plan').inputValue(), '');
    assert.equal(mint, 1);
    assert.equal(submitted, 0);
    return mappings.length + 3;
  } finally {
    await page.close();
  }
}

async function checkPublicClaims(browser, base) {
  const page = await browser.newPage();
  try {
    await page.route('**/*', r => r.request().method() === 'GET' && r.request().url().startsWith(base) ? r.continue() : r.abort());
    await page.goto(base);
    const headline = 'Your phone, answered. Your next job, captured. 24/7.';
    const normalize = text => text.replace(/\s+/g, ' ').trim();
    const tags = await page.locator('script[type="application/ld+json"]').allTextContents();
    const blocks = tags.map(JSON.parse);
    const service = blocks.find(b => b['@type'] === 'ProfessionalService');
    const faq = blocks.find(b => b['@type'] === 'FAQPage');
    assert.equal(normalize(await page.locator('h1').textContent()), headline);
    assert.equal(service.slogan, headline);
    assert.ok(llms.includes(headline));
    const meta = await page.locator('meta[name="description"], meta[property="og:description"], meta[name="twitter:description"]').evaluateAll(xs => xs.map(x => x.content));
    assert.equal(meta.length, 3);
    assert.deepEqual(meta, [service.description, service.description, service.description]);
    assert.match(meta[0], /based on your setup/i);
    const faqBooking = faq.mainEntity.find(q => q.name.includes('software I already use')).acceptedAnswer.text;
    const faqHandoff = faq.mainEntity.find(q => q.name.includes("can't handle")).acceptedAnswer.text;
    const answers = (await page.locator('#faq .a p').allTextContents()).map(normalize);
    assert.ok(answers.includes(faqBooking));
    assert.ok(answers.includes(faqHandoff));
    assert.match(faqBooking, /ServiceTitan.*pending until your dispatcher confirms/i);
    assert.match(faqBooking, /Housecall Pro MAX receives a lead/i);
    assert.match(faqHandoff, /not a live transfer/i);
    const publicHtml = (await page.content()).replace(/<div id="privacyPage"[\s\S]*?<!-- =+ FOOTER =+ -->/i, '');
    assert.doesNotMatch(publicHtml, /text you after every call|texts the owner after every call|premium voice plans|Portuguese answering|our service also answers|nuestro servicio también atiende|published call-tracking studies|\$5,000–\$15,000/i);
    assert.match(publicHtml, /Spanish phone service is not available yet/i);
    assert.match(llms, /Spanish phone service is not available yet/i);
    assert.equal(await page.locator('.stat-band').count(), 0);
    await page.locator('#pipBtn').click();
    const replies = page.locator('#pipMsgs .pip-bot:not(.pip-typing)');
    for (const [question, expected] of [
      ['Do you offer Portuguese?', /Spanish phone service is not available yet/i],
      ['How does ServiceTitan booking work?', /stays pending until your dispatcher confirms/i],
      ['Do you text back a missed call?', /not available at launch/i],
      ['Is estimate follow-up included?', /not available at launch/i]
    ]) {
      const count = await replies.count();
      await page.locator('#pipInput').fill(question);
      await page.locator('#pipInput').press('Enter');
      await replies.nth(count).waitFor({ timeout: 4000 });
      assert.match(await replies.nth(count).textContent(), expected, question);
    }
  } finally {
    await page.close();
  }
}

async function checkSampleCall(browser, base) {
  for (const width of [320, 390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    try {
      let mediaRequests = 0;
      await page.route('**/*', route => {
        const req = route.request();
        if (req.method() !== 'GET' || !req.url().startsWith(base)) return route.abort();
        if (req.url() === base + 'sample-assets/sample-call.mp3') mediaRequests++;
        return route.continue();
      });
      await page.goto(base, { waitUntil: 'networkidle' });
      const section = page.getByRole('region', { name: 'Hear an after-hours call' });
      const player = section.locator('audio');
      assert.equal(await player.getAttribute('preload'), 'none');
      assert.equal(await player.getAttribute('autoplay'), null);
      assert.equal(await player.evaluate(a => a.controls && a.paused), true);
      assert.equal(mediaRequests, 0, 'The sample should not download before user interaction');
      assert.match(await section.innerText(), /SCRIPTED SAMPLE · 1 MIN 8 SEC/);
      assert.match(await section.innerText(), /fictional shop.*visit isn’t booked/s);
      assert.equal(await section.getByRole('link', {name: /demo line/}).getAttribute('href'), 'tel:+16109047013');
      const disclosure = section.locator('summary');
      await disclosure.focus();
      await page.keyboard.press('Enter');
      assert.equal(await section.locator('details').evaluate(d => d.open), true);
      assert.equal(await section.locator('details p strong').count(), 9);
      assert.match(await section.locator('details').innerText(), /automated answering assistant.*call may be recorded/s);
      assert.match(await section.locator('details').innerText(), /610-555-0148.*let me read that back.*610-555-0148/is);
      const overflow = await section.evaluate(el => el.scrollWidth > el.clientWidth ||
        Array.from(el.querySelectorAll('audio, details, details p')).some(child => child.getBoundingClientRect().right > innerWidth));
      assert.equal(overflow, false, 'Sample card and open transcript must fit the viewport');
      await page.keyboard.press('Enter');
      assert.equal(await section.locator('details').evaluate(d => d.open), false);
      await player.evaluate(a => {
        a.muted = true;
        return Promise.race([a.play(), new Promise((_, reject) => setTimeout(() => reject(new Error('sample playback timeout')), 5000))]);
      });
      await page.waitForFunction(() => document.querySelector('#sample-call audio').currentTime > 0.05);
      const duration = await player.evaluate(a => { a.pause(); return a.duration; });
      assert(duration >= 67 && duration < 69, 'The local clip must decode and last about 68 seconds');
      assert(mediaRequests > 0);
    } finally { await page.close(); }
  }
  console.log('3 scripted sample playback, responsive layout and keyboard transcript cases passed.');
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
    await checkPublicClaims(browser, base);
    await checkSampleCall(browser, base);
    console.log("Homepage and privacy footer claims and social cards match.");
    let passed = 0;
    for (const width of [390, 1440]) {
      passed += await checkWaitlistTrades(browser, base, width);
      for (const type of ['audit', 'signup', 'waitlist']) {
        const cases = type === 'signup' ? intakeResponses : type === 'audit' ? responses : { ...responses, noFetch: null };
        for (const [key, response] of Object.entries(cases)) {
          const page = await browser.newPage({ viewport: { width, height: 844 }, reducedMotion: 'reduce' });
          try {
            let calls = 0;
            let payload;
            const calendars = {
              existingOrder: ['google', 'Google Calendar'], existingWaitlist: ['google', 'Google Calendar'],
              changedRequest: ['google', 'Google Calendar'],
              positiveString: ['google', 'Google Calendar'], negative: ['apple', 'Apple Calendar'],
              invalid: ['outlook', 'Outlook'], providerDown: ['other', 'Another calendar'],
              noFetch: ['not_yet', 'Not yet / not sure'], network: ['not_yet', 'Not yet / not sure']
            };
            const errors = [];
            page.on('pageerror', error => errors.push(error.message));
            await page.route('**/*', route => {
              const req = route.request();
              if (req.method() === 'GET' && req.url().startsWith(base)) return route.continue();
              const endpoint = type === 'signup' ? intakeUrl : 'https://formsubmit.co/ajax/hello@answermyshop.com';
              if (req.method() === 'POST' && req.url() === endpoint) {
                calls++;
                payload = req.postDataJSON();
                if (!response) return route.abort();
                return route.fulfill({ status: response[0], contentType: 'application/json', body: response[1] });
              }
              return route.abort();
            });
            if (type === 'signup') await page.addInitScript(() => sessionStorage.setItem('amsCardReturn', 'core'));
            if (key === 'noFetch') await page.addInitScript(() => { window.fetch = undefined; });
            const anchor = { audit: '#audit', signup: '#signup', waitlist: '#waitlist' }[type];
            await page.goto(base + anchor, { waitUntil: 'domcontentloaded' });
            if (type === 'audit' && key === 'positive') {
              await checkBooking(page);
              assert(!fs.existsSync(path.join(site, 'privacy', 'index.html')), 'Do not restore the obsolete privacy stub');
              const response = await page.request.get(base + 'privacy');
              assert.equal(response.status(), 200);
              assert.match(await response.text(), /<title>Privacy Policy/i);
            }
            const form = page.locator({ audit: '#contactForm', signup: '#signupForm', waitlist: '#waitlistForm' }[type]);
            const disclosure = type === 'signup' ? 'Your signup request goes directly to our team.' : 'FormSubmit, a form-delivery provider';
            const note = form.locator('.form-note').filter({ hasText: disclosure });
            await note.waitFor({ timeout: 2000 });
            assert.equal(await note.getByRole('link', { name: 'Privacy Policy' }).getAttribute('href'), '/privacy');
            await fill(page, type);
            if (type === 'signup') {
              const setup = page.locator('#su-setup-details');
              assert.equal(await setup.evaluate(el => el.open), false);
              assert.equal(await setup.locator('[required]').count(), 0);
              if (calendars[key]) await setup.locator('summary').click();
              const calendar = page.getByLabel('Calendar (optional)', { exact: true });
              assert.equal(await calendar.inputValue(), '');
              assert.equal(await calendar.evaluate(el => el.required), false);
              assert.deepEqual(await calendar.locator('option').evaluateAll(options => options.map(el => [el.value, el.textContent.trim()])), [
                ['', 'Choose a calendar…'], ['google', 'Google Calendar'], ['apple', 'Apple Calendar'],
                ['outlook', 'Outlook'], ['other', 'Another calendar'], ['not_yet', 'Not yet / not sure']
              ]);
              if (calendars[key]) await calendar.selectOption(calendars[key][0]);
              if (key === 'existingOrder' || key === 'changedRequest') await page.locator('#su-plan').selectOption('growth');
              if (key === 'positiveString' || key === 'network' || key === 'noFetch') {
                await page.locator('#su-booking-email').fill('calendar@example.test');
                await page.locator('#su-hours').fill('Mon–Fri 8–5 ET');
                await page.locator('#su-service-area').fill('Easton & 18045');
                await page.locator('#su-call-handling').fill('Voicemail after close');
              }
              if (key === 'invalid') await page.locator('#su-booking-email').fill('FIXTURE@example.test');

              await page.locator('#su-pilot').fill('FIXTURE');
              const summary = await page.locator('#suSummaryText').innerText();
              assert.match(summary, /confirm pilot eligibility and your first bill/i);
              assert.doesNotMatch(summary, /\$1,250/);
              assert.equal(await form.locator('#su-website').isVisible(), false);
              assert.equal(await form.locator('#su-website').inputValue(), '');
              if (key === 'positiveWaitlist') await page.locator('#su-agree-mtm').check();
              else await page.getByRole('button', { name: 'I finished the card step' }).click({ force: true });
              assert.match(await page.locator('#suCardNote').innerText(), /Card setup not yet verified/i);
            }
            if (type === 'signup') {
              await page.locator('#su-phone').fill('12345');
              await form.evaluate(el => el.requestSubmit());
              await form.getByText('Please enter a phone number with at least 10 digits.').waitFor();
              assert.equal(calls, 0);
              await page.locator('#su-phone').fill('2025550143');
              // requestSubmit can fire even while a disabled button prevents a physical click.
              await form.evaluate(el => { el.requestSubmit(); el.requestSubmit(); });
            } else {
              await form.locator('button[type=submit]').evaluate(button => button.click());
            }
            const ok = key.startsWith('positive');
            const receipt = { audit: 'Request received', signup: key === 'positiveWaitlist' ? 'Waitlist request received' : 'Signup request received', waitlist: 'Waitlist request received for Healthcare.' }[type];
            const duplicateNotices = {
              existingOrder: 'We couldn’t confirm that these details were saved.',
              existingWaitlist: 'We couldn’t confirm that these details were saved.',
              changedRequest: 'These changes were not applied.'
            };
            const notice = ok ? receipt : duplicateNotices[key] || (key === 'noFetch' ? 'This browser couldn’t send' : 'We couldn’t confirm receipt');
            await form.getByText(notice, { exact: ok && type !== 'waitlist' }).waitFor({ timeout: 5000 });
            assert.equal(calls, key === 'noFetch' ? 0 : 1);
            if (ok) {
              if (type === 'waitlist') assert.equal(await form.locator('fieldset').isVisible(), false);
              else assert.equal(await form.locator('input').count(), 0);
              assert.doesNotMatch(await form.innerText(), /you.re signed up|order confirmed|your card is saved/i);
              if (type === 'signup') {
                assert.equal(await page.evaluate(() => sessionStorage.getItem('amsSignupDraft')), null);
                if (key === 'positiveWaitlist') assert.doesNotMatch(await form.innerText(), /study call|first bill/i);
              }
              assert.equal(await form.locator('audio[autoplay], video[autoplay]').count(), 0);
              assert.equal(await form.getByRole('link', { name: 'Email hello@answermyshop.com', exact: true }).count(), 0);
            } else {
              const fixture = { audit: '#f-name', signup: '#su-legal', waitlist: '#wl-name' }[type];
              assert.equal(await form.locator(fixture).inputValue(), 'Fixture');
              assert.equal(await form.locator('button[type=submit]').isEnabled(), true);
              assert.equal(await form.getByText(receipt, { exact: false }).isVisible(), false);
              if (type === 'audit') {
                const statusText = await page.locator('#formStatus').innerText();
                assert.match(statusText, /couldn’t confirm receipt/i);
                assert.match(statusText, /email app should open/i);
                assert.match(statusText, /hello@answermyshop\.com/);
              } else {
                const link = form.getByRole('link', { name: 'Email hello@answermyshop.com', exact: true });
                const url = new URL(await link.getAttribute('href'));
                assert.equal(url.protocol, 'mailto:');
                assert.equal(url.pathname, 'hello@answermyshop.com');
                assert.equal(url.searchParams.get('subject'), (key === 'noFetch' ? 'Help with my ' : 'Check my ') + type + ' request');
                const body = url.searchParams.get('body');
                assert.match(body, /fixture@example\.test/);
                assert.doesNotMatch(body, /EXCLUDE-NOTES|2025550143|Pilot code|Card setup|Address:|Texting:/i);
                if (type === 'waitlist') {
                  assert.match(body, /Fixture & Shop/);
                  assert.match(body, /Plan of interest: Healthcare/);
                  assert.equal(await form.locator('#wl-notes').inputValue(), 'EXCLUDE-NOTES');
                }
                assert.equal(await link.evaluate(el => el === document.activeElement), true);
                assert.equal(page.url(), base + anchor);
              }
            }
            if (type === 'signup' && !ok) {
              const fallback = form.getByRole('link', { name: 'Email hello@answermyshop.com', exact: true });
              const body = new URL(await fallback.getAttribute('href')).searchParams.get('body');
              const actualCalendar = body.split('\n').find(line => line.startsWith('Calendar: '));
              assert.equal(actualCalendar, calendars[key] ? 'Calendar: ' + calendars[key][1] : undefined);
              if (key === 'network' || key === 'noFetch') {
                assert.match(body, /Booking email: calendar@example\.test/);
                assert.match(body, /Business hours: Mon–Fri 8–5 ET/);
                assert.match(body, /Service area: Easton & 18045/);
                assert.match(body, /Unanswered calls today: Voicemail after close/);
                assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('amsSignupDraft')).fields['su-hours']), 'Mon–Fri 8–5 ET');
              } else {
                assert.doesNotMatch(body, /Booking email:|Business hours:|Service area:|Unanswered calls today:/);
              }

              if (duplicateNotices[key]) {
                const draft = await page.evaluate(() => JSON.parse(sessionStorage.getItem('amsSignupDraft')));
                assert.equal(draft.plan, key === 'existingWaitlist' ? 'core' : 'growth');
                assert.equal(draft.fields['su-calendar'], 'google');
                assert.equal(await form.getByText('Waitlist request received', { exact: true }).count(), 0);
                assert.equal(await form.getByText('Signup request received', { exact: true }).count(), 0);
              }
              assert.equal(await page.locator('#su-calendar').inputValue(), calendars[key]?.[0] || '');
              assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('amsSignupDraft')).fields['su-calendar']), calendars[key]?.[0] || '');
            }
            if (type === 'signup' && key !== 'noFetch') {
              assert.equal(payload.card_saved, key !== 'positiveWaitlist');
              assert.equal(payload.plan, key === 'existingOrder' || key === 'changedRequest' ? 'growth' : 'core');
              assert.equal(payload.setup, key === 'positiveWaitlist' ? 'month-to-month' : '12-month');
              assert.equal(payload.legal_name, 'Fixture');
              assert.equal(payload.pilot_code, 'FIXTURE');
              assert.equal(payload.forwarding, 'One number rings until someone answers');
              assert.equal(payload.texting, false);
              assert.equal(payload.consent, true);
              assert.equal(payload.website, '');
              assert.equal(payload._template, undefined);
              assert.equal(payload.business_legal_name, undefined);
              assert.equal(payload.forwarding_situation, undefined);
              assert.equal(payload.calendar, calendars[key]?.[0]);
              const optionalPayload = [payload.booking_email, payload.business_hours, payload.service_area, payload.call_handling];
              if (key === 'positiveString' || key === 'network') assert.deepEqual(optionalPayload, ['calendar@example.test', 'Mon–Fri 8–5 ET', 'Easton & 18045', 'Voicemail after close']);
              else assert.deepEqual(optionalPayload, [undefined, undefined, undefined, undefined]);

            }
            if (type === 'waitlist' && key !== 'noFetch') assert.equal(payload.plan_interest, 'Healthcare');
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
