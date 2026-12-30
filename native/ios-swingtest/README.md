# SwingTest（アプリの撮影の試作・iPhone）

アプリにしたとき、スイングの撮影で映像が途中で止まらないかを確かめるための試作です。
撮り終わると、映像が最後まで撮れているか、1秒に何コマ撮れたかが自動で表示されます。

- 撮り方：1080p 60コマ／4K 60コマ／スロー120コマ／スロー240コマ
- 「見る」で再生（1/2・1/4・1/8 のスローでも見られる）
- 「写真に保存」で写真アプリに保存（確かめたい動画を送るとき用）
- 自分の iPhone で試すだけなら、Apple の開発者登録（年99米ドル）は不要。無料の Apple アカウントで動かせます（7日ごとに入れ直しが必要）

## 準備するもの
- Mac（Xcode を入れたもの）
- iPhone と、Mac につなぐケーブル
- Apple アカウント

## 手順

### 1. Xcode でアプリの入れ物を作る
1. Xcode を開き「Create New Project…」（新しいプロジェクト）
2. 上で「iOS」、一覧から「App」を選んで「Next」
3. 次のように入れて「Next」
   - Product Name：`SwingTest`
   - Team：自分の Apple アカウント（なければ「Add Account…」でログイン）
   - Organization Identifier：`com.alltimegolf.test`（ほかと重ならない名前なら何でもよい）
   - Interface：SwiftUI／Language：Swift
4. 保存する場所を選んで「Create」

### 2. 中身を入れかえる
1. 左の一覧の `ContentView.swift` を開く
2. 中身をすべて消して、このフォルダの `ContentView.swift` の中身を貼り付ける

### 3. カメラ・マイク・写真の許可の文を入れる
1. 左の一覧のいちばん上（青いアイコンの SwingTest）を押す → TARGETS の SwingTest → 上の「Info」
2. 「Custom iOS Target Properties」の行にマウスを乗せて「＋」を押し、次の3つを足す
   - `Privacy - Camera Usage Description`：スイングを撮影するために使います
   - `Privacy - Microphone Usage Description`：打球音を録音するために使います
   - `Privacy - Photo Library Additions Usage Description`：撮った動画を写真に保存するために使います

### 4. iPhone で動かす
1. iPhone をケーブルで Mac につなぐ（「このコンピュータを信頼しますか」→ 信頼）
2. iPhone の「設定 → プライバシーとセキュリティ → デベロッパモード」をオン（再起動される）
3. Xcode の上のほうの機種の選択で、自分の iPhone を選ぶ
4. 左上の ▶ を押す
5. iPhone に「信頼されていないデベロッパ」と出たら：「設定 → 一般 → VPNとデバイス管理」で自分の Apple アカウントを「信頼」して、もう一度 ▶

## 確かめてほしいこと
1. 「1080p 60」でボタンを押して録画 → 1球打つ → ボタンで止める
2. 下に出る結果を見る
   - 「✅ 映像は最後まで止まらずに撮れています」か
   - 「1秒に平均 ◯◯コマ」が 60 に近いか
3. 「4K 60」「スロー240」でも同じように撮る
4. 結果の画面をスクリーンショットで送る（動画は「写真に保存」してから送れます）
