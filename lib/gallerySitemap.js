/**
 * サイトマップに載せるギャラリーのページ（2026-11-29）: 一覧・シリーズ・1枚ずつ（画像の場所つき）。
 */
const MAX_IMAGES = 5000;

const escapeXml = (s) => String(s || '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** images は新しい順の公開中の画像 [{_id, r2Key, r2Url, uploadDate}] → [{loc, lastmod, image}] */
function galleryUrls(siteUrl, images) {
  if (!images || !images.length) return [];
  const series = new Map();
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  for (const img of images) {
    const parts = String(img.r2Key || '').split('/');
    const folder = parts.length > 1 ? parts[0] : 'その他';
    if (!series.has(folder)) series.set(folder, iso(img.uploadDate));          // 新しい順なので最初が最新
  }
  return [
    { loc: `${siteUrl}/gallery`, lastmod: iso(images[0].uploadDate) },
    ...[...series].map(([folder, lastmod]) => ({ loc: `${siteUrl}/gallery/series/${encodeURIComponent(folder)}`, lastmod })),
    ...images.slice(0, MAX_IMAGES).map((img) => ({
      loc: `${siteUrl}/gallery/${img._id}`, lastmod: iso(img.uploadDate),
      image: img.r2Url ? encodeURI(img.r2Url) : null,
    })),
  ];
}

function sitemapXml(urls) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
    ...urls.map((u) => [
      '<url>',
      `  <loc>${escapeXml(u.loc)}</loc>`,
      u.lastmod ? `  <lastmod>${escapeXml(u.lastmod)}</lastmod>` : null,
      u.image ? `  <image:image><image:loc>${escapeXml(u.image)}</image:loc></image:image>` : null,
      '</url>',
    ].filter(Boolean).join('\n')),
    '</urlset>',
    '',
  ].join('\n');
}

module.exports = { galleryUrls, sitemapXml, MAX_IMAGES };
