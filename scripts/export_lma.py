"""LMA の解析済みデータ (VHF 放射源) を Cesium 用の点群 glb とメタデータに書き出す。

使い方:
    python scripts/export_lma.py source [-o <出力先の親フォルダ>]
    -o は --output とも指定できます。

出力:
    <出力先の親フォルダ>/<ファイル名の先頭部分>/points.glb
        POINTS の glTF。位置は観測網の中心を原点とする東・北・上 (m)。
        付随属性 _TIME (データ開始からの秒), _ALT (高度 m), _CHI2 (換算χ²), _STATIONS (観測局数)。
        時刻順に並べてある。
    <出力先の親フォルダ>/<ファイル名の先頭部分>/metadata.json
        中心座標、開始時刻、観測局、除外条件など。
"""

import gzip
import json
from datetime import datetime, timezone

import numpy as np
import pandas as pd

from geo3d import (
    export_parser, input_file, run_export,
    ecef_to_enu, geodetic_to_ecef, write_glb,
)

# 観測網から遠い点と高度が不自然な点は位置の誤差が大きいため除く
MAX_DISTANCE_KM = 150.0
MIN_ALT_M = 0.0
MAX_ALT_M = 20000.0

COLUMNS = ["time", "lat", "lon", "alt", "chi2", "power", "mask"]


def parse_header(path):
    header = {"stations": [], "active_ids": []}
    with gzip.open(path, "rt") as fh:
        for line_no, line in enumerate(fh):
            text = line.strip()
            if text == "*** data ***":
                header["data_line"] = line_no + 1
                return header
            key, _, value = text.partition(":")
            value = value.strip()
            if key == "Data start time":
                start = datetime.strptime(value, "%m/%d/%y %H:%M:%S").replace(tzinfo=timezone.utc)
                header["start"] = start
            elif key == "Number of seconds analyzed":
                header["seconds"] = int(value)
            elif key == "Location":
                header["location"] = value
            elif key == "Coordinate center (lat,lon,alt)":
                lat, lon, alt = (float(v) for v in value.split())
                header["center"] = {"lat": lat, "lon": lon, "alt": alt}
            elif key == "Active stations":
                header["active_ids"] = value.split()
            elif key == "Minimum number of stations per solution":
                header["min_stations"] = int(value)
            elif key == "Maximum reduced chi-squared":
                header["max_chi2"] = float(value)
            elif key == "Station mask order":
                header["mask_order"] = value
            elif key == "Number of events":
                header["events"] = int(value)
            elif key == "Sta_info":
                parts = value.split()
                header["stations"].append({
                    "id": parts[0],
                    "name": parts[1],
                    "lat": float(parts[2]),
                    "lon": float(parts[3]),
                    "alt": float(parts[4]),
                })
    raise ValueError("データ部の開始行 (*** data ***) が見つからない")


def read_sources(path, data_line):
    df = pd.read_csv(
        path,
        skiprows=data_line,
        sep=r"\s+",
        header=None,
        names=COLUMNS,
        dtype={"mask": str},
        compression="gzip",
    )
    if df.empty:
        raise ValueError("放射源のデータがありません。")
    if not isinstance(df.index, pd.RangeIndex) or df.isna().any().any():
        raise ValueError("放射源の列数または値が不正です。")
    masks = np.array([int(m, 16) for m in df["mask"]], dtype=np.uint32)
    df["stations"] = np.unpackbits(masks.view(np.uint8).reshape(-1, 4), axis=1).sum(axis=1)
    return df.drop(columns=["mask"])


def convert(args):
    src = args.source
    try:
        header = parse_header(src)
    except gzip.BadGzipFile as exc:
        raise ValueError(f"gzip 形式の LMA データを指定してください: {src}") from exc
    df = read_sources(src, header["data_line"])
    if len(df) != header["events"]:
        raise ValueError(f"点数がヘッダーと一致しない: {len(df)} / {header['events']}")

    center = header["center"]
    start_sod = header["start"].hour * 3600 + header["start"].minute * 60 + header["start"].second
    df["offset"] = df["time"] - start_sod

    ecef = geodetic_to_ecef(df["lat"].to_numpy(), df["lon"].to_numpy(), df["alt"].to_numpy())
    enu = ecef_to_enu(ecef, center)
    distance_km = np.hypot(enu[:, 0], enu[:, 1]) / 1000.0

    keep = (distance_km <= MAX_DISTANCE_KM) & (df["alt"] >= MIN_ALT_M) & (df["alt"] <= MAX_ALT_M)
    keep &= (df["offset"] >= 0) & (df["offset"] < header["seconds"])
    keep = keep.to_numpy()
    order = np.argsort(df["offset"].to_numpy()[keep], kind="stable")
    kept = df[keep].iloc[order]
    if kept.empty:
        raise ValueError("表示範囲内の点がありません。")
    positions = enu[keep][order].astype(np.float32)

    out_dir = args.output / "_".join(src.name.split("_")[:3])
    out_dir.mkdir(parents=True, exist_ok=True)
    write_glb(
        out_dir / "points.glb",
        positions,
        {
            "_TIME": kept["offset"].to_numpy(np.float32),
            "_ALT": kept["alt"].to_numpy(np.float32),
            "_CHI2": kept["chi2"].to_numpy(np.float32),
            "_STATIONS": kept["stations"].to_numpy(np.float32),
        },
        generator="export_lma.py",
    )

    station_counts = kept["stations"].value_counts().sort_index()
    metadata = {
        "location": header["location"],
        "source_file": src.name,
        "start_utc": header["start"].isoformat().replace("+00:00", "Z"),
        "seconds": header["seconds"],
        "center": center,
        "events_in_file": header["events"],
        "points": int(len(kept)),
        "filters_applied": {
            "max_distance_km": MAX_DISTANCE_KM,
            "altitude_m": [MIN_ALT_M, MAX_ALT_M],
            "removed": int(len(df) - len(kept)),
        },
        "analysis": {"max_chi2": header["max_chi2"], "min_stations": header["min_stations"]},
        "station_count_range": [int(station_counts.index.min()), int(station_counts.index.max())],
        "stations": [
            {**station, "active": station["id"] in header["active_ids"]} for station in header["stations"]
        ],
        "position_frame": "観測網の中心 (center) を原点とする東・北・上 (m)。WGS84 楕円体で計算。",
        "altitude_note": "高度の基準 (楕円体高か標高か) は配布元の資料で未確認。ここでは楕円体高として扱った。",
        "citation": (
            "Lang, T., R. J. Blakeslee, M. T. Wingo, W. Rison, D. Rodeheffer and P. Krehbiel. 2021. "
            "North Alabama Lightning Mapping Array (LMA). NASA Global Hydrometeorology Resource Center DAAC, "
            "Huntsville, Alabama, U.S.A. https://doi.org/10.5067/NALMA/DATA101"
        ),
    }
    with open(out_dir / "metadata.json", "w", encoding="utf-8") as fh:
        json.dump(metadata, fh, ensure_ascii=False, indent=1)

    print(f"入力 {len(df)} 点, 出力 {len(kept)} 点 -> {out_dir}")
    print(f"東西 {positions[:, 0].min():.0f}..{positions[:, 0].max():.0f} m, "
          f"南北 {positions[:, 1].min():.0f}..{positions[:, 1].max():.0f} m, "
          f"上 {positions[:, 2].min():.0f}..{positions[:, 2].max():.0f} m")
    print("観測局数ごとの点数:", {int(k): int(v) for k, v in station_counts.items()})


if __name__ == "__main__":
    parser = export_parser(__doc__.splitlines()[0], "lma")
    parser.add_argument("source", type=input_file, help="LMA の .dat.gz ファイル")
    run_export(parser, convert)
