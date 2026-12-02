# Issue #2 R3・R4 隔離合成試験

[観測契約v0.1と研究追補R2-01](https://github.com/tetsujisugimori-coder/github-actions-reliability-lab/issues/2#issuecomment-7344243943) を入力とし、[観測契約v0.2改訂案](contract.md) を合成器のみで実装した。Math-Art-Lab 016の停止を最初のモデルに用いた。実案件の根因はUNKNOWN。R5の正式環境比較は独立工程で承認待ちとする。PR #1のワークフロー、成果物継承実験、予算・取消条件とは別の研究である。

## 構成と実行

- `app.html` / `app.js` は開始、停止、手動1世代、初期化、タイマー、DOM投影を持つ最小標本。故障はこの標本の固定試験計画だけで選ぶ。
- `run.mjs` はPlaywrightで入力、外部チェックポイント、終了イベント、観測負荷を採取する。ホストのHTTPサーバーを開かず、専用ブラウザーコンテキストで2つのルートだけをインメモリ応答し、それ以外のページ要求を拒否する。コンテキストはケースごとに破棄する。
- `judge.mjs` はブラウザーやPlaywrightに依存せず、原JSONLと外部の固定計画を評価する。信頼済み入力は標本上の受信元だけで判断する。ログは認証済み証拠や敵対的改変への防御を想定しない。
- `cases.mjs` は実行計画、`verify.mjs` は固定期待値と原ログ改変反例、`resources.mjs` はLinux子プロセス込み標本化を扱う。出力先は毎回新規作成。既存原物は追記・上書きしない。

Node.js 24、Playwright 1.61.0、Chromium／WebKitを使用する。以下は、両エンジンと必要なライブラリを用意できるLinuxでの実行例。PlaywrightをGit作業ツリーの外に置く。環境の制約で規定のブラウザーが起動しない場合は理由を出力し、別OSの結果と混算しない。

```sh
npm install --prefix /tmp/issue2-browser --ignore-scripts --no-audit --no-fund playwright@1.61.0
export SYNTHETIC_PLAYWRIGHT=/tmp/issue2-browser/node_modules/playwright
export PLAYWRIGHT_BROWSERS_PATH=/tmp/issue2-browser/engines
/tmp/issue2-browser/node_modules/.bin/playwright install chromium --only-shell
/tmp/issue2-browser/node_modules/.bin/playwright install webkit
timeout --kill-after=6s 160s node --max-old-space-size=256 synthetic/run.mjs chromium /tmp/issue2-chromium-01
node synthetic/verify.mjs /tmp/issue2-chromium-01 /tmp/issue2-chromium-verify-01.json
timeout --kill-after=6s 160s node --max-old-space-size=256 synthetic/run.mjs webkit /tmp/issue2-webkit-01
node synthetic/verify.mjs /tmp/issue2-webkit-01 /tmp/issue2-webkit-verify-01.json
```

既存の互換Chromiumを使う場合は `SYNTHETIC_CHROMIUM` に実行ファイルの絶対パスを指定できる。記録は `environment.json`、ケース別 `.meta.json`、`.jsonl`、`.result.json`、`suite.json`。異常の静止画・DOMは測定ループの外で各800msの範囲で回収する。traceはNOT_TESTED。閉鎖後の画面とDOMは取得不能を記録する。

## 事前固定の試行条件

1実行につき各エンジン上限35ブラウザーケース、並列1、連続実行時間150秒目安＋外側の強制停止160秒、起動12秒、入力2.5秒、ケース6.5秒、ログ各128KiB。Nodeヒープ256MiB、子プロセス込みRSSの標本化上限1,400MiB。標本化間隔80ms。ケース異常が想定外なら後続の実行は止まる。ケース内操作の順番は固定で、負荷対照の3反復ではモード順を巡回する。ブラウザーエンジンは別プロセスで順番に実施する。

| 分類 | 実ブラウザーで期待する対象判定 |
| --- | --- |
| C01 | PASS。停止、世代維持、手動+1。別ケースで初期化確認 |
| C02 | 捕捉先がStop以外なら配送FAIL。受信ログ残存なしで捕捉先がStopならUNKNOWN |
| C03 | 受信成立、内部状態FAIL |
| C04 | 内部状態と自動停止はPASS、DOM FAIL |
| C05 | 予約ID発火とガード、タイマーFAIL、世代停止PASS |
| C06 | 自動進行FAIL、実際の内部世代を投影したDOMはPASS |
| C07 | 同一世代の再描画を確認してPASS |
| C08 | 停止2回の別配送、即時の明示再開を別条件で確認してPASS |
| C09 | 閉鎖で観測不足UNKNOWN、先行するDOM FAILは保持、未要求のstepはNOT_TESTED |
| C10 | 正常で共通判定PASS、自動進行故障でFAIL。無観測のイベント判定はNOT_TESTED |

ブラウザー上のB対照は正常復帰前の異常、DOMだけの停止、世代停止だけ、手動+2。原ログ再判定のB対照は必須欠落、因果順逆転、重複、異操作、古いマウント、異実行、正常・異常混在、内部状態記録なし、原ログなし、終了後欠落、単調時計逆転、未完行、手動世代の矛盾を扱う。ケースが検出対象のFAIL・UNKNOWNを正しく返したとき、期待値照合はPASSになる。

負荷比較のoffはページ内のイベント監視と転送を停止し、共通の端点採取は残す。minimalは判定必須イベント、fullは全イベントにDOMとページ状態の詳細を追加する。比較は試験時間、Playwright操作時間、ブラウザー内ハンドラー区間、端点からの平均世代間隔、CPU時間、標本RSS、ログ量、取得率、期待判定の一致。driverの時間はブラウザー内部の処理時間の代わりに使わない。RSSはプロセス共有メモリーが重複し得る。CPUは標本化できた子プロセスの下限に近い値で、短命プロセスや他セッションの影響を完全には分離できない。3反復は限定的な繰り返し確認に用いる。
