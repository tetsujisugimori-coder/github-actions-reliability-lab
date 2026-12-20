# Issue #13 安全な公開管理 第1次研究

## 現行経路の固定調査

| 対象 | 確認した経路 | 未確認の範囲 |
| --- | --- | --- |
| Calculator Memo `31e667e` | `deploy-pages.yml` がmain push／手動からPagesへ接続。#147で統合だけを扱えない要因。#151は現行配信を変更せず、#152は専用試験ポータルを隔離したまま。 | 実効環境承認・外部Apps |
| Loading Museum `c7ab36a` | `deploy-pages.yml` にmain push／手動、Pages書込とデプロイ。 | 実効環境承認・外部Apps |
| Intelligent UI Museum `ba962407` | `ci.yml` にPR／main push／手動。リポジトリメタデータはPages有効。 | Pagesの配信元・外部Apps |
| Memo-Nexus `4237b93` | `ci.yml` にPR／main push／手動。リポジトリメタデータはPages有効。 | Pagesの配信元・外部Apps |
| 中央保全 `db3ab84` | main上にpushを含む検証workflow。Pages無効。 | 外部Apps |
| Execution Trust Lab | 接続のリポジトリメタデータでPages無効。 | 実効workflow・外部Apps。Git取得に必要な権限は未確認 |

公開設定の変更はこの研究の対象外。GitHubのPages有効フラグ、workflow上のトリガー、実効設定は別証拠として扱う。ソースは [Calculator Memo #147](https://github.com/tetsujisugimori-coder/calculator-memo/pull/147)、[#151](https://github.com/tetsujisugimori-coder/calculator-memo/pull/151)、[#152](https://github.com/tetsujisugimori-coder/calculator-memo/pull/152) と各表の固定main。

## 共通契約

1. **統合。** base SHA、候補SHA、予定tree、対象repo・環境を固定する。main更新でCI・公開へ自動で遷移する経路があるかを独立調査し、連動またはUNKNOWNならこの分離モデル上では保留する。統合後は実際のmerge SHA/treeを読み戻す。
2. **統合後CI。** merge SHA/tree・対象環境・run/attemptに承認を限定する。起動前に公開が連動しない経路を確認する。完了証拠を照合し、既知のFAIL・CANCELLEDを同じattemptのPASSで上書きしない。再評価する場合は新しい明示承認と別attemptを固定する。第1次試作は同一版の再CIをHOLDとする。
3. **本番公開。** merge SHA/tree、承認済みCI run/attempt、成果物SHA-256、対象環境に独立承認を結合する。直前の経路状態、現mainと成果物の実バイトを照合し、古い承認・競合・再送は台帳で拒否する。

| 入口 | 確認する根拠 |
| --- | --- |
| push | branch/path条件と実際のmerge、後続workflowとAppsへの連動 |
| workflow_run | upstream名・head SHA・run/attempt・終端・成果物の結合 |
| 手動起動 | 操作主体、承認されたSHA/treeと環境、有効期限 |
| 再実行 | 元runと新attempt、以前の承認消費、継承されたjobやartifact |
| 外部Apps／ブランチ型Pages | 有効経路・実効権限・停止条件。情報不足ならUNKNOWN |

`PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s supplement/release -v`。ルート調査結果と承認票を信頼済みの合成入力として渡し、SQLite内の判断だけを検証する。実GitHub承認、実際のmain readback、CIジョブ台帳、実デプロイ、タイムアウトした送信の再照合、外部保全アンカーとの統合は別工程。
