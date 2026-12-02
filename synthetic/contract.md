# 観測契約 v0.2 改訂案

原案 [R2-01 v0.1](https://github.com/tetsujisugimori-coder/github-actions-reliability-lab/issues/2#issuecomment-7344243943) は保存する。合成器実装のため、入力配送と記録経路の違い、時計・出典をまたぐ因果の照合、即時再開の境界、肯定判定に必要な証拠を具体化した。正式な契約変更や製品側への適用は別判断。

| 段階 | 観測と期待 | 違反および判定不能 |
| --- | --- | --- |
| 1 操作要求 | hostが実行順と操作ID、クリック番号、要求・完了を記録 | 順序矛盾はFAIL、要求や完了の証拠欠落は個別に記録 |
| 2 イベント受信 | 独立したcapture監視の対象・件数と信頼済みtarget/currentTargetを照合 | 別要素への配送が観測できればFAIL、Stopに届く経路だけ見えて受信記録が欠ければUNKNOWN |
| 3 ハンドラー開始 | 受信後に同じ操作のハンドラー開始、前状態、完了 | 明示矛盾はFAIL。途切れたログはUNKNOWN。不達で到達しなければNOT_TESTED |
| 4 内部状態 | 停止ハンドラー内でrunning=true→false、確定世代Gを記録 | ハンドラー完了時running=trueならFAIL。タイマー解除やDOMだけから補完しない |
| 5 タイマー解除 | 直前の予約IDとclear、内部の予約なし、観測区間に発火・再予約なし | 残存・発火は世代が進まずともFAIL。解除対象の証拠欠落はUNKNOWN |
| 6 DOM反映 | 操作直後のrunning、世代、表示、手動ボタン状態を内部状態と独立に測定。区間内の描画も照合 | 一時的な矛盾を記録したらFAIL。表示記録欠落はUNKNOWN |
| 7 自動停止 | 停止受理後に自動advanceゼロ | 1回でもあればFAIL。自動進行が戻されてもFAILを維持 |
| 8 維持 | 受理後200ms以上の観測端点で停止状態・Gを確認。同一世代再描画を受理 | 内部状態、世代変化はFAIL。端点・連続ログ欠落はUNKNOWN |
| 9 再開 | 200ms後の手動、または即時再開対照の別IDを検証。手動は1回でG+1、明示Startは受信・ハンドラー・running遷移後の自動進行を確認 | 手動複数世代はFAIL。未要求はNOT_TESTED。再開要求だけでは停止区間を打ち切らない |

即時再開対照ではブラウザー上の受理が短い停止区間の終端となる。正常な200msの維持検証は別ケースで必須とする。ホスト側の待ち時間とブラウザー時刻の同期を仮定しない。同一のブラウザー時計で受理、状態、進行の間隔を判定する。クロスストリームの対応は固定計画、操作ID、呼出し応答、チェックポイント内容とブラウザーの最終連番で行う。観測ウィンドウは統計的な無期限保証を与えない。

## 原票

schema_version、experiment_id、execution_id、test_id、project、commit_sha、tree_sha、environment_fingerprint、mount_id、operation_idを記録する。run_id、run_attempt、job_idはnullとし、actions_identity_statusをnot_applicableとする。各イベントはsequence_number、event_name、event_source、monotonic_timestamp、clock_origin、evidence_status、dataを持つ。dataには前後状態、タイマーID、世代、操作時間、エラー、必要な詳細を格納する。時計と連番はhostとbrowserで別々。生の到着順を保存し、時刻で並べ替えない。ブラウザーから端点までの連番と内容をホスト側の応答と突き合わせる。逐次書込みと端点同期で、終了前までに受信した行を残す。画面閉鎖・クラッシュ、コンテキスト終了、ブラウザー切断、取得エラーを区別する。複数の終了通知から原因を推定しない。

必須証拠の欠落、未完行、中断はUNKNOWN。出典スコープ不一致、連番重複や逆転、明示的な因果矛盾などは証拠軸のFAIL。既知の動作FAILは末尾未取得やその後の正常化で消えない。各条件に必要な肯定証拠が揃った場合だけ総合PASS。環境前提を満たせない試行は実行状態BLOCKED。未実行または意図的に観測を省略した判定はNOT_TESTED。証拠判定、対象の動作判定、反例が期待どおり検出されたかは個別に記録する。
