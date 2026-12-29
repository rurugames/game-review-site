const express = require('express');
const router = express.Router();
const GalleryImage = require('../models/GalleryImage');
const GalleryComment = require('../models/GalleryComment');
const AdTag = require('../models/AdTag');
const youtubeApi = require('../services/youtubeDataApiService');
const { S3Client, ListObjectsV2Command, GetObjectCommand } = require('@aws-sdk/client-s3');
const { ensureAdmin } = require('../middleware/auth');
const path = require('path');
const { analyzeImage, buildMeta, initCounters, mimeFromExt, sleep } = require('../lib/imageMetaFromAI');

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif']);
const CARD_PREFIX = 'cards/';   // SNS のカード用の隠した絵（ギャラリーの1枚としては扱わない）
const { isBotRequest } = require('../middleware/botAccess');

// 大人向けの絵（R18 の印がある）を含むページには rating の印を付ける（検索の設定で正しく扱われるように）
const isAdultImage = (img) => !!img && ((img.tags || []).some((t) => /^r-?18/i.test(t)) || /R-?18/i.test(img.title || ''));
const ratingOf = (images) => ((images || []).some(isAdultImage) ? 'adult' : '');

function encodeR2Key(key) {
  return String(key || '').split('/').map(encodeURIComponent).join('/');
}

const r2Client = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

async function syncR2ToGallery() {
  const bucket = process.env.R2_BUCKET_NAME;
  const publicBase = (process.env.R2_PUBLIC_DOMAIN || '').replace(/\/$/, '');
  const hasAI = !!process.env.OPENAI_API_KEY;

  // Cloudflare REST API でオブジェクト一覧を取得（S3 APIエンドポイントのTLS問題を回避）
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.R2_ACCOUNT_ID;
  if (!apiToken) throw new Error('CLOUDFLARE_API_TOKEN が設定されていません');

  const imageKeys = [];
  let cursor;
  do {
    const url = new URL(`https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects`);
    if (cursor) url.searchParams.set('cursor', cursor);
    const cfRes = await fetch(url.toString(), {
      headers: { 'Authorization': `Bearer ${apiToken}` }
    });
    if (!cfRes.ok) {
      const text = await cfRes.text();
      throw new Error(`Cloudflare API error ${cfRes.status}: ${text}`);
    }
    const data = await cfRes.json();
    const objects = Array.isArray(data.result) ? data.result : [];
    for (const obj of objects) {
      const key = obj.key;
      const dot = key.lastIndexOf('.');
      if (dot === -1) continue;
      if (!key.startsWith(CARD_PREFIX) && IMAGE_EXTS.has(key.substring(dot).toLowerCase())) {
        imageKeys.push(key);
      }
    }
    cursor = data.result_info?.truncated ? data.result_info?.cursor : null;
  } while (cursor);

  // 既存r2Keyを取得してSet化
  const existing = new Set(
    (await GalleryImage.find({}, 'r2Key').lean()).map(d => d.r2Key)
  );

  const newKeys = imageKeys.filter(k => !existing.has(k));
  if (newKeys.length === 0) {
    return { total: imageKeys.length, added: 0, skipped: 0 };
  }

  const counters = await initCounters(GalleryImage);

  // R2から画像バッファを取得するヘルパー
  async function downloadImage(key) {
    const res = await r2Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const chunks = [];
    for await (const chunk of res.Body) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  const newDocs = [];
  for (const k of newKeys) {
    const keyParts = k.split('/');
    const folderName = keyParts.length > 1 ? keyParts[0] : null;
    let title, tags;
    if (hasAI) {
      try {
        const ext = path.extname(k);
        const buf = await downloadImage(k);
        const analysis = await analyzeImage(buf, mimeFromExt(ext));
        ({ title, tags } = buildMeta(analysis, counters));
        if (folderName && !tags.includes(folderName)) tags = [folderName, ...tags];
        await sleep(500);
      } catch (_) {
        title = folderName || `アニメ${++counters.anime}`;
        tags = folderName ? [folderName] : ['アニメ'];
      }
    } else {
      title = folderName || `アニメ${++counters.anime}`;
      tags = folderName ? [folderName] : ['アニメ'];
    }
    newDocs.push({ title, r2Key: k, r2Url: `${publicBase}/${k}`, description: '', tags, status: 'published' });
  }

  let added = 0;
  try {
    const result = await GalleryImage.insertMany(newDocs, { ordered: false });
    added = result.length;
  } catch (e) {
    // ordered:false の場合、部分成功でも例外が出る場合がある
    added = e.insertedDocs ? e.insertedDocs.length : newDocs.length;
  }

  return { total: imageKeys.length, added, skipped: imageKeys.length - existing.size - added };
}

async function deleteFromR2(r2Key) {
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.R2_ACCOUNT_ID;
  const bucket = process.env.R2_BUCKET_NAME;
  if (!apiToken || !accountId || !bucket) {
    throw new Error('R2削除に必要な環境変数が不足しています');
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects/${encodeR2Key(r2Key)}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: {
      'Authorization': `Bearer ${apiToken}`,
    },
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`R2 DELETE 失敗 (${res.status}): ${text}`);
  }
}

function cleanEnvValue(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  return s.replace(/^["']|["']$/g, '');
}

async function fetchOneRandomVideo() {
  try {
    const youtubeChannelId = cleanEnvValue(process.env.YOUTUBE_CHANNEL_ID);
    const youtubeRecommendedPlaylistId = cleanEnvValue(process.env.YOUTUBE_RECOMMENDED_PLAYLIST_ID);
    if (!youtubeChannelId) return null;

    let videos = [];
    if (youtubeRecommendedPlaylistId) {
      videos = await youtubeApi.fetchVideosByPlaylist(youtubeRecommendedPlaylistId, { limit: 25 });
    } else {
      videos = await youtubeApi.fetchPopularVideosByChannel(youtubeChannelId, { limit: 25 });
    }
    if (!videos || videos.length === 0) return null;
    return videos[Math.floor(Math.random() * videos.length)];
  } catch (e) {
    return null;
  }
}

function ensureAuth(req, res, next) {
  if (req.isAuthenticated()) return next();
  res.status(401).json({ error: 'ログインが必要です' });
}

// 画像ページと GIF ページを分ける（r2Key の拡張子で判定）
function galleryTypeOf(req) {
  return String(req.query.type || '').toLowerCase() === 'gif' ? 'gif' : 'image';
}
function typeCond(type) {
  return type === 'gif' ? { r2Key: { $regex: /\.gif$/i } } : { r2Key: { $not: /\.gif$/i } };
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// --- ギャラリー管理ページ（管理者のみ）---
router.get('/admin', ensureAdmin, async (req, res) => {
  try {
    const PER_PAGE = 96;
    const folder = String(req.query.folder || '').trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const status = ['published', 'draft'].includes(req.query.status) ? req.query.status : '';
    const filter = folder ? { r2Key: new RegExp('^' + escapeRegex(folder) + '/') } : {};
    if (status) filter.status = status;

    const [total, images, folderRows, recentCommentsCount, hiddenCount] = await Promise.all([
      GalleryImage.countDocuments(filter),
      GalleryImage.find(filter)
        .sort({ uploadDate: -1, _id: -1 })
        .skip((page - 1) * PER_PAGE)
        .limit(PER_PAGE)
        .select('title r2Url r2Key tags uploadDate status views')
        .lean(),
      GalleryImage.aggregate([
        { $match: { r2Key: /\// } },
        { $group: { _id: { $arrayElemAt: [{ $split: ['$r2Key', '/'] }, 0] }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
      GalleryComment.countDocuments({
        createdAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) }
      }),
      GalleryImage.countDocuments({ status: 'draft' }),
    ]);
    const folders = folderRows.map((r) => ({ name: r._id, count: r.count }));
    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
    res.render('admin/gallery', {
      title: 'ギャラリー管理', images, recentCommentsCount,
      folders, folder, status, hiddenCount, page, totalPages, total, perPage: PER_PAGE,
    });
  } catch (err) {
    console.error('gallery admin error:', err);
    res.status(500).send('サーバーエラーが発生しました');
  }
});

// --- R2 → MongoDB 同期（管理者のみ）---
router.post('/admin/sync-r2', ensureAdmin, async (req, res) => {
  try {
    const result = await syncR2ToGallery();
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('R2 sync error:', err);
    res.status(500).json({ error: err.message });
  }
});

// 非表示／再表示（削除はしない。公開側は status:'published' だけを表示する）
router.post('/admin/set-visibility', ensureAdmin, async (req, res) => {
  try {
    const imageIds = Array.isArray(req.body.imageIds) ? req.body.imageIds.filter(Boolean) : [];
    if (imageIds.length === 0) {
      return res.status(400).json({ success: false, error: '画像を選択してください' });
    }
    const status = req.body.visible ? 'published' : 'draft';
    const result = await GalleryImage.updateMany({ _id: { $in: imageIds } }, { $set: { status } });
    return res.json({ success: true, status, updatedCount: result.modifiedCount || 0 });
  } catch (err) {
    console.error('Gallery set-visibility error:', err);
    return res.status(500).json({ success: false, error: '更新に失敗しました' });
  }
});

router.post('/admin/bulk-delete', ensureAdmin, async (req, res) => {
  try {
    const imageIds = Array.isArray(req.body.imageIds) ? req.body.imageIds.filter(Boolean) : [];
    if (imageIds.length === 0) {
      return res.status(400).json({ success: false, error: '削除するギャラリー画像を選択してください' });
    }

    const images = await GalleryImage.find({ _id: { $in: imageIds } })
      .select('_id r2Key cardKey')
      .lean();

    if (images.length === 0) {
      return res.status(404).json({ success: false, error: '削除対象の画像が見つかりません' });
    }

    const r2Errors = [];
    for (const image of images) {
      try {
        await deleteFromR2(image.r2Key);
        if (image.cardKey) await deleteFromR2(image.cardKey).catch(() => {});   // カードの絵も消す
      } catch (err) {
        r2Errors.push({ id: String(image._id), r2Key: image.r2Key, message: err.message });
      }
    }

    const deletableIds = images
      .filter((image) => !r2Errors.some((entry) => entry.id === String(image._id)))
      .map((image) => image._id);

    let deletedCount = 0;
    if (deletableIds.length > 0) {
      await GalleryComment.deleteMany({ image: { $in: deletableIds } });
      const result = await GalleryImage.deleteMany({ _id: { $in: deletableIds } });
      deletedCount = result.deletedCount || 0;
    }

    const statusCode = r2Errors.length > 0 ? 207 : 200;
    return res.status(statusCode).json({
      success: true,
      deletedCount,
      requestedCount: imageIds.length,
      failedCount: r2Errors.length,
      r2Errors,
    });
  } catch (err) {
    console.error('Gallery bulk delete error:', err);
    return res.status(500).json({ success: false, error: 'ギャラリー画像の削除に失敗しました' });
  }
});

// ギャラリートップ（最新順のサムネイル一覧＋絞り込み＋ページ送り）
const GALLERY_PAGE_SIZES = [50, 100, 200, 300];
router.get('/', async (req, res) => {
  try {
    const galleryType = galleryTypeOf(req);
    const folder = String(req.query.folder || '').trim();
    const q = String(req.query.q || '').trim().slice(0, 60);
    const reqPer = parseInt(req.query.per, 10);
    // GIF は重いので10件固定（件数の切り替えも無効）
    const perPage = galleryType === 'gif' ? 10 : (GALLERY_PAGE_SIZES.includes(reqPer) ? reqPer : 100);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const and = [{ status: 'published' }, typeCond(galleryType)];
    if (folder) {
      and.push({ r2Key: { $regex: folder === 'その他' ? '^[^/]+\\.[^/]+$' : `^${escapeRegex(folder)}/` } });
    }
    if (q) {
      const re = new RegExp(escapeRegex(q), 'i');
      and.push({ $or: [{ title: re }, { tags: re }] });
    }
    const filter = { $and: and };

    const [total, images, folderRows] = await Promise.all([
      GalleryImage.countDocuments(filter),
      GalleryImage.find(filter)
        .sort({ uploadDate: -1, _id: -1 })
        .skip((page - 1) * perPage)
        .limit(perPage)
        .select('title r2Url r2Key tags likes uploadDate')
        .lean(),
      GalleryImage.aggregate([
        { $match: { status: 'published', ...typeCond(galleryType) } },
        { $project: { folder: { $let: { vars: { parts: { $split: ['$r2Key', '/'] } }, in: { $cond: [{ $gt: [{ $size: '$$parts' }, 1] }, { $arrayElemAt: ['$$parts', 0] }, 'その他'] } } } } },
        { $group: { _id: '$folder', count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / perPage));

    const randomVideo = await fetchOneRandomVideo();
    // 広告タグの取得（トップなので 'default' を優先）
    const defaultAd = await AdTag.findOne({ keyword: 'default', isActive: true }).lean();

    res.render('gallery', {
      title: '同人CG・画像ギャラリーまとめ',
      metaRating: ratingOf(images),
      metaDescription: '人気の同人ゲームや人気キャラクターの高画質CG、イラスト画像をタイトル別・タグ別にまとめたギャラリー一覧です。',
      galleryType,
      images,
      folders: folderRows,
      folder, q, perPage, page, totalPages, total,
      pageSizes: GALLERY_PAGE_SIZES,
      user: req.user,
      randomVideo,
      adTag: defaultAd ? defaultAd.adHtml : null
    });
  } catch (err) {
    console.error('Gallery Top Error:', err);
    res.status(500).send('ギャラリーの読み込み中にエラーが発生しました。');
  }
});

// シリーズ（フォルダ）別ページ
router.get('/series/:folder', async (req, res) => {
  try {
    const folder = req.params.folder;
    const page = parseInt(req.query.page) || 1;
    const galleryType = galleryTypeOf(req);
    const limit = galleryType === 'gif' ? 10 : 60;
    const skip = (page - 1) * limit;

    const regexStr = folder === 'その他'
      ? '^[^/]+\\.[^/]+$'  // スラッシュなし（ルート直下）
      : `^${escapeRegex(folder)}/`;

    const query = { status: 'published', $and: [{ r2Key: { $regex: regexStr } }, typeCond(galleryType)] };

    const [images, total] = await Promise.all([
      GalleryImage.find(query).sort({ uploadDate: -1 }).skip(skip).limit(limit),
      GalleryImage.countDocuments(query),
    ]);
    const totalPages = Math.ceil(total / limit);

    const likedSet = new Set();
    if (req.user) {
      images.forEach(img => {
        if (img.likes && img.likes.some(uid => String(uid) === String(req.user._id))) {
          likedSet.add(String(img._id));
        }
      });
    }

    const randomVideo = await fetchOneRandomVideo();

    // 広告タグの取得（現在のフォルダ名、なければ 'default'）
    const adTagDoc = await AdTag.findOne({ keyword: { $in: [folder, 'default'] }, isActive: true })
      .sort({ keyword: -1 }) // folderが 'default' よりアルファベット順で上等にならないケースもあるが簡易的に。
      .lean();
    
    // 正確には folder に一致するものを探し、なければ default を探す
    let adHtml = null;
    const specificAd = await AdTag.findOne({ keyword: folder, isActive: true }).lean();
    if (specificAd) {
      adHtml = specificAd.adHtml;
    } else {
      const defaultAd = await AdTag.findOne({ keyword: 'default', isActive: true }).lean();
      if (defaultAd) adHtml = defaultAd.adHtml;
    }

    res.render('gallery-series', {
      metaRating: ratingOf(images),
      title: `【画像まとめ】${folder}のCG・イラストギャラリー`,
      metaDescription: `同人ゲーム・作品「${folder}」のCGやイラスト画像、関連シーンをまとめた高画質ギャラリーです。`,
      galleryType,
      folder,
      images,
      likedSet,
      currentPage: page,
      totalPages,
      user: req.user,
      randomVideo,
      adTag: adHtml
    });
  } catch (err) {
    console.error('Gallery Series Error:', err);
    res.status(500).send('エラーが発生しました。');
  }
});

// タグ別一覧ページ
router.get('/tag/:tag', async (req, res) => {
  try {
    const tag = req.params.tag;
    const page = parseInt(req.query.page) || 1;
    const galleryType = galleryTypeOf(req);
    const limit = galleryType === 'gif' ? 10 : 60;
    const skip = (page - 1) * limit;

    const query = { status: 'published', tags: tag, ...typeCond(galleryType) };

    const [images, total] = await Promise.all([
      GalleryImage.find(query).sort({ uploadDate: -1 }).skip(skip).limit(limit),
      GalleryImage.countDocuments(query),
    ]);
    const totalPages = Math.ceil(total / limit);

    const likedSet = new Set();
    if (req.user) {
      images.forEach(img => {
        if (img.likes && img.likes.some(uid => String(uid) === String(req.user._id))) {
          likedSet.add(String(img._id));
        }
      });
    }

    const randomVideo = await fetchOneRandomVideo();

    let adHtml = null;
    const specificAd = await AdTag.findOne({ keyword: tag, isActive: true }).lean();
    if (specificAd) {
      adHtml = specificAd.adHtml;
    } else {
      const defaultAd = await AdTag.findOne({ keyword: 'default', isActive: true }).lean();
      if (defaultAd) adHtml = defaultAd.adHtml;
    }

    res.render('gallery-tag', {
      metaRating: ratingOf(images),
      title: `【画像まとめ】${tag}のCG・イラストギャラリー`,
      metaDescription: `キャラクターや属性「${tag}」に関連する同人ゲームCG・イラスト画像のまとめギャラリーです。`,
      galleryType,
      tag,
      images,
      likedSet,
      currentPage: page,
      totalPages,
      user: req.user,
      randomVideo,
      adTag: adHtml
    });
  } catch (err) {
    console.error('Gallery Tag Error:', err);
    res.status(500).send('エラーが発生しました。');
  }
});

// 画像詳細ページ
router.get('/:id', async (req, res) => {
  try {
    // ロボットが見に来た分は閲覧数に数えない
    const image = isBotRequest(req)
      ? await GalleryImage.findById(req.params.id)
      : await GalleryImage.findByIdAndUpdate(req.params.id, { $inc: { views: 1 } }, { new: true });
    if (!image || image.status !== 'published') {
      return res.status(404).send('画像が見つかりません。');
    }

    const comments = await GalleryComment.find({ image: image._id })
      .populate('author', 'displayName profilePhoto')
      .sort({ createdAt: 1 });

    const liked = req.user
      ? image.likes.some(uid => String(uid) === String(req.user._id))
      : false;

    const bookmarked = req.user
      ? (image.bookmarks && image.bookmarks.some(uid => String(uid) === String(req.user._id)))
      : false;

    const randomVideo = await fetchOneRandomVideo();

    let adHtml = null;
    const tagToSearch = (image.tags && image.tags.length > 0) ? image.tags[0] : null;
    if (tagToSearch) {
      const specificAd = await AdTag.findOne({ keyword: tagToSearch, isActive: true }).lean();
      if (specificAd) adHtml = specificAd.adHtml;
    }
    if (!adHtml) {
      const defaultAd = await AdTag.findOne({ keyword: 'default', isActive: true }).lean();
      if (defaultAd) adHtml = defaultAd.adHtml;
    }

    const folderName = image.r2Key ? image.r2Key.split('/')[0] : '画像';

      res.render('gallery-detail', {
        metaRating: isAdultImage(image) ? 'adult' : '',
        ...(image.cardUrl ? { ogImage: encodeURI(image.cardUrl) } : {}),
        title: image.title + ' | 「' + folderName + '」のCG・イラスト画像',
        metaDescription: '同人ゲーム・作品「' + folderName + '」の画像「' + image.title + '」。タグ: ' + (image.tags ? image.tags.join(', ') : '') + '。',
        image,
        comments,
        liked,
      bookmarked,
      queryError: req.query.error === '1',
      randomVideo,
      user: req.user,
      adTag: adHtml
    });
  } catch (err) {
    console.error('Gallery Detail Error:', err);
    res.status(500).send('エラーが発生しました。');
  }
});

// いいねトグル（ログイン必須、JSON API）
router.post('/:id/like', ensureAuth, async (req, res) => {
  try {
    const image = await GalleryImage.findById(req.params.id);
    if (!image) return res.status(404).json({ error: '画像が見つかりません' });

    const userId = req.user._id;
    const alreadyLiked = image.likes.some(uid => String(uid) === String(userId));

    if (alreadyLiked) {
      image.likes = image.likes.filter(uid => String(uid) !== String(userId));
    } else {
      image.likes.push(userId);
    }
    await image.save();

    res.json({ liked: !alreadyLiked, likeCount: image.likes.length });
  } catch (err) {
    console.error('Like Error:', err);
    res.status(500).json({ error: 'いいねの処理に失敗しました' });
  }
});

// ブックマークトグル（ログイン必須、JSON API）
router.post('/:id/bookmark', ensureAuth, async (req, res) => {
  try {
    const image = await GalleryImage.findById(req.params.id);
    if (!image) return res.status(404).json({ error: '画像が見つかりません' });

    const userId = req.user._id;
    if (!image.bookmarks) image.bookmarks = [];
    const alreadyBookmarked = image.bookmarks.some(uid => String(uid) === String(userId));

    if (alreadyBookmarked) {
      image.bookmarks = image.bookmarks.filter(uid => String(uid) !== String(userId));
    } else {
      image.bookmarks.push(userId);
    }
    await image.save();

    res.json({ bookmarked: !alreadyBookmarked, bookmarkCount: image.bookmarks.length });
  } catch (err) {
    console.error('Bookmark Error:', err);
    res.status(500).json({ error: 'ブックマークの処理に失敗しました' });
  }
});

// コメント投稿（ログイン必須）
router.post('/:id/comment', ensureAuth, async (req, res) => {
  try {
    const image = await GalleryImage.findById(req.params.id);
    if (!image) return res.status(404).send('画像が見つかりません。');

    const content = String(req.body.content || '').trim();
    if (!content || content.length > 500) {
      return res.redirect(`/gallery/${req.params.id}?error=1`);
    }

    await GalleryComment.create({
      image: image._id,
      author: req.user._id,
      content
    });

    res.redirect(`/gallery/${req.params.id}#comments`);
  } catch (err) {
    console.error('Comment Error:', err);
    res.redirect(`/gallery/${req.params.id}?error=1`);
  }
});

// コメント削除（本人のみ）
router.post('/comment/:commentId/delete', ensureAuth, async (req, res) => {
  try {
    const comment = await GalleryComment.findById(req.params.commentId);
    if (!comment) return res.status(404).send('コメントが見つかりません。');
    if (String(comment.author) !== String(req.user._id)) {
      return res.status(403).send('削除権限がありません。');
    }
    const imageId = comment.image;
    await comment.deleteOne();
    res.redirect(`/gallery/${imageId}#comments`);
  } catch (err) {
    console.error('Comment Delete Error:', err);
    res.status(500).send('削除に失敗しました。');
  }
});

module.exports = router;

