# AI_Chat_App_Firebase

AI_Chat_App（LED・センサボード・チャット）に、**部屋番号でつなぐ**方法を加えたもの。
部屋番号（Firebase）と QR コードの両方を同時に出し、使えるほうでつなぐ。Firebase が使えないときは、QR コードだけで動く。

## つなぎ方

- 親が「親になる」を押すと、モーダルウィンドウに **4けたの部屋番号** と **QR コード・インカメラ** が出る。
- 参加する人は、次のどちらかで参加する。どちらでつながっても、同じように使える。
  - **部屋番号で参加**：親の画面の番号を入れて押す（Firebase につながる iPad だけ、このボタンが出る）。
  - **QRコードを読み取って参加**：今までどおり。親の①を読み、返事の QR を親のインカメラに見せる。
- 部屋番号で参加して、うまくいかないとき（部屋がない・満員・返事がない・つながらない）は、理由を表示する。そのあとは QR コードで参加できる。
- 部屋は、親が「つなぐのを終わる」を押すか、画面を閉じると消える。もう一度「もう1人つなぐ」を押すと、新しい部屋番号になる。
- つながったあとの LED・センサボード・チャットのデータは、同じ Wi-Fi の中で、端末どうしで直接やり取りする（Firebase は通らない）。

## ファイル

```
index.html               画面
css/style.css            見た目
js/main.js               プログラム
js/signal-firebase.js    部屋番号での接続情報の受け渡し（Firebase）。自社サーバーに替えるときは、このファイルを差し替える
js/firebase-config.js    Firebase の設定（null のままだと QR コードだけ）
js/comm/                 マイコン通信ライブラリ
lib/                     qrcode.js・jsQR.js・firebase-db.js（同梱。外部の配信サイトから読み込まない）
database.rules.json      Firebase のセキュリティルール（コンソールに貼る）
```

ES モジュールなので、GitHub Pages（https）か localhost で開く。

## Firebase の準備（はじめに1回）

1. https://console.firebase.google.com を Google アカウントで開き、「プロジェクトを作成」。名前は自由（例: aichat）。Google アナリティクスはオフでよい。
2. 左のメニューの「構築」→「Realtime Database」→「データベースを作成」。
   - ロケーションは **シンガポール（asia-southeast1）** を選ぶ（日本はない。あとから変えられない）。
   - セキュリティルールは「**ロックモード**」で始める。
3. Realtime Database の「ルール」タブを開き、`database.rules.json` の中身をすべて貼り付けて「公開」。
4. プロジェクトの概要の横の歯車 →「プロジェクトの設定」→「マイアプリ」でウェブ（`</>`）を選び、アプリを登録する（Firebase Hosting は不要）。
5. 表示された `firebaseConfig` を、`js/firebase-config.js` の `null` の代わりに貼る。
   - `databaseURL`（`https://〜.asia-southeast1.firebasedatabase.app`）が入っているか確認する。ない場合は、Realtime Database の「データ」タブの上に出ている URL を `databaseURL: "…"` として足す。
6. GitHub Pages に公開して、2台で部屋番号でつながるか確かめる。

料金は無料プラン（Spark）で足りる。無料プランでは、同時に Firebase につながれるのは 100 まで。このアプリが Firebase とつながるのは、ページを開いたときの確認（数秒）、親が部屋を開いている間、子が参加を申し込んでいる間（数秒）だけなので、ふつうの授業なら足りる。

## 学校のネットワーク

iPad から `〜.asia-southeast1.firebasedatabase.app`（WebSocket、https）につながる必要がある。
ページを開いて、画面の一番下の「つながらないときの確認用」のログに「Firebase: 使えます」と出れば大丈夫。「使えません」なら、QR コードでつなぐ。

## セキュリティについて

- `apiKey` などはページから見えるが、パスワードではない。データベースへの読み書きは、`database.rules.json` のルールで制限する。
- ルールでは、`rooms/<4けたの数字>` の中だけを読み書きでき、決まった項目・長さのデータしか書けない。部屋の一覧は読めない。
- 部屋番号を知っていれば、その部屋の接続情報（端末のローカル IP アドレスを含む）を読める。部屋はつながると片付け、親が終わると消す。

## テスト（開発用）

Firebase の本物のエミュレータが使えない環境で、`firebase-db.js` と同じ関数をもつ偽物（WebSocket で動く小さなデータベース）に差し替えて、次を確認した。
親1＋子4（部屋番号3人・QR 1人）での接続、間違った番号・閉じた部屋の表示、つないだあとの部屋の片付け、LED・チャット、`firebase-config.js` が null のときに QR コードだけで動くこと。
本物の Firebase での確認はまだ。
