import test from 'node:test';
import assert from 'node:assert/strict';
import { browseUrl, issueLink, safeHttpUrl, siteOrigin } from './links.js';
import { forgetSiteUrlsForTests, resolveSiteUrl } from './jira.js';

const SITE = 'https://korca.atlassian.net';
const GATEWAY = 'https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/10073';

test('siteOrigin accepts a real site URL and returns its origin', () => {
  assert.equal(siteOrigin(`${SITE}/browse/KORCA-3`), SITE);
  assert.equal(siteOrigin(`${SITE}/jira/dashboard`), SITE);
  assert.equal(siteOrigin('http://localhost:8080/team'), 'http://localhost:8080');
});

test('siteOrigin rejects the API gateway, junk and non-http URLs', () => {
  assert.equal(siteOrigin(GATEWAY), null);
  assert.equal(siteOrigin('https://api.atlassian.com'), null);
  assert.equal(siteOrigin(null), null);
  assert.equal(siteOrigin(undefined), null);
  assert.equal(siteOrigin(''), null);
  assert.equal(siteOrigin('korca.atlassian.net'), null);
  assert.equal(siteOrigin('atlassian://korca'), null);
  assert.equal(siteOrigin(42), null);
});

test('safeHttpUrl returns the parsed href for web URLs', () => {
  assert.equal(safeHttpUrl('https://github.com/acme/widget/pull-requests/12'), 'https://github.com/acme/widget/pull-requests/12');
  assert.equal(safeHttpUrl('http://localhost:8080/spaces/KORCA/pages/42'), 'http://localhost:8080/spaces/KORCA/pages/42');
  assert.equal(safeHttpUrl('HTTPS://GitHub.COM/Acme/Widget/pull/12'), 'https://github.com/Acme/Widget/pull/12');
});

test('safeHttpUrl rejects every scheme that executes or reads locally', () => {
  assert.equal(safeHttpUrl('javascript:alert(1)'), null);
  assert.equal(safeHttpUrl('JaVaScRiPt:alert(document.cookie)'), null);
  assert.equal(safeHttpUrl('data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='), null);
  assert.equal(safeHttpUrl('vbscript:msgbox(1)'), null);
  assert.equal(safeHttpUrl('file:///etc/passwd'), null);
  assert.equal(safeHttpUrl('atlassian://korca'), null);
});

test('safeHttpUrl rejects a non-web URL dressed as a site URL', () => {
  assert.equal(safeHttpUrl('javascript://github.com/%0aalert(1)'), null);
  assert.equal(safeHttpUrl('data://text/plain;base64,aGVsbG8='), null);
});

test('safeHttpUrl rejects anything that is not an absolute http(s) URL', () => {
  assert.equal(safeHttpUrl('//evil.example/x'), null);
  assert.equal(safeHttpUrl('/browse/KORCA-3'), null);
  assert.equal(safeHttpUrl('github.com/acme/widget/pull/12'), null);
  assert.equal(safeHttpUrl('korca.atlassian.net/browse/KORCA-3'), null);
});

test('safeHttpUrl rejects malformed URLs and non-strings', () => {
  assert.equal(safeHttpUrl('https://github.com:garbage/pull/12'), null);
  assert.equal(safeHttpUrl('https://'), null);
  assert.equal(safeHttpUrl('not a url'), null);
  assert.equal(safeHttpUrl(''), null);
  assert.equal(safeHttpUrl(null), null);
  assert.equal(safeHttpUrl(undefined), null);
  assert.equal(safeHttpUrl(42), null);
  assert.equal(safeHttpUrl({ href: 'https://github.com/a/b' }), null);
});

test('browseUrl builds the site browse URL from the site URL', () => {
  assert.equal(browseUrl(SITE, 'KORCA-3'), `${SITE}/browse/KORCA-3`);
  assert.equal(browseUrl(`${SITE}/`, 'KORCA-3'), `${SITE}/browse/KORCA-3`);
});

test('browseUrl returns no link without a site URL or without a key', () => {
  assert.equal(browseUrl(null, 'KORCA-3'), null);
  assert.equal(browseUrl(GATEWAY, 'KORCA-3'), null);
  assert.equal(browseUrl(SITE, null), null);
  assert.equal(browseUrl(SITE, ''), null);
});

test('issueLink prefers the invocation site URL over a stored URL', () => {
  assert.equal(issueLink('KORCA-3', `${SITE}/`, GATEWAY), `${SITE}/browse/KORCA-3`);
  assert.equal(issueLink('KORCA-3', 'https://other.atlassian.net', SITE), 'https://other.atlassian.net/browse/KORCA-3');
});

test('issueLink falls back to a stored site URL and drops a stored gateway URL', () => {
  assert.equal(issueLink('KORCA-3', null, `${SITE}/browse/KORCA-3`), `${SITE}/browse/KORCA-3`);
  assert.equal(issueLink('KORCA-3', null, GATEWAY), null);
  assert.equal(issueLink('KORCA-3', GATEWAY, GATEWAY), null);
  assert.equal(issueLink('KORCA-3'), null);
});

test('resolveSiteUrl uses the context site URL without any read', async () => {
  forgetSiteUrlsForTests();
  const calls = [];
  const client = { requestJira: async (path) => { calls.push(String(path)); } };
  assert.equal(await resolveSiteUrl(client, 'cloud-1', SITE), SITE);
  assert.deepEqual(calls, []);
});

test('resolveSiteUrl falls back to serverInfo baseUrl and memoizes it per site', async () => {
  forgetSiteUrlsForTests();
  let calls = 0;
  const client = {
    requestJira: async () => {
      calls += 1;
      return { ok: true, json: async () => ({ baseUrl: `${SITE}/` }) };
    },
  };
  assert.equal(await resolveSiteUrl(client, 'cloud-1', null), `${SITE}/`);
  assert.equal(await resolveSiteUrl(client, 'cloud-1', null), `${SITE}/`);
  assert.equal(calls, 1);
  await resolveSiteUrl(client, 'cloud-2', null);
  assert.equal(calls, 2);
});

test('resolveSiteUrl never returns a gateway baseUrl and survives a failed read', async () => {
  forgetSiteUrlsForTests();
  const gateway = { requestJira: async () => ({ ok: true, json: async () => ({ baseUrl: GATEWAY }) }) };
  assert.equal(await resolveSiteUrl(gateway, 'cloud-g', null), null);
  const denied = { requestJira: async () => ({ ok: false, json: async () => ({}) }) };
  assert.equal(await resolveSiteUrl(denied, 'cloud-d', null), null);
  const thrown = { requestJira: async () => { throw new Error('ETIMEDOUT'); } };
  assert.equal(await resolveSiteUrl(thrown, 'cloud-t', null), null);
  assert.equal(await resolveSiteUrl(null, 'cloud-n', null), null);
  forgetSiteUrlsForTests();
});

test('resolveSiteUrl logs only its source and whether a site URL was found', async () => {
  forgetSiteUrlsForTests();
  const lines = [];
  const log = console.log;
  console.log = (...args) => lines.push(args);
  try {
    const client = { requestJira: async () => ({ ok: true, json: async () => ({ baseUrl: SITE }) }) };
    assert.equal(await resolveSiteUrl(client, 'cloud-log', null), SITE);
    assert.equal(await resolveSiteUrl(client, 'cloud-log', null), SITE);
    assert.equal(await resolveSiteUrl(client, 'cloud-log', SITE), SITE);
  } finally {
    console.log = log;
  }
  forgetSiteUrlsForTests();
  assert.deepEqual(lines, [
    ['KORCA_SITE_URL', JSON.stringify({ source: 'serverInfo', ok: true })],
    ['KORCA_SITE_URL', JSON.stringify({ source: 'context', ok: true })],
  ]);
});
