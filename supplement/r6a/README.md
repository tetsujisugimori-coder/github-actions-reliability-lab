# Issue #2 R5-B補足・R5-C比較・R6-A試作

所有プロセスの終了、操作中断、特定通知の取得、原ログ完全性、終了主体、根因を個別に判定する。既存の初回E06・E09のFAILは原判定として保持し、新契約による原票の再判定を併記する。[R5-B正式記録](https://github.com/tetsujisugimori-coder/github-actions-reliability-lab/issues/2#issuecomment-7436494059)

## 観測できた段階

| 段階 | 新試作の取得範囲 |
| --- | --- |
| 1 終了要求、2 実行 | 要求・API呼出し・API応答。OSへのsignal配送時刻はUNKNOWN |
| 3 OS終了、4 終了コード | 所有したハンドルへのNodeの終了通知、code/signal。OS内の実時刻、他の子の終了はUNKNOWN |
| 5 通信経路切断 | server close管理イベントと操作結果を補助にする。実transport終端はUNKNOWN |
| 6 Playwright内部処理、7 イベント発生 | UNKNOWN。内部emitの観測なし |
| 8 配送、9 受信 | 登録・解除とコールバック入口。内部emitからlistener入口までの配送はUNKNOWN |
| 10 構造化、11 原ログ書込み、12 書込み完了 | JSONL逐次記録、fdatasync後にreceipt。保存したファイルを別の読み手が照合 |
| 13 観測器終了、14 実行監督 | 解除、journal close、試行記録、外側プロセス終了。外側強制終了時は保存済み接頭部を回収 |

| 仮説 | 証拠と次の確認 |
| --- | --- |
| 発生しなかった／配送されなかった | UNKNOWN。Playwright内部のemitとlistener入口を同一操作IDで照合する |
| 登録前／解除後に到着 | 旧ソースはconnect直後に登録しfinishで解除。境界の時刻は未取得。新試作は登録と解除を記録し、解除後の到着は独立経路で確認する必要がある |
| 観測器が受信を落とした | UNKNOWN。旧原票にはpage/context終了と操作中断あり。listener入口を監督側へ送信し、保存入口と比較する |
| 受信後、書込み前に終了した | 旧原票は完結。欠落イベント単位ではUNKNOWN。別経路の入口記録と部分ファイルを比較する |
| 保存処理が失敗した | 旧CRC・manifestと各原ログreceiptは一致。未記録行の個別失敗はUNKNOWN。書込みと同期のエラーを監督側へ記録する |
| 期限で打ち切った | 初回のcollectorの記録終了は、同ケースの追試で通知を受けた時点より後。期限の短さだけでは説明できない。旧during分岐に専用待機なし。新測定は短窓と長窓を比較 |
| イベントループ遅延だった | 旧ケース別負荷は未取得。新測定はloopとCPUの原標本を記録。旧症状との因果はUNKNOWN |
| プロセス終了と通信切断が競合した | 実際のOS終了時刻とtransport終端は未取得。異なる時計は同期根拠を得てから比較する |
| 観測経路不足 | 内部emit、transport終端、異なる時計で見た因果順が現在の識別限界 |

## 判定と互換性

| 旧項目 | 新試作 |
| --- | --- |
| 試行PASS/FAIL | 旧採点を保持。対象動作のPASS/FAIL/UNKNOWN/NOT_TESTED/BLOCKEDを独立評価 |
| receipt COMPLETE | 原ログの完全性。特定通知を取得した証明は経路ごとに求める |
| evidence PASS/UNKNOWN | 保存状態と対象通知を分離。OBSERVED、MISSING、PATH_ERROR、UNSUPPORTED、DEADLINE、INTERRUPTED、NOT_APPLICABLE、NOT_TESTED |
| operation INTERRUPTED | 相関した操作の結果として保持 |
| earliest target / cause UNKNOWN | 終了を観測しただけでは候補の順位や根因を決めない |
| v0.2 / Stage T JSONL | 既存readJournal・inspectで読取り。旧ファイルを変更せず、終了4試行を新契約へ投影 |

原票を試行・attempt・mount・operation・source/target相関・phaseで結び、受信連番・受信時計・source時計を検査する。原ログのSHA-256、バイト数、行数をreceiptと照合する。旧原票の投影は受信順のみを使い期限を再構成しない。試作のsourceSeqは収集側採番のため、通知元側の無音欠落は検出できない。

| プロファイル | 採取方針 |
| --- | --- |
| off | 比較用の最小外部端点のみ。イベントはUNSUPPORTED |
| minimal | 相関する操作・結果・必要通知を採取 |
| full | 詳細イベントを追加。通常計測ではtraceを収集しない |
| targeted-trace | 選んだ試験のtraceを別枠で採取 |

core.tsは識別・収集・永続記録・再読取・データ検証。adapters.tsは終了・状態遷移・停止窓・可視性境界・期限の規則。終了とMath-Artの実行監督は専用エントリで分離した。観測器の自動完了宣言を採点に使わず、別の読み手が保存済みJSONLから判断する。試作は終了実測をfull相当で検証し、4プロファイルの制度化、汎用のtrace回収器、観測器から独立した入口ログは次段階。既存R4の各プロファイル実測を参照する。

## 009の開始判定

開始推奨 **NO**。[WebKit Issue #30](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/issues/30) と [Draft PR #31](https://github.com/tetsujisugimori-coder/webkit-compatibility-lab/pull/31) のT2判定器、T3正常対照各エンジン6件、起動前BLOCKED 2件を再利用する。T3はr2215とr1194での試験。r2248のpage/context/browser正常対照、操作相関・独立した回収・原ログの欠損対照、試行の終了条件、当時の固定親と作業順序を確定した上で別承認を得る。ブラウザー内部の解析はWebKit Compatibility Labの担当とする。

## 再試験

Node 24.22.3、npm 11.19.1、TypeScript 5.9.3、Node型v24とPlaywright 1.58.2を使用。依存は隔離作業領域に用意し、必要ならローカルのnode_modulesを接続。終了対照はSTUDY_PLAYWRIGHT、ChromiumにはSTUDY_CHROMIUM、両エンジンのバイナリー格納先にPLAYWRIGHT_BROWSERS_PATHを設定。

    tsc -p supplement/r6a
    node --test supplement/r6a/core.test.ts supplement/termination.test.mjs
    node supplement/r6a/legacy-replay.mjs /path/to/old/suite E06 E09
    node supplement/r6a/termination-study.ts webkit /path/to/new-result pilot BASE_HEAD BASE_TREE ENVIRONMENT_ID
    node supplement/r6a/math-study.mjs 002 /path/to/fixed-dist /path/to/new-result chromium MATH_HEAD

本測定はWebKitで E06/E09各20、各IDで30/250 msを10件ずつ、正常対照4件、並列1、実行上限150秒、Nodeヒープ256 MiB、JSONL上限1 MiB/件。E06/E09は同じ終了刺激で旧ラベルを出典対応に維持した。追加負荷なし。CPUとRSSは観測プロセスの値で、ホスト全体やブラウザー群を含む最大値ではない。試験時の実行環境と成績は [結果と作業ログ](results.md) を参照。
