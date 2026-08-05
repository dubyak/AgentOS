# AgentOS

## Tests

Run `npm test`. npm runs the `pretest` lifecycle first, which invokes
`npm run browser:install` (`playwright install chromium`). On a fresh machine,
this downloads Playwright's Chromium runtime, so the first run requires network
access and additional time and disk space. Later runs reuse the browser cache;
the install step is idempotent.

To provision Chromium explicitly before running tests:

```sh
npm run browser:install
```
