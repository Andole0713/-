# 会員サイト 本番セットアップ手順

`app/` の会員サイトを本番運用するための手順です。上から順に進めてください（目安：2〜3時間）。

## 全体の仕組み

| 役割 | サービス | 内容 |
| --- | --- | --- |
| 画面 | GitHub Pages | `app/` のファイルを公開（無料） |
| ログイン・データ | Supabase | 会員アカウント、プロフィール、課題、レッスン、提出動画の記録 |
| 月額課金 | Stripe | 決済ページ、カード変更・プラン変更・解約（カスタマーポータル） |
| お客様の動画 | Supabase Storage | 会員ページから直接アップロード。本人とコーチだけが見られ、3か月後に自動削除 |
| 解説動画・ドリル | YouTube | スタッフが「限定公開」でアップし、レッスンにリンクを貼る |

```
会員 ──(ログイン/閲覧/提出)──▶ Supabase（データベース・RLSで本人のデータのみ）
  │                                  ▲
  └──(申し込み)──▶ Stripe 決済 ──(Webhook)──┘ 契約状態を自動反映
```

- 契約中（`active` / `trialing`）の会員だけが動画を提出できます。未契約の会員にはプラン選択画面が表示されます。
- 会員は自分のデータしか見られません。管理者（コーチ）は全会員のデータを見て編集できます。
- プランと契約状態は Stripe から自動で反映されます。会員が自分で書き換えることはできません。

## 費用の目安（会員100名以上）

| サービス | 費用 |
| --- | --- |
| Supabase Pro | 月 $25（無料プランは1週間アクセスがないと停止するため、本番では Pro を推奨）。動画の保存容量はプランに含まれる範囲で収まる見込み（3か月で自動削除） |
| Stripe | 決済額の 3.6%（月額固定費なし） |
| メール送信（Resend など） | 月 3,000 通まで無料 |
| GitHub Pages / YouTube | 無料 |

---

## 1. Supabase プロジェクトを作る

1. https://supabase.com でアカウントを作成し、「New project」を作成
   - Region は **Northeast Asia (Tokyo)** を選択
   - Database Password は安全な場所に保管
2. 左メニュー **SQL Editor** を開き、`supabase/migrations/20260926000000_init.sql` の中身をすべて貼り付けて **Run**
   - あとから追加された設定ファイル（`supabase/migrations/` の日付が新しいもの。例：`20261004000000_my_clubs.sql`、`20261005000000_extra_submissions.sql`、`20261006000000_member_experience.sql`、`20261007000000_drills.sql`、`20261008000000_roadmap.sql`、`20261009000000_roadmap_extras.sql`、`20261010000000_roadmap_unpublish.sql`、`20261011000000_rounds.sql`、`20261012000000_round_halves.sql`、`20261013000000_admin_ops.sql`、`20261014000000_admin_insights.sql`、`20261015000000_drill_tags.sql`、`20261016000000_submission_cancel.sql`、`20261017000000_quota_exempt.sql`、`20261018000000_credits.sql`、`20261019000000_account_deletion.sql`、`20261020000000_celebrations.sql`）も、同じように古い順に実行してください。初期設定を新しく実行した場合も、重ねて実行して問題ありません
3. 動画の保存場所を確認
   - 左メニュー **Storage** に `swing-videos`（非公開）ができていることを確認
   - **Project Settings → Storage** の **Upload file size limit** を大きめ（例：5GB）に変更（1本あたりの上限は設けない運用のため。Pro プランで変更できます）
4. **Project Settings → API** で次の2つを控える
   - `Project URL`（例：`https://abcdefgh.supabase.co`）
   - `anon public` key
   - ※ `service_role` key は絶対に公開しないでください

## 2. 画面の設定と公開（GitHub Pages）

1. `app/config.js` を編集
   - `SUPABASE_URL` と `SUPABASE_ANON_KEY` に手順1-4の値を入れる
   - `SCHOOL_NAME` とプランの料金表示（`PLANS`）を書き換える
2. 公開は設定済みです（Settings → Pages の Source が **GitHub Actions**）。`main` に変更を取り込むと自動で公開されます
3. 数分後、`https://<ユーザー名>.github.io/<リポジトリ名>/app/` で会員サイトが開きます
   - このリポジトリの場合：`https://andole0713.github.io/-/app/`
   - 以降、この URL を「サイト URL」と呼びます

## 3. Supabase のログイン設定

**Authentication → URL Configuration**
- Site URL：サイト URL（例：`https://andole0713.github.io/-/app/`）
- Redirect URLs：同じサイト URL を追加

**Authentication → Emails → SMTP Settings（重要）**
- Supabase 標準のメール送信は1時間に数通までの制限があり、本番では届かなくなります。
- [Resend](https://resend.com) などで送信用のアカウントを作り、SMTP 情報を設定してください。
- あわせて **Email Templates** で確認メール・パスワード再設定メールの文面を日本語に変更しておくと親切です。

## 4. Stripe の設定

1. https://stripe.com でアカウントを作成（最初は「テストモード」で進める）
2. **商品カタログ** で「サブスクリプション制」の商品を作成し、**月額の継続価格** を設定
   - 価格の **価格 ID**（`price_...`）を控える
   - 12か月上達プログラム（12か月・一括払い）は、今は LINE・電話での申し込みです（手順8を参照）
3. **設定 → Billing → カスタマーポータル** を開き、次を有効にして保存
   - 支払い方法の更新、請求書履歴
   - サブスクリプションのキャンセル（最低4か月の契約期間は、利用規約での案内をおすすめします）
4. **開発者 → API キー** でシークレットキー（`sk_test_...`）を控える

## 5. 決済処理（Edge Functions）をデプロイ

パソコンのターミナルで、このリポジトリのフォルダに移動して実行します（Node.js が必要）。

```bash
npx supabase login
npx supabase link --project-ref <プロジェクトID>   # URL の https://<ここ>.supabase.co 部分

npx supabase secrets set \
  STRIPE_SECRET_KEY=sk_test_... \
  STRIPE_PRICE_SUBSCRIPTION=price_... \
  SITE_URL=https://andole0713.github.io/-/app

npx supabase functions deploy create-checkout-session
npx supabase functions deploy create-portal-session
npx supabase functions deploy stripe-webhook --no-verify-jwt
```

### 古い動画の自動削除（3か月）

お客様の動画は、送信から3か月たつと自動で削除されます。そのための処理をデプロイし、毎日1回動くように設定します。

```bash
# 推測されにくい長い文字列を決めて登録（例：パスワード生成ツールで作った40文字以上）
npx supabase secrets set CRON_SECRET=<長いランダムな文字列>
npx supabase functions deploy purge-old-videos --no-verify-jwt
```

Supabase の **Database → Extensions** で `pg_cron` と `pg_net` を有効にし、**SQL Editor** で次を実行します（`<プロジェクトID>` と `<CRON_SECRET>` は置き換え）。

```sql
select cron.schedule(
  'purge-old-videos',
  '0 3 * * *',  -- 毎日 3:00（UTC）＝日本時間 12:00
  $$
  select net.http_post(
    url := 'https://<プロジェクトID>.supabase.co/functions/v1/purge-old-videos',
    headers := jsonb_build_object('Authorization', 'Bearer <CRON_SECRET>')
  );
  $$
);
```

### お知らせメール（レッスン到着・面談の前日）

会員へのお知らせメールは [Resend](https://resend.com)（無料プラン：1日100通・月3,000通まで）から送ります。

1. Resend に登録し、**Domains** で送信に使うドメイン（例：`tefcas-creation.com`）を追加して、表示される DNS の設定をドメインの管理画面に登録する（確認が終わるまで、会員宛てには送れません）
2. **API Keys** でキーを作成する（`re_` で始まる文字列。**このキーは誰にも送らないでください**）
3. ターミナルで次を実行

```bash
npx supabase secrets set \
  RESEND_API_KEY=re_... \
  MAIL_FROM="All Time Golf <info@送信に使うドメイン>" \
  SITE_URL=https://andole0713.github.io/-/app
npx supabase functions deploy notify-lesson
npx supabase functions deploy meeting-reminders --no-verify-jwt
```

- **レッスン到着**：管理者がレッスンを新しく保存すると、自動でメールが送られます（作成画面の「会員にメールでお知らせする」を外すと送りません）
- **面談の前日**：毎日1回、翌日（日本時間）に面談がある会員へ送ります。**SQL Editor** で次を実行してください（`CRON_SECRET` は動画の自動削除と同じもの）

```sql
select cron.schedule(
  'meeting-reminders',
  '0 1 * * *',  -- 毎日 1:00（UTC）＝日本時間 10:00
  $$
  select net.http_post(
    url := 'https://<プロジェクトID>.supabase.co/functions/v1/meeting-reminders',
    headers := jsonb_build_object('Authorization', 'Bearer <CRON_SECRET>')
  );
  $$
);
```

会員は「アカウント → お知らせメール」でいつでも停止できます。

### コンシェルジュサポートの返信メール・スタッフへのまとめメール

先に **SQL Editor** で `supabase/migrations/20261123100000_staff_tools.sql` を実行してから、ターミナルで次を実行します（`RESEND_API_KEY`・`MAIL_FROM`・`SITE_URL`・`CRON_SECRET` は上で登録したものをそのまま使います）。

```bash
npx supabase functions deploy notify-concierge
npx supabase functions deploy staff-digest --no-verify-jwt
npx supabase functions deploy meeting-reminders --no-verify-jwt   # 面談ごとに送るように変わったので、もう一度デプロイ
```

- **コンシェルジュサポートの返信**：スタッフが管理画面から連絡を送ると、会員に「連絡が届きました」とメールで知らせます（同じ会員には1時間に1通まで。送る画面の「会員にメールでも知らせる」を外すと送りません）
- **スタッフへのまとめ**：毎日 11:00 と 17:00（日本時間）に、スタッフ（管理者）全員へ「新しい動画・返信目標を過ぎた動画・お返事待ち・取り消し依頼・結果が未入力の面談」の数を送ります（どれも0件なら送りません）。**SQL Editor** で次を実行してください（`<プロジェクトID>` と `<CRON_SECRET>` は置き換え）

```sql
select cron.schedule(
  'staff-digest',
  '0 2,8 * * *',  -- 毎日 2:00・8:00（UTC）＝日本時間 11:00・17:00
  $$
  select net.http_post(
    url := 'https://<プロジェクトID>.supabase.co/functions/v1/staff-digest',
    headers := jsonb_build_object('Authorization', 'Bearer <CRON_SECRET>')
  );
  $$
);
```

## 6. Stripe Webhook を登録

1. Stripe の **開発者 → Webhook → エンドポイントを追加**
2. エンドポイント URL：`https://<プロジェクトID>.supabase.co/functions/v1/stripe-webhook`
3. 送信するイベント：
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `customer.subscription.paused`
   - `customer.subscription.resumed`
4. 作成後に表示される **署名シークレット**（`whsec_...`）を登録

```bash
npx supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...
```

## 7. 管理者（コーチ）アカウントを作る

1. 会員サイトの「新規登録」からご自身のアカウントを作成
2. Supabase の **SQL Editor** で次を実行（メールアドレスは置き換え）

```sql
update public.profiles set role = 'admin' where email = 'coach@example.com';
```

3. 再ログインすると管理画面（提出動画・会員一覧）が表示されます
   - 2人目以降のコーチは、管理画面の会員詳細で「権限」を「管理者」に変更できます

## 8. LINE・電話で申し込んだ会員（12か月上達プログラムなど）を利用可能にする

カード決済をしていない会員は、管理者が「利用期限」を設定すると会員ページを使えるようになります。

1. 会員に、会員サイトの「新規登録」からアカウントを作ってもらう
2. 管理者でログイン →「会員一覧」→ 該当の会員を開く
3. 「プラン」を **12か月上達プログラム** に、「利用期限」を受講の最終日に設定して **保存する**
4. 期限を過ぎると、自動的に動画提出ができなくなります

### 面談の予約（LINE）

会員のマイページに「LINEで面談を予約する」ボタンがあります。LINEで日程が決まったら、会員詳細の面談「＋ 予約」から登録すると、会員のマイページに表示されます。予約のときに「支払い方法」（権利を使う／都度払い／無料）を選びます。

### 権利（動画・面談の回数）

`20261018000000_credits.sql` を実行すると、動画提出と面談の回数を「権利」で管理します。

- **毎月1日（日本時間）**、契約中の会員にプランごとの回数が付与されます（梅：動画1回／竹：動画2回／松：動画2回・面談1回）
- 権利は **付与された月から半年後の月末まで** 有効です（例：10月に付与 → 翌年4月30日まで）。過ぎると消えます
- 使うときは **期限が近いものから** 使われます
- 初めて契約した会員には、**初回無料のオンライン面談** の権利が1回付きます（設定時点ですでに契約中の会員には付きません）
- **11日以降に契約した会員** は、初月分は自動で付与されません。会員詳細の「権利」カードで **今月分を付与** を押すと付与できます（お客様しだいで判断）
- 動画は送った時点で1回使います。「提出回数に数えない」にすると戻ります
- 面談は **予約した時点** で1回使います。キャンセルにすると戻り、欠席は戻りません。権利がないときは「都度払い（未払い）」で予約し、お支払いを確認したら **支払い済みにする** を押します（ダッシュボードに未払いの一覧が出ます）
- 追加購入（LINEで申し込み → お支払い確認）は、会員詳細の「権利」カードの **＋ 動画1回／＋ 面談1回** から追加します
- 付与は、会員がマイページを開いたとき・管理者がダッシュボードを開いたときにも自動で行われます。毎日確実に付与するには、**Database → Extensions** で `pg_cron` を有効にしてから、`20261018000000_credits.sql` をもう一度実行してください（毎日 0:05 に付与の確認が動きます）

回数の確認はデータベース側（`can_submit_video()`・面談の予約）でも行っているため、画面を操作しても権利を超えて使うことはできません。

### 解約・アカウント削除

**解約（Web）**：カード決済の会員は、アカウント画面の「契約・お支払い（プラン変更・解約）」から、ご自身で解約できます（Stripe のカスタマーポータル）。LINE で解約の連絡があった場合も、このボタンを案内してください。

Stripe の管理画面 **設定 → Billing → カスタマーポータル** で、次のように設定します。

- 「サブスクリプションのキャンセル」を **オン**、キャンセルのタイミングは **請求期間の終了時**（支払い済みの期間は使えるように）
- 「キャンセル理由を収集する」を **オン**（管理画面のお知らせに理由が表示されます）

Web で解約・解約の取り消し・契約終了があると、管理画面のダッシュボードの「解約・退会のお知らせ」に表示されます（`stripe-webhook` を再デプロイしてください）。

**アカウント削除**：会員はアカウント画面の一番下から、アカウントの削除を申し込めます（App Store・Google Play の決まりで必要な機能です）。

- 月額の支払いが続いている間は削除できません（先に解約が必要）
- 申し込みから **30日間** は、ログインすると元に戻せます。会員一覧には「削除予定」と表示されます
- 30日を過ぎると、毎日動く `purge-old-videos` が、動画ファイル・記録（レッスン・スコア・カウンセリングシート・担当者メモなども含む）をすべて削除します（`purge-old-videos` を再デプロイしてください）
- 削除した会員のメールアドレスは、読めない形（ハッシュ）だけ残ります。同じメールアドレスで再登録すると、お知らせに「再登録」と表示されます（初回無料面談は通常どおり付与されます）
- 申し込み・取り消し・削除完了も、お知らせに表示されます

### ドリル動画（ドリル集）

管理画面の「ドリル集」でドリル（動画ファイル または YouTube のリンク）を登録し、レッスン作成画面で選んで会員に送ります。

- 同じドリルを何人の会員にも使い回せます（動画は1回だけ保存されるので、容量を節約できます）
- 会員ページの「ドリル」に、これまで届いたドリルがたまっていきます。**契約中（利用期限内）はいつでも見られ**、契約が終わると見られなくなります
- ドリルは自動では削除されません。不要になったら「ドリル集」から削除してください
- 動画ファイルは Storage の `drill-videos` に保存されます。大きな動画を扱うため、Supabase の **Storage → Settings → Upload file size limit** を 500MB 程度に上げてください（無料プランは 50MB が上限）

### ドリルの定期公開（ロードマップ）

入会時の初回カウンセリングで、会員ごとに「毎月1本のドリル」の計画（ロードマップ）を作ります。

1. 管理者でログイン →「会員一覧」→ 会員を開く →「ドリル定期公開」で最初の公開日と月数（通常12）を入れて **ロードマップを作成する**
2. 「編集する」で、各月のテーマ・ドリル（ドリル集から選ぶ）・会員へのひとことを入れて **保存する**
3. 公開日（日本時間）になると、その月のドリルが会員ページの「ドリル」に自動で公開されます。ホームにも「今月のドリル」が表示されます

会員ページでは、今月のドリルに「今日練習した」ボタン（練習した日を記録）と「今月のふり返り」の欄があり、公開された新しいドリルには NEW が付きます。管理者は会員詳細の「ドリル定期公開」で、各月の練習日数・ふり返り・未読を確認できます。ロードマップのゴールは編集画面の一番上で設定します。

公開したドリルを取り消すときは、会員詳細の「ドリル定期公開」で「取り消す」を押します（会員には「公開準備中」と表示され、ドリルは見えなくなります）。「再公開」で元に戻せます。

途中の変更：月の入れ替え（↑↓）、「この月から後ろを1か月ずらす」（休会などで延期するとき）、月の追加・削除、公開日を待たずに今すぐ公開、がいつでもできます。会員には、まだ公開前の月はテーマだけが見え、ドリルの中身は公開日まで見えません。

## 8.3 新しい Supabase プロジェクトで最初から準備するとき

これまでの SQL（`supabase/migrations/`）を1本にまとめた `supabase/setup_all.sql` を使います（元の SQL を直したら `python3 scripts/build_setup_all.py` で作り直す）。

1. Supabase でプロジェクトを作る（地域：Northeast Asia (Tokyo)。「新しいテーブルにAPIアクセスを自動で付与する」に✓、「RLS を自動的に有効化する」は付けない）
2. SQL Editor で `supabase/setup_all.sql` の中身をすべて実行する（新しいプロジェクトで1回だけ）
3. Authentication → URL Configuration
   - Site URL：`https://andole0713.github.io/-/app/`
   - Redirect URLs：`https://andole0713.github.io/-/app/**`
4. `app/config.js` の `SUPABASE_URL`・`SUPABASE_ANON_KEY`（公開可能なキー）と、`.github/workflows/deploy-functions.yml` の `SUPABASE_PROJECT_REF` を新しいプロジェクトのものにする
5. アプリで自分のアカウントを登録し、SQL Editor でスタッフにする：`update public.profiles set role = 'admin' where email = '<自分のメールアドレス>';`
6. 新しいプロジェクトのオーナーのアカウントで Access Token を発行し、GitHub の `SUPABASE_ACCESS_TOKEN` を入れ替える（8.4）
7. Secrets（CRON_SECRET・SITE_URL・hacomono の値など）を入れ直し、定期実行（cron.schedule）の URL も新しいプロジェクトのものにする
8. hacomono の開発アプリケーションの「リダイレクトURL」を `https://<新しいプロジェクトID>.supabase.co/functions/v1/hacomono-oauth` に変える

## 8.4 サーバーの処理（Edge Functions）の自動デプロイ

main に `supabase/functions` の変更がマージされるたびに、GitHub Actions（`.github/workflows/deploy-functions.yml`）が Supabase へ自動でデプロイします。パソコンでコマンドを打つ必要はありません。

**最初に1回だけ（Supabase の Owner／Administrator が行う）**
1. Supabase にログインし、右上のアイコン →「Account preferences」→「Access Tokens」を開く（https://supabase.com/dashboard/account/tokens ）
2. 「Generate new token」を押し、名前を `GitHub Actions` などにして発行する（表示されたトークンはチャットやメールに書かない）
3. GitHub のリポジトリの「Settings」→「Secrets and variables」→「Actions」→「New repository secret」
   - Name：`SUPABASE_ACCESS_TOKEN`
   - Secret：2で発行したトークン
4. GitHub の「Actions」→「Deploy Supabase Edge Functions」→「Run workflow」で一度動かし、緑のチェックが付けば完了

- トークンを登録していないあいだは、デプロイをとばします（失敗にはなりません）
- JWT 検証を無効にする関数（定期実行・Stripe・hacomono から呼ばれるもの）は `supabase/config.toml` に書いてあります。新しい関数を足すときは、ここも直します
- トークンを発行した人が組織から外れると使えなくなります。そのときは、別の Owner／Administrator が発行し直して登録し直してください

## 8.5 hacomono 連携（契約の自動反映）

hacomono の契約を見て、会員のプランと利用できる期限を自動で合わせます（契約中は期限が延び続け、解約・退会で止まる）。アプリの会員と hacomono の会員は、同じメールアドレスで自動で結びつきます（違う場合はスタッフ画面から手動で結べます）。
hacomono の API 連携オプション（月額2,000円・税抜）の契約が必要です。

1. **SQL**：SQL Editor で `supabase/migrations/20261128000000_hacomono_link.sql` を実行
2. **hacomono とつなぐ（API の鍵の受け取り）**：hacomono の API は、固定のトークンではなく、管理ユーザーで一度ログイン・同意して鍵を受け取る方式（OAuth 2.0 の Authorization Code Grant＋PKCE）です
   1. hacomono の管理画面で「API連携用」の管理ユーザーを作る（管理ロールは LEVEL1〜5。「システム管理者」で許可すると、スコープの制限が効かない）
   2. hacomono の管理画面で「開発アプリケーション」を作る
      - 名称：オルタイムゴルフ会員アプリ
      - リダイレクトURL：`https://<プロジェクトID>.supabase.co/functions/v1/hacomono-oauth`
      - スコープ：OpenID・マスタ 読取・メンバ 読取・予約 読取・予約（自由枠）・キャンセル
      - アクセストークンの有効期限は2時間、リフレッシュトークンは30日（初期値のまま）
   3. SQL Editor で `supabase/migrations/20261202000000_hacomono_oauth.sql` を実行
   4. 発行されたクライアントID・シークレットを Supabase に登録（チャットやメールに書かない）。Dashboard の Edge Functions → Secrets に入れるか、次のコマンドで登録（どちらも Supabase の Owner／Administrator の権限が必要）
      ```bash
      npx supabase secrets set HACOMONO_BRAND=<ブランドコード（管理サイトのURL https://<ここ>-admin.hacomono.jp の部分）>
      npx supabase secrets set HACOMONO_CLIENT_ID=<クライアントID>
      npx supabase secrets set HACOMONO_CLIENT_SECRET=<クライアントシークレット>
      npx supabase secrets set SITE_URL=https://andole0713.github.io/-/app
      npx supabase functions deploy hacomono-oauth --no-verify-jwt
      npx supabase functions deploy hacomono-sync --no-verify-jwt
      npx supabase functions deploy hacomono-webhook --no-verify-jwt
      npx supabase functions deploy hacomono-schedule --no-verify-jwt
      ```
   5. アプリのスタッフ画面「やること」→「🔗 hacomono 連携」で「hacomono とつなぐ」を押し、API連携用の管理ユーザーでログインして許可する。「つながっています」と出れば完了
   - 鍵（アクセストークン）は2時間で切れるので、サーバーが自動で延長します（15分ごとのシフトの読み込みのついでに延長されます）。30日以上どの自動処理も動かなかったときは、もう一度「hacomono とつなぐ」を押してください
   - 管理サイトが独自ドメインのときは `HACOMONO_ADMIN_DOMAIN`、Admin API の入口が違うときは `HACOMONO_API_BASE` で指定できます
3. **プランの結びつき**：スタッフ画面の「やること」→「🔗 hacomono 連携」で「hacomono のプランを読み込む」を押し、オンラインのプランごとにアプリのプランを選んで保存
4. **Webhook**：hacomono の管理画面「システム → 連携・拡張 → Webhook」で作成
   - URL：`https://<プロジェクトID>.supabase.co/functions/v1/hacomono-webhook`
   - 認証方式：HMAC-SHA256
   - 対象イベント：新規会員登録・契約プラン登録・契約プラン変更・契約プラン更新・契約プラン削除・プロフィール更新・プラン新規契約（予約完了・予約変更・予約キャンセルも選んでおくと、記録が残ります）
   - 作成後に表示されるシークレットを登録：`npx supabase secrets set HACOMONO_WEBHOOK_SECRET=<シークレット>`
   - 「送信テスト」を押し、スタッフ画面の「hacomono からの知らせ」に「送信テストを受け取りました」と出れば成功
5. **毎日の自動確認**（Webhook の取りこぼしに備える）：SQL Editor で次を実行（`<プロジェクトID>` と `<CRON_SECRET>` は置き換え）
   ```sql
   select cron.schedule(
     'hacomono-sync',
     '30 18 * * *',  -- 毎日 18:30（UTC）＝日本時間 3:30
     $$
     select net.http_post(
       url := 'https://<プロジェクトID>.supabase.co/functions/v1/hacomono-sync',
       headers := jsonb_build_object('Authorization', 'Bearer <CRON_SECRET>', 'Content-Type', 'application/json'),
       body := '{"mode":"all"}'::jsonb
     );
     $$
   );
   ```
6. **テスト**：テスト用の会員を hacomono とアプリの両方に同じメールアドレスで作り、hacomono でオンラインのプランを契約 → スタッフ画面で「今すぐ確認」→ アプリで使えるようになることを確かめる

- 期限の決まり：月額のプランは、契約が続いている間「来月の末日」まで（毎日延びる）。解約の手続きで終了日が決まると、その日まで。6・9・12か月のプランは、開始月から数えて「月数＋1か月目の月末」まで
- スタッフが会員の期限を長めに設定していれば、契約が続いている間は短くしません。契約が終わると、終わった日まで縮めます
- hacomono に同じメールアドレスの会員が複数いるときは自動で結ばず、スタッフ画面に「要確認」と出ます

### オンライン面談の受付時間を hacomono のシフトから作る

1. SQL Editor で `supabase/migrations/20261129000000_meeting_booking.sql` と `20261130000000_meeting_hacomono_shift.sql` を実行する
2. デプロイ：`supabase functions deploy hacomono-schedule --no-verify-jwt`
   - 必要な環境変数は上と同じ（HACOMONO_BRAND・HACOMONO_CLIENT_ID・HACOMONO_CLIENT_SECRET・CRON_SECRET・SITE_URL）。店舗が複数あるときは HACOMONO_STUDIO_ID も入れる
3. アプリのスタッフ画面「📅 オンライン面談の受付」で、担当するプロ・コーチにチェックを入れ、hacomono のスタッフコード（コーチA・B。例：`IN0001, IN0002`）を入れて保存する
4. 「今すぐ hacomono から読み込む」を押して、結果（何日分・何件）が出ることを確かめる
5. 15分ごとの自動の読み込みを登録する（SQL Editor）
   ```sql
   select cron.schedule(
     'hacomono-schedule',
     '*/15 * * * *',
     $$
     select net.http_post(
       url := 'https://<プロジェクトID>.supabase.co/functions/v1/hacomono-schedule',
       headers := jsonb_build_object('Authorization', 'Bearer <CRON_SECRET>')
     );
     $$
   );
   ```

- 受けられる時間：A・B のどちらかのシフトが「:00〜:20」を含み、その1時間（:00〜次の:00）に予約も予定ブロックも入っていないとき。面談は1つ前の :55 から（例：19時の枠 → 18:55〜19:15）
- 店舗の予約が A・B とも入っている時間は受け付けない。1件だけなら、空いている方で受け付ける
- オンライン面談は、1人のプロ・コーチにつき1時間1件まで（アプリで確かめる）
- 一度でも読み込むと、スタッフが決めた「仮の受付時間」は使わなくなる

## 9. テスト（テストモード）

1. 別のメールアドレスで会員登録 → プランを選ぶ
2. Stripe の決済ページでテストカード `4242 4242 4242 4242`（有効期限は未来の日付、CVC は任意）を入力
3. 会員サイトに戻り、マイページが表示されることを確認
4. 会員ページの「動画を送る」からスマホの動画を送信 → 管理者でログインし「提出動画」で再生できることを確認
5. 管理者で「レッスンを書く」→ 会員側の「履歴」に表示されることを確認
6. 会員の「アカウント → 契約・お支払い」から解約 → 期間終了後にプラン選択画面に戻ることを確認

## 10. 本番運用への切り替え

- [ ] Stripe を本番モードに切り替え、手順4〜6を本番用のキー・価格 ID・Webhook でやり直す
- [ ] Supabase を Pro プランに変更（自動停止の防止・毎日バックアップ）
- [ ] 独自 SMTP でメールが届くことを確認
- [ ] **特定商取引法に基づく表記**・**利用規約**・**プライバシーポリシー** のページを用意する（オンラインでの有料サービス提供に必要）
- [ ] 会員への案内文を用意（撮影方法、動画は3か月で削除されること）

## ファイル構成

```
app/                         会員サイト（画面）
  index.html  style.css  app.js
  config.js                  ← Supabase の URL・キー、プラン表示を設定
  manifest.webmanifest       ホーム画面に追加したときの名前・アイコン
  swing/                     撮影アプリ SwingFrame（ログイン不要。会員ページと同じアプリとしてホーム画面に追加される）
supabase/
  migrations/…_init.sql      データベースの表とアクセス権限（RLS）
  functions/
    create-checkout-session/ 決済ページを作成
    create-portal-session/   カード変更・プラン変更・解約ページを作成
    stripe-webhook/          Stripe からの通知で契約状態を更新
    purge-old-videos/        3か月を過ぎたお客様の動画を自動削除（ドリル動画は対象外）
    notify-lesson/           レッスン到着のお知らせメール
    meeting-reminders/       面談前日のお知らせメール
  config.toml
docs/SETUP.md                この手順書
index.html                   スクール紹介ページ（トップ）
prototype/                   旧デモ（ブラウザ内保存の試作品）
```

## 管理者の運用（やること・面談管理）

- 管理者でログインすると最初に「やること」画面が開きます。確認待ちの動画、結果が未入力の面談、今月まだ面談の予定がない会員、支払い遅延、30日間動きがない会員などを一覧で確認できます。赤い数字がなくなれば対応漏れはありません
- 面談はLINEで日程を決めたあと「面談」画面の「＋ 面談を予約」で登録します。面談が終わったら「結果を入力」で完了・欠席・キャンセルを選び、まとめを書くと会員のホームに表示されます
- 会員詳細の「担当者メモ」は会員には表示されません。電話・LINEでのやり取りや支払い確認などを残しておくと、スタッフ間で共有できます
- 以前の「次回の面談日時」の入力欄は面談管理に移りました（入力済みの日時は `20261013000000_admin_ops.sql` を実行すると自動で引き継がれます）
- **返信の目標時間**：提出動画は48時間以内の返信を目標に、「あと○時間」「○時間超過」を表示します（`app/app.js` の `REPLY_TARGET_H` で変更できます）
- **レッスンの既読**：会員がレッスンを開くと既読になります。3日以上見ていないレッスンは「やること」の「様子を見る」に表示されます
- **お祝い**：会員がベストスコア更新・ベストタイ・平均より5打以上良いスコア（18ホール）を記録すると「やること」に表示されます。「お祝い済み」を押すと消えます（基準の5打は `GREAT_MARGIN` で変更できます）
- **面談の準備メモ**：面談の「準備メモ」から、前回の面談以降の動き・カルテ・担当者メモ・話すことのヒントを1画面で確認できます（印刷もできます）
- **カウンセリングシート**：会員詳細ページで記入します（会員には見えません）
- **テンプレート**：「やること」画面の「✎ テンプレート」、またはレッスン作成画面の各欄から登録・挿入できます
- **月のまとめ**：「やること」画面の「📊 月のまとめ」から、入会・退会・継続率・返信時間・面談の実施率などを月ごとに確認できます（入会・退会の記録は `20261014000000_admin_insights.sql` を実行した日から）
- **ドリルの区分**：ドリル集でドリルを登録・編集するときに、P1〜P10・クラブ・球筋・ミス・ショットなどの区分を複数付けられます。ドリル集とレッスン作成画面で、区分を押すと絞り込めます（区分の一覧は `app/app.js` の `DRILL_TAGS` で変更できます）
- **間違えて送った動画**：会員は「送った動画」の画面から、確認待ちの動画の取り消しを依頼できます。依頼は「やること」と「提出動画」に表示され、「削除する」を押すと動画が削除されて今月の提出本数が1本戻ります（「削除しない」で依頼を断ることもできます）。会員詳細の提出動画からも、確認待ちの動画を削除できます
- **提出回数を戻す**：こちらのミスなどで提出回数を戻したいときは、会員詳細の「今月の提出回数を0に戻す」、または提出動画を開いて「この動画を提出回数に数えない」を押します。動画とレッスンは残ります
- **レッスンの取り消し**：会員詳細のレッスン一覧の「取り消し」、またはレッスン編集画面の一番下から取り消せます。提出動画への返信だった場合は、その動画が「確認待ち」に戻ります
