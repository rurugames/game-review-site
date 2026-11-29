/**
 * 検索ロボットと、SNS のリンクカードを作る仕組みへの対応（2026-11-29）。
 * 人への年齢確認（adultGate）は変えない。
 *
 * - 検索ロボット（Google・Bing）: **本物と確かめられたものだけ** 年齢確認を通す（Google の成人向けサイトの指針）。
 *   名乗り（User-Agent）は誰でも書けるので、IP の逆引き → 正引きで確かめる。ロボットには人と同じページを見せる
 *   （広告は出さない。isAdultConfirmed は false のまま）
 * - SNS のカード（X・Discord・LINE など）: 本文は見せず、題名・説明・**露骨でない絵**だけのページを返す
 * - SEARCH_BOT_ACCESS=0 で検索ロボットを通すのをやめられる（通信量が増えて困るとき）
 */
const dns = require('dns').promises;
const net = require('net');

const SEARCH_UA = /Googlebot|Google-InspectionTool|bingbot/i;
const CARD_UA = /Twitterbot|facebookexternalhit|line-poker|Discordbot|Slackbot|SummalyBot|Mastodon\/|Cardyb|TelegramBot|Pinterestbot|LinkedInBot/i;
const ANY_BOT_UA = /bot\b|crawler|spider|slurp|facebookexternalhit|line-poker|Google-InspectionTool|Cardyb|Mastodon\//i;
// googleusercontent.com は借りたサーバーにも付くので入れない
const SEARCH_HOST = /\.(googlebot\.com|google\.com|search\.msn\.com)$/;

const userAgent = (req) => String((req.headers && req.headers['user-agent']) || '');
/** 閲覧数に数えない相手（ロボット全般） */
const isBotRequest = (req) => ANY_BOT_UA.test(userAgent(req));

function normalizeIp(ip) {
  const s = String(ip || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
  return net.isIP(s) ? s : '';
}

/**
 * 相手の IP。Render の手前の Cloudflare が付ける見出しを優先する。
 * X-Forwarded-For の先頭は相手が書き換えられるが、偽っても「年齢確認の ボタンを押さずに見られる」だけで、
 * しかも逆引きで本物の検索ロボットの IP と確かめる必要がある（本物の IP を書けば通ってしまう点だけは残る）
 */
function clientIp(req) {
  const h = req.headers || {};
  const xff = String(h['x-forwarded-for'] || '').split(',')[0];
  return normalizeIp(h['cf-connecting-ip']) || normalizeIp(h['true-client-ip']) || normalizeIp(xff)
    || normalizeIp(req.socket && req.socket.remoteAddress);
}

function sameAddress(address, ip) {
  const a = normalizeIp(address);
  if (!a) return false;
  const list = new net.BlockList();                       // IPv6 の書き方の違いをそろえて比べる
  list.addAddress(a, net.isIPv6(a) ? 'ipv6' : 'ipv4');
  return list.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
}

/** IP が本物の検索ロボットのものか（逆引きの名前が検索会社のもので、その名前の正引きが同じ IP）。結果は覚える */
function createSearchBotVerifier({
  reverse = (ip) => dns.reverse(ip),
  lookup = (host) => dns.lookup(host, { all: true }),
  ttlMs = 6 * 60 * 60 * 1000, failTtlMs = 5 * 60 * 1000, timeoutMs = 3000, max = 1000, now = Date.now,
} = {}) {
  const cache = new Map();
  async function check(ip) {
    for (const name of await reverse(ip)) {
      const host = String(name).toLowerCase().replace(/\.$/, '');
      if (!SEARCH_HOST.test(host)) continue;
      if ((await lookup(host)).some((a) => sameAddress(a.address, ip))) return true;
    }
    return false;
  }
  return async function verify(rawIp) {
    const ip = normalizeIp(rawIp);
    if (!ip) return false;
    const hit = cache.get(ip);
    if (hit && hit.until > now()) return hit.ok;
    let timer;
    let ok = false;
    try {
      ok = await Promise.race([check(ip), new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
    } catch (_) {
      ok = false;
    } finally {
      clearTimeout(timer);
    }
    if (cache.size >= max) cache.delete(cache.keys().next().value);
    cache.set(ip, { ok, until: now() + (ok ? ttlMs : failTtlMs) });
    return ok;
  };
}

/** 本物の検索ロボットなら req.verifiedSearchBot を立てる（adultGate がこれを見て通す） */
function searchBotAccess({ verify = createSearchBotVerifier(), enabled = process.env.SEARCH_BOT_ACCESS !== '0', log = console.log } = {}) {
  let logged = 0;
  return async (req, res, next) => {
    try {
      if (enabled && (req.method === 'GET' || req.method === 'HEAD') && SEARCH_UA.test(userAgent(req))) {
        const ip = clientIp(req);
        if (await verify(ip)) req.verifiedSearchBot = true;
        else if (logged < 20) { logged += 1; log(`[bot] 検索ロボットと確かめられませんでした ip=${ip}`); }   // 公開後の確認用
      }
    } catch (_) { /* 確かめられなければ、ふつうの相手として扱う */ }
    next();
  };
}

/**
 * SNS のカードを作る相手には、題名・説明・絵だけのページを返す。
 * findImage(id) はギャラリーの1枚（閲覧数は増やさない）。絵は cardUrl（隠した版）か、サイトの看板の絵。原画は出さない
 */
function socialCard({ findImage, defaultImage = '/images/og-card.png' }) {
  return async (req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !CARD_UA.test(userAgent(req))) return next();
    const path = String(req.path || '/');
    if (path.startsWith('/adult') || path.startsWith('/auth')) return next();
    let image = null;
    const m = /^\/gallery\/([0-9a-f]{24})\/?$/i.exec(path);
    if (m) {
      try { image = await findImage(m[1]); } catch (_) { image = null; }
      if (image && image.status && image.status !== 'published') image = null;
    }
    const siteUrl = res.locals.siteUrl || '';
    const abs = (u) => (/^https?:\/\//i.test(u) ? u : `${siteUrl}${u}`);
    res.set('Cache-Control', 'public, max-age=3600');
    res.set('Vary', 'User-Agent');
    res.render('bot-card', {
      layout: false,
      cardTitle: image ? `${image.title} - R18Hub` : 'R18Hub',
      cardDescription: image ? (String(image.description || '').slice(0, 120) || '成人向けのイラストです。閲覧には年齢確認があります。')
        : (res.locals.metaDescription || ''),
      cardImage: abs((image && image.cardUrl) ? encodeURI(image.cardUrl) : defaultImage),
      cardUrl: abs(encodeURI(path)),
    });
  };
}

module.exports = { searchBotAccess, createSearchBotVerifier, socialCard, clientIp, isBotRequest, SEARCH_UA, CARD_UA };
