# BS 複数実ホスト受入票・隔離試験キット
状態 **NOT_TESTED**。同じWork Cloud内の別Pythonプロセスでのみ測定した。ギャラリア、独立Linux機、物理iPhoneとの接続は未実証。

両端で `python host-kit.py inventory` の結果を別々に採取する。既設の認証済みSSH経路があり、専用の一時ディレクトリを確保した環境で、次のパイプを両端から同じ試験用DBに向ける。ファイルの配置には同梱の固定ソースを使う。DBはコーディネーターのローカルディスクに置き、共有ファイルシステムでは使わない。コーディネーターで最初に `python3 host-kit.py initialize --db /TEST/armc-host-synthetic.sqlite` を1回実行する。試験用の隣接guardは独立障害領域を模擬するだけなので、両ファイルの同時復元を検出できない。actorは合成入力であり、実ホストの認証識別子には使わない。

```sh
python host-kit.py request --actor cloud --action acquire |
  ssh TEST_COORDINATOR 'python3 /TEST/host-kit.py coordinator --db /TEST/armc-host-synthetic.sqlite'
```

別端では actor を galleria または linux にする。renew/write では応答で得た `--generation` を指定する。協調当事者の端末、コーディネーターの端末、UTC・経過時刻、要求・応答、DB読戻し、通信遮断範囲を別々に採録する。本キットはリース・更新対象のフェンシング試験を実装する。承認消費の異ホスト試験で必要な試験用コーディネーターの承認操作インターフェースは未実装。

| 証拠ID | 対照と期待 | 実測 |
|---|---|---|
| BS01–03 | 取得、更新、同時取得。片方のみ取得 | NOT_TESTED |
| BS04–07 | 通信断、遅延、重複、時計差。旧結果再利用なし | NOT_TESTED |
| BS08–11 | 異常終了、ホスト再起動、旧主体復帰、古い書込み拒否 | NOT_TESTED |
| BS12 | 異ホスト承認の重複消費を拒否 | NOT_TESTED |
