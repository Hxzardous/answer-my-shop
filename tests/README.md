# Website regression check

From the repository root, run:

```sh
npm ci --prefix tests --ignore-scripts --no-audit --no-fund
./tests/node_modules/.bin/playwright install chromium
npm test --prefix tests
```

Set `CHROMIUM_PATH` to use an installed Chrome/Chromium. `SITE_ROOT` may
point at an exported checkout to compare old and new versions.

The check exercises the signup and audit forms at phone and desktop widths.
Every non-local browser request is blocked or modeled. It does not send email,
mint checkout sessions or use real customer data. It tests the website contract,
not provider inbox delivery, billing, phone routes or operational readiness.

A copy change may refine wording, but must preserve the wait-for-dispatcher
distinction, receipt rules and card-status uncertainty. If behavior intentionally
changes, name the evidence, review the test update separately and re-run against
fresh main. When a production regression is fixed, save a case that fails on the
bad build and passes on the proposed replacement.
