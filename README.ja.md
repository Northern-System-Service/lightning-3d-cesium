# 雷の3次元可視化

[English](README.md) | **日本語**

[FOSS4G Advent Calendar 2026](https://qiita.com/advent-calendar/2026/foss4g) の記事[「雷のオープンデータとCesiumJSでの可視化」](https://qiita.com/wayama_ryousuke/items/dff3390b9af7f55571a3)の「3. 雷の3次元可視化」で紹介したコードです。North Alabama Lightning Mapping Array (LMA) が捉えた雷放電を CesiumJS で3次元再生します。NEXRAD の反射強度から描いた雨雲と、GOES-16 の雲頂高度に可視画像を重ねた面を同時に表示できます。

同梱データの再生期間は 2021 年 6 月 12 日 18:10–18:20 UTC の10分間です。

## デモ

https://northern-system-service.github.io/lightning-3d-cesium/

## フォルダ構成

- `docs/` は デモのソースコード一式（ HTML、JavaScript、CSS ）です。
- `docs/data/` に変換済みの LMA、NEXRAD、GOES-16 データを同梱しています。
- `scripts/` にローカル配信用サーバー、取得・変換スクリプト、座標変換と GLB 出力の共通処理を収めています。
- `compose.yaml` で配信とデータ処理のサービスを定義し、`Dockerfile` で Python 環境を構築します。`.dockerignore` で同梱データや取得した元データをビルド対象から除外します。

## すぐ見る

同梱データを使う場合、インストールするのは Node.js だけです。CesiumJS と地図の読み込みにはインターネット接続が必要です。以降のコマンドはすべてリポジトリのルートで実行します。

```sh
node scripts/serve.mjs
```

ブラウザで <http://localhost:8000/> を開きます。ポート番号を変更する場合は `node scripts/serve.mjs 8080` のように指定できます。終了するときは端末で Ctrl+C を押します。

### Docker を使う場合

Docker Compose が使える環境では、Node.js をインストールせずに起動できます。

```sh
docker compose up web
```

ブラウザで <http://localhost:8000/> を開きます。ホスト側のポートを変更する場合は、起動前に環境変数 `WEB_PORT` を設定します。例えば 8080 にする場合は Bash で `export WEB_PORT=8080`、PowerShell で `$env:WEB_PORT='8080'` を実行し、<http://localhost:8080/> を開きます。

終了するときは Ctrl+C を押し、`docker compose down` でコンテナとネットワークを削除します。

## 画面の操作

- 再生速度を選び、再生・一時停止や時刻のスライダーで放電の進み方を確認します。「10分間の全点を重ねる」で分布全体を見られます。
- 点の色は新しさと高度で切り替えられます。換算 χ² の上限を下げたり、観測局数の下限を上げたりすると、位置の誤差が大きい点を減らせます。
- 点と推定した放電路を切り替え、点をつなぐ距離を調整します。
- 「雨雲の立体」と「雲の上面」を個別に切り替え、反射強度の下限や透明度を調整して雷との位置関係を確認します。

## 自分でデータを取得して変換する

### 環境を準備する

データの変換スクリプトの実行のため Python 3.12 以上が必要です (3.12.3 で確認)。`requirements.txt` では動作確認に使用した各パッケージのバージョンを固定しています。
以下は venv が使用可能な環境での導入例です。

```sh
python3.12 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

#### Docker を使う場合

ホストでの Python のインストールと仮想環境の作成は不要です。初回と `requirements.txt` の変更後に次のコマンドを実行します。

```sh
docker compose build python
```

Python は既定で UID と GID をともに 1000 として実行します。Linux では生成ファイルの所有者とグループを自分に合わせるため、同じ端末で事前に次のコマンドを実行してください。Windows と macOS の Docker Desktop では通常この設定は不要です。rootless Docker など、ホストとコンテナ間の UID の対応付けが異なる環境では、この設定が適さない場合があります。

```sh
export LOCAL_UID=$(id -u) LOCAL_GID=$(id -g)
```

以降の取得・変換コマンドは、先頭に `docker compose run --rm python` を付けて実行できます。

### 元データを取得する

取得データを格納するディレクトリ `data/lma/` を作成してください。

[NASA Earthdata](https://urs.earthdata.nasa.gov/) のアカウントを登録し、GHRC DAAC の [North Alabama LMA V1](https://doi.org/10.5067/NALMA/DATA101) から `NALMA_210612_181000_0600.dat.gz` を取得します。解凍せずに `data/lma/` に置いてください。

次のコマンドで NEXRAD KHTX の4件を `data/nexrad/` に、GOES-16 の雲頂高度と可視画像を各11件ずつ `data/goes16/` に保存します。認証は不要です。途中で失敗した場合は再実行すると取得済みのファイルを省略します。

```sh
python scripts/download_noaa.py
```

Docker を使用する場合は以下のコマンドで取得できます。

```sh
docker compose run --rm python python scripts/download_noaa.py
```

### 変換する

最初に LMA を変換します。残りの2本は LMA の `metadata.json` から原点と開始時刻を読み取るので、どちらを先に実行しても構いません。以下のコマンドは同梱データを上書きします。

```sh
python scripts/export_lma.py data/lma/NALMA_210612_181000_0600.dat.gz
meta=docs/data/lma/NALMA_210612_181000/metadata.json
python scripts/export_nexrad.py "$meta" data/nexrad/KHTX20210612_*_V06
python scripts/export_goes.py "$meta" data/goes16
```

既定では `docs/data/` の下にそれぞれ `lma/NALMA_210612_181000/`、`nexrad/KHTX_20210612/`、`goes16/M1_20210612/` ができます。各コマンドの `--output` で観測名フォルダの親を変更できます。引数の詳細は `--help` で確認できます。

Docker 環境で変換する場合は、以下のコマンドで実行できます。
`meta` の設定と参照、ファイル名の `*` の展開はコンテナ内で行うため、最後の2本は単一引用符で囲んで同じ `sh` に渡します。

```sh
docker compose run --rm python python scripts/export_lma.py data/lma/NALMA_210612_181000_0600.dat.gz
docker compose run --rm python sh -c 'meta=docs/data/lma/NALMA_210612_181000/metadata.json && python scripts/export_nexrad.py $meta data/nexrad/KHTX20210612_*_V06 && python scripts/export_goes.py $meta data/goes16'
```

### 別の日時で試す場合

取得スクリプトは記事の日時専用です。別の日時では同じ地域と時間帯の元データを用意し、LMA から順に変換してください。レーダーは再生開始直前の観測も含め、同じ局のファイルを指定します。衛星は同じ観測開始時刻の ACHAM と CMIPM C02 を組にし、対象期間だけを別フォルダにまとめます。セクターの既定は M1 で、M2 には `--sector M2` を指定します。

出力先に合わせて `docs/main.js` の `DATA_DIR` と `docs/clouds.js` の `RADAR_DIR`、`SATELLITE_DIR` を変更してください。局名や期間など、画面上の固定表記と出典も確認してください。

## 注意事項

- 点は VHF 電波の放射源の位置です。放電路の線は点から推定したもので、観測値ではありません。光は再生を見やすくするための演出です。
- LMA の高度基準は未確認です。ここでは楕円体高として扱っています。
- 同梱の LMA データは、変換時に観測網の中心から 150 km より遠い点と、高度 0〜20 km の範囲外の点を除いています (996,539 点のうち 95,109 点)。
- `points.glb` は約 25 MB あり、初回の読み込みには時間がかかります。
- OpenStreetMap のタイルは通常の閲覧向けで、提供は無保証です。大量アクセスはできません。[タイル利用方針](https://operations.osmfoundation.org/policies/tiles/) を確認してください。

## データの出典

### LMA

Lang, T., R. J. Blakeslee, M. T. Wingo, W. Rison, D. Rodeheffer and P. Krehbiel. 2021. North Alabama Lightning Mapping Array (LMA) [2021-06-12 18:10–18:20 UTC]. NASA Global Hydrometeorology Resource Center DAAC, Huntsville, Alabama, U.S.A. <https://doi.org/10.5067/NALMA/DATA101>

### NEXRAD

NOAA National Weather Service (NWS) Radar Operations Center. 1991. NOAA Next Generation Radar (NEXRAD) Level 2 Base Data. NOAA National Centers for Environmental Information. <https://doi.org/10.7289/V5W9574V>

NEXRAD on AWS was accessed on 2026-12-07 from https://registry.opendata.aws/noaa-nexrad.

### GOES-16

NOAA GOES-R Series, GOES-16 ABI L2 Cloud Top Height (ACHA), Cloud and Moisture Imagery (CMIP), Mesoscale sector 1

NOAA Geostationary Operational Environmental Satellites (GOES) 16, 17, 18 & 19 was accessed on 2026-12-07 from https://registry.opendata.aws/noaa-goes.

`docs/data/` のファイルは上記のデータを本リポジトリのスクリプトで加工したもので、NOAA の原データそのものではありません。NOAA による後援・承認を示すものでもありません。

### 地図

[© OpenStreetMap contributors](https://www.openstreetmap.org/copyright)

## ライセンス

本リポジトリのコードは MIT License (LICENSE を参照) で公開します。データと外部ライブラリには、それぞれの利用条件が適用されます。
