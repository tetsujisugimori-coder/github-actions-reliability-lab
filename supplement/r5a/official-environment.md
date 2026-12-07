# R5-A Run別環境照合

2026-12-04 JST、Work Cloudの別担当が Math-Art-Lab PR #64 の既存3 RunのValidateジョブログをGitHubの読取経路で確認し、個別の仮マージcommitと親・treeをGitの生オブジェクトから照合した。保全済み原ZIPの再取得や既存の受入判定変更を行わず、合成試験環境を決めるための照合に用いた。ログの比較に使った行は `official-run-log-extracts.txt`。

| 正式Run | 開始 JST | runner基盤・地域 | checkout | 開発回帰 | 本番回帰 |
| --- | --- | --- | --- | --- | --- |
| 46410379555 / Validate 141819437442 | 2026-11-30 20:33:17 | AWS us-west-2 | `69a274c3c93364b88288d0f6d82cbfa83e1f82da` | 618 PASS、既存skip 2 | 451 PASS、002 Chromium 1280px教材開始の入力中にテスト上限30秒、1 FAIL |
| 46662998140 / Validate 142697304504 | 2026-12-01 23:03:16 | Azure westus3 | `69a274c3c93364b88288d0f6d82cbfa83e1f82da` | 617 PASS、既存skip 2、009 WebKitの `page.evaluate` 中の汎用閉鎖エラー1 FAIL | 未到達 |
| 47131084943 / Validate 144340639184 | 2026-12-03 23:49:14 | AWS us-east-1 | `6167c2cb99b5201e5eadd5edf91bdc685b8c9d30` | 616 PASS、既存skip 2、021模擬非表示の経過値比較でChromiumとWebKit各1 FAIL | 未到達 |

両仮マージの親は基準main `448c8356e6c94b801cf907cabda4dd296cbffe0c` とPR固定HEAD `2cd2d95b72fdf7e260210d9ab7ba7a2b2af893dc`。両checkoutとPR固定HEADはtree `5f2e9c6dd84feb1f986337c3216c6a2c48d33e18`。基準mainのtreeは `4a15f798407b8a4498d8093464d2d471d573df80`。

3件ともジョブログが示す値はUbuntu 24.04.5 LTS、`ubuntu-24.04` image `20261122.23.1`、runner agent `2.338.2`、hosted compute provisioner `20261111.635`、Node.js 24.22.3、npm 11.19.1。ブラウザー配備は Chromium / Chromium Headless Shell 145.0.7632.6 r1208、WebKit 26.0 r2248、FFmpeg r1011。使用Playwrightとテストランナーの版は固定lockfileの1.58.2を確認した。開発回帰620条件でワーカー1、ブラウザーprojectはChromium・WebKit。固定設定はテスト上限30秒、Validateジョブ上限50分、CIの再試行設定追加なし。初回ログの本番回帰は452条件・ワーカー1。開発と本番で異なるsuite・サーバーポート4173・4174を使用した。公開ログで個々のrunnerカーネル、CPU・割当メモリ、常駐サービス、試験時のホスト負荷を確定できない。イメージ表示が同じであることをこの情報の代替にしない。

A5の021は `e2e/prime-constellation.spec.ts:156:52`、期待経過値320に対してChromium 352、WebKit 355。5秒の属性assertion失敗で、操作前の読取と模擬visibilitychangeの間にどの時点で描画時間が進んだかは未観測。2件ともスクリーンショットとエラーコンテキストがログ上で参照された。A5の009はこの失敗一覧にない。ここでの資料から002・009・016・021の共通原因は決められない。

## Nobleユーザー空間の再構成資料

A3ではPlaywright NobleイメージのUbuntu 24.04.3と、24.04.5 Ubuntu公式rootfsを明示的に区別している。共通ホストはWork CloudのDebian 13.7/Linux 6.18.64。Bubblewrapでユーザー・PID・IPCを分けるため、GitHub-hosted runner VMのカーネル・実際の資源量・バックグラウンド負荷の再現範囲外。A3のUbuntu 24.04.5環境で照合したapt版は第2回のログ記載231件・Ubuntu Snapshot UTC 2026-12-01 14:00。A5の全apt・VM状態と同一という証拠はない。

| 入力 | 固定値 |
| --- | --- |
| Playwright Noble amd64のUbuntu 24.04.3イメージ | `mcr.microsoft.com/playwright@sha256:65cefd09a5e943921ecd3a6e5414c603db2eb161e9eb48f2e2ccc63486dc7dc0` |
| Ubuntu 24.04.5 Official Imageのamd64 manifest | `docker.io/library/ubuntu@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486` |
| 公式Node 24.22.3 Linux x64 tar.xz | `4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb` |
| Chromium Headless Shell r1208 実体 | `27e55cc30e487493b89b663085d6deeb0707be201a568657c922fac9076c317c` |
| WebKit WPE r2248 実体 | `632e3318e16d8b906d5803bf205d2f1bc3140ebfa9dfed2297088dbaf050f9a9` |
| WebKit WPE ラッパー | `990aafd77eb05fb166c0ab5ae9765d1e6ea728e1643f3d61773cb19be869e277` |

R5-Aで24.04.3を使用する場合は、同じ系統のNobleユーザー空間・Playwrightとブラウザー実体での限定確認と扱う。24.04.5との差は残す。A3の原バイナリーとの比較は添付台帳のハッシュを起点にする。終了通知とtrace成功は実測で確認する。製品コードや正式テストの起動・変更は範囲外。

- [Run 46410379555 Validate](https://github.com/tetsujisugimori-coder/Math-Art-Lab/actions/runs/46410379555/job/141819437442)
- [Run 46662998140 Validate](https://github.com/tetsujisugimori-coder/Math-Art-Lab/actions/runs/46662998140/job/142697304504)
- [Run 47131084943 Validate](https://github.com/tetsujisugimori-coder/Math-Art-Lab/actions/runs/47131084943/job/144340639184)
- [PR #64 A3の公開記録](https://github.com/tetsujisugimori-coder/Math-Art-Lab/pull/64#issuecomment-7372020433)
- [Node.js 24.22.3 公式tar.xz](https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz)
