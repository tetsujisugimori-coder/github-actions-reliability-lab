# Issue #2 R6-B 独立監督と段階保存

[Draft PR #8](https://github.com/tetsujisugimori-coder/github-actions-reliability-lab/pull/8) の固定HEAD cac3f45388880ef3bb84afe4507c47efa1f149b1、tree c4ade1896a643f706c454ac3b11bf920b4eec0ff を基準とした第2次限定試作。

## 構成

1. 観測子プロセスがPlaywrightの通常の終了イベントを受け、試行・対象・連番付きで監督へ送る。観測子はその入口を保存した監督のACKを待ってから、構造化と個別原ログの保存へ進む。
2. 監督はIPCメッセージを検証し、自身のJSONLに追記して同期する。続いて、保存済み接頭部のバイト数・行数・SHA-256を索引に追記・同期し、両方が成功した後にACKを返す。試験ごとに専用ファイルを排他的に作る。
3. 観測子が終了した場合は、観測子のexitを監督自身が記録する。所有するブラウザープロセスの終了通知、Playwright APIの結果、観測子の終了は別の原票項目。対象APIの成功と通知の証拠品質を別判定する。
4. 保存済み原ログから段階と順序を検証する。完全な通知経路は、期限内の監督受信、観測子側の同じ通知、監督が受領した終端票、元の個別原ログのSHA-256を要求。原票に保存した観測窓と試行計画の期限も照合する。チェックポイント索引は別の判定軸で、終端票を失った場合に完全に読み取れる接頭部を照合できる。

段階保存で証明するのは、監督が受け取ったメッセージと同期後に照合できたバイト列。Playwright内部emit、実transportの切断、配送前の欠落、ACKの実配送、ホスト障害後の保存保証、異時計にまたがる実際の終了順序はUNKNOWN。監督のrequest受信から通知受信までの経過にIPCと同期書込みの影響が含まれる。低観測モードへの切替や汎用供給は別工程。

通常得られる通知経路の結果は COMPLETE。試験用の購読無効化、遅延、個別原ログの書込みエラー、観測子が受信の監督記録を残して終了したケースを区別する。購読無効化は実ブラウザーで行い、残り3種は所有する観測子の合成対照。終了コードによる故障の再現はこの試験専用子プロセスに限る。

## WebKitと016

r2248で page.close、context.close、クライアントからの browser.close、サーバー先行正常終了を固定回数で計測する。100/500 msの窓を交互に用い、予備、初期計測、最終計測のソース・窓・証拠を別々に保存する。Chromiumは正常対照。正常終了の通知が期限に遅れて到着した場合、原物を保持して遅延として分類する。

016は固定Math-Art-Labの本番ビルドにローカル診断を追加する。停止要求の前のviewport・ボタン位置、実pointerdown/up/clickの実際のターゲット、ハンドラー前後、playing、世代、DOMを記録。ページ内原票とNodeが逐次取得したコンソール原票の両方を照合する。停止ボタンを通常のlocatorで押す試行、別ターゲット、停止ボタンまで届いたクリックをキャプチャ段階で抑止する負対照を区別する。ユーザー操作や製品に対する試験コードの変更は隔離する。再描画や停止受理以前の世代進行は受理後の違反の根拠にしない。

## 再試験

Node 24.22.3、npm 11.19.1、TypeScript 5.9.3、Playwright 1.58.2。既存R5-Aの隔離環境とバイナリー指紋を再利用。STUDY_PLAYWRIGHT、PLAYWRIGHT_BROWSERS_PATH、必要に応じてSTUDY_CHROMIUMを設定する。スイートは直列1、監督の各観測子は12秒、外側はWebKit 105秒／Chromium 50秒、Nodeヒープ256 MiB・観測子192 MiB、監督ログと索引の上限は各96 KiB/件。016の外側は104秒、Nodeヒープ384 MiB、1試行250行まで。試行ごとに証拠出力先を新規に指定する。

    tsc -p supplement/r6a
    tsc -p supplement/r6b
    node --test supplement/r6b/*.test.* supplement/r6a/core.test.ts supplement/termination.test.mjs
    node supplement/r6b/run.ts webkit /path/to/new-result bounded SOURCE_HEAD SOURCE_TREE ENV_ID
    node supplement/r6b/lattice-probe.mjs /path/to/math-dist /path/to/new-result bounded MATH_HEAD MATH_TREE

初期予備 `nt-pilot` の保存済み原票には `armed.listener` がない。保全済みZIPの来歴と原票を照合したうえで、この世代を再生する場合は `noticeVerdict(trial, supervisorBytes, supervisorReceipt, primaryBytes, primaryReceipt, {legacyPilot: true})` を使う。対象は元の計画に記録された実験名と固定コミット・treeに限定する。判定に使える観測を再生し、保存されていないリスナー能力は `LEGACY_UNVERIFIED` として返す。明示的な値の不整合、試行ID・原票・受領票の矛盾は従来どおり拒否する。現行形式の再生と実行時の受信検証は既定の厳格な検証を使う。

[統合順序と受入条件](integration.md)
