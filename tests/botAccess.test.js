// 実行: node --test tests/botAccess.test.js
// 検索ロボットは本物と確かめたものだけ年齢確認を通す・SNS のカードには本文も原画も出さない・人への確認は変えない
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

const { searchBotAccess, createSearchBotVerifier, socialCard, clientIp, isBotRequest } = require('../middleware/botAccess');
const { requireSiteAdultConfirmation } = require('../middleware/adultGate');
const { galleryUrls, sitemapXml } = require('../lib/gallerySitemap');

const GOOGLE = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36';
const ID = '6b06c285411ce01e4f11678e';

const fakeDns = (table) => ({
  reverse: async (ip) => { if (!table[ip]) throw new Error('ENOTFOUND'); return [table[ip].host]; },
  lookup: async (host) => Object.entries(table).filter(([, v]) => v.host === host)
    .map(([ip, v]) => ({ address: v.forward || ip })),
});

function get(app, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const srv = app.listen(0, '127.0.0.1', () => {
      const req = http.request({ host: '127.0.0.1', port: srv.address().port, path: url, headers: { accept: 'text/html', ...headers } }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => { srv.close(); resolve({ status: res.statusCode, headers: res.headers, body }); });
      });
      req.on('error', (e) => { srv.close(); reject(e); });
      req.end();
    });
  });
}

function makeApp({ image = null, enabled = true } = {}) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use((req, res, next) => { res.locals.siteUrl = 'https://example.test'; res.locals.metaDescription = '説明'; next(); });
  app.use(socialCard({ findImage: async () => image }));
  app.use(searchBotAccess({
    enabled, log: () => {},
    verify: createSearchBotVerifier(fakeDns({ '66.249.66.1': { host: 'crawl-66-249-66-1.googlebot.com' } })),
  }));
  app.use(requireSiteAdultConfirmation({ allowPrefixes: ['/adult'] }));
  app.get('/gallery/:id', (req, res) => res.send('GALLERY BODY'));
  return app;
}

test('人は今までどおり年齢確認へ', async () => {
  const r = await get(makeApp(), `/gallery/${ID}`, { 'user-agent': BROWSER });
  assert.equal(r.status, 302);
  assert.match(r.headers.location, /^\/adult\/confirm/);
});

test('本物と確かめた検索ロボットは本文が読める', async () => {
  const r = await get(makeApp(), `/gallery/${ID}`, { 'user-agent': GOOGLE, 'cf-connecting-ip': '66.249.66.1' });
  assert.equal(r.status, 200);
  assert.equal(r.body, 'GALLERY BODY');
});

test('名乗っただけの偽物・止めたとき・ふつうのブラウザの IP は通さない', async () => {
  const fake = await get(makeApp(), `/gallery/${ID}`, { 'user-agent': GOOGLE, 'cf-connecting-ip': '203.0.113.9' });
  assert.equal(fake.status, 302);
  const off = await get(makeApp({ enabled: false }), `/gallery/${ID}`, { 'user-agent': GOOGLE, 'cf-connecting-ip': '66.249.66.1' });
  assert.equal(off.status, 302);
  const human = await get(makeApp(), `/gallery/${ID}`, { 'user-agent': BROWSER, 'cf-connecting-ip': '66.249.66.1' });
  assert.equal(human.status, 302);
});

test('逆引きの名前が検索会社でない・正引きが違う IP は偽物', async () => {
  const verify = createSearchBotVerifier(fakeDns({
    '198.51.100.1': { host: 'x.bc.googleusercontent.com' },
    '198.51.100.2': { host: 'evil-googlebot.com.example.net' },
    '198.51.100.3': { host: 'crawl.googlebot.com', forward: '198.51.100.99' },
    '2001:4860:4801:10::1': { host: 'crawl-v6.googlebot.com', forward: '2001:4860:4801:0010:0000:0000:0000:0001' },
  }));
  assert.equal(await verify('198.51.100.1'), false);
  assert.equal(await verify('198.51.100.2'), false);
  assert.equal(await verify('198.51.100.3'), false);
  assert.equal(await verify('2001:4860:4801:10::1'), true);
  assert.equal(await verify('not-an-ip'), false);
});

test('返事の遅い確認は打ち切って通さず、結果は覚える', async () => {
  let calls = 0;
  const slow = createSearchBotVerifier({ reverse: () => { calls += 1; return new Promise(() => {}); }, timeoutMs: 20 });
  assert.equal(await slow('198.51.100.1'), false);
  assert.equal(await slow('198.51.100.1'), false);
  assert.equal(calls, 1);
});

test('IP は Cloudflare の見出し → X-Forwarded-For の先頭 → 接続元', () => {
  const req = (headers) => ({ headers, socket: { remoteAddress: '::ffff:10.0.0.1' } });
  assert.equal(clientIp(req({ 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9' })), '1.2.3.4');
  assert.equal(clientIp(req({ 'x-forwarded-for': '9.9.9.9, 10.1.1.1' })), '9.9.9.9');
  assert.equal(clientIp(req({})), '10.0.0.1');
});

test('SNS のカードには題名と看板の絵だけ（本文も原画も出さない）', async () => {
  const image = { title: '見本の絵', description: '', status: 'published', r2Url: 'https://r2.test/secret.png' };
  const r = await get(makeApp({ image }), `/gallery/${ID}`, { 'user-agent': 'Twitterbot/1.0', accept: '*/*' });
  assert.equal(r.status, 200);
  assert.match(r.body, /見本の絵 - R18Hub/);
  assert.match(r.body, /og:image" content="https:\/\/example\.test\/images\/og-card\.png"/);
  assert.doesNotMatch(r.body, /GALLERY BODY|secret\.png/);
});

test('隠した版の絵があればカードに使う。下書き・存在しない絵は看板だけ', async () => {
  const withCard = { title: 't', status: 'published', r2Url: 'https://r2.test/secret.png', cardUrl: 'https://r2.test/cards/見本.jpg' };
  const a = await get(makeApp({ image: withCard }), `/gallery/${ID}`, { 'user-agent': 'facebookexternalhit/1.1;line-poker/1.0' });
  assert.match(a.body, /https:\/\/r2\.test\/cards\/%E8%A6%8B%E6%9C%AC\.jpg/);
  assert.doesNotMatch(a.body, /secret\.png/);
  const draft = await get(makeApp({ image: { title: '下書きの題', status: 'draft' } }), `/gallery/${ID}`, { 'user-agent': 'Twitterbot/1.0' });
  assert.doesNotMatch(draft.body, /下書きの題/);
});

test('LINE や Pinterest のアプリ内ブラウザは人として扱う', async () => {
  for (const ua of [`${BROWSER} Line/14.0.0`, `${BROWSER} [Pinterest/Android]`]) {
    const r = await get(makeApp(), `/gallery/${ID}`, { 'user-agent': ua });
    assert.equal(r.status, 302, ua);
  }
});

test('ロボットは閲覧数に数えない', () => {
  const req = (ua) => ({ headers: { 'user-agent': ua } });
  assert.equal(isBotRequest(req(GOOGLE)), true);
  assert.equal(isBotRequest(req('Mozilla/5.0 (compatible; AhrefsBot/7.0)')), true);
  assert.equal(isBotRequest(req(BROWSER)), false);
});

test('サイトマップに一覧・シリーズ・1枚ずつが画像つきで入る', () => {
  const images = [
    { _id: 'b', r2Key: '見本/b.png', r2Url: 'https://r2.test/見本/b.png', uploadDate: new Date('2026-11-29T00:00:00Z') },
    { _id: 'a', r2Key: 'a.png', r2Url: 'https://r2.test/a.png?x=1&y=2', uploadDate: new Date('2026-11-01T00:00:00Z') },
  ];
  const xml = sitemapXml(galleryUrls('https://example.test', images));
  assert.match(xml, /<loc>https:\/\/example\.test\/gallery<\/loc>/);
  assert.match(xml, /gallery\/series\/%E8%A6%8B%E6%9C%AC</);
  assert.match(xml, /gallery\/series\/%E3%81%9D%E3%81%AE%E4%BB%96</);
  assert.match(xml, /<loc>https:\/\/example\.test\/gallery\/b<\/loc>/);
  assert.match(xml, /<image:loc>https:\/\/r2\.test\/%E8%A6%8B%E6%9C%AC\/b\.png<\/image:loc>/);
  assert.match(xml, /x=1&amp;y=2/);
  assert.deepEqual(galleryUrls('https://example.test', []), []);
});
