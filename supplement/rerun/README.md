# 安全な再実行管理 第1次限定試作

SQLite のローカル台帳で、合成の実行予約から証拠回収までを試す。固定計画と別入力の実行実体を予約前と開始前に照合し、commit・tree・workflow原バイトのダイジェスト・実行実体ダイジェストを結び付ける。署名・実際の読み込み元の証明は試作の外にある。

予約トランザクションが重複と予算を同時に確認する。消費済みと使用中の最大見積、観測済みの超過、予備枠を一つのDBで扱う。使用量は減らせず、見積に達したら停止を勧告する。操作受付、停止ACK、全ジョブ終端は別状態。中断後は保存状態を引き継ぎ、未確定予約を二重発行しない。終端は計画したジョブ集合をすべて照合し、旧FAILの原バイトとハッシュを保持する。キャンセルとPASSは区別する。

`PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s supplement/rerun -v` で合成試験。単一のローカルSQLiteファイルを対象とし、API・自動取消・実予算取得・ジョブ起動には接続しない。停電、リモート共有FS、複数ホスト、停止手段の動作保証、同一実行の外部照合、保全先の実効アクセス権は実運用審査に残す。009開始と実運用への適用には別承認が必要。

重点研究の連携範囲は、[Execution Trust Lab](https://github.com/tetsujisugimori-coder/execution-trust-lab) が実行実体・来歴、[Codex Orchestration Lab](https://github.com/tetsujisugimori-coder/Codex-Orchestration-Lab) が監督・停止・復旧の契約、[中央保全](https://github.com/tetsujisugimori-coder/git-preservation-gate) が証拠保全・独立照合、Actions Reliability LabがActionsのrun/attempt/jobへの対応と予算適用を扱う。固定入力・合成反例・契約の共用を優先する。
