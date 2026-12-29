const express = require('express');
const router = express.Router();
const Article = require('../models/Article');
const path = require('path');
const ejs = require('ejs');
const mongoose = require('mongoose');
const Setting = require('../models/Setting');
const youtubeApi = require('../services/youtubeDataApiService');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const RelatedClick = require('../models/RelatedClick');
const RelatedImpression = require('../models/RelatedImpression');
const DailyArticleView = require('../models/DailyArticleView');
const DailyArticleReferrer = require('../models/DailyArticleReferrer');
const Comment = require('../models/Comment');
const Review = require('../models/Review');
const AdTag = require('../models/AdTag');
const GalleryImage = require('../models/GalleryImage');
const Product = require('../models/Product');
// 商品レビューの公開停止（server.js と同じ判定）
const productsDisabled = process.env.EMERGENCY_DISABLE_PUBLIC_PRODUCTS !== '0';
const { isAdminEmail } = require('../lib/admin');


// キャッシュ設定
const { ensureAdmin } = require('../middleware/auth');

// Review ranking cache (in-memory)
const REVIEW_RANKING_TTL_MS = 10 * 60 * 1000;
let reviewRankingCache = {
  ts: 0,
  monthKey: '',
  monthLabel: '',
  monthlyBest: [],
  hiddenGems: [],
  controversial: [],
  globalAvg: 4.0,
};

function getJstMonthRange(now = new Date()) {
  const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
  const jst = new Date(now.getTime() + JST_OFFSET_MS);
  const y = jst.getUTCFullYear();
  const m0 = jst.getUTCMonth(); // 0-11
  const startUtc = new Date(Date.UTC(y, m0, 1) - JST_OFFSET_MS);
  const endUtc = new Date(Date.UTC(y, m0 + 1, 1) - JST_OFFSET_MS);
  const monthKey = `${y}-${String(m0 + 1).padStart(2, '0')}`;
  const monthLabel = `${y}年${String(m0 + 1).padStart(2, '0')}月`;
  return { startUtc, endUtc, monthKey, monthLabel };
}

async function getGlobalReviewAvg() {
  try {
    const rows = await Review.aggregate([{ $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } }]);
    const avg = rows && rows[0] && Number.isFinite(rows[0].avg) ? Number(rows[0].avg) : 4.0;
    return avg;
  } catch (_) {
    return 4.0;
  }
}

function bayesScore({ v, R, C, m = 10 }) {
  const vv = Number(v) || 0;
  const r = Number(R);
  const c = Number(C);
  if (!(vv > 0) || !Number.isFinite(r) || !Number.isFinite(c)) return Number.isFinite(c) ? c : null;
  return ((vv / (vv + m)) * r) + ((m / (vv + m)) * c);
}

async function computeReviewRankings() {
  const now = Date.now();
  const { startUtc, endUtc, monthKey, monthLabel } = getJstMonthRange(new Date(now));
  if (reviewRankingCache && (now - reviewRankingCache.ts) < REVIEW_RANKING_TTL_MS && reviewRankingCache.monthKey === monthKey) {
    return reviewRankingCache;
  }

  const C = await getGlobalReviewAvg();

  // 今月発売の作品（published）
  const monthArticles = await Article.find({
    status: 'published',
    releaseDate: { $gte: startUtc, $lt: endUtc },
  })
    .select('_id title gameTitle genre imageUrl releaseDate affiliateLink')
    .lean();
  const monthIds = (monthArticles || []).map((a) => a && a._id).filter(Boolean);
  const monthById = new Map((monthArticles || []).map((a) => [String(a._id), a]));

  // 今月の買ってよかった（ベイズ補正 + 件数優先）
  let monthlyBest = [];
  if (monthIds.length > 0) {
    const rows = await Review.aggregate([
      { $match: { article: { $in: monthIds } } },
      { $group: { _id: '$article', count: { $sum: 1 }, avg: { $avg: '$rating' } } },
    ]);

    monthlyBest = (rows || [])
      .map((r) => {
        const id = String(r._id);
        const a = monthById.get(id);
        if (!a) return null;
        const v = Number(r.count) || 0;
        const R = Number(r.avg);
        const score = bayesScore({ v, R, C, m: 10 });
        return {
          article: a,
          count: v,
          avg: Number.isFinite(R) ? R : null,
          score,
        };
      })
      .filter(Boolean)
      .sort((x, y) => (Number(y.score) - Number(x.score)) || (Number(y.count) - Number(x.count)) || String(x.article._id).localeCompare(String(y.article._id)))
      .slice(0, 10);
  }

  // 隠れ名作: 件数少なめ（1〜3）で平均が高い
  const hiddenRows = await Review.aggregate([
    { $group: { _id: '$article', count: { $sum: 1 }, avg: { $avg: '$rating' } } },
    { $match: { count: { $gte: 1, $lte: 3 }, avg: { $gte: 4.5 } } },
    { $sort: { avg: -1, count: -1, _id: 1 } },
    { $limit: 30 },
  ]);
  const hiddenIds = (hiddenRows || []).map((r) => r && r._id).filter(Boolean);
  const hiddenArticles = hiddenIds.length
    ? await Article.find({ _id: { $in: hiddenIds }, status: 'published' }).select('_id title gameTitle genre imageUrl releaseDate affiliateLink').lean()
    : [];
  const hiddenById = new Map((hiddenArticles || []).map((a) => [String(a._id), a]));
  const hiddenGems = (hiddenRows || [])
    .map((r) => {
      const a = hiddenById.get(String(r._id));
      if (!a) return null;
      return { article: a, count: Number(r.count) || 0, avg: Number(r.avg) || 0 };
    })
    .filter(Boolean)
    .slice(0, 10);

  // 賛否割れ: ばらつきが大きい（stddev）かつ件数がある程度
  const contRows = await Review.aggregate([
    { $group: { _id: '$article', count: { $sum: 1 }, avg: { $avg: '$rating' }, stddev: { $stdDevPop: '$rating' } } },
    { $match: { count: { $gte: 5 }, stddev: { $gte: 1.0 } } },
    { $sort: { stddev: -1, count: -1, _id: 1 } },
    { $limit: 30 },
  ]);
  const contIds = (contRows || []).map((r) => r && r._id).filter(Boolean);
  const contArticles = contIds.length
    ? await Article.find({ _id: { $in: contIds }, status: 'published' }).select('_id title gameTitle genre imageUrl releaseDate affiliateLink').lean()
    : [];
  const contById = new Map((contArticles || []).map((a) => [String(a._id), a]));
  const controversial = (contRows || [])
    .map((r) => {
      const a = contById.get(String(r._id));
      if (!a) return null;
      return { article: a, count: Number(r.count) || 0, avg: Number(r.avg) || 0, stddev: Number(r.stddev) || 0 };
    })
    .filter(Boolean)
    .slice(0, 10);

  reviewRankingCache = {
    ts: now,
    monthKey,
    monthLabel,
    monthlyBest,
    hiddenGems,
    controversial,
    globalAvg: C,
  };

  return reviewRankingCache;
}

// Contact form (simple in-memory rate limit)
const contactRate = new Map();
const contactCooldown = new Map();
const contactDedupe = new Map();
const contactInFlight = new Map();
const CONTACT_RATE_WINDOW_MS = 10 * 60 * 1000;
const CONTACT_RATE_MAX = 5;
// fixed anti-spam timings
// - same IP+email: cannot send again within 10 minutes
// - same content (IP+email+subject+message): cannot send again within 1 hour
const CONTACT_COOLDOWN_MS = 10 * 60 * 1000;
const CONTACT_DEDUPE_WINDOW_MS = 60 * 60 * 1000;
// in-flight suppression: prevent double-submit while SMTP is processing
const CONTACT_INFLIGHT_TTL_MS = 2 * 60 * 1000;

function getClientIp(req) {
  try {
    const xf = req.headers['x-forwarded-for'];
    if (xf && typeof xf === 'string') return xf.split(',')[0].trim();
    if (Array.isArray(xf) && xf[0]) return String(xf[0]).trim();
  } catch (_) {}
  return (req.ip || req.connection?.remoteAddress || '').toString();
}

function isRateLimited(key, now = Date.now()) {
  const rec = contactRate.get(key);
  if (!rec) {
    contactRate.set(key, { count: 1, start: now });
    return false;
  }
  if (now - rec.start > CONTACT_RATE_WINDOW_MS) {
    contactRate.set(key, { count: 1, start: now });
    return false;
  }
  rec.count += 1;
  contactRate.set(key, rec);
  return rec.count > CONTACT_RATE_MAX;
}

function isCoolingDown(key, now = Date.now()) {
  if (CONTACT_COOLDOWN_MS <= 0) return false;
  const last = contactCooldown.get(key);
  if (!last) return false;
  return (now - last) < CONTACT_COOLDOWN_MS;
}

function markSent(key, now = Date.now()) {
  contactCooldown.set(key, now);
}

function makeDedupeKey(ip, email, subject, message) {
  const raw = `${ip}\n${email}\n${subject}\n${message}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function isDuplicateSubmission(key, now = Date.now()) {
  if (CONTACT_DEDUPE_WINDOW_MS <= 0) return false;
  const last = contactDedupe.get(key);
  if (!last) return false;
  return (now - last) < CONTACT_DEDUPE_WINDOW_MS;
}

function markDuplicateSubmission(key, now = Date.now()) {
  contactDedupe.set(key, now);
}

function isInFlight(key, now = Date.now()) {
  const ts = contactInFlight.get(key);
  if (!ts) return false;
  if (CONTACT_INFLIGHT_TTL_MS > 0 && (now - ts) > CONTACT_INFLIGHT_TTL_MS) {
    contactInFlight.delete(key);
    return false;
  }
  return true;
}

function markInFlight(key, now = Date.now()) {
  contactInFlight.set(key, now);
}

function clearInFlight(key) {
  contactInFlight.delete(key);
}

function sanitizeSingleLine(value, maxLen) {
  return String(value || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeMultiline(value, maxLen) {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim()
    .slice(0, maxLen);
}

function createMailTransport() {
  const smtpUrl = (process.env.SMTP_URL || '').trim();
  if (smtpUrl) {
    return nodemailer.createTransport(smtpUrl);
  }
  const host = (process.env.SMTP_HOST || '').trim();
  if (!host) return null;
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();

  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: user && pass ? { user, pass } : undefined,
  });
}

// ホームページ
router.get('/', async (req, res) => {
  try {
    let topAd = await AdTag.findOne({ keyword: 'top_page' });
    if (!topAd || !topAd.isActive) {
      topAd = await AdTag.findOne({ keyword: 'default' });
    }
    const adTag = topAd && topAd.isActive ? topAd.adHtml : '';

    const disablePublicArticles = process.env.EMERGENCY_DISABLE_PUBLIC_ARTICLES !== '0';
    const articles = disablePublicArticles
      ? []
      : await Article.find({ status: 'published' })
        .populate('author')
        .sort({ releaseDate: -1, createdAt: -1, _id: -1 })
        .limit(20)
        .allowDiskUse(true)
        .lean();
    const latestGalleryImages = process.env.EMERGENCY_DISABLE_PUBLIC_GALLERY === '1'
      ? []
      : await GalleryImage.find({ status: 'published' })
          .sort({ uploadDate: -1, _id: -1 })
          .limit(16)
          .select('title r2Url r2Key')
          .lean();
    // いいねランキング（画像／GIF のTOP10。いいね数が多い順、同数は閲覧数順。まだ誰もいいねしていない間も、閲覧数順で表示する）
    const galleryDisabled = process.env.EMERGENCY_DISABLE_PUBLIC_GALLERY === '1';
    const likeRanking = async (isGif) => galleryDisabled ? [] : GalleryImage.aggregate([
      { $match: { status: 'published', r2Key: isGif ? { $regex: /\.gif$/i } : { $not: /\.gif$/i } } },
      { $addFields: { likeCount: { $size: { $ifNull: ['$likes', []] } } } },
      { $sort: { likeCount: -1, views: -1, uploadDate: -1, _id: -1 } },
      { $limit: 10 },
      { $project: { title: 1, r2Url: 1, r2Key: 1, likes: 1, views: 1 } },
    ]);
    const [imageLikeRanking, gifLikeRanking] = await Promise.all([likeRanking(false), likeRanking(true)]);

    // YouTube Data API v3
    const youtubeChannelId = process.env.YOUTUBE_CHANNEL_ID || '';
    const youtubeRecommendedPlaylistId = process.env.YOUTUBE_RECOMMENDED_PLAYLIST_ID || '';
    let latestVideos = [];
    let recommendedVideos = [];

    try {
      // APIキーが無い場合はサービスが例外を投げるので握りつぶしてスキップ
      if (youtubeChannelId) {
        latestVideos = await youtubeApi.fetchLatestVideosByChannel(youtubeChannelId, { limit: 5 });
      }
      if (youtubeRecommendedPlaylistId) {
        // 重複除外があるので少し多めに取得
        recommendedVideos = await youtubeApi.fetchVideosByPlaylist(youtubeRecommendedPlaylistId, { limit: 25 });
      } else {
        // プレイリスト未指定時はチャンネル内の人気順をおすすめとして使う
        recommendedVideos = youtubeChannelId
          ? await youtubeApi.fetchPopularVideosByChannel(youtubeChannelId, { limit: 25 })
          : [];
      }

      // 新着とおすすめの重複を除外
      const latestIds = new Set((latestVideos || []).map((v) => v && v.id).filter(Boolean));
      recommendedVideos = (recommendedVideos || []).filter((v) => v && v.id && !latestIds.has(v.id)).slice(0, 5);
    } catch (e) {
      latestVideos = [];
      recommendedVideos = [];
      try {
        if (e && e.code === 'YOUTUBE_API_KEY_MISSING') {
          console.warn('YouTube disabled: missing YOUTUBE_API_KEY');
        } else {
          console.warn('YouTube API fetch failed:', {
            message: e && e.message ? e.message : String(e),
            code: e && e.code ? e.code : null,
            httpStatus: e && e.httpStatus ? e.httpStatus : null,
            youtubeStatus: e && e.youtubeStatus ? e.youtubeStatus : null,
            youtubeReason: e && e.youtubeReason ? e.youtubeReason : null,
          });
        }
      } catch (_) {}
    }
    
    
    
    const heroHtml = `
      <div class="hero">
        <h1>✨ (R18)PC同人ゲームレビューサイト ✨</h1>
        <p>最新の同人PCゲーム情報・攻略・レビューをチェック！</p>
      </div>
    `;

    // 短評レビューランキング（トップに少しだけ表示）
    let reviewMonthlyBest = [];
    try {
      const rr = await computeReviewRankings();
      reviewMonthlyBest = (rr.monthlyBest || []).slice(0, 5);
    } catch (e) {
      reviewMonthlyBest = [];
      try { console.warn('review ranking compute failed (home):', e && e.message ? e.message : String(e)); } catch (_) {}
    }

    let latestProducts = [];
    try {
      if (!productsDisabled) latestProducts = await Product.find({ status: 'published' })
        .sort({ createdAt: -1 })
        .limit(4)
        .lean();
    } catch (e) { latestProducts = []; }

    let latestFreeVideos = [];
    try {
      const FreeVideo = require('../models/FreeVideo');
      latestFreeVideos = await FreeVideo.find({ status: 'published' })
        .sort({ createdAt: -1 })
        .limit(5)
        .lean();
    } catch (e) { latestFreeVideos = []; }

    res.render('index', {
      title: 'トップ',
      isHome: true,
      metaDescription: '成人向け同人PCゲームの最新記事・人気ランキング・おすすめ動画をまとめてチェックできます。',
      articles,
      latestGalleryImages,
      imageLikeRanking,
      gifLikeRanking,
      heroHtml,
      reviewMonthlyBest,
      latestProducts,
      latestFreeVideos,
      latestVideos,
      recommendedVideos,
      youtubeChannelId,
      adTag,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('サーバーエラーが発生しました');
  }
});

// みんなの評価（短評レビュー）ランキング
router.get('/review-ranking', async (req, res) => {
  try {
    const rr = await computeReviewRankings();

    res.render('reviewRanking', {
      title: 'みんなの評価',
      metaDescription: 'サイト内の短評レビュー（★1〜5）を集計して、今月の高評価・隠れ名作・賛否割れ作品をまとめて表示します。',
      monthLabel: rr.monthLabel,
      monthlyBest: rr.monthlyBest,
      hiddenGems: rr.hiddenGems,
      controversial: rr.controversial,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('サーバーエラーが発生しました');
  }
});

// Help page
router.get('/help', function(req, res, next) {
  res.render('help', { title: 'ヘルプ' });
});

// Updates page
router.get('/updates', function(req, res) {
  res.render('updates', {
    title: 'お知らせ',
    metaDescription: 'R18Hub の更新履歴と運用上のお知らせを掲載しています。',
  });
});

// Contact page
router.get('/contact', function(req, res) {
  const sent = String(req.query.sent || '') === '1';
  res.render('contact', {
    title: 'お問い合わせ',
    sent,
    error: null,
    form: null,
  });
});

router.post('/contact', async function(req, res) {
  const ip = getClientIp(req);
  const now = Date.now();

  // spam対策: honeypot / レート制限
  const company = String((req.body && req.body.company) || '').trim();
  if (company) {
    return res.redirect('/contact?sent=1');
  }
  if (isRateLimited(ip, now)) {
    return res.status(429).render('contact', {
      title: 'お問い合わせ',
      sent: false,
      error: '送信回数が多すぎます。時間をおいて再度お試しください。',
      form: {
        name: sanitizeSingleLine(req.body?.name, 80),
        email: sanitizeSingleLine(req.body?.email, 120),
        subject: sanitizeSingleLine(req.body?.subject, 120),
        message: sanitizeMultiline(req.body?.message, 4000),
      },
    });
  }

  const name = sanitizeSingleLine(req.body?.name, 80);
  const email = sanitizeSingleLine(req.body?.email, 120);
  const subject = sanitizeSingleLine(req.body?.subject, 120);
  const message = sanitizeMultiline(req.body?.message, 4000);

  // クールダウン（IP+メールの組み合わせ）
  const coolKey = `${ip}|${email}`;
  if (email && isCoolingDown(coolKey, now)) {
    return res.status(429).render('contact', {
      title: 'お問い合わせ',
      sent: false,
      error: '短時間に連続送信できません。少し時間をおいて再度お試しください。',
      form: { name, email, subject, message },
    });
  }

  // 同一内容の重複送信抑止（連打/再送対策）
  const dedupeKey = makeDedupeKey(ip, email, subject, message);
  if (isDuplicateSubmission(dedupeKey, now)) {
    // 既に送信済み扱いでメールは送らず、UXは成功に寄せる
    return res.redirect('/contact?sent=1');
  }

  // 送信処理中の二重送信を防止
  const inflightKey = `${coolKey}|${dedupeKey}`;
  if (isInFlight(inflightKey, now)) {
    return res.status(429).render('contact', {
      title: 'お問い合わせ',
      sent: false,
      error: '送信処理中です。少し時間をおいて再度お試しください。',
      form: { name, email, subject, message },
    });
  }
  markInFlight(inflightKey, now);

  if (!name || !email || !subject || !message) {
    return res.status(400).render('contact', {
      title: 'お問い合わせ',
      sent: false,
      error: '必須項目を入力してください。',
      form: { name, email, subject, message },
    });
  }

  const to = sanitizeSingleLine(process.env.CONTACT_TO_EMAIL, 200);
  const from = sanitizeSingleLine(process.env.CONTACT_FROM_EMAIL || process.env.SMTP_USER, 200);

  if (!to) {
    return res.status(500).render('contact', {
      title: 'お問い合わせ',
      sent: false,
      error: '現在お問い合わせフォームは利用できません。時間をおいて再度お試しください。',
      form: { name, email, subject, message },
    });
  }

  const transporter = createMailTransport();
  if (!transporter) {
    return res.status(500).render('contact', {
      title: 'お問い合わせ',
      sent: false,
      error: '現在お問い合わせフォームは利用できません。時間をおいて再度お試しください。',
      form: { name, email, subject, message },
    });
  }

  try {
    const ua = sanitizeSingleLine(req.headers['user-agent'], 300);
    const text = [
      'お問い合わせフォームからの送信',
      '',
      `お名前: ${name}`,
      `返信先: ${email}`,
      `件名: ${subject}`,
      '',
      '内容:',
      message,
      '',
      `IP: ${ip}`,
      `UA: ${ua}`,
      `Time: ${new Date().toISOString()}`,
    ].join('\n');

    await transporter.sendMail({
      to,
      from: from || to,
      replyTo: email,
      subject: `[Contact] ${subject}`,
      text,
    });

    // success: mark cooldown + dedupe
    try { markSent(coolKey, now); } catch (_) {}
    try { markDuplicateSubmission(dedupeKey, now); } catch (_) {}

    return res.redirect('/contact?sent=1');
  } catch (e) {
    console.error('Contact mail send failed:', e);
    return res.status(500).render('contact', {
      title: 'お問い合わせ',
      sent: false,
      error: '送信に失敗しました。時間をおいて再度お試しください。',
      form: { name, email, subject, message },
    });
  } finally {
    try { clearInFlight(inflightKey); } catch (_) {}
  }
});

// 管理用: 商品レビュー管理ページ
router.get('/admin/products', ensureAdmin, async (req, res) => {
  try {
    const products = await Product.find().sort({ createdAt: -1 }).lean();
    res.render('admin/products', { title: '商品レビュー管理', products });
  } catch (e) {
    console.error('商品レビュー管理ページ取得エラー:', e);
    res.status(500).send('取得に失敗しました');
  }
});

// 管理用: 無料動画管理ページ
router.get('/admin/free-videos', ensureAdmin, async (req, res) => {
  try {
    const FreeVideo = require('../models/FreeVideo');
    const videos = await FreeVideo.find().sort({ createdAt: -1 }).lean();
    res.render('admin/free-videos', { title: '無料動画管理', videos });
  } catch (e) {
    console.error('無料動画管理ページ取得エラー:', e);
    res.status(500).send('取得に失敗しました');
  }
});

// 検索ページ
router.get('/search', async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    const genre = (req.query.genre || '').trim();
    const minPrice = req.query.minPrice ? Number(req.query.minPrice) : null;
    const maxPrice = req.query.maxPrice ? Number(req.query.maxPrice) : null;
    const fromDate = req.query.fromDate ? new Date(req.query.fromDate) : null;
    const toDate = req.query.toDate ? new Date(req.query.toDate) : null;

    // 検索ワークフロー: 1) Article は $text 検索（インデックスを使用）+ フィルタ、2) ranking（games）はローカルフィルタ
    const articlesQuery = { status: 'published' };
    let projection = {};
    let sort = { createdAt: -1 };

    if (q) {
      // $text 検索を利用
      articlesQuery.$text = { $search: q };
      // NOTE: projection を指定すると指定フィールド以外が返らないため、表示/ハイライトに必要な項目も含める
      projection = {
        score: { $meta: 'textScore' },
        title: 1,
        gameTitle: 1,
        imageUrl: 1,
        featuredImage: 1,
        description: 1,
        excerpt: 1,
        content: 1,
        tags: 1,
        genre: 1,
        developer: 1,
        platform: 1,
        releaseDate: 1,
        createdAt: 1,
      };
      sort = { score: { $meta: 'textScore' }, createdAt: -1 };
    }

    if (genre) {
      articlesQuery.genre = genre;
    }

    if (fromDate || toDate) {
      articlesQuery.releaseDate = {};
      if (fromDate) articlesQuery.releaseDate.$gte = fromDate;
      if (toDate) articlesQuery.releaseDate.$lte = toDate;
    }

    // 公開記事が停止中は記事を検索対象から外す（商品・無料動画を検索する）
    const articlesDisabled = process.env.EMERGENCY_DISABLE_PUBLIC_ARTICLES !== '0';
    let articles = articlesDisabled
      ? []
      : await Article.find(articlesQuery, projection)
          .sort(sort)
          .limit(50)
          .allowDiskUse(true)
          .lean();

    // 商品・無料動画の検索（部分一致。価格・リリース日の項目は持たないため絞り込みはジャンルのみ）
    const FreeVideo = require('../models/FreeVideo');
    let products = [];
    let freeVideos = [];
    if (q || genre) {
      const re = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
      const pQuery = { status: 'published' };
      if (re) pQuery.$or = [{ title: re }, { body: re }, { genre: re }];
      if (genre) pQuery.genre = genre;
      if (!productsDisabled) products = await Product.find(pQuery).sort({ createdAt: -1 }).limit(50).lean();
      if (!genre) {
        const fQuery = { status: 'published' };
        if (re) fQuery.$or = [{ title: re }, { description: re }, { maker: re }, { series: re }, { tags: re }, { actress: re }];
        freeVideos = await FreeVideo.find(fQuery).sort({ createdAt: -1 }).limit(50).lean();
      }
    }

    // 提供するジャンル一覧（フィルタUI用）
    let genres = [];
    try {
      genres = productsDisabled ? [] : await Product.distinct('genre', { status: 'published' });
      genres = genres.filter(Boolean).sort();
    } catch (e) {
      console.error('ジャンル取得エラー:', e);
    }

    // ハイライト用ユーティリティ
    function escapeHtml(str) {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function makeHighlightedSnippet(text, query, maxLen = 220) {
      if (!text) return '';
      // strip HTML tags so raw tags don't appear in excerpts
      const withoutTags = String(text).replace(/<[^>]*>/g, '');
      const plain = withoutTags;
      if (!query) {
        return escapeHtml(plain.slice(0, maxLen)) + (plain.length > maxLen ? '…' : '');
      }
      const q = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(q, 'ig');
      const match = re.exec(plain);
      let start = 0;
      if (match) {
        start = Math.max(0, match.index - Math.floor(maxLen / 2));
      }
      let snippet = plain.slice(start, start + maxLen);
      snippet = escapeHtml(snippet);
      // ハイライト（<mark>）を挿入 — マッチ部分だけエスケープ済み文字列に置換
      snippet = snippet.replace(new RegExp(q, 'ig'), function(m){ return '<mark class="search-highlight">' + escapeHtml(m) + '</mark>'; });
      if (start > 0) snippet = '…' + snippet;
      if (plain.length > start + maxLen) snippet = snippet + '…';
      return snippet;
    }

    // prepare highlighted excerpts
    articles = articles.map(a => {
      const source = a.content || a.description || '';
      a._highlight = makeHighlightedSnippet(source, q);
      // Prepare safe highlighted title: strip tags, escape, then insert <mark>
      const rawTitle = String(a.title || '');
      const titlePlain = rawTitle.replace(/<[^>]*>/g, '');
      const escapedTitle = escapeHtml(titlePlain);
      if (q) {
        const qEsc = q.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&');
        const reTitle = new RegExp(qEsc, 'ig');
        a._highlightTitle = escapedTitle.replace(reTitle, m => '<mark class="search-highlight">' + escapeHtml(m) + '</mark>');
      } else {
        a._highlightTitle = escapedTitle;
      }
      return a;
    });

    const games = [];

    const total = articles.length + games.length + products.length + freeVideos.length;
    res.render('search', { query: q, articles, games, products, freeVideos, total, filters: { genre, minPrice, maxPrice, fromDate: req.query.fromDate || '', toDate: req.query.toDate || '' }, genres });
  } catch (err) {
    console.error(err);
    res.status(500).send('サーバーエラーが発生しました');
  }
});

// 認証チェックミドルウェア
function ensureAuth(req, res, next) {
  if (req.isAuthenticated()) {
    return next();
  }
  res.redirect('/');
}

module.exports = router;
