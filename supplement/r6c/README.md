# R6-C 共通観測ライブラリ第3次限定試作

対象は実行済みの合成試行を1件ずつ再生する読み取り専用プロトタイプ。事前に固定した試行計画、監督原票と索引、両ファイルの受領票を入力とする。GitHub、ブラウザー、製品の実行経路への接続は保留中。既存R6-A／R6-Bの収集形式と判定を保存する。

## 原票からの再判定

- R6-Aの原票スキーマ・試行ID・発行元内連番の検証と、R6-Bの索引による累積ハッシュ照合を利用する。発行元の時刻・連番、受信側での要求・到着、監督による観測終端、保存・外部ACK、対象操作の結果を別々の証拠とする。
- WebKitで検証した共通モジュールを固定版から原バイトのまま取り込んだ。出典は [WebKit #32の b82c273](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/blob/b82c273bdc2726385674b70d47807b2a3c484234/repro/stage-t4a/evidence-contract.cjs)、blob `abf516c3d3a854f11185e25d6faca902745866c5`。工程ABの `b8aa67f` も同一blob。厳格なUTF-8/JSONLパーサーと期限評価をそのまま利用し、試行・索引アダプターはActions側に置いた。共通ファイルは `supplement/observation/evidence-contract.cjs` に置く。将来の変更は固定版と双方の互換試験を更新して取り込む。
- 監督の同じ受信時計で要求から250 msを比較する。期限ちょうどは範囲内。別プロセスの発行時計との引き算による通信遅延や、到着順によるプロセス間の因果帰属は対象外。索引の採取時刻は、同じ監督時計の対応する行より前であれば経路エラーとする。
- 終端行まで含む原票・索引が整合する場合にクリーン終端を認める。異常終了で最終票がなければ、ハッシュと構造が整合する索引接頭部の範囲を再生する。途絶前に観測した到着や操作FAILは保持できる。試行開始前・未実行・集合単位の来歴と欠損は呼出側の台帳で管理する。
- 受領票の窓判定は申告欄に保存し、原票からの再判定と矛盾した場合は `PATH_ERROR`、検証済み窓判定 `UNKNOWN`、証拠 `PARTIAL`。消失原因と証拠の出所の真正性は `UNKNOWN`。バイトの一致、相関、意味、取得範囲は別々に評価する。

| 観測範囲 | 窓判定 |
| --- | --- |
| 同じ監督時計で250 ms以内に受信 | `WITHIN` |
| 250 ms後、検証済みの観測範囲内に受信 | `AFTER` |
| 期限を覆うクリーン終端、または計画打切りまで未受信 | `NOT_OBSERVED_BY_END`。計画打切りは終端欄にも記録 |
| 期限前に計画打切り、未受信 | `CUTOFF` |
| 期限前にクリーン終端、未受信 | `UNKNOWN` |
| 観測系の途絶、未受信 | `INTERRUPTED` |
| 証拠・時計・順番・受領票の矛盾 | 検証済み窓判定 `UNKNOWN`。経路は `PATH_ERROR` |

WebKit T4-C工程AAの自然切断はChromium 2件が5.204210–5.263827 ms、WebKit 2件が27.274880–38.807912 ms。10／20／30／50／100／250／500／1,000 msの期限内件数は2／2／3／4／4／4／4／4件。抑止対照の250 msを超える比較では、観測が継続していない期限を `UNKNOWN` とした。Actionsの150 ms正常予備では169.875522 msで遅着。旧試行の窓条件と判定は固定する。一般的な分布、最適な期限、009への帰属は未確定。[工程AA](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/issues/30#issuecomment-7455975930)・[工程AB](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/issues/30#issuecomment-7458945989)

## 監督プロセスの停止対照

`node --test supplement/r6c/replay.test.mjs`。Node 24。既存データを使わない専用子プロセスが原票と索引を作成する。外側の親が同期前後とACK前後の8条件で、当該子だけを停止または正常終了させる。ACKは同期完了の後に送られ、外側が実際に受け取った連番を集計する。書込み後・同期前に停止しても、OSキャッシュから読める行がある。読める接頭部のハッシュ照合、同期呼出しの戻り、外部ACK到着は別の確認事項。プロセス停止対照の範囲は同一OS起動内でのファイル回収。電源断、ファイルシステムの障害、永続ストレージの媒体保証、ディレクトリの同期、他環境でのIPC配達は未試験。

## Playwright内部の静的調査

Playwright Core 1.58.2の配布物で、ローカルWebKit起動の経路を追跡した。

| 境界 | コードと観測できる内容 |
| --- | --- |
| WebKitエンジン → Node transport | `BrowserType` が起動用stdioから `PipeTransport` を生成。受信データからNUL終端のJSONメッセージを組み立て、次のタスクで `onmessage` を呼ぶ。Nodeで受けたフレームやpipeのcloseは固定計測器で採取できる。WebKitエンジン内の発行・pipe送信完了の証明には当該側の別証跡が要る。 |
| transport → Playwrightサーバー | `WKConnection._dispatchMessage` がprotocol loggerとセッションに渡す。close側の `_onClose` はハンドラーを外してセッションを破棄し、`WKBrowser._onDisconnect` を呼ぶ。処理待ちタスクの有無は公開イベントからは分からない。 |
| Page／context／browserのサーバーイベント | pageProxyDestroyedによるPage閉鎖のほか、WebKit切断時には既存ページを閉鎖する経路がある。Browserの `_didClose` はcontextを閉じてからサーバー側でdisconnectedを発行する。同じ公開イベントに至る経路が複数ある。 |
| サーバー → クライアント → 監督 | 各Dispatcherはサーバーイベントをchannelのcloseに変換する。同一Nodeプロセス内でも初期化後は `setImmediate` を介して配送し、クライアントが公開リスナーに発行する。公開リスナー入口と外部監督入口・保存は別境界。remote transportは別経路として扱う。 |
| OS終了 | launcher側のプロセス終了／exit code、pipe close、サーバー発行、クライアント受信を個別に記録する。OSのexit 0と通知の未着・遅着は両立し得る。 |

出典は Playwright v1.58.2 の [WebKit接続](https://github.com/microsoft/playwright/blob/v1.58.2/packages/playwright-core/src/server/webkit/wkConnection.ts)、[WebKitブラウザー](https://github.com/microsoft/playwright/blob/v1.58.2/packages/playwright-core/src/server/webkit/wkBrowser.ts)、[pipe transport](https://github.com/microsoft/playwright/blob/v1.58.2/packages/playwright-core/src/server/pipeTransport.ts)、[同一プロセス接続](https://github.com/microsoft/playwright/blob/v1.58.2/packages/playwright-core/src/inProcessFactory.ts)。観測点の追加と影響測定は別承認。今回採取したR6-Cの時計値は合成値。

## 009の開始審査と安全な再実行の設計

009実障害再現はNO／HOLD。既存の初回E06/E09 FAIL、R5-BのPARTIAL、実障害根因UNKNOWNを維持する。WebKit側の内部発行・配送の未観測区間、正式CI同等性、終了主体の確認、独立回収経路、実予算と停止手段、所有者の開始承認が残っている。次の手順は将来の承認判断用で、起動機構は接続していない。

1. 開始前にcommit/tree、対象ケース・順序、workflow ref/SHAと原バイト、必要な入力・生成物とそのハッシュ、ランナー・Node・Playwright・ブラウザー実体、対象job集合を計画書に固定する。実checkout直後、試験前後、証拠回収時に採取し、run/attempt/jobと結合する。途中変更、同名ジョブ、再実行による継承、未取得を個別に記録する。
2. 一意の承認番号と実験キーの予約を原子的に永続化する。予約済み・実行中・終了未確認の同じ試行を二重送信しない。送信結果が不明なら更新操作を止め、履歴・run ID・開始時刻を読み取り専用で突合する。既に開始した試行を新規実行へ置き換えない。
3. 最新の残予算、課金停止、成果物容量、全ジョブの最大ランナー分、停止中の余裕を照合する。累積実測＋次回最大使用量＋予約分が承認枠に収まる場合のみ1件を許可する。経過時間とランナー分を別に監視し、通常停止・強制停止・終端照合を運用役と一緒に実証する。API受付と全ジョブ終端を別に確認する。
4. 初回FAILのrun、ログと原ZIPを固定し、次attemptは別名・別保存領域に置く。開始時台帳と回収済みrun/attempt/job、原票最終連番、欠損、継承ジョブ、見込み証拠集合を別担当が照合する。部分保存は接頭部を保持し、既知FAILは維持する。再実行の成否・保全・受入を別々に判定する。


第4次審査追補。R6-B は過去試行の窓を保ち、受信側の期限計算だけを同じ共通処理に委ねる。聞き取りが途絶えた後の監督タイマー単独では観測範囲を延長しない。R6-Cの新形式は有効な固定試行ID、厳格UTF-8と書込み器と同じJSON表現、各行の採取から次行までの索引時刻を要求する。同じキーが複数回出る原票は拒否する。R6-Bの保存済み原票は従来形式の経路で処理する。
