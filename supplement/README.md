# Issue #2 R4-E・R4-F・R5-A

基準は Draft PR #5 HEAD `b7fd96276f7d7dae0b1543a96cb966f97cc8bb2a` / tree `4c09016df50ca6425dbc6d034e3e4c179b9ec9ac`。補足用Draftは #5 の固定ブランチをbaseとする。差分・既存審査・旧保全を追跡しやすくするため新規ブランチに分ける。Actions実験のPR #1、製品リポジトリ、正式CIの合否は今回の作業範囲外。

## R4-E

終了要求、要求応答、Playwrightライフサイクル通知、OSによる所有プロセスexit、原証拠品質、操作結果、観測済みの意味上のFAILを独立に記録する。OSのexit時刻はNodeコールバックに通知が来た時刻。ブラウザーの通知到着、ページ内時計と順番を同期せず、最初の実終了対象・根因はUNKNOWN。観測器・ジャーナル・イベント契約は WebKit Compatibility Lab PR #31 HEAD `831b932a64d2ab4e0f45004945c6ae99484fed70` の3ファイルを再利用し、購読のphaseを記録する小変更のみ加えた。観測結果の解釈、実エンジン用の故障対照、証拠の処理を本研究で追加した。

| ID | 刺激と必要な観測 |
| --- | --- |
| E01–E03 | 計画的page/context/browser終了。E03はクライアント切断後にサーバーを正常停止し、別々に記録 |
| E04–E06 | evaluateが実際に進行中のページ内記録を受けてからpage/context/browserを終了 |
| E07 | 今回の所有Node子プロセスが非ゼロで終了 |
| E08・E09 | E08は意図的にpage通知を購読せず欠落。E09はブラウザー切断とOS exitを両方得ても最初の実終了対象はUNKNOWN |
| E10・E11 | 既知FAIL維持と、独立した小さな観測子プロセスのjournal未完結。監督側の原ログは保持 |
| E12 | 実page.closeを観測し、終了を正常・異常に分類するための要求／OS証拠を与えない |
| E13・E14 | ChromiumのCDPによるrenderer crash、およびブラウザーWorkerの実エラー・終了 |
| E15–E17 | 操作期限のみ、実pageerror、サーバー先行終了。E17はOS正常終了と切断通知の欠落を区別 |

正常時に短い事前trace・画面・DOMを保存し、終了後はそれぞれ時間制限付きで取得する。取得失敗は保持済みの原イベントを消さない。試験は1エンジン最大17ケース、順次、外側115秒、ログ1 MiB/ケース、診断各1.5秒（画面850ms）。専用ブラウザーの所有ハンドルだけを停止する。E13 WebKitはこのCDP経路の適用外で実crash未試験。子プロセス実験は所有したブラウザー主プロセスと研究専用Node子に限定し、レンダラーPID単体の終了コードは取得しない。ページ処理のエラーとコンソールには購読を用いる。

```sh
node --test supplement/termination.test.mjs
timeout --kill-after=5s 115s node --max-old-space-size=256 supplement/termination.mjs chromium /tmp/end-chromium-01
timeout --kill-after=5s 115s node --max-old-space-size=256 supplement/termination.mjs webkit /tmp/end-webkit-01
```

## R4-F

既存の35ケース入口を維持した。補足計測だけ `load-only` を指定すると、正常／故障×3モードを各ブロック1件ずつ、固定seed 27042026で並べ替える。2ブロック試行で日程と資源を見積もり、正式測定は20ブロックで固定。両エンジンは順次起動、各120ケース、1worker、新規context、各ケース6.5秒・操作2.5秒、suite220秒、外側228秒＋終了猶予6秒、Nodeヒープ256MiB、RSS標本上限1400MiB、JSONL 128KiB/件。予備はChromium中央値608ms、WebKit 962ms、RSS最大539MiB未満、ログ最大60KB未満のため、240試行が上限に収まると判断。予備試行は集計に混ぜない。

```sh
SYNTHETIC_REPETITIONS=2 timeout --kill-after=4s 35s node synthetic/run.mjs chromium /tmp/pilot-chr load-only
SYNTHETIC_REPETITIONS=2 timeout --kill-after=4s 35s node synthetic/run.mjs webkit /tmp/pilot-wk load-only
timeout --kill-after=6s 228s node --max-old-space-size=256 synthetic/run.mjs chromium /tmp/load-chr load-only
timeout --kill-after=6s 228s node --max-old-space-size=256 synthetic/run.mjs webkit /tmp/load-wk load-only
python3 supplement/summarize-load.py /tmp/load-chr /tmp/load-wk /tmp/load-statistics.json
```

offはページ内イベント転送を停止し、共通端点の採取と時計照合用の単発呼び出しは残る。要求から受信までの値は短いローカル時刻の往復照合による下限・上限であり、単一遅延値としない。1msの量子化余裕と短区間での時計速度の近似を用いた。タイマー遅延は同じブラウザー時計の発火−予約−50ms、世代・タイマーのイベント由来値は試行内中央値を先に計算。RSSは80ms区間ごとのプロセス合計標本最大であり、実際の最大やレイアウトごとの専有メモリとは限らない。traceは測定への影響を分離するため本測定の3モードすべてで無効。R4-EとR5-Aで取得を評価する。外れ値は保持し、各層でn、中央値、線形補間の四分位・p90/p95、最小・最大、欠落と共通端点／イベント判定の誤りを報告。offとの差は同一ブロックの対応差で記録する。

用途の目安。通常の回帰はminimalで証拠の流量を抑えて配送から状態まで観測。タイミング感度やフレークの調査ではoffを同条件の比較対照として使用。障害を狙った短い再現・独立審査は故障箇所にfullと事前traceを追加し、通常・故障の両証拠を保持。正式検証ではminimalを連続採取し、対象を固定したfullの追試と回収結果を別に保存する。

## R5-A

認可範囲はUbuntu Nobleユーザー空間の起動・短いブラウザー確認まで。正式Runごとの根拠と差は `r5a/official-environment.md`。Node公式アーカイブ、MCR Nobleブラウザー実体、Playwright固定版を使う。Linuxユーザー名前空間におけるパス構成は `r5a/noble.sh`、実行は `r5a/smoke.cjs`。

```sh
bash supplement/r5a/noble.sh build /path/to/isolated-assets
bash supplement/r5a/noble.sh smoke /path/to/isolated-assets /path/to/new-smoke-output
```

画像由来のUbuntuは24.04.3。24.04.5のユーザー空間を再現する場合、Math-Art-Lab A3で固定されたUbuntu rootfs、snapshot、apt版照合を利用する。第2回のapt観測値をA5と同一と仮定しない。Work Cloudカーネル、制限、ネットワーク・常駐サービスをGitHubホストのものと同一扱いしない。

## 横断的再利用

- Math-Art-Labの016には入力・タイマー・世代・DOMの段階判定、002にはクリック要求と受信、009には操作中断と終了通知、021にはvisibility操作と経過値を別観測する設計。
- WebKit Compatibility Labには実ブラウザーで成立した終了対照、traceの事前確保、切断後の回収限界を照合する材料。
- execution-trust-labには所有プロセスの識別、観測主体と原時計、固定版と原ログを結び付ける資料。実行の認証や権限判断には別の証明が必要。
- Loading MuseumなどのPlaywright回帰には入力配送と作品の処理・表示の分離。作品アダプターで段階の名称・必須証拠を指定する。

ライブラリ化する場合はライフサイクル購読、逐次ジャーナル、終端解釈、期限付き取得、既存標本の作品アダプターを分ける。今後の契約化にはイベント識別子・版付け・clock bridge・実行主体の信頼範囲と、Playwright版ごとの能力表が必要。
