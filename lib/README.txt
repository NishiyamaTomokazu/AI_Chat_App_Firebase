同梱ライブラリ（学校のネットワークで外部サイトが使えなくても動くように、ファイルごと同梱）
- qrcode.js : qrcode-generator 2.0.4（Kazuhiko Arase, MIT License）QRコードの作成
- jsQR.js   : jsQR 1.4.0（Cosmo Wolfe, Apache License 2.0）カメラ画像からQRコードを読み取る
- firebase-db.js : Firebase JS SDK 13.5.1 の firebase/app と firebase/database だけを1ファイルにまとめたもの（Google LLC, Apache License 2.0）
                   部屋番号でつなぐときに使う。作り方は firebase-db.entry.js を esbuild でまとめる:
                   npm install firebase esbuild
                   npx esbuild firebase-db.entry.js --bundle --format=esm --minify --outfile=firebase-db.js
