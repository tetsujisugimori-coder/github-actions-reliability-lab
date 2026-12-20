# BU／BZ 安全な変更・提出管理 第1次

## 操作分類と事前に照合する連動

下表は起こり得るイベントです。実効性は対象・イベントの型・トークン・設定世代・外部購読を観測して判定します。ワークフロー一覧が空でも、WebhookやApps、外部監視の停止は推論できません。

| 操作 | 候補イベント・連動 | 確認する影響 |
|---|---|---|
| Issue作成 | issues opened、Webhook／App購読 | ラベル・通知・外部台帳登録、Actions起動と課金 |
| Issueコメント | issue_comment created、コマンド検知App | 自動応答・CI／配備の仲介、通知、登録 |
| Issue編集 | issues edited | 既存分類・外部追跡の更新と再実行 |
| PRレビュー投稿 | pull_request_review submitted | 審査自動化、必須レビュー条件への影響、配備仲介 |
| ラベル変更 | issues／pull_request labeled/unlabeled | 自動化のゲート、ラベル起点CI・公開 |
| ブランチ作成 | create、方法によりpush | ブランチ監視、CI、外部プレビュー作成 |
| push | push、PRに紐付く場合はsynchronizeも候補 | CI、外部ビルド、Pages・配備、課金 |
| Draft PR作成 | pull_request／pull_request_target opened | Draftでも設定によりCI・自動レビュー・外部プレビュー |
| Draft解除 | pull_request ready_for_review | CI・レビュー要求・外部配備の再評価 |
| PR更新 | edited／synchronize、実行方式によりpush | 変更後CI、レビュー失効、プレビュー更新 |
| mainマージ | push、pull_request closed | main CI、Pages／外部公開、Auto-mergeの連動 |
| ワークフロー手動実行 | workflow_dispatch | 起動、ランナー・成果物課金、ワークフローの権限・配備 |
| Release作成 | release、タグ生成時はcreate候補 | 外部配布・公開、Release連動CI、成果物範囲 |
| Pages公開 | 配備方式ごとのワークフロー・page_build・deployment_status | 実公開、配信先・Environment保護・公開状態 |
| リポジトリ設定変更 | 変更種別ごとのrepository等、外部再照合 | 権限・公開条件変化、既存承認無効化 |

公式資料：[ワークフローを起動するイベント](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) ／ [起動とトークンの挙動](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow) ／ [Webhookイベントとペイロード](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。

## 読取ツールと判定

- `python3 submission.py inspect OWNER/REPO --issue 2` は GitHub REST GET のみ。リポジトリ、main、Actions一覧、直近Run最大25、リポジトリWebhook、Environment、Pages、実効ブランチルール、Issue を読取。観測したWebhookの配信先URL・本文・認証情報は出力しない。認証不能、404、取得失敗は UNKNOWN。現在のアカウント全体の実行件数や購読範囲はこの出力の対象外。
- 操作によって、固定mainのワークフロー本体、呼び出し先の再利用ワークフロー、Environment規則、組織・App購読、外部サービスの監視と予算を別の権限付き読取りで照合する。GitHubコネクターのadmin表示のみで読み取れない設定や、外部購読の網羅性を充足扱いしない。
- `python3 submission.py decide synthetic-input.json` は合成判定専用。スキーマ例は `submission-test.py`。操作・対象・mainのSHA・本文のSHA-256・主体・操作ID・設定世代と承認を固定。120秒以内の2回の観測を同じ固定対象で照合し、副作用項目に証拠ID付きの確認入力が揃うか比較する。試作の観測時間枠は合成上の設定値。入力証拠の真正性検証や設定凍結を担保するアダプターは未接続。
- ALLOWEDは合成判定条件の成立。今回の禁止操作は DENIED、承認・確認・証拠不足は HOLD、未分類操作は UNKNOWN、実サービス判定は NOT_TESTED。両スナップショットの不一致は HOLD。2回同一でも、直後の設定変更や元の状態へ戻った変更を排除できない。実運用では対象と設定世代を実行点で検査できる方法、あるいは検証可能な変更排他が確認できるまで HOLD。
- テストは `python3 submission-test.py`。期待結果・実測・判定は `submission-test.jsonl`。実サービスへの送信経路は実装していない。

## BZ 事前記録と再開手順

2026-12-20 23:30 JSTに、Work Cloudの gh 2.46.0／Python 3.12.16で読取り9項目を試行し、9件UNKNOWN（CLIにログイン済みホストなし）。別経路のGitHubコネクターでは、対象が公開、既定ブランチmain、表示上のコネクター権限admin／pushあり、Issue #2・#13がopenを確認。AGENTS.mdとワークフローディレクトリ取得は404で、ディレクトリの有無やイベント不在の証明として扱わない。実効Webhook、Apps、外部連動、直前のRun一覧を確定できず、Issue投稿0/2、Draft提出0、読戻し0。今回の操作に起因するActions起動0（書込み0）、他主体を含むアカウント全体はUNKNOWN。

1. [Issue #2](https://github.com/tetsujisugimori-coder/github-actions-reliability-lab/issues/2) と [Issue #13](https://github.com/tetsujisugimori-coder/github-actions-reliability-lab/issues/13) を個別に点検。投稿文は `submission-review-draft.md` の対応する見出し以下を使用し、直近の既存コメントと重複がないか読取。対象・主体・本文ハッシュ・設定世代・直前Runを記録する。
2. 各操作の外部連動、設定の実効性、実行点までの競合対策を確認。範囲外の連動、結果不明、または設定競合が残る場合は保留。すでに承認されたレビュー投稿の再承認は不要。
3. 安全条件が成立した操作だけを実施し、返却URLとコメントIDを保存。本文を同IDから読戻し、直前・直後のActions記録と照合する。応答消失時は投稿を繰り返す前に、本文・主体・対象・時刻で重複を照合し、解決しなければHOLDとする。
4. Draft提出は別の操作判定。ブランチ作成、push、Draft PR作成の各イベントを個々に観測し、Git bundleと提出差分、適用対象の固定HEAD／treeを照合する。条件未成立ならローカル固定版を引き継ぐ。
