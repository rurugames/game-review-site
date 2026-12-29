require('dotenv').config();
const express = require('express');
const expressLayouts = require('express-ejs-layouts');
const session = require('express-session');
const { MongoStore } = require('connect-mongo');
const passport = require('passport');
const mongoose = require('mongoose');
const methodOverride = require('method-override');
const path = require('path');
const axios = require('axios');
const packageJson = require('./package.json');
const Article = require('./models/Article');
const Comment = require('./models/Comment');
const { createTrafficMonitor } = require('./lib/trafficMonitor');
const { requireSiteAdultConfirmation } = require('./middleware/adultGate');
const { searchBotAccess, socialCard } = require('./middleware/botAccess');
const GalleryImage = require('./models/GalleryImage');
const { galleryUrls, sitemapXml, MAX_IMAGES } = require('./lib/gallerySitemap');

// Debug helper: find unexpected process exits (set DEBUG_PROCESS_EXIT=1)
if (process.env.DEBUG_PROCESS_EXIT === '1') {
  const originalExit = process.exit.bind(process);
  process.exit = (code) => {
    try {
      const err = new Error('process.exit called');
      console.error('process.exit called with code=', code);
      console.error(err && err.stack ? err.stack : err);
    } catch (_) {}
    return originalExit(code);
  };

  try {
    console.error('[exit-debug] enabled pid=', process.pid, 'node=', process.version, 'platform=', process.platform);
  } catch (_) {}

  try {
    process.on('beforeExit', (code) => {
      try {
        const err = new Error('beforeExit');
        console.error('[exit-debug] beforeExit code=', code);
        console.error(err && err.stack ? err.stack : err);
      } catch (_) {}
    });

    process.on('exit', (code) => {
      try {
        console.error('[exit-debug] exit code=', code);
      } catch (_) {}
    });

    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];
    for (const sig of signals) {
      try {
        process.on(sig, () => {
          try {
            const err = new Error('signal ' + sig);
            console.error('[exit-debug] received', sig);
            console.error(err && err.stack ? err.stack : err);
          } catch (_) {}
          // Keep default behavior: terminate after logging
          try { originalExit(0); } catch (_) {}
        });
      } catch (_) {
        // ignore unsupported signals
      }
    }
  } catch (_) {}
}

const app = express();
const PORT = process.env.PORT || 3000;
const ASSET_VERSION = String(process.env.ASSET_VERSION || packageJson.version || '1').trim();
const DISABLE_PUBLIC_ARTICLES = process.env.EMERGENCY_DISABLE_PUBLIC_ARTICLES !== '0';
// 商品レビューの非公開スイッチ（既定で非公開。再公開するには EMERGENCY_DISABLE_PUBLIC_PRODUCTS=0）。管理用の登録・編集は使える
const DISABLE_PUBLIC_PRODUCTS = process.env.EMERGENCY_DISABLE_PUBLIC_PRODUCTS !== '0';
// インコっちの非公開スイッチ（既定で非公開。再公開するには EMERGENCY_DISABLE_PUBLIC_INKOCCHI=0）
const DISABLE_PUBLIC_INKOCCHI = process.env.EMERGENCY_DISABLE_PUBLIC_INKOCCHI !== '0';
// ギャラリーの公開停止スイッチ（停止するには EMERGENCY_DISABLE_PUBLIC_GALLERY=1）。管理画面 /gallery/admin は停止中も使える
const DISABLE_PUBLIC_GALLERY = process.env.EMERGENCY_DISABLE_PUBLIC_GALLERY === '1';
const ENABLE_TRAFFIC_MONITOR = process.env.ENABLE_TRAFFIC_MONITOR !== '0';
const http = require('http');
const server = http.createServer(app);
const { ADMIN_DISPLAY_NAMES, getAdminDisplayNameByEmail, isAdminEmail } = require('./lib/admin');
const Setting = require('./models/Setting');
const trafficMonitor = ENABLE_TRAFFIC_MONITOR
  ? createTrafficMonitor({ intervalMs: Number(process.env.TRAFFIC_MONITOR_INTERVAL_MS || 60 * 1000) || 60 * 1000 })
  : null;

if (trafficMonitor) {
  trafficMonitor.installAxiosMonitor(axios);
}

// Global error handlers to help debugging startup crashes
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err && err.stack ? err.stack : err);
});

process.on('unhandledRejection', (reason, p) => {
  console.error('Unhandled Rejection at:', p, 'reason:', reason && reason.stack ? reason.stack : reason);
});

if (ENABLE_TRAFFIC_MONITOR) {
  console.log('[traffic] monitor enabled');
}

// データベース接続
mongoose.connect(process.env.MONGODB_URI)
  .then(() => {
    console.log('MongoDB接続成功');
  })
  .catch(err => console.error('MongoDB接続エラー:', err));

// Passport設定
require('./config/passport')(passport);

// ミドルウェア設定
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// Health check（keep-alive が5分おきに叩く）。セッション・Passport・アクセス集計より手前に置く（lib/healthz.js）
app.get('/healthz', require('./lib/healthz'));
app.use(expressLayouts);
app.set('layout', 'layout');
if (trafficMonitor) {
  app.use(trafficMonitor.createMiddleware());
}
app.get('/images/siteicon.png', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
  res.redirect(301, '/images/siteicon.svg');
});
app.get('/images/ruruGames.png', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
  res.redirect(301, '/images/ruruGames.svg');
});
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  maxAge: '7d',
  setHeaders: (res, filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    if (['.css', '.js', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico'].includes(ext)) {
      res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    }
  },
}));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
// フォームボディの _method フィールドで DELETE/PUT を上書き（クエリ文字列にも対応）
app.use(methodOverride(function (req, res) {
  if (req.body && typeof req.body === 'object' && '_method' in req.body) {
    const method = req.body._method;
    delete req.body._method;
    return method;
  }
}));
app.use(methodOverride('_method')); // クエリ文字列 ?_method=DELETE にも対応

// セッション設定
if (!process.env.SESSION_SECRET && process.env.NODE_ENV !== 'production') {
  process.env.SESSION_SECRET = 'dev-session-secret';
  try { console.warn('SESSION_SECRET is not set. Using a dev default (NODE_ENV!=production).'); } catch (_) {}
}

app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: MongoStore.create({
    mongoUrl: process.env.MONGODB_URI,
    ttl: 24 * 60 * 60 // 24時間（秒）
  }),
  cookie: { maxAge: 24 * 60 * 60 * 1000 } // 24時間
}));

// Passport初期化
app.use(passport.initialize());
app.use(passport.session());
async function getUnreadReplyCountForUser(userId) {
  try {
    const uid = String(userId || '').trim();
    if (!mongoose.Types.ObjectId.isValid(uid)) return 0;
    const objId = new mongoose.Types.ObjectId(uid);

    const rows = await Comment.aggregate([
      { $match: { parent: { $ne: null }, seenByParentAuthorAt: null, author: { $ne: objId } } },
      {
        $lookup: {
          from: 'comments',
          localField: 'parent',
          foreignField: '_id',
          as: 'parentDoc',
        },
      },
      { $unwind: '$parentDoc' },
      { $match: { 'parentDoc.author': objId } },
      { $count: 'count' },
    ]);
    const n = rows && rows[0] && rows[0].count ? Number(rows[0].count) : 0;
    return Number.isFinite(n) ? n : 0;
  } catch (_) {
    return 0;
  }
}

// グローバル変数設定
app.use(async (req, res, next) => {
  res.locals.user = req.user || null;
  res.locals.assetVersion = ASSET_VERSION;
  res.locals.disablePublicArticles = DISABLE_PUBLIC_ARTICLES;
  res.locals.disablePublicGallery = DISABLE_PUBLIC_GALLERY;
  res.locals.disablePublicInkocchi = DISABLE_PUBLIC_INKOCCHI;
  res.locals.disablePublicProducts = DISABLE_PUBLIC_PRODUCTS;
  res.locals.adminDisplayNames = ADMIN_DISPLAY_NAMES;
  res.locals.isAdmin = !!(req.user && isAdminEmail(req.user.email));
  if (req.user) {
    res.locals.displayName = getAdminDisplayNameByEmail(req.user.email) || req.user.displayName;
  }

  // Adult gate state (used for ads / adult-only blocks)
  try {
    res.locals.isAdultConfirmed = !!(req.session && req.session.adultConfirmed);
  } catch (_) {
    res.locals.isAdultConfirmed = false;
  }

  // 商品ジャンル判定ヘルパー（テンプレートから呼び出し可能）
  res.locals.getProductGenre = function(url) {
    if (!url) return 'その他';
    let s = url;
    try { s = decodeURIComponent(url); } catch(_) {}
    if (s.includes('/maniax/')) return 'DLsite同人ゲーム';
    if (s.includes('/pro/'))    return 'PCゲーム';
    if (s.includes('/dc/books/')) return 'FANZAブックス';
    if (s.includes('/books/'))  return '成年コミック';
    if (s.includes('fanza.com') || s.includes('dmm.co.jp')) return 'FANZA同人';
    return 'その他';
  };

  // FANZA無料動画サムネイル自動生成ヘルパー（テンプレートから呼び出し可能）
  res.locals.getFreeVideoThumbnail = function(affiliateLink) {
    if (!affiliateLink) return null;
    try {
      const urlObj = new URL(affiliateLink);
      const lurl = urlObj.searchParams.get('lurl');
      const target = lurl ? decodeURIComponent(lurl) : affiliateLink;
      const m = target.match(/\/cid=([^\/&?]+)/);
      if (m && m[1]) {
        const cid = m[1];
        return `https://pics.dmm.co.jp/digital/video/${cid}/${cid}pl.jpg`;
      }
    } catch (_) {}
    return null;
  };

  // Affiliate banner config (optional)
  res.locals.fanzaBannerUrl = String(process.env.FANZA_BANNER_URL || '').trim();
  res.locals.fanzaBannerImgUrl = String(process.env.FANZA_BANNER_IMG_URL || '').trim();
  res.locals.fanzaBannerAlt = String(process.env.FANZA_BANNER_ALT || 'FANZA').trim();

  // 未読返信通知（自分のコメントに付いた返信）
  res.locals.notificationCount = 0;
  if (req.user) {
    res.locals.notificationCount = await getUnreadReplyCountForUser(req.user.id);
  }

  // Search Console verification (HTML tag method)
  res.locals.googleSiteVerification = process.env.GOOGLE_SITE_VERIFICATION || '';

  // SEO helpers
  const rawSiteUrl = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = forwardedHost || req.get('host') || '';
  const proto = forwardedProto || req.protocol || 'http';
  const computedSiteUrl = host ? `${proto}://${host}` : '';
  const siteUrl = rawSiteUrl || computedSiteUrl;

  res.locals.siteUrl = siteUrl;
  res.locals.canonicalUrl = siteUrl ? `${siteUrl}${req.path}` : req.path;

  // Default meta (can be overridden per render)
  res.locals.metaDescription = 'R18Hubは成人向け同人ゲームのプレイ動画・FANZA無料動画・ギャラリー・ランキングをまとめて楽しめるサイトです。';
  res.locals.ogType = 'website';
  // siteicon.png は SVG へ転送されて SNS のカードに出ないので、カード用の PNG を使う
  res.locals.ogImage = siteUrl ? `${siteUrl}/images/og-card.png` : '/images/og-card.png';

  // noindex for utility/admin pages
  const p = req.path || '';
  const isNoindex =
    p.startsWith('/admin') ||
    p.startsWith('/dashboard') ||
    p.startsWith('/csv') ||
    p.startsWith('/auth') ||
    p.startsWith('/adult') ||
    p.startsWith('/out') ||
    p.startsWith('/comments') ||
    p.startsWith('/users') ||
    p.startsWith('/search') ||
    p.startsWith('/events') ||
    p === '/videos/fc2' ||
    (DISABLE_PUBLIC_ARTICLES && p === '/articles') ||
    (DISABLE_PUBLIC_GALLERY && p.startsWith('/gallery')) ||
    (DISABLE_PUBLIC_INKOCCHI && p.startsWith('/inkocchi')) ||
    (DISABLE_PUBLIC_PRODUCTS && p.startsWith('/products')) ||
    /^\/articles\/.+\/edit$/.test(p) ||
    p === '/articles/new';
  res.locals.metaRobots = isNoindex ? 'noindex,nofollow' : 'index,follow';

  next();
});

// Google Search Console verification (fallback if static file serving is unavailable)
app.get('/googlee4cfbb7a627606e5.html', (req, res) => {
  res.status(200);
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.send('google-site-verification: googlee4cfbb7a627606e5.html');
});

// robots.txt
app.get('/robots.txt', (req, res) => {
  const rawSiteUrl = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = forwardedHost || req.get('host') || '';
  const proto = forwardedProto || req.protocol || 'http';
  const siteUrl = rawSiteUrl || (host ? `${proto}://${host}` : '');

  res.type('text/plain; charset=utf-8');
  res.send([
    'User-agent: *',
    // Avoid crawling pages that are behind gates or likely to create redirect chains.
    // This helps reduce bot traffic / response counts.
    'Disallow: /adult/',
    'Disallow: /videos/fc2',
    ...(DISABLE_PUBLIC_ARTICLES ? ['Disallow: /articles'] : []),
    ...(DISABLE_PUBLIC_GALLERY ? ['Disallow: /gallery'] : []),
    ...(DISABLE_PUBLIC_INKOCCHI ? ['Disallow: /inkocchi'] : []),
    ...(DISABLE_PUBLIC_PRODUCTS ? ['Disallow: /products'] : []),
    'Allow: /',
    siteUrl ? `Sitemap: ${siteUrl}/sitemap.xml` : null,
    '',
  ].filter(Boolean).join('\n'));
});

// sitemap.xml（DB を毎回引かないように1時間覚える）
const SITEMAP_TTL_MS = 60 * 60 * 1000;
let sitemapCache = { at: 0, siteUrl: '', body: '' };
app.get('/sitemap.xml', async (req, res) => {
  const rawSiteUrl = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = forwardedHost || req.get('host') || '';
  const proto = forwardedProto || req.protocol || 'http';
  const siteUrl = rawSiteUrl || (host ? `${proto}://${host}` : '');

  if (!siteUrl) {
    return res.status(500).type('text/plain').send('SITE_URL is not configured');
  }

  try {
    if (sitemapCache.body && sitemapCache.siteUrl === siteUrl && Date.now() - sitemapCache.at < SITEMAP_TTL_MS) {
      return res.type('application/xml; charset=utf-8').send(sitemapCache.body);
    }
    // Note: Exclude gated pages like /videos/fc2 from sitemap to avoid bot crawl/redirect loops.
    const staticPaths = ['/', '/videos', '/updates', '/help', '/contact'];
    if (!DISABLE_PUBLIC_ARTICLES) {
      staticPaths.splice(2, 0, '/articles');
    }
    const urls = staticPaths.map((p) => ({ loc: `${siteUrl}${p}`, lastmod: null }));

    if (!DISABLE_PUBLIC_ARTICLES) {
      const articles = await Article.find({ status: 'published' })
        .select('_id updatedAt createdAt')
        .sort({ updatedAt: -1 })
        .limit(5000)
        .lean();

      for (const a of (articles || [])) {
        const ts = a.updatedAt || a.createdAt;
        urls.push({
          loc: `${siteUrl}/articles/${a._id}`,
          lastmod: ts ? new Date(ts).toISOString() : null,
        });
      }
    }

    let complete = true;
    try {
      const images = DISABLE_PUBLIC_GALLERY ? [] : await GalleryImage.find({ status: 'published' })
        .select('_id r2Key r2Url uploadDate')
        .sort({ uploadDate: -1 })
        .limit(MAX_IMAGES)
        .maxTimeMS(8000)
        .lean();
      urls.push(...galleryUrls(siteUrl, images));
    } catch (e) {
      complete = false;                                       // ギャラリーが読めなくても、ほかのページは返す（覚えない）
      console.error('sitemap gallery failed:', e);
    }

    const body = sitemapXml(urls);
    if (complete) sitemapCache = { at: Date.now(), siteUrl, body };
    res.type('application/xml; charset=utf-8').send(body);
  } catch (e) {
    console.error('sitemap generation failed:', e);
    res.status(500).type('text/plain').send('sitemap generation failed');
  }
});

// SNS のカードを作る相手には題名と露骨でない絵だけを返し、本物の検索ロボットは年齢確認を通す（middleware/botAccess.js）
app.use(socialCard({ findImage: (id) => GalleryImage.findOne({ _id: id, status: 'published' }).lean() }));
app.use(searchBotAccess());
app.use(requireSiteAdultConfirmation({
  allowPrefixes: ['/adult', '/auth'],
  allowPaths: ['/robots.txt', '/sitemap.xml', '/healthz', '/googlee4cfbb7a627606e5.html'],
}));

// ルート
app.use('/', require('./routes/index'));
app.use('/adult', require('./routes/adult'));
app.use('/auth', require('./routes/auth'));
app.use('/articles', require('./routes/articles'));
app.use('/videos', require('./routes/videos'));
app.use('/comments', require('./routes/comments'));
app.use('/reviews', require('./routes/reviews'));
app.use('/users', require('./routes/users'));
app.use('/events', require('./routes/events'));
app.use('/csv', require('./routes/csv'));
app.use('/out', require('./routes/out'));
app.use('/dashboard', require('./routes/dashboard'));
app.use('/gallery', (req, res, next) => {
  if (!DISABLE_PUBLIC_GALLERY || req.path === '/admin' || req.path.startsWith('/admin/')) return next();
  res.set('X-Robots-Tag', 'noindex, nofollow');
  return res.status(410).type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8">
    <meta name="robots" content="noindex,nofollow">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>ギャラリーは一時停止中です</title>
  </head>
  <body style="font-family:sans-serif;background:#0e0f12;color:#e9e8e4;display:grid;place-items:center;min-height:100vh;margin:0;">
    <main style="text-align:center;padding:1.5rem;">
      <h1 style="font-size:1.4rem;">ギャラリーは一時停止中です</h1>
      <p style="color:#8b8f9a;">再開までしばらくお待ちください。</p>
      <p><a href="/" style="color:#b9afff;">トップへ戻る</a></p>
    </main>
  </body>
</html>`);
});
app.use('/gallery', require('./routes/gallery'));
app.use('/inkocchi', (req, res, next) => {
  if (!DISABLE_PUBLIC_INKOCCHI) return next();
  res.set('X-Robots-Tag', 'noindex, nofollow');
  return res.status(410).type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8">
    <meta name="robots" content="noindex,nofollow">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>インコっちは公開を終了しました</title>
  </head>
  <body style="font-family:sans-serif;background:#0e0f12;color:#e9e8e4;display:grid;place-items:center;min-height:100vh;margin:0;">
    <main style="text-align:center;padding:1.5rem;">
      <h1 style="font-size:1.4rem;">インコっちは非公開になりました</h1>
      <p><a href="/" style="color:#b9afff;">トップへ戻る</a></p>
    </main>
  </body>
</html>`);
});
app.use('/inkocchi', require('./routes/inkocchi'));
app.use('/koma', require('./routes/koma'));
app.use('/products', (req, res, next) => {
  // 管理者の登録・編集・削除（/new, /:id/edit, POST/PUT/DELETE）は止めない。閲覧ページ（一覧・詳細）だけ止める
  const adminUse = req.method !== 'GET' || req.path === '/new' || /\/edit$/.test(req.path);
  if (!DISABLE_PUBLIC_PRODUCTS || adminUse) return next();
  res.set('X-Robots-Tag', 'noindex, nofollow');
  return res.status(410).type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8">
    <meta name="robots" content="noindex,nofollow">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>商品レビューは非公開になりました</title>
  </head>
  <body style="font-family:sans-serif;background:#0e0f12;color:#e9e8e4;display:grid;place-items:center;min-height:100vh;margin:0;">
    <main style="text-align:center;padding:1.5rem;">
      <h1 style="font-size:1.4rem;">商品レビューは非公開になりました</h1>
      <p><a href="/" style="color:#b9afff;">トップへ戻る</a></p>
    </main>
  </body>
</html>`);
});
app.use('/products', require('./routes/products'));
app.use('/free-videos', require('./routes/free-videos'));

// サーバー起動
server.listen(PORT, () => {
  console.log(`サーバーが起動しました: http://localhost:${PORT}`);
});
