# 確定事項ログ（Decisions）

このファイルは、このワークスペース（mytool / game-review-site）に関する **確定した仕様・運用判断・実施した対策** を、日付付きで追記していくためのログです。

- 目的: 「何をどう決めたか」「なぜそうしたか」「どこに反映したか」を後から追えるようにする
- 運用: 何かを確定したら、このファイル末尾に追記（上書きより追記）
- 形式: 日付 / 背景 / 決定 / 反映箇所（ファイル）/ メモ

---

## 2026-03-23〜2026-03-25: Render 帯域・HTTPレスポンス増加の調査と対策

### 背景
- Render で帯域幅を大量消費（1週間で約100GB）し、課金が発生。
- FC2ページ追加後から HTTP レスポンスが増加している体感がある。

### 判断（原因の有力候補）
- FC2の動画ページ自体は埋め込み（ブラウザ→FC2が主体）で、アプリが動画本体を中継している構造ではないため、**帯域100GBの主因になりにくい**。
- 一方で、`/videos/fc2` は成人確認ゲートがあり、
  - `sitemap.xml` に含まれる
  - ナビ等からリンクがある
  という条件が揃うと、クローラが `/videos/fc2` を巡回 → 未確認なら `/adult/confirm` に 302 という **リダイレクト増殖** が発生し、HTTPレスポンス数が増えやすい。

### 決定（実施した対策）
1) クローラに `/videos/fc2` と `/adult/` を踏ませにくくする
- `robots.txt` に以下を追加
  - `Disallow: /adult/`
  - `Disallow: /videos/fc2`

2) `sitemap.xml` からゲート付きページ `/videos/fc2` を除外
- `sitemap.xml` の静的URL一覧から `/videos/fc2` を外す

3) `/videos/fc2` を `noindex,nofollow` 扱いにする
- 既存の noindex 対象に `/videos/fc2` を追加

4) UI上のリンクに `rel="nofollow"` を付与
- `/videos` と共通ナビの `/videos/fc2` リンクを nofollow にする（見た目は変えない）

### 反映箇所（変更したファイル）
- server 側（robots / sitemap / meta robots）
  - `server.js`
- view 側（nofollow）
  - `views/layout.ejs`
  - `views/videos/index.ejs`

### GitHub Actions（補足）
- keep-alive / FC2取得のスケジュール（`on.schedule`）は一時的に編集して停止・復帰の検討をしたが、最終的に **GitHub側で workflow を Disable** して止める運用を選択。
- YAMLは「元の内容（scheduleあり）」に戻した。

---

## 2026-03-02: R18同人ゲーム記事CSV生成フローの確立

### 背景
- DLsiteの新着/過去作のR18ゲームについて、AIを活用してレビュー記事を大量生成したい。
- 生成した記事はCSV形式で出力し、既存システムへインポート可能にする必要があった。

### 決定事項（仕様・運用）
1.  **対象範囲**
    - 指定年月の「同人ゲーム」かつ「R18（成人向け）」作品のみを対象とする。
    - 「全年齢」「一般向け」作品は除外する（メタデータ ageRating およびタグで判定）。

2.  **生成フロー（バッチ処理）**
    - **Step 1: データ取得**
        - `dlsiteService.fetchGamesByMonth(YYYY, MM)` を使用。
        - 結果は `csvoutput/fetched_games_YYYY-MM.json` に保存（マスターデータ）。
    - **Step 2: 未処理抽出**
        - `csvoutput/processed_games.json` （全期間共通の処理済みリスト）と照合し、未処理のIDのみ抽出。
    - **Step 3: 記事生成（AI）**
        - 5件〜数百件単位でバッチ処理を実行。
        - 記事内容はマークダウン形式（概要、攻略、レビュー）で生成。
        - `CSV生成プロンプト.md` の指示に従う。
    - **Step 4: CSV出力**
        - ファイル名: `csvoutput/articles_YYYY-MM_partX.csv` → 最終的に `_all.csv` に統合。
        - カラム構成: `タイトル,ゲームタイトル,説明,本文,ジャンル,評価,画像URL,ステータス,発売日,タグ,アフィリエイトリンク`
        - **重要**: `ステータス` カラムの値はシステム仕様に合わせ `published` とする（`公開` は不可）。
    - **Step 5: 処理済み更新**
        - 生成完了したIDを `processed_games.json` に追記して永続化。

3.  **データ管理**
    - `csvoutput/` ディレクトリを使用。
    - `backup/` ディレクトリに中間ファイル（partファイル）を退避。

4.  **例外処理・補正**
    - CSVインポート時の Enum エラー（`status: '公開'`）に対し、スクリプトで `published` に置換する補正処理を実施済み。
    - 今後の生成プロンプト/スクリプトでは最初から `published` を出力するよう統一。

### 反映箇所（変更したファイル）
- プロンプト: `CSV生成プロンプト.md`
- 出力先: `csvoutput/`
- 管理ファイル: `csvoutput/processed_games.json`

---

## 追記ルール（テンプレ）

### YYYY-MM-DD: タイトル
- 背景:
- 決定:
- 反映箇所:
- メモ:

## 2026-04-05
- 不要になった「人気ランキング(/ranking)」機能を完全に削除（ルーティング、EJSテンプレート、JSウィジェット、バックグラウンド取得ロジックなど全てクリーンアップ）。

## 2026-04-09: ギャラリー運用で専用エージェントを前提にしない

### 背景
- ギャラリー追加の短い命令で専用エージェントが起動し、画像をまとめて確認しようとして VS Code が不安定になる事象があった。

### 決定
- ギャラリー運用は専用エージェント前提にせず、通常の Copilot チャットから段階的に実行する。
- 大量画像に対して `view_image` を一括で走らせる運用は採らない。
- `uploads/gallery/` は未処理画像専用とし、反映確認後の画像は `uploads/gallery_archive/YYYY-MM-DD/` に退避する。
- 画像を退避した後も、`uploads/gallery/` 側のシリーズフォルダは残す。
- [GALLERY_UPLOAD_PROMPT.md](GALLERY_UPLOAD_PROMPT.md) を添付して「ギャラリーを追加して」と依頼された場合は、通常チャットでアップロードから退避までを既定動作として続けて行う。

### 反映箇所
- `GALLERY_UPLOAD_PROMPT.md`
- `.github/copilot-instructions.md`

### メモ
- 画像確認が不要なケースでは `.metadata.json` を省略し、`scripts/upload_gallery.js` のフォールバック処理を使ってよい。
- 処理済み画像を `uploads/gallery/` に残し続けないことで、次回の確認対象とチャット実行時の負荷を抑える。
- 空フォルダを残すことで、次回の投入先シリーズを迷わず維持できる。
- ローカルサイト確認が失敗しても、アップロード処理が成功していれば退避まで進める運用とする。

## 2026-04-11: CSS の毎回キャッシュ無効化をやめる

### 背景
- Render の HTTP Responses 帯域を調べると、共通 CSS が毎ページ再取得される構成になっていた。

### 決定
- `style.css` のクエリ文字列に `Date.now()` を使うのをやめ、固定の `assetVersion` を使う。
- `assetVersion` は `ASSET_VERSION` 環境変数、未設定なら `package.json` の version を使う。

### 反映箇所
- `server.js`
- `views/layout.ejs`

### メモ
- これにより同一バージョン配信中は CSS をブラウザ/CDN が再利用しやすくなる。

## 2026-04-11: 全ページ共通の Socket.IO 配信を停止

### 背景
- 共通レイアウトで全ページに `/socket.io/socket.io.js` を配信していたが、現行コードではクライアント側の利用実体がなく、固定帯域だけが増えていた。

### 決定
- 共通レイアウトから Socket.IO クライアント読込を外す。
- サーバー側の Socket.IO 初期化と接続時送信処理も削除する。

### 反映箇所
- `server.js`
- `views/layout.ejs`

### メモ
- 将来リアルタイム更新が必要になった場合は、対象ページ限定で読み込む。

## 2026-04-11: Render 帯域緊急対策で公開記事一覧導線を一時停止

### 背景
- 月間帯域上限が近く、公開記事一覧と sitemap 経由のクロール負荷を即時に落とす必要が出た。

### 決定
- `EMERGENCY_DISABLE_PUBLIC_ARTICLES` を導入し、未設定時は有効として扱う。
- 有効時は `/articles` 一覧を 410 で一時停止する。
- 有効時は `/articles/:id` の個別記事ページも 410 で一時停止する。
- ホームと共通ナビから公開記事一覧への導線を外す。
- `robots.txt` と `sitemap.xml` から公開記事一覧クロール導線を除外する。

### 反映箇所
- `server.js`
- `routes/articles.js`
- `routes/index.js`
- `views/layout.ejs`
- `views/index.ejs`

### メモ
- 緊急停止を解除する場合は `EMERGENCY_DISABLE_PUBLIC_ARTICLES=0` を設定する。

## 2026-04-11: 重い site icon の参照を軽量化し静的キャッシュを強化

### 背景
- Render 帯域を確認すると、`public/images/siteicon.png` が約 1.1MB と大きく、favicon、メニューのロゴ、各種プレースホルダ画像として広く参照されていた。
- 静的配信は `max-age=0` 相当で、同画像の再取得が帯域増加の主要因になっていた。

### 決定
- 実運用の参照先は軽量な `siteicon.svg` に切り替える。
- 旧 `siteicon.png` と `ruruGames.png` への直接アクセスは軽量 SVG へ 301 リダイレクトする。
- `express.static` に 7 日のキャッシュヘッダと `stale-while-revalidate` を付ける。

### 反映箇所
- `server.js`
- `views/layout.ejs`
- `views/gallery-series.ejs`
- `views/gallery-detail.ejs`
- `views/gallery.ejs`
- `views/gallery-tag.ejs`
- `views/videos/index.ejs`
- `views/videos/fc2.ejs`
- `views/search.ejs`
- `views/articles/index.ejs`
- `public/images/siteicon.svg`
- `public/images/ruruGames.svg`

### メモ
- 新しい `siteicon.svg` は 792 bytes、旧 `siteicon.png` は約 1.1MB。
- `ruruGames.png` は約 438KB あり、動画ページのロゴ参照から外した。
- 旧 PNG は一旦残すが、テンプレート参照は外し、旧 URL も SVG へ誘導する。

## 2026-04-11: 帯域調査のため受信・外向き通信の簡易ログを追加

### 背景
- 15分放置でも Render 帯域が大きく増える状況があり、ページ配信だけでなく外部取得通信も含めて切り分けが必要になった。

### 決定
- `ENABLE_TRAFFIC_MONITOR` を導入し、未設定時は有効として扱う。
- 1分ごとに上位の受信パスと外向き通信先を Render ログへ集計出力する。
- 受信については User-Agent と IP の上位も同時に出し、Bot 由来かを判別しやすくする。

## 2026-06-29: ClaudeCode でギャラリー運用コマンドを標準化

### 背景
- VS Code Copilot 側にあるギャラリー運用スキルと同等の手順を、ClaudeCode でも同じ粒度で実行したい要望があった。

### 決定
- mytool のワークスペースルートを作業ディレクトリ前提として、ClaudeCode コマンドを追加する。
- コマンドは以下の3つとする。
   - `/upload-gallery`
   - `/sync-r2-gallery`
   - `/download-r2-gallery`

### 反映箇所
- `.claude/commands/upload-gallery.md`
- `.claude/commands/sync-r2-gallery.md`
- `.claude/commands/download-r2-gallery.md`
- `README.md`

### メモ
- `upload-gallery` は R18 判定時のみ `uploads/gallery/.metadata.json` を作成する運用。
- アップロード成功時はローカルサイト確認が失敗しても退避まで進める。

### 反映箇所
- `server.js`
- `lib/trafficMonitor.js`

### メモ
- 受信は method/path/status ごと、外向き通信は method/host/path/status ごとに集計する。
- `inbound-ua` と `inbound-ip` を見ることで、特定 Bot や同一送信元の連続アクセスを把握しやすくする。
- 調査後に不要になれば `ENABLE_TRAFFIC_MONITOR=0` で停止できる。

## 2026-04-11: ギャラリーアップロードでサブフォルダを再帰走査する

### 背景
- `uploads/gallery/` 直下のシリーズフォルダのさらに下に画像を置くケースがあり、従来の1階層走査では拾えない画像が発生した。

### 決定
- `scripts/upload_gallery.js` は `uploads/gallery/` 配下を再帰走査する。
- R2 キーは `uploads/gallery/` からの相対パスをそのまま使い、サブフォルダ構造も保持する。
- タイトルとタグのシリーズ名は、最上位フォルダ名を使う。

### 反映箇所
- `scripts/upload_gallery.js`
- `GALLERY_UPLOAD_PROMPT.md`

### メモ
- ルート直下の画像は従来どおり「その他」扱いのまま維持する。

## 2026-04-20: サイト全体の年齢確認をトップページ起点に統一

### 背景
- 既存実装では FC2 動画リンクや `/out` 経由の一部導線だけで年齢確認しており、配下ページへの直リンク時に入口が統一されていなかった。

### 決定
- セッション未確認時は、トップページを含むサイト内の HTML ページアクセスを ` /adult/confirm ` に誘導する。
- 配下ページへ直リンクした場合も、確認後に元のURLへ戻す。
- 年齢確認で「いいえ」を選んだ場合は Google へ遷移する。
- ` /adult ` と ` /auth `、`robots.txt`、`sitemap.xml`、`healthz` など運用上必要なエンドポイントは共通ゲートの対象外とする。

### 反映箇所
- `middleware/adultGate.js`
- `routes/adult.js`
- `views/adult/confirm.ejs`
- `server.js`

### メモ
- 既存の FC2 個別ガードは残しつつ、サーバー全体の前段に共通ガードを追加した。

---

## 2026-05-24: 商品レビュー機能の大幅改修

### 背景
- 「商品紹介」という名称をより実態に合わせた「商品レビュー」にリネームしたい。
- ホーム画面に商品レビューのセクションを追加したい。
- ジャンル表示・アフィリエイトリンク・動画セクション・広告など、ギャラリーと同等の機能に揃えたい。

### 決定事項

1. **「商品紹介」→「商品レビュー」一括リネーム**
   - ナビ・h1・タイトルなど全テンプレートで統一。

2. **ホーム画面改修**
   - 「最短で探す」「みんなの評価」セクションを削除。
   - DLsiteランキングとギャラリーの間に「商品レビュー」セクションを追加。

3. **ジャンルバッジ動的表示**
   - `server.js` の `res.locals` に `getProductGenre(url)` ヘルパーを追加。
   - URL パターン（`/maniax/` `/pro/` `/books/` `fanza.com`）でジャンル判定。

4. **商品カード画像のアフィリエイトリンク化・詳細ページ購入ボタン追加**
   - 一覧・ホームの商品カード画像を `<a href="affiliateLink">` で包む。
   - 詳細ページ本文上部に「購入・詳細ページへ」ボタンを追加。

5. **DELETE ボタンのmethod-override修正**
   - `methodOverride('_method')` は文字列指定だとクエリ文字列のみ読む仕様のため、関数形式で `req.body._method` を先読みするように変更。
   - クエリ文字列フォールバック用に `methodOverride('_method')` も残す。

6. **post_product.js に `--rating` オプション追加**
   - DLsite アフィリエイトリンク経由ページは aggregateRating JSON-LD がなく自動取得不可。
   - `--rating 4.29` のように手動指定した値を自動取得より優先する。

7. **post-product.prompt.md 顔文字ルール更新**
   - 使用数を「1〜2個まで」→「**2〜4個程度**（自然な範囲で積極的に使ってよい）」に変更。

8. **商品レビュー詳細ページに関連/おすすめ動画セクション追加**
   - `routes/products.js` に `fetchProductVideos(title)` 追加（チャンネル検索→なければプレイリストからランダム1件）。
   - `views/products/show.ejs` に動画ウィジェット（`rec-video-widget`）追加。

9. **商品レビュー一覧・詳細ページに AdTag 広告追加**
   - `routes/products.js` に `fetchDefaultAdTag()` ヘルパー追加（`AdTag.keyword:'default'`）。
   - 一覧ページ: 4件目（index===4）の後に `gallery-ad-banner` と同パターンで広告挿入。
   - 詳細ページ: 本文（`product-show-body`）の直後に広告ブロック挿入。

10. **インコっちベータ版注意書き追加**
    - `views/inkocchi.ejs` の説明文直下に、ベータ版であることとデータリセット・消失リスクを黄色ボーダーで警告表示。

### 反映箇所
- `server.js`
- `routes/products.js`
- `views/layout.ejs`
- `views/index.ejs`
- `views/products/index.ejs`
- `views/products/show.ejs`
- `views/inkocchi.ejs`
- `scripts/post_product.js`
- `.github/prompts/post-product.prompt.md`

### メモ
- AdTag の `keyword: 'default'` に広告タグが登録済みであること（`scripts/register_ad.js` 実行済み）を前提とする。

---

## 2026-05-26: 商品レビュー編集・管理機能、FANZA対応、無料動画機能の追加

### 背景
- 商品レビューのジャンルタグ（FANZAブック表記）を手動で編集したい。
- FANZA専用の投稿フローを整備したい。
- FANZA無料動画ページを投稿・管理できる新セクションが必要になった。

### 決定事項

1. **商品レビュー 編集・管理機能**
   - `GET /products/:id/edit` → 編集フォーム（管理者のみ）
   - `PUT /products/:id` → 更新処理
   - `GET /admin/products` → 管理一覧ページ新設
   - 管理メニューに「商品レビュー管理」追加。「CSV管理」「記事自動生成」は削除。
   - Article 全件（18,016件）削除。

2. **Product.genre フィールド追加・ジャンルタグ手動設定**
   - `models/Product.js` に `genre: String`（任意）追加。
   - `views/products/edit.ejs` にジャンル選択 `<select>` 追加（空欄はURLから自動判定にフォールバック）。
   - `server.js` の `getProductGenre()` で `FANZAブック` → `FANZA同人` に変更。
   - 選択肢: FANZA同人 / 同人ゲーム / PCゲーム / 成年コミック / DLsite / その他 / 自動判定

3. **FANZA専用投稿スキル**
   - `.github/prompts/post-fanza.prompt.md` 追加（FANZAアフィリエイトHTMLと商品ページ全文から投稿）。
   - `scripts/post_product.js` に `--thumbnail` オプション追加（FANZAはOGP自動取得が失敗するため手動指定）。

4. **FANZAバナー・ウィジェット追加**
   - 左サイドバー（`views/layout.ejs`）に `banner_id=136_120_240` バナーウィジェット追加（`isAdultConfirmed` 時のみ表示）。
   - ギャラリーページトップ（`views/gallery.ejs`）に `dmm-widget-placement` ウィジェット追加（`isAdultConfirmed` 時のみ表示）。

5. **FANZA無料動画機能の新設**
   - モデル `FreeVideo`（フィールド: title, description, affiliateLink, imageUrl, actress[], maker, series, tags[], viewCount, status）。
   - ルート: `GET /free-videos`（一覧）、`GET /free-videos/:id`（詳細）、`PUT/DELETE /free-videos/:id`（管理者のみ）。
   - `GET /admin/free-videos` 管理一覧ページ追加。
   - 左サイドバーに「無料動画」リンク追加（「商品レビュー」の直下）。
   - 管理メニューに「無料動画管理」追加。
   - CLI投稿スクリプト `scripts/post_free_video.js`（--title / --desc / --link / --thumbnail / --actress / --maker / --series / --tags / --views）。
   - 投稿スキル `.github/prompts/post-free-video.prompt.md` 追加。

### 反映箇所
- `models/Product.js`（genre フィールド追加）
- `models/FreeVideo.js`（新規作成）
- `routes/products.js`（edit/PUT/DELETE 追加）
- `routes/free-videos.js`（新規作成）
- `routes/index.js`（admin/products・admin/free-videos 追加）
- `server.js`（getProductGenre FANZAブック→FANZA同人・/free-videos ルート登録）
- `views/products/edit.ejs`（新規作成）
- `views/admin/products.ejs`（新規作成）
- `views/free-videos/index.ejs`（新規作成）
- `views/free-videos/show.ejs`（新規作成）
- `views/free-videos/edit.ejs`（新規作成）
- `views/admin/free-videos.ejs`（新規作成）
- `views/layout.ejs`（無料動画リンク・バナーウィジェット・管理メニュー更新）
- `views/gallery.ejs`（FANZAウィジェット追加）
- `scripts/post_product.js`（--thumbnail オプション追加）
- `scripts/post_free_video.js`（新規作成）
- `.github/prompts/post-fanza.prompt.md`（新規作成）
- `.github/prompts/post-free-video.prompt.md`（新規作成）

### メモ
- FreeVideo は Product とは独立したコレクション（`freevideos`）。
- サムネイルは `--thumbnail` で手動指定。FANZAの CID が分かる場合は `https://pics.dmm.co.jp/digital/video/{cid}/{cid}pl.jpg` も試せる。


---

## 2026-07-04: セキュリティレビュー結果（Claude Fable 5）

### 背景
唯一の外部公開サービス（Render.com）であるため、認証・認可・インジェクション・XSS・SSRF・オープンリダイレクトを全routes/middleware通しで監査した。

### 総評
**認可・入力検証・出力エスケープは全体的に堅牢**。特に以下は良好：
- 全書き込みルートに `ensureAuth` / `ensureAdmin` ガードあり（記事・商品・CSV・dashboard・gallery管理は管理者限定）
- コメントは所有者/管理者チェック・ObjectId検証・返信段数制限あり
- 検索ハイライトは escapeHtml してから `<mark>` 挿入（XSS防御済み）
- ギャラリーコメントは `<%= %>` エスケープ表示＋長さ制限、`escapeRegex` でReDoS/インジェクション対策
- `/out` リダイレクトはドメイン許可リストで固定（オープンリダイレクト不可）
- 外部fetch（FC2/YouTube/DMM）は固定エンドポイントのみでSSRF不可
- `users/:id` は本人/管理者のみ（`canViewUserPage`）

### 改善推奨（優先度順）
1. **[中] セッションcookieのセキュリティ属性が未設定**（server.js session設定）。`cookie: { secure: true, httpOnly: true, sameSite: 'lax' }` を本番で有効化すべき。加えて Render はHTTPSリバースプロキシ配下なので `app.set('trust proxy', 1)` が必要（これが無いと secure cookie が送出されない）。
2. **[中] CSRF対策が無い**。ログアウト（GET /auth/logout）・コメント投稿・admin操作がフォーム/リンクベースで、CSRFトークン検証が無い。`csurf` 等の導入を検討。特に破壊的なadmin系POST（bulk-delete等）は要対策。
3. **[中→低] Stored XSS（記事本文・商品説明）**: `marked` でMarkdown→HTML変換後、サニタイズ（DOMPurify/sanitize-html）せず `<%- contentHtml %>` で生出力。ただし投稿は `ensureAdmin` 限定のため、実害は「管理者アカウント奪取時に限る」＝現状リスクは低いが、設計上は sanitize-html を通すのが望ましい。
4. **[低] セキュリティヘッダ未設定**: `helmet` 未使用。CSP・X-Content-Type-Options 等を付与すると多層防御になる。
5. **[低] レート制限なし**: ログイン/コメント/いいねAPIにレート制限が無い。`express-rate-limit` で軽く入れると濫用対策になる。

### メモ
- SESSION_SECRET は本番で環境変数必須（未設定時のdevデフォルトはNODE_ENV=production では発動しない実装になっており適切）。
- 最優先は 1（trust proxy + secure cookie）と 2（CSRF）。いずれも数十行で対応可能。

---

## 2026-11-08: Render Free のスリープ対策を GitHub Actions から Cloudflare Workers の Cron に置き換える

### 背景
- サイトが10分ほどアクセスされないとスリープし、次のアクセスで起動に時間がかかる（実測 `/healthz` が 32 秒）。Render 公式: 無料の Web サービスは15分アクセスがないとスリープ・起動に約1分
- GitHub Actions の keep-alive（`render-keepalive.yml`・5分おき）は GitHub 側で Disable されていた。動いていた間も、実行履歴（2026-03-24）の実際の間隔は **20〜35 分**で、15分に間に合わなかった（GitHub の定期実行は混雑すると大きく遅れる）

### 決定
- **Cloudflare Workers の Cron Trigger**（無料・1分単位で正確・R2 で使っている Cloudflare のアカウント）で `/healthz` を**5分おき**に叩く（`tools/keepalive-worker/`）
  - 失敗したら5秒後に1回やり直し、2回とも失敗なら例外（Cloudflare の画面に失敗として残る）。公開 URL・fetch の入口は作らない（`workers_dev = false`）
- `/healthz` は `lib/healthz.js` に出し、`server.js` の一番手前（セッション・Passport・アクセス集計・成人確認より前）へ。いつも 200（DB が落ちていても。Render のヘルスチェックに使われていても起動中に落とさないため）・本文に `db=` の状態・no-store
- 古い `render-keepalive.yml` は Disable のまま（消してもよい）

### 結果
- 初回の実行（デプロイの約10分後）が、スリープ中のサイトを 22 秒で起こし、以降は 5 分おきに 300ms 台で応答

### 気を付けること
- Render Free は月750時間（ワークスペース共有）。常時起動は 24×31=744 時間で、無料の Web サービスは1つだけにすること（ほかにあると月末に枠を使い切り全部止まる）
- Render は無料のサービスをいつでも再起動することがある（スリープが「ゼロ」になるわけではない）

## 2026-11-29: 検索ロボットと SNS のカードに入口を開く（人への年齢確認は変えない）

### 背景
- 全ページの年齢確認（2026-04-20）が、検索ロボットと SNS のカードを作る仕組みも `/adult/confirm`（robots.txt で Disallow）へ転送していた。
  サイトマップにギャラリーは0件。公開サイトで確かめた。載せた63作品の閲覧は合計71・いいね0
- `og:image` の `siteicon.png` は SVG へ転送されていて、カードに絵が出ない状態だった

### 決定
- **本物と確かめた検索ロボット（Google・Bing）だけ**年齢確認を通す（IP の逆引き → 正引き。`googleusercontent.com` は認めない）。
  人と同じ本文を返し、広告は出さない。やめるときは環境変数 `SEARCH_BOT_ACCESS=0`（Google の成人向けサイトの指針に沿う）
- SNS のカードを作る相手（X・Facebook・LINE・Discord など）には、題名・説明・絵だけのページを返す。**原画はカードに出さない**。
  絵は作品の `cardUrl`（隠した版。今はまだ作っていない）か、看板の絵 `public/images/og-card.png`
- ロボットが見に来た分は閲覧数に数えない
- R18 の印がある絵を含むギャラリーのページに `<meta name="rating" content="adult">`
- サイトマップにギャラリー（一覧・シリーズ・1枚ずつ・画像の場所）を載せる。1時間覚える
- R2 の `cards/` はカードの絵の置き場。ギャラリーの同期では拾わない

### 反映箇所
- `middleware/botAccess.js`（新）・`middleware/adultGate.js`・`server.js`
- `routes/gallery.js`・`models/GalleryImage.js`（`cardKey`・`cardUrl`）・`scripts/sync_r2_gallery.js`
- `lib/gallerySitemap.js`（新）・`views/bot-card.ejs`（新）・`views/layout.ejs`
- テスト: `node --test tests/botAccess.test.js`

### 気を付けること
- 通信量: 1ページ約24KB・サイトマップの全779ページを1回巡回されて約20MB（画像は R2 から）。4月の帯域の件があるので、公開後しばらく見る
- 公開後に Search Console の URL 検査で、年齢確認に飛ばされないことを確かめる。失敗するとログに `[bot] 検索ロボットと確かめられませんでした ip=…`
- Render の手前の IP の見出しは公開環境では未確認（`CF-Connecting-IP` → `True-Client-IP` → `X-Forwarded-For` の先頭の順）。
  本物の検索ロボットの IP を見出しに偽って書けば通れる可能性は残る（もともと「はい」を押すだけの確認なので許容）

## 2026-12-27 デザインをミニマル洗練テーマに変更

### 決定
- 「ネオンナイト」（紫〜ピンクのグラデ・発光・常時アニメ）をやめ、**ミニマル洗練テーマ** `public/css/theme-refined.css` に置き換えた（`theme-neon.css` は削除）。ダーク基調は維持
- 色は暗いグレー面＋1px の罫線＋単色アクセント（`#6f5fe6`）だけ。グラデーションは `--gradient-1〜3` を単色に差し替えて一括で外した
- アフィリエイトの購入ボタン（`.btn-affiliate` / `.btn-dlsite`）だけ赤を残し、導線を一番目立たせる
- 文字は Inter + Noto Sans JP、行間 1.75。カードのホバーは浮かせず罫線を明るくするだけ
- クラス名・HTML 構造は変えていない（`views/layout.ejs` の CSS 読み込みとフォント指定のみ変更）

### 気を付けること
- `style.css` に直書きされた古いグラデ指定が残っている（ページ固有部分）。見つけたら `theme-refined.css` に上書きを足す

### 追記（2026-12-27）ページ内 `<style>` の白カードを暗い面に統一
- ギャラリー・無料動画・商品一覧・ギャラリー詳細などは各 ejs の `<style>` に白背景＋暗い文字が直書きされており、暗いテーマで浮いていた
- `theme-refined.css` に `body .xxx` の詳細度で上書きを追加（ejs は触っていない）。新しいページに白カードを足すときも同じ要領で上書きする

## 2026-12-27 レイアウトを上部ナビ＋ヒーロー型に刷新（design.com 風）

### 決定
- 左サイドバー（幅120px）をやめ、**上部固定ナビ**に変更。ロゴ／ホーム・商品レビュー・無料動画・ギャラリー・動画・「その他」（インコっち・Koma・お知らせ・ヘルプ）／検索／ログイン（ログイン後はアバターのメニュー）。管理者には「管理」メニューも出す。メニューは `<details>` で作り、JS は外側クリックで閉じる処理だけ
- モバイル（768px以下）は従来どおりドロワー（`#left-rail`、`mobileSidebar.js` をそのまま使用）。ドロワーに検索欄を追加
- トップページ（`isHome`）に**ヒーロー**（見出し・大きな検索欄・ジャンルのチップ）を追加。`routes/index.js` から `isHome: true` を渡す
- 一覧のカードは枠を外し「画像＋下にタイトル」の軽いタイルに。セクション間は 4rem、見出し右に「一覧へ」のテキストリンク
- 旧サイドバーのスポンサーバナー（DLsite/FANZA/DMM）は**フッター上の横並びの帯**へ移動（マークアップ・スクリプトはそのまま）。サイドバーの Koma バッジはフッターと重複していたので削除
- 新規 `public/css/layout-modern.css`（`theme-refined.css` の後に読み込み）。`--left-rail-width: 0px` で旧レイアウトの余白計算を無効化

### 気を付けること
- 外部の購入・視聴ボタン（インラインで背景色を指定したもの）は赤い丸ボタンとして残している

## 2026-12-27 検索を商品・無料動画の部分一致に変更
- `/search` は記事（`$text`）だけを検索していたため、公開記事停止中（`EMERGENCY_DISABLE_PUBLIC_ARTICLES`）は常に0件だった。
- 記事停止中は記事を検索せず、`Product`（title/body/genre）と `FreeVideo`（title/description/maker/series/tags/actress）を部分一致で検索する。ジャンル絞り込みは商品のみ（価格・リリース日の項目は商品に無いため未対応）。
- 検索フィルタのボタンがはみ出さないよう `theme-refined.css` を調整。

## 2026-12-29 ギャラリーを一旦公開停止
- 公開側の `/gallery`（一覧・詳細・シリーズ・タグ・いいね/ブックマーク/コメント）は 410「一時停止中」を返す。`/gallery/admin` 系の管理画面は停止中も使える。
- 停止中はナビ・フッター・トップの新着画像・ヘルプのボタン・マイページのブックマーク欄を隠し、`robots.txt` で `Disallow: /gallery`、サイトマップからも除外、noindex。
- 再開するには Render の環境変数 `EMERGENCY_DISABLE_PUBLIC_GALLERY=0` を設定する（記事の `EMERGENCY_DISABLE_PUBLIC_ARTICLES` と同じ方式で、既定は停止）。

## 2026-12-29 ギャラリー管理をサムネイル一覧＋選択削除に刷新
- `/gallery/admin`（管理者のみ）を表形式からサムネイルのグリッドに変更。画像をクリックして選択し、「N件を削除」で一括削除（既存の `POST /gallery/admin/bulk-delete` を使用。R2の原画像・カード画像・コメントも消え、取り消せない）。
- 96件ずつのページ送りとフォルダ（r2Key の先頭）絞り込みを追加（以前は先頭200件のみ表示）。公開側が停止中でも管理画面は使える。

## 2026-12-29 ギャラリー管理に表示モード／削除モードを追加
- 既定は「表示モード」：サムネイルをクリックすると原寸のライトボックスで表示（◀▶／矢印キーで前後、Esc／絵・背景・✕のクリックで閉じる）。
- 「削除モード」に切り替えたときだけ選択・削除バーが出る。表示モードに戻すと選択は解除（誤削除の防止）。

## 2026-12-29 ギャラリー管理に非表示モードを追加（削除せず公開側から隠す）
- 管理画面に「非表示モード」を追加。選んだ画像を `status: 'draft'` にして、公開ギャラリー（一覧・シリーズ・タグ・詳細・トップ・サイトマップ・SNSカード・マイページのブックマーク）に出さない。画像は R2 にも DB にも残り、「表示に戻す」で `published` に戻せる（`POST /gallery/admin/set-visibility`）。
- 管理画面では非表示の画像を薄く＋「非表示」バッジで表示し、「表示状態」で絞り込める。モードを切り替えると選択は必ず解除する（非表示のつもりで選んだ画像を削除しないため）。

## 2026-12-29 ギャラリーの公開を再開／表示を管理画面と同じ形に／画像とGIFを分離
- 公開再開：停止スイッチの既定を反転。`EMERGENCY_DISABLE_PUBLIC_GALLERY=1` のときだけ停止（旧：未設定で停止、`=0` で再開）。Render に `=1` が入っていないこと。非表示（`draft`）にした画像は引き続き公開側に出ない。
- 表示方式：トップの「最新の追加画像」・シリーズ別・タグ別を、管理画面と同じ小さなサムネイルのグリッドに変更（共通部品 `views/partials/gallery-thumbs.ejs`）。クリックで原寸のライトボックス（◀▶／矢印キー、絵・背景・✕クリック／Escで閉じる）。ライトボックスから詳細・コメントページへ行ける。シリーズ／タグの1ページは20件→60件。
- 画像とGIFのページ分け：`?type=gif` で GIF、既定は画像（`r2Key` が `.gif` で終わるかで判定）。トップ・シリーズ・タグの各ページに「画像／GIF」タブ。ページ送りでも種類を保つ。

## 2026-12-29 ギャラリートップを「新しい順グリッド＋絞り込み＋ページ送り」に変更／合間に Koma と広告
- `/gallery` は、これまでのシリーズ（フォルダ）カード一覧をやめ、最新順の小さなサムネイルのグリッドにした。既定100件／ページ、表示件数は 50/100/200/300 から選べる（`?per=`）。
- 絞り込み：タイトル（フォルダ）、キーワード（タイトル・タグの部分一致）、画像／GIF。ページ送りでも条件を保つ。シリーズ別・タグ別ページ（`/gallery/series/:folder`、`/gallery/tag/:tag`）は従来どおり残す。
- サムネイルの合間（30枚ごと）に、奇数番目は Koma アプリの案内（`/koma` と Google Play）、偶数番目は広告タグ（`AdTag` の default）を差し込む（`partials/gallery-thumbs.ejs`、シリーズ別・タグ別にも適用）。

## 2026-12-29 GIFページは10件固定・大きめ表示
- GIF（`?type=gif`）は重いので、トップ／シリーズ別／タグ別とも1ページ10件に固定（表示件数の切り替えは無効、`per` は無視）。サムネイルは約300pxの大きめで、全体が見えるよう `contain` 表示。画像ページは従来どおり（既定100件・小さめ）。

## 2026-12-29 ギャラリー：拡大表示でそのままいいね／詳細ページとコメントを廃止
- 一覧の拡大表示（ライトボックス）に♡ボタンを追加。押すと `POST /gallery/:id/like`（ログイン必須・公開中の画像のみ）でいいねを切り替え、件数をその場で更新。未ログインは「いいねするにはログインしてください」を表示（拡大表示は閉じない）。
- 詳細ページ（`GET /gallery/:id`、`views/gallery-detail.ejs`）とコメント機能（投稿・削除ルート）を廃止。旧詳細URLは `/gallery` へ 301。SNSボット向けのカード表示は従来どおり（手前の `socialCard` が処理）。コメントのデータ（`GalleryComment`）は DB に残す。ブックマークのルートは残すが、画面上の操作は無い。

## 2026-12-29 ギャラリー：いいね数・閲覧数の表示、閲覧数の計測、並び順の切り替え
- サムネイル左上に「♥いいね数／👁閲覧数」、拡大表示にもいいね（ボタン）と閲覧数を表示。いいね・閲覧数は操作に合わせて一覧側もその場で更新。
- 閲覧数：詳細ページ廃止に伴い、拡大表示を開いたときに `POST /gallery/:id/view` で +1（ボットは数えない。同じセッションでは同じ画像を重ねて数えない。公開中の画像のみ）。
- ギャラリートップに「並び順」を追加：新着順（既定）／古い順／いいねが多い順／閲覧数が多い順／タイトル順（`?sort=new|old|likes|views|title`、不正値は新着順）。絞り込み・画像/GIF・ページ送りでも保つ。

## 2026-12-29 ホームに画像／GIFのいいねランキング TOP10
- ホームの「新着ギャラリー画像」の下に、「画像のいいねランキング TOP10」「GIFのいいねランキング TOP10」を追加。公開中で、いいねが1件以上の画像だけを、いいねの多い順（同数は閲覧数→新しい順）に最大10件。該当が無い種類は枠ごと出さない。ギャラリー公開停止中は出さない。
- 順位バッジ（1〜3位は金銀銅）付きのサムネイルで、クリックすると拡大表示（その場でいいね可）。「ギャラリーへ」はいいね順の一覧（`/gallery?sort=likes`、GIFは `&type=gif`）へ。共通部品 `gallery-thumbs.ejs` は `uid` を渡すと1ページに複数置ける。

## 2026-12-29 無料動画の自動追加（DMMアフィリエイトAPI）
- `scripts/auto_add_free_videos.js`（`npm run auto:free-videos`）：DMM アフィリエイトAPI（FANZA動画・人気順）から、未登録の作品を `FreeVideo` に追加する。既定5件／回（`--limit`／`AUTO_FREE_VIDEO_LIMIT`）、`--dry-run` で書き込まず確認、`--keyword` で絞り込み。人気順の上位500件から探す。
- リンクは API が返す `affiliateURL` をそのまま使う。API に説明文・再生回数が無いため、説明は「メーカー／出演／シリーズ／ジャンル」から組み立て、再生回数は入れない。サムネイルは API の画像URL。
- 重複防止：`FreeVideo.contentId`（DMM の content_id、unique sparse）と、同じタイトルの既存（手動登録分）で判定。
- 定期実行：`.github/workflows/auto-add-free-videos.yml`（毎日 日本時間 06:23、手動実行も可）。GitHub の secrets に `MONGODB_URI`・`DMM_API_ID`・`DMM_AFFILIATE_ID`（任意で `AUTO_FREE_VIDEO_LIMIT`）が必要。未設定なら何もせず終了する。

## 2026-12-29 ギャラリー管理に「すべて／画像／GIF」のタブを追加
- `/gallery/admin?type=image|gif`。タブに件数を表示。フォルダ・表示状態の絞り込み、ページ送りでも種類を保つ。GIF は重いので1ページ30件（画像・すべては96件）。

## 2026-12-29 無料動画の自動追加：VR作品を除外／詳細ページの説明の重複を解消
- `auto_add_free_videos.js`：タイトルが【VR】【8KVR】等、またはジャンルに VR を含む作品は自動追加しない。
- 無料動画の詳細ページ：自動追加分（`contentId` あり）は説明文を表示しない（内容が出演者・メーカー・タグと重複するため）。手動登録分は従来どおり表示。

## 2026-12-29 インコっちを非公開化／お知らせに直近の変更を追加
- `/inkocchi` は 410 の案内ページを返し、メニューから外し、robots.txt で Disallow・noindex。既定で非公開。再公開は環境変数 `EMERGENCY_DISABLE_PUBLIC_INKOCCHI=0`。
- `/updates` に、インコっち非公開・無料動画の自動追加・ギャラリーの刷新（画像/GIF・いいね・並び順・ランキング）・デザイン刷新と検索改善を追記。

## 2026-12-29 商品レビューを非公開化／「動画」を「R18同人ゲームプレイ動画」に改名
- `/products`（一覧・詳細）は 410 の案内ページを返し、メニュー・トップ・検索・ヘルプから外し、robots.txt で Disallow・noindex。管理用の登録・編集・削除（`/products/new`、`/:id/edit`、POST/PUT/DELETE）と `/admin/products` は使える。既定で非公開。再公開は `EMERGENCY_DISABLE_PUBLIC_PRODUCTS=0`。
- メニューとページ見出しの「動画」（`/videos`、YouTube ruruGamesJP）を「R18同人ゲームプレイ動画」に変更。

## 2026-12-29 ホームの見出し・説明文をサイトの内容に合わせて変更
- レビュー更新を終えたため、ホームの見出しを「R18同人ゲームの、プレイ動画と無料動画。」に変更。サブコピー・meta description・ヘルプの導入文もレビュー前提の表現をやめた。

## 2026-12-29 ホームにギャラリーが「ほぼ毎日更新」であることを追記
- ホーム上部の説明文と「新着ギャラリー画像」の見出しに「ほぼ毎日更新」を表記。

## 2026-12-29 ホームを画像主役の構成に刷新／GIFのいいねTOP10を表示
- ヒーロー：左に見出し（Dela Gothic One）・検索、右に新着6枚のモザイク。以降は 新着ギャラリー（高さをそろえた横スクロール）→ 画像／GIFのいいねランキング TOP10（大きな順位数字の横一列）→ FANZA無料動画（1枚大＋4枚）→ プレイ動画（YouTube 3本）→ DLsite週間ランキング。スタイルは `public/css/home.css`（ホームのみ読み込み）。
- いいねランキング：いいね0件でも表示（いいね順、同数は閲覧数順）。これまで GIF は誰もいいねしていないため表示されなかった。
- ホームから、非公開中の商品レビュー・記事の枠と、おすすめ動画の枠を外した（`/videos` には残っている）。

## 2026-12-29 ホーム以外のページにも同じデザインを展開
- 共通CSS `public/css/pages.css`（全ページで読み込み）：見出しを Dela Gothic One に統一、ページ頭を左そろえに、画像／GIFタブを下線タブに、絞り込み欄を下線区切りに、ページ送りを丸いボタンに。
- 無料動画一覧：画像主役のカード（3列）に作り直し、**24件ずつのページ送りを追加**（毎日5本ずつ増えるため）。
- プレイ動画（/videos）：サムネイル大のカード一覧に変更（新着・おすすめ各6本まで）。
- 検索：商品が非公開のため、ジャンル・価格・リリース日の絞り込み欄を削除。ヘルプ：コメント機能・価格のFAQなど現状に合わない説明を差し替え。
- DMMウィジェットが携帯幅で横にはみ出すのを、枠内スクロールで防止。

## 2026-12-29 ギャラリーのシリーズ・タグページを同じデザインに
- `gallery-series.ejs` / `gallery-tag.ejs`：古いインラインCSS（白いカード等）をやめ、パンくず・左そろえの見出し・下線タブ・丸いページ送り・おすすめ動画（1本）に統一。

## 2026-12-29 マイページを新デザインに（いいねした画像・GIFを中心に）
- 「いいねした画像」「いいねしたGIF」をサムネイル一覧で表示（クリックで拡大、その場でいいね解除可）。ブックマーク画像・古いコメント・短評は、データがあるときだけ表示。

## 2026-12-29 お知らせにデザイン刷新を追記
- `/updates` に「サイト全体のデザインを刷新しました」を追加（ホーム刷新、各ページの統一、無料動画のページ送り、マイページのいいね一覧）。
