# 3D Lightning Visualization

**English** | [日本語](README.ja.md)

This repository contains the code introduced in section 3, "3D visualization of lightning", of the [FOSS4G Advent Calendar 2026](https://qiita.com/advent-calendar/2026/foss4g) article ["雷のオープンデータとCesiumJSでの可視化" (Open lightning data and its visualization with CesiumJS)](https://qiita.com/wayama_ryousuke/items/dff3390b9af7f55571a3). It replays lightning discharges observed by the North Alabama Lightning Mapping Array (LMA) in 3D with CesiumJS. Rain clouds drawn from NEXRAD reflectivity and a surface made from GOES-16 cloud top height with a visible image draped over it can be displayed at the same time.

The bundled data covers the 10 minutes from 18:10 to 18:20 UTC on June 12, 2021.

## Demo

https://northern-system-service.github.io/lightning-3d-cesium/

The labels on the demo page are in Japanese.

## Folder structure

- `docs/` contains the source code of the demo (HTML, JavaScript, CSS).
- `docs/data/` contains the converted LMA, NEXRAD, and GOES-16 data.
- `scripts/` contains the local web server, the download and conversion scripts, and the shared code for coordinate conversion and GLB output.
- `compose.yaml` defines the services for serving the page and processing the data, and `Dockerfile` builds the Python environment. `.dockerignore` keeps the bundled data and the downloaded source data out of the build context.

## Quick start

To view the bundled data, Node.js is the only thing you need to install. An internet connection is required to load CesiumJS and the map. Run all of the following commands in the root of the repository.

```sh
node scripts/serve.mjs
```

Open <http://localhost:8000/> in your browser. To change the port, pass it as an argument, for example `node scripts/serve.mjs 8080`. Press Ctrl+C in the terminal to stop the server.

### Using Docker

If Docker Compose is available, you can start the server without installing Node.js.

```sh
docker compose up web
```

Open <http://localhost:8000/> in your browser. To change the port on the host, set the environment variable `WEB_PORT` before starting. For example, to use 8080, run `export WEB_PORT=8080` in Bash or `$env:WEB_PORT='8080'` in PowerShell, then open <http://localhost:8080/>.

Press Ctrl+C to stop the server, then run `docker compose down` to remove the container and the network.

## Using the page

- Choose a playback speed, then use the play/pause button ("再生" / "停止") and the time slider to follow how the discharges progress. Check "10分間の全点を重ねる" (overlay all points of the 10 minutes) to see the whole distribution.
- Points can be colored by age or by altitude. Lowering the upper limit of the reduced χ² ("換算χ²の上限") or raising the lower limit of the number of stations ("観測局数の下限") removes points with larger location errors.
- Switch between the points and the estimated discharge channels ("推定した放電路"), and adjust the maximum distance for connecting points.
- Turn the 3D rain clouds ("雨雲の立体") and the cloud top surface ("雲の上面") on and off individually, and adjust the minimum reflectivity and the opacity to see how they relate to the lightning.

## Downloading and converting the data yourself

### Set up the environment

The conversion scripts require Python 3.12 or later (tested with 3.12.3). `requirements.txt` pins the package versions used for testing.
The following is an example for an environment where venv is available.

```sh
python3.12 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

#### Using Docker

You do not need to install Python or create a virtual environment on the host. Run the following command the first time and whenever `requirements.txt` changes.

```sh
docker compose build python
```

By default, Python runs with both the UID and the GID set to 1000. On Linux, run the following command in the same terminal beforehand so that the generated files are owned by your user and group. This is usually unnecessary with Docker Desktop on Windows and macOS. In environments where UIDs are mapped differently between the host and the container, such as rootless Docker, this setting may not be appropriate.

```sh
export LOCAL_UID=$(id -u) LOCAL_GID=$(id -g)
```

The download and conversion commands below can then be run by prefixing them with `docker compose run --rm python`.

### Download the source data

Create the directory `data/lma/` for the downloaded data.

Register for a [NASA Earthdata](https://urs.earthdata.nasa.gov/) account and download `NALMA_210612_181000_0600.dat.gz` from [North Alabama LMA V1](https://doi.org/10.5067/NALMA/DATA101) at the GHRC DAAC. Put the file in `data/lma/` without decompressing it.

The following command saves the four NEXRAD KHTX files to `data/nexrad/`, and 11 files each of the GOES-16 cloud top height and the visible imagery to `data/goes16/`. No authentication is required. If the download fails partway, run the command again; files that have already been downloaded are skipped.

```sh
python scripts/download_noaa.py
```

With Docker, use the following command.

```sh
docker compose run --rm python python scripts/download_noaa.py
```

### Convert

Convert the LMA data first. The other two scripts read the origin and the start time from the LMA `metadata.json`, so they can be run in either order. The following commands overwrite the bundled data.

```sh
python scripts/export_lma.py data/lma/NALMA_210612_181000_0600.dat.gz
meta=docs/data/lma/NALMA_210612_181000/metadata.json
python scripts/export_nexrad.py "$meta" data/nexrad/KHTX20210612_*_V06
python scripts/export_goes.py "$meta" data/goes16
```

By default, `lma/NALMA_210612_181000/`, `nexrad/KHTX_20210612/`, and `goes16/M1_20210612/` are created under `docs/data/`. Use `--output` on each command to change the parent of the observation folder. Run each command with `--help` for details of the arguments.

With Docker, use the following commands.
The `meta` variable and the `*` in the file names have to be expanded inside the container, so the last two scripts are enclosed in single quotes and passed to the same `sh`.

```sh
docker compose run --rm python python scripts/export_lma.py data/lma/NALMA_210612_181000_0600.dat.gz
docker compose run --rm python sh -c 'meta=docs/data/lma/NALMA_210612_181000/metadata.json && python scripts/export_nexrad.py $meta data/nexrad/KHTX20210612_*_V06 && python scripts/export_goes.py $meta data/goes16'
```

### Trying another date and time

The download script is specific to the date and time used in the article. For another date and time, prepare the source data for the same region and period, and convert the LMA data first. For the radar, specify files from the same station, including the scan just before the start of playback. For the satellite, pair the ACHAM and CMIPM C02 files that have the same scan start time, and put only the target period in a separate folder. The default sector is M1; specify `--sector M2` for M2.

Change `DATA_DIR` in `docs/main.js`, and `RADAR_DIR` and `SATELLITE_DIR` in `docs/clouds.js`, to match the output folders. Also check the fixed text on the page, such as the station name and the period, and the data sources.

## Notes

- Each point is the location of a VHF radiation source. The lines of the discharge channels are estimated from the points and are not observed values. The glow is an effect to make the playback easier to follow.
- The altitude reference of the LMA data has not been confirmed. It is treated as ellipsoidal height here.
- In the bundled LMA data, points farther than 150 km from the center of the network and points outside the altitude range of 0 to 20 km were removed during conversion (95,109 of 996,539 points).
- `points.glb` is about 25 MB, so the first load takes some time.
- OpenStreetMap tiles are intended for normal interactive viewing and are provided without any guarantee. Heavy use is not allowed. See the [Tile Usage Policy](https://operations.osmfoundation.org/policies/tiles/).

## Data sources

### LMA

Lang, T., R. J. Blakeslee, M. T. Wingo, W. Rison, D. Rodeheffer and P. Krehbiel. 2021. North Alabama Lightning Mapping Array (LMA) [2021-06-12 18:10–18:20 UTC]. NASA Global Hydrometeorology Resource Center DAAC, Huntsville, Alabama, U.S.A. <https://doi.org/10.5067/NALMA/DATA101>

### NEXRAD

NOAA National Weather Service (NWS) Radar Operations Center. 1991. NOAA Next Generation Radar (NEXRAD) Level 2 Base Data. NOAA National Centers for Environmental Information. <https://doi.org/10.7289/V5W9574V>

NEXRAD on AWS was accessed on 2026-12-07 from https://registry.opendata.aws/noaa-nexrad.

### GOES-16

NOAA GOES-R Series, GOES-16 ABI L2 Cloud Top Height (ACHA), Cloud and Moisture Imagery (CMIP), Mesoscale sector 1

NOAA Geostationary Operational Environmental Satellites (GOES) 16, 17, 18 & 19 was accessed on 2026-12-07 from https://registry.opendata.aws/noaa-goes.

The files in `docs/data/` were produced by processing the data above with the scripts in this repository. They are not the original NOAA data, and they do not imply any endorsement or approval by NOAA.

### Map

[© OpenStreetMap contributors](https://www.openstreetmap.org/copyright)

## License

The code in this repository is released under the MIT License (see LICENSE). The data and the external libraries are subject to their own terms of use.
