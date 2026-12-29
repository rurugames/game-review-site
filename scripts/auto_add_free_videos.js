/**
 * scripts/auto_add_free_videos.js
 * DMM アフィリエイトAPI（FANZA動画の人気順）から、未登録の作品を FreeVideo に自動追加する。
 *
 * 使い方:
 *   node scripts/auto_add_free_videos.js                 # 未登録の人気作品を5件追加
 *   node scripts/auto_add_free_videos.js --limit 10      # 追加件数
 *   node scripts/auto_add_free_videos.js --dry-run       # DBに書かず、追加される予定の作品だけ表示
 *   node scripts/auto_add_free_videos.js --keyword "…"   # キーワードで絞り込み
 *
 * 必要な環境変数: MONGODB_URI / DMM_API_ID / DMM_AFFILIATE_ID（API用のアフィリエイトID。末尾 990〜999）
 * 任意: AUTO_FREE_VIDEO_LIMIT（1回の追加件数。既定5）, AUTO_FREE_VIDEO_FLOOR（既定 videoa）
 *
 * 注意: DMM API には作品の説明文が無いので、説明は「メーカー・出演・ジャンル」から組み立てる。
 *       再生回数も取れないので viewCount は入れない。リンクは API が返す affiliateURL をそのまま使う。
 */
require('dotenv').config();

const API_URL = 'https://api.dmm.com/affiliate/v3/ItemList';
const PAGE_SIZE = 100;     // API の上限
const MAX_PAGES = 5;       // 人気順の上位 500 件まで探す
const MAX_TAGS = 12;
// 作品の内容ではなく仕様・配信形態を表すジャンルは、タグとして役に立たないので外す
const IGNORE_GENRES = new Set(['ハイビジョン', '4K', '独占配信', '単体作品', '配信専用', '4時間以上作品', '16時間以上作品', 'VR専用', 'ハイクオリティVR']);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else { args[key] = next; i++; }
  }
  return args;
}

const names = (list) => (Array.isArray(list) ? list.map((x) => String(x && x.name || '').trim()).filter(Boolean) : []);

/** VR作品か（タイトルの【VR】、またはジャンルに VR を含む：8KVR・VR専用・ハイクオリティVR など） */
function isVr(item) {
  const title = String(item && item.title || '');
  if (/【\s*(?:\d*K?\s*)?VR\s*】/i.test(title)) return true;
  return names(item && item.iteminfo && item.iteminfo.genre).some((g) => /VR/i.test(g));
}

/** API の1作品 → FreeVideo に入れる値（必須項目が足りなければ null） */
function buildDoc(item) {
  const contentId = String(item && item.content_id || '').trim();
  const title = String(item && item.title || '').trim();
  const link = String(item && item.affiliateURL || '').trim();
  if (!contentId || !title || !link) return null;

  const info = item.iteminfo || {};
  const actress = names(info.actress);
  const maker = names(info.maker)[0];
  const series = names(info.series)[0];
  const genres = names(info.genre).filter((g) => !IGNORE_GENRES.has(g)).slice(0, MAX_TAGS);

  const parts = [];
  if (maker) parts.push(`メーカー：${maker}`);
  if (actress.length) parts.push(`出演：${actress.join('、')}`);
  if (series) parts.push(`シリーズ：${series}`);
  if (genres.length) parts.push(`ジャンル：${genres.join('、')}`);
  const description = parts.length ? parts.join('\n') : title;

  const img = item.imageURL || {};
  return {
    contentId,
    title,
    description,
    affiliateLink: link,
    imageUrl: String(img.large || img.small || img.list || '').trim() || undefined,
    actress,
    maker,
    series,
    tags: genres,
  };
}

async function fetchPage({ apiId, affiliateId, floor, keyword, offset }) {
  const params = new URLSearchParams({
    api_id: apiId,
    affiliate_id: affiliateId,
    site: 'FANZA',
    service: 'digital',
    floor,
    hits: String(PAGE_SIZE),
    offset: String(offset),
    sort: 'rank',
    output: 'json',
  });
  if (keyword) params.set('keyword', keyword);
  const res = await fetch(`${API_URL}?${params.toString()}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`DMM API HTTP ${res.status}`);
  const data = await res.json();
  const result = data && data.result;
  if (!result || Number(result.status) !== 200) {
    throw new Error(`DMM API error: ${JSON.stringify(result && (result.message || result.status))}`);
  }
  return Array.isArray(result.items) ? result.items : [];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dryRun = !!args['dry-run'];
  const limit = Math.max(1, Math.min(50, parseInt(args.limit || process.env.AUTO_FREE_VIDEO_LIMIT || '5', 10) || 5));
  const floor = String(process.env.AUTO_FREE_VIDEO_FLOOR || 'videoa').trim();
  const keyword = typeof args.keyword === 'string' ? args.keyword : '';

  const apiId = String(process.env.DMM_API_ID || '').trim();
  const affiliateId = String(process.env.DMM_AFFILIATE_ID || '').trim();
  const mongoUri = String(process.env.MONGODB_URI || '').trim();
  if (!apiId || !affiliateId) {
    console.error('DMM_API_ID / DMM_AFFILIATE_ID が未設定です（追加しません）');
    process.exit(0);
  }
  if (!mongoUri) { console.error('MONGODB_URI が未設定です'); process.exit(1); }

  const mongoose = require('mongoose');
  const FreeVideo = require('../models/FreeVideo');
  const User = require('../models/User');

  await mongoose.connect(mongoUri);
  try {
    const admin = await User.findOne().sort({ createdAt: 1 }).lean();
    if (!admin) throw new Error('ユーザーが見つかりません。先にサイトにログインしてください。');

    const added = [];
    for (let page = 0; page < MAX_PAGES && added.length < limit; page++) {
      const items = await fetchPage({ apiId, affiliateId, floor, keyword, offset: page * PAGE_SIZE + 1 });
      if (items.length === 0) break;

      for (const item of items) {
        if (added.length >= limit) break;
        if (isVr(item)) continue; // VR作品は自動追加しない
        const doc = buildDoc(item);
        if (!doc) continue;
        // 重複チェック：content_id、または同じタイトル（手動登録分には content_id が無いため）
        const exists = await FreeVideo.exists({ $or: [{ contentId: doc.contentId }, { title: doc.title }] });
        if (exists) continue;

        if (dryRun) {
          console.log(`[dry-run] ${doc.contentId}  ${doc.title}`);
        } else {
          await FreeVideo.create({ ...doc, author: admin._id, status: 'published' });
          console.log(`追加: ${doc.contentId}  ${doc.title}`);
        }
        added.push(doc.contentId);
      }
    }
    console.log(`${dryRun ? '追加予定' : '追加'} ${added.length} 件（上限 ${limit}）`);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => { console.error('自動追加に失敗しました:', err.message); process.exit(1); });
}

module.exports = { buildDoc, isVr };
