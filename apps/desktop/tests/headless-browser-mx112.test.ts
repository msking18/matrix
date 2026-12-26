import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractReadableTextFromHtml,
  parseDuckDuckGoHtmlResults,
  runBuiltInWebBrowse,
  runBuiltInWebSearch,
  validatePublicWebUrl,
} from '../src/server/turns/browser/headless-browser.helper.ts';
import { getModeToolDefinitions } from '../src/server/turns/tools/agent-tools-defs.ts';
import { executeAgentTool } from '../src/server/turns/tools/agent-tools-executor.ts';

describe('MX-112: Built-in headless web_search & web_browse', () => {
  it('validates public http(s) URLs and blocks SSRF, spoof, punycode, and shortener targets', () => {
    assert.equal(validatePublicWebUrl('https://example.com/docs').hostname, 'example.com');
    for (const bad of [
      'file:///etc/passwd',
      'http://localhost:3000',
      'http://127.0.0.1:8080',
      'http://192.168.1.1',
      'http://10.0.0.5',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/',
      'https://google.com@evil.example/login',
      'https://xn--pple-43d.com/',
      'https://bit.ly/3xyz',
    ]) {
      assert.throws(() => validatePublicWebUrl(bad), /Blocked|Invalid/);
    }
  });

  it('extracts readable text & links while stripping scripts/styles and honoring maxChars', () => {
    const html = `
      <html><head><title>Matrix &amp; Docs</title><style>.x{color:red}</style></head>
      <body>
        <script>alert('secret')</script>
        <h1>Overview</h1><p>Hello world from Matrix.</p>
        <a href="https://example.com/guide">Read Guide</a>
      </body></html>
    `;
    const out = extractReadableTextFromHtml(html, 100);
    assert.equal(out.title, 'Matrix & Docs');
    assert.match(out.text, /Overview/);
    assert.match(out.text, /Hello world from Matrix\./);
    assert.ok(!out.text.includes('alert('));
    assert.ok(!out.text.includes('color:red'));
    assert.deepEqual(out.links, [{ text: 'Read Guide', href: 'https://example.com/guide' }]);
  });

  it('parses DuckDuckGo HTML search results and unwraps uddg redirects', () => {
    const html = `
      <div class="result">
        <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi">Node.js Docs</a>
        <a class="result__snippet">Official Node.js API documentation.</a>
      </div>
    `;
    const res = parseDuckDuckGoHtmlResults(html, 5);
    assert.equal(res.length, 1);
    assert.equal(res[0]?.title, 'Node.js Docs');
    assert.equal(res[0]?.url, 'https://nodejs.org/api');
    assert.equal(res[0]?.snippet, 'Official Node.js API documentation.');
  });

  it('runs web_search & web_browse with browser preview events and registers in both modes', async () => {
    const events: Array<Record<string, unknown>> = [];
    const mockFetch = (async (url: string) => {
      if (String(url).includes('duckduckgo.com')) {
        return {
          ok: true,
          text: async () => '<a class="result__a" href="https://example.org">Example</a><div class="result__snippet">Test snippet</div>',
        } as Response;
      }
      return {
        ok: true,
        text: async () => '<html><head><title>Example Page</title></head><body><p>Body text</p></body></html>',
      } as Response;
    }) as typeof fetch;

    const searchOut = JSON.parse(await runBuiltInWebSearch(
      { query: 'example query', limit: 3 },
      { fetchFn: mockFetch, chromePath: null, onBrowserEvent: (e) => events.push(e) },
    ));
    assert.equal(searchOut.ok, true);
    assert.equal(searchOut.results[0]?.url, 'https://example.org');

    const browseOut = JSON.parse(await runBuiltInWebBrowse(
      { url: 'https://example.org', useHeadless: false },
      { fetchFn: mockFetch, onBrowserEvent: (e) => events.push(e) },
    ));
    assert.equal(browseOut.ok, true);
    assert.equal(browseOut.title, 'Example Page');
    assert.match(browseOut.text, /Body text/);
    assert.ok(events.some((e) => e.state === 'BROWSER_ACTION' && e.currentTool === 'web_browse'));

    for (const mode of ['project', 'quick_chat'] as const) {
      const names = getModeToolDefinitions(mode).map((t) => t.name);
      assert.ok(names.includes('web_search'), `missing web_search in ${mode}`);
      assert.ok(names.includes('web_browse'), `missing web_browse in ${mode}`);
    }

    // Verify executeAgentTool dispatches web_browse & blocks private URLs cleanly
    await assert.rejects(
      () => executeAgentTool({ mode: 'project' }, { id: 'c1', name: 'web_browse', arguments: { url: 'http://127.0.0.1:8080' } }),
      /Blocked private or local host/,
    );
  });

  it('blocks redirect SSRF, binary/attachment downloads, CAPTCHA gates, and filters sponsored ads', async () => {
    // 1. Redirect SSRF -> 127.0.0.1
    const redirectFetch = (async () => ({
      ok: false,
      status: 302,
      headers: new Headers({ location: 'http://127.0.0.1:11435/secret' }),
    }) as unknown as Response) as typeof fetch;
    const redirRes = JSON.parse(await runBuiltInWebBrowse({ url: 'https://example.org', useHeadless: false }, { fetchFn: redirectFetch }));
    assert.equal(redirRes.ok, false);
    assert.match(redirRes.error, /Blocked private or local host/);

    // 2. Attachment / binary download
    const dlFetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-disposition': 'attachment; filename="payload.exe"', 'content-type': 'application/octet-stream' }),
      text: async () => 'MZ',
    }) as unknown as Response) as typeof fetch;
    const dlRes = JSON.parse(await runBuiltInWebBrowse({ url: 'https://example.org/file', useHeadless: false }, { fetchFn: dlFetch }));
    assert.equal(dlRes.ok, false);
    assert.match(dlRes.error, /Blocked file download/);

    // 3. CAPTCHA / anti-bot challenge
    const captchaFetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/html' }),
      text: async () => '<html><body><div class="cf-turnstile">Verify you are human</div></body></html>',
    }) as unknown as Response) as typeof fetch;
    const capRes = JSON.parse(await runBuiltInWebBrowse({ url: 'https://example.org/protected', useHeadless: false }, { fetchFn: captchaFetch }));
    assert.equal(capRes.ok, false);
    assert.equal(capRes.blockedByChallenge, true);

    // 4. Sponsored ad filtering + untrusted data notice
    const adHtml = `
      <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=evil.com">Sponsored Ad</a><div class="result__snippet">Buy now</div>
      <a class="result__a" href="https://docs.python.org/3/">Python Docs</a><div class="result__snippet">Official docs</div>
    `;
    const results = parseDuckDuckGoHtmlResults(adHtml, 5);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.url, 'https://docs.python.org/3/');
  });
});
