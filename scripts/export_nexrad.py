"""NEXRAD Level II の反射強度を、LMA と同じ座標系の3次元格子の点群 glb に書き出す。

使い方:
    python scripts/export_nexrad.py metadata files [files ...] [-o <出力先の親フォルダ>]
    -o は --output とも指定できます。

出力:
    <出力先の親フォルダ>/<局名>_<日付>/reflectivity.glb
        POINTS の glTF。位置は LMA の観測網の中心を原点とする東・北・上 (m)。
        付随属性 _DBZ (反射強度 dBZ), _T0 と _T1 (その立体観測を表示する期間。LMA のデータ開始からの秒)。
    <出力先の親フォルダ>/<局名>_<日付>/metadata.json
        レーダーの位置、立体観測の時刻、格子の間隔など。
"""

import json
from datetime import timezone

import numpy as np
from metpy.io import Level2File

from geo3d import (
    export_parser, input_file, run_export,
    EARTH_RADIUS_M, ecef_to_enu, geodetic_to_ecef, local_to_geodetic, write_glb,
)

GRID_RADIUS_M = 150000.0
GRID_STEP_M = 1000.0
GRID_LEVELS_M = np.arange(500.0, 18001.0, 500.0)
MIN_DBZ = 10.0
# ビームの半値幅 (度) の半分。これより仰角が離れた格子は観測していない扱いにする
HALF_BEAM_DEG = 0.5
# 大気による電波の屈折を、地球の半径を 4/3 倍にして近似する標準的な扱い
EFFECTIVE_RADIUS_M = EARTH_RADIUS_M * 4.0 / 3.0
# 最後の立体観測を表示し続ける終わりの時刻 (秒)。再生範囲より十分大きければよい
OPEN_END_S = 1.0e6


def read_tilts(path):
    """仰角ごとに、最初の走査の方位角・反射強度・距離の並びを返す。"""
    with path.open("rb") as fh:
        if not fh.read(9).startswith((b"AR2V", b"ARCHIVE2", b"BZh", b"\x1f\x8b")):
            raise ValueError(f"NEXRAD Level II のヘッダーが見つかりません: {path}")
    radar = Level2File(str(path))
    if not radar.sweeps:
        raise ValueError(f"走査データがありません: {path}")
    consts = radar.sweeps[0][0][1]
    tilts = []
    seen = set()
    for sweep in radar.sweeps:
        elevation = round(float(np.mean([ray[0].el_angle for ray in sweep])), 2)
        if elevation in seen or b"REF" not in sweep[0][4]:
            continue
        seen.add(elevation)
        header = sweep[0][4][b"REF"][0]
        gates = header.num_gates
        data = np.full((len(sweep), gates), np.nan, dtype=np.float32)
        for i, ray in enumerate(sweep):
            values = np.asarray(ray[4][b"REF"][1], dtype=np.float32)
            data[i, : len(values)] = values
        azimuth = np.array([ray[0].az_angle for ray in sweep])
        order = np.argsort(azimuth)
        tilts.append({
            "elevation": elevation,
            "azimuth": azimuth[order],
            "dbz": data[order],
            "first_gate_m": header.first_gate * 1000.0,
            "gate_width_m": header.gate_width * 1000.0,
        })
    if not tilts:
        raise ValueError(f"反射強度がありません: {path}")
    tilts.sort(key=lambda tilt: tilt["elevation"])
    return {
        "file": path.name,
        "time": radar.dt.replace(tzinfo=timezone.utc),
        "lat": float(consts.lat),
        "lon": float(consts.lon),
        "height_m": float(consts.site_amsl + consts.feedhorn_agl),
        "vcp": int(consts.vcp),
        "tilts": tilts,
    }


def grid_points(center):
    """中心からの東西・南北の距離 (m) で並べた格子の緯度・経度・高度。"""
    axis = np.arange(-GRID_RADIUS_M, GRID_RADIUS_M + 1.0, GRID_STEP_M)
    x, y = np.meshgrid(axis, axis)
    inside = np.hypot(x, y) <= GRID_RADIUS_M
    x, y = x[inside], y[inside]
    lat, lon = local_to_geodetic(x, y, center)
    count = len(GRID_LEVELS_M)
    return (
        np.repeat(lat, count),
        np.repeat(lon, count),
        np.tile(GRID_LEVELS_M, len(x)),
    )


def radar_geometry(radar, lat_deg, lon_deg, height):
    """レーダーから見た各格子の方位角 (度)・仰角 (度)・斜距離 (m)。"""
    lat1, lon1 = np.radians(radar["lat"]), np.radians(radar["lon"])
    lat2, lon2 = np.radians(lat_deg), np.radians(lon_deg)
    dlon = lon2 - lon1
    angle = np.arccos(np.clip(
        np.sin(lat1) * np.sin(lat2) + np.cos(lat1) * np.cos(lat2) * np.cos(dlon), -1.0, 1.0))
    azimuth = np.degrees(np.arctan2(
        np.sin(dlon) * np.cos(lat2),
        np.cos(lat1) * np.sin(lat2) - np.sin(lat1) * np.cos(lat2) * np.cos(dlon))) % 360.0
    # 地上の弧の長さを、屈折を考えた有効半径の地球の上での中心角に置き換える
    theta = angle * EARTH_RADIUS_M / EFFECTIVE_RADIUS_M
    r0 = EFFECTIVE_RADIUS_M + radar["height_m"]
    r1 = EFFECTIVE_RADIUS_M + height
    slant = np.sqrt(r0 * r0 + r1 * r1 - 2.0 * r0 * r1 * np.cos(theta))
    elevation = np.degrees(np.arctan2(r1 * np.cos(theta) - r0, r1 * np.sin(theta)))
    return azimuth, elevation, slant


def sample_tilt(tilt, azimuth, slant):
    """1つの仰角の走査から、指定した方位角と斜距離に一番近い値を取り出す。"""
    az = tilt["azimuth"]
    index = np.searchsorted(az, azimuth) % len(az)
    previous = (index - 1) % len(az)
    gap_next = np.abs((az[index] - azimuth + 180.0) % 360.0 - 180.0)
    gap_prev = np.abs((az[previous] - azimuth + 180.0) % 360.0 - 180.0)
    ray = np.where(gap_prev < gap_next, previous, index)
    gate = np.rint((slant - tilt["first_gate_m"]) / tilt["gate_width_m"]).astype(np.int64)
    valid = (gate >= 0) & (gate < tilt["dbz"].shape[1])
    values = np.full(len(azimuth), np.nan, dtype=np.float32)
    values[valid] = tilt["dbz"][ray[valid], gate[valid]]
    return values


def grid_volume(radar, lat, lon, height):
    """上下の仰角の値を仰角で線形に補間する。片方に値がなければ、近いほうのビームの幅の中だけ値を使う。"""
    azimuth, elevation, slant = radar_geometry(radar, lat, lon, height)
    elevations = np.array([tilt["elevation"] for tilt in radar["tilts"]])
    samples = np.stack([sample_tilt(tilt, azimuth, slant) for tilt in radar["tilts"]])

    upper = np.clip(np.searchsorted(elevations, elevation), 1, len(elevations) - 1)
    lower = upper - 1
    columns = np.arange(len(elevation))
    below = samples[lower, columns]
    above = samples[upper, columns]
    weight = np.clip((elevation - elevations[lower]) / (elevations[upper] - elevations[lower]), 0.0, 1.0)

    result = np.where(np.isnan(below) | np.isnan(above), np.nan, below + (above - below) * weight)
    near_lower = np.abs(elevation - elevations[lower]) <= HALF_BEAM_DEG
    near_upper = np.abs(elevation - elevations[upper]) <= HALF_BEAM_DEG
    result = np.where(np.isnan(result) & near_lower, below, result)
    result = np.where(np.isnan(result) & near_upper, above, result)
    observed = (elevation >= elevations[0] - HALF_BEAM_DEG) & (elevation <= elevations[-1] + HALF_BEAM_DEG)
    return np.where(observed, result, np.nan)


def convert(args):
    lma = args.metadata
    center = lma["center"]
    lma_start = np.datetime64(lma["start_utc"].replace("Z", ""))

    lat, lon, height = grid_points(center)
    enu = ecef_to_enu(geodetic_to_ecef(lat, lon, height), center).astype(np.float32)

    radars = sorted((read_tilts(path) for path in args.files), key=lambda radar: radar["time"])
    starts = [
        float((np.datetime64(radar["time"].replace(tzinfo=None)) - lma_start) / np.timedelta64(1, "ms")) / 1000.0
        for radar in radars
    ]
    ends = starts[1:] + [OPEN_END_S]

    positions, dbz, t0, t1, volumes = [], [], [], [], []
    for radar, start, end in zip(radars, starts, ends):
        values = grid_volume(radar, lat, lon, height)
        keep = values >= MIN_DBZ
        positions.append(enu[keep])
        dbz.append(values[keep])
        t0.append(np.full(keep.sum(), start, dtype=np.float32))
        t1.append(np.full(keep.sum(), end, dtype=np.float32))
        volumes.append({
            "start_utc": radar["time"].isoformat(timespec="seconds").replace("+00:00", "Z"),
            "offset_s": round(start, 3),
            "points": int(keep.sum()),
            "elevations_deg": [tilt["elevation"] for tilt in radar["tilts"]],
        })
        print(f"{volumes[-1]['start_utc']} 開始 {start:7.1f} 秒, 点 {keep.sum()}")

    first = radars[0]
    if not any(v["points"] for v in volumes):
        raise ValueError("出力対象の反射強度の点がありません。")
    station = first["file"][:4]
    out_dir = args.output / f"{station}_{first['time']:%Y%m%d}"
    out_dir.mkdir(parents=True, exist_ok=True)
    write_glb(
        out_dir / "reflectivity.glb",
        np.concatenate(positions),
        {"_DBZ": np.concatenate(dbz), "_T0": np.concatenate(t0), "_T1": np.concatenate(t1)},
        generator="export_nexrad.py",
    )
    metadata = {
        "station": station,
        "radar": {"lat": first["lat"], "lon": first["lon"], "height_m": first["height_m"], "vcp": first["vcp"]},
        "source_files": [radar["file"] for radar in radars],
        "volumes": volumes,
        "grid": {
            "horizontal_step_m": GRID_STEP_M,
            "radius_m": GRID_RADIUS_M,
            "levels_m": [float(GRID_LEVELS_M[0]), float(GRID_LEVELS_M[-1]), float(GRID_LEVELS_M[1] - GRID_LEVELS_M[0])],
            "min_dbz": MIN_DBZ,
        },
        "method": "格子点ごとに上下の仰角の走査から一番近いゲートの値を取り、仰角で線形に補間した。電波の屈折は地球の半径を 4/3 倍にして近似した。",
        "position_frame": "LMA の観測網の中心を原点とする東・北・上 (m)。WGS84 楕円体で計算。",
        "citation": (
            "NOAA National Weather Service (NWS) Radar Operations Center. 1991. "
            "NOAA Next Generation Radar (NEXRAD) Level 2 Base Data. "
            "NOAA National Centers for Environmental Information. https://doi.org/10.7289/V5W9574V"
        ),
    }
    with open(out_dir / "metadata.json", "w", encoding="utf-8") as fh:
        json.dump(metadata, fh, ensure_ascii=False, indent=1)
    print(f"合計 {sum(v['points'] for v in volumes)} 点 -> {out_dir}")


if __name__ == "__main__":
    parser = export_parser(__doc__.splitlines()[0], "nexrad")
    parser.add_argument("files", type=input_file, nargs="+", help="NEXRAD Level II ファイル")
    run_export(parser, convert)
