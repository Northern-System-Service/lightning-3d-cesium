"""GOES-16 ABI のメソスケール領域の雲頂高度と可視画像を、雲の上面のメッシュとテクスチャに書き出す。

入力:
    同じ観測開始時刻の ACHA (雲頂高度) と CMIP の 2 チャンネル (可視 0.64 µm) の組。

使い方:
    python scripts/export_goes.py metadata directory [--sector {M1,M2}] [-o <出力先の親フォルダ>]
    -o は --output とも指定できます。

出力:
    <出力先の親フォルダ>/<セクター>_<日付>/cloud_top.glb
        TRIANGLES の glTF。位置は LMA の観測網の中心を原点とする東・北・上 (m) で、楕円体面上 (高さ 0) の点。
        付随属性 _UPX, _UPY, _UPZ (その点の真上の向き)、_U, _V (コマの中のテクスチャ座標)。
        表示時に、真上の向きへ雲頂高度だけ持ち上げる。
    <出力先の親フォルダ>/<セクター>_<日付>/cloud_height.bin
        コマを並べた RGBA 8 ビットの生データ。R と G が雲頂高度 (m) の上位と下位の 8 ビット、
        B が雲がある割合 (0〜255)。雲のない所の高度には近くの雲の高度を入れてある。
    <出力先の親フォルダ>/<セクター>_<日付>/cloud_image.png
        コマを並べた可視画像 (グレースケールと透明度)。透明度は雲がある割合。
    <出力先の親フォルダ>/<セクター>_<日付>/metadata.json
        コマの時刻、並べ方、範囲など。

位置合わせ:
    衛星は斜めから見ているため、高い雲は真下からずれた位置に写る (視差)。
    表示する格子点ごとに、雲頂の高さにある点を衛星がどの画素で見ているかを求めて値を取り出す。
"""

import json
import re
import sys
from datetime import datetime
from pathlib import Path

import netCDF4
import numpy as np
from PIL import Image
from scipy import ndimage

from geo3d import (
    export_parser, run_export,
    GLTF_TRIANGLES,
    ecef_to_enu,
    ellipsoid_normal,
    enu_rotation,
    geodetic_to_ecef,
    local_to_geodetic,
    write_glb,
)

# 表示する範囲は中心から東西南北に HALF_EXTENT_M。格子の点は各マスの中心に置く
HALF_EXTENT_M = 161000.0
HEIGHT_STEP_M = 2000.0
IMAGE_STEP_M = 500.0
ATLAS_COLUMNS = 4
# 雲頂の高さと見る画素は互いに依存するので、交互に求め直して落ち着かせる
PARALLAX_ITERATIONS = 4
FIRST_GUESS_HEIGHT_M = 10000.0
# 雲がある割合がこれ以上の点は雲頂の高さで、未満の点は地表の高さで可視画像を引く
CLOUD_THRESHOLD = 0.5
DISPLAY_GAMMA = 2.2
QUALITY_GOOD = 0


class FixedGridImage:
    """ABI の固定格子 (走査角) の画像。任意の地点の値を双線形補間で取り出す。"""

    def __init__(self, dataset, values):
        proj = dataset.variables["goes_imager_projection"]
        self.height = proj.perspective_point_height + proj.semi_major_axis
        self.lon0 = np.radians(proj.longitude_of_projection_origin)
        x = dataset.variables["x"][:].astype(float)
        y = dataset.variables["y"][:].astype(float)
        self.x0, self.dx = x[0], x[1] - x[0]
        self.y0, self.dy = y[0], y[1] - y[0]
        self.values = values

    def scan_angles(self, ecef):
        """地球に固定した座標 (m) の点を見る走査角 (rad)。GOES-R の製品利用者手引きの式。"""
        X, Y, Z = ecef[..., 0], ecef[..., 1], ecef[..., 2]
        sx = self.height - (X * np.cos(self.lon0) + Y * np.sin(self.lon0))
        sy = -(Y * np.cos(self.lon0) - X * np.sin(self.lon0))
        sz = Z
        return np.arcsin(-sy / np.sqrt(sx * sx + sy * sy + sz * sz)), np.arctan(sz / sx)

    def sample(self, ecef, values=None):
        x, y = self.scan_angles(ecef)
        coords = [(y - self.y0) / self.dy, (x - self.x0) / self.dx]
        image = self.values if values is None else values
        return ndimage.map_coordinates(image, coords, order=1, mode="constant", cval=np.nan)


def read_cloud_top(path):
    dataset = netCDF4.Dataset(path)
    height = dataset.variables["HT"][:].astype(float).filled(np.nan)
    quality = dataset.variables["DQF"][:].filled(255)
    cloudy = (quality == QUALITY_GOOD) & np.isfinite(height)
    # 雲のない画素には一番近い雲の高度を入れ、メッシュが雲の縁で地面まで垂れ下がらないようにする
    nearest = ndimage.distance_transform_edt(~cloudy, return_distances=False, return_indices=True)
    grid = FixedGridImage(dataset, height[tuple(nearest)])
    grid.cloud_fraction = cloudy.astype(float)
    return grid, scan_midpoint(dataset)


def read_visible(path):
    dataset = netCDF4.Dataset(path)
    reflectance = dataset.variables["CMI"][:].astype(float).filled(np.nan)
    return FixedGridImage(dataset, reflectance)


def scan_midpoint(dataset):
    start = datetime.fromisoformat(dataset.time_coverage_start.replace("Z", "+00:00"))
    end = datetime.fromisoformat(dataset.time_coverage_end.replace("Z", "+00:00"))
    return start + (end - start) / 2


def cell_centers(step):
    count = int(round(2 * HALF_EXTENT_M / step))
    axis = -HALF_EXTENT_M + step * (np.arange(count) + 0.5)
    # 画像の行は北から南へ並べる
    x, y = np.meshgrid(axis, axis[::-1])
    return x, y, count


def locate_cloud_top(cloud, ground, normal):
    """地表の点の真上で、雲頂の高さと雲がある割合を求める (視差を考える)。"""
    height = np.full(ground.shape[:-1], FIRST_GUESS_HEIGHT_M)
    for _ in range(PARALLAX_ITERATIONS):
        point = ground + normal * height[..., None]
        top = cloud.sample(point)
        fraction = cloud.sample(point, cloud.cloud_fraction)
        height = np.where(fraction >= CLOUD_THRESHOLD, top, 0.0)
    return np.nan_to_num(top), np.nan_to_num(fraction)


def surface_points(center, step):
    x, y, count = cell_centers(step)
    lat, lon = local_to_geodetic(x, y, center)
    return geodetic_to_ecef(lat, lon, 0.0), ellipsoid_normal(lat, lon), count


def atlas_rows(frame_count):
    return -(-frame_count // ATLAS_COLUMNS)


def place(atlas, tile, index):
    size = tile.shape[0]
    row, column = divmod(index, ATLAS_COLUMNS)
    atlas[row * size:(row + 1) * size, column * size:(column + 1) * size] = tile


def write_mesh(path, center, ground, normal, count):
    positions = ecef_to_enu(ground, center).reshape(-1, 3).astype(np.float32)
    up = (normal @ enu_rotation(center).T).reshape(-1, 3).astype(np.float32)
    u, v = np.meshgrid((np.arange(count) + 0.5) / count, (np.arange(count) + 0.5) / count)
    corner = (np.arange(count - 1)[:, None] * count + np.arange(count - 1)[None, :]).ravel()
    indices = np.stack([corner, corner + count, corner + 1, corner + 1, corner + count, corner + count + 1], axis=1)
    write_glb(
        path,
        positions,
        {"_UPX": up[:, 0], "_UPY": up[:, 1], "_UPZ": up[:, 2], "_U": u.ravel(), "_V": v.ravel()},
        mode=GLTF_TRIANGLES,
        indices=indices.ravel(),
        generator="export_goes.py",
    )


def pair_files(directory, sector):
    if not directory.is_dir():
        raise ValueError(f"入力フォルダが見つかりません: {directory}")
    pattern = re.compile(
        rf"OR_ABI-L2-(?:(?P<cloud>ACHA{sector}-M\d)|CMIP{sector}-M\dC02)"
        r"_G16_s(?P<start>\d{14})_e\d{14}_c\d{14}\.nc"
    )
    groups = {}
    for path in sorted(directory.glob("*.nc")):
        match = pattern.fullmatch(path.name)
        if not match:
            print(f"警告: 対象外のファイルを除外します: {path.name}", file=sys.stderr)
            continue
        pair = groups.setdefault(match["start"], {})
        kind = "cloud" if match["cloud"] else "visible"
        if kind in pair:
            print(f"警告: 同時刻の重複を除外します: {pair[kind].name}", file=sys.stderr)
        pair[kind] = path

    pairs = []
    for start, pair in sorted(groups.items()):
        if len(pair) != 2:
            print(f"警告: 対になるファイルがありません: {next(iter(pair.values())).name}", file=sys.stderr)
            continue
        pairs.append((start, pair))
    if not pairs:
        raise ValueError(f"{sector} の ACHAM と CMIPM C02 の組がありません。")
    return pairs


def convert(args):
    lma = args.metadata
    center = lma["center"]
    lma_start = datetime.fromisoformat(lma["start_utc"].replace("Z", "+00:00"))
    pairs = pair_files(args.directory, args.sector)
    date = datetime.strptime(pairs[0][0][:7], "%Y%j")
    out_dir = args.output / f"{args.sector}_{date:%Y%m%d}"
    out_dir.mkdir(parents=True, exist_ok=True)

    rows = atlas_rows(len(pairs))
    mesh_ground, mesh_normal, mesh_count = surface_points(center, HEIGHT_STEP_M)
    image_ground, image_normal, image_count = surface_points(center, IMAGE_STEP_M)
    height_atlas = np.zeros((rows * mesh_count, ATLAS_COLUMNS * mesh_count, 4), dtype=np.uint8)
    image_atlas = np.zeros((rows * image_count, ATLAS_COLUMNS * image_count, 2), dtype=np.uint8)

    frames = []
    for index, (_, pair) in enumerate(pairs):
        cloud, midpoint = read_cloud_top(pair["cloud"])
        visible = read_visible(pair["visible"])

        top, fraction = locate_cloud_top(cloud, mesh_ground, mesh_normal)
        meters = np.clip(np.rint(top), 0, 65535).astype(np.uint16)
        tile = np.stack([meters >> 8, meters & 255, np.rint(fraction * 255), np.full_like(meters, 255)], axis=-1)
        place(height_atlas, tile.astype(np.uint8), index)

        image_top, image_fraction = locate_cloud_top(cloud, image_ground, image_normal)
        seen_height = np.where(image_fraction >= CLOUD_THRESHOLD, image_top, 0.0)
        reflectance = visible.sample(image_ground + image_normal * seen_height[..., None])
        gray = np.clip(np.nan_to_num(reflectance), 0.0, 1.0) ** (1.0 / DISPLAY_GAMMA)
        tile = np.stack([np.rint(gray * 255), np.rint(image_fraction * 255)], axis=-1)
        place(image_atlas, tile.astype(np.uint8), index)

        frames.append({
            "scan_midpoint_utc": midpoint.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "offset_s": round((midpoint - lma_start).total_seconds(), 3),
            "cloud_top_file": pair["cloud"].name,
            "visible_file": pair["visible"].name,
            "cloud_fraction_in_area": round(float(fraction.mean()), 3),
        })
        print(f"{frames[-1]['scan_midpoint_utc']} 雲の割合 {fraction.mean():.2f} "
              f"雲頂の中央値 {np.median(top[fraction >= CLOUD_THRESHOLD]):.0f} m")

    write_mesh(out_dir / "cloud_top.glb", center, mesh_ground, mesh_normal, mesh_count)
    height_atlas.tofile(out_dir / "cloud_height.bin")
    Image.fromarray(image_atlas, mode="LA").save(out_dir / "cloud_image.png", optimize=True)

    metadata = {
        "frames": frames,
        "atlas": {
            "columns": ATLAS_COLUMNS,
            "rows": rows,
            "height_tile_size": mesh_count,
            "image_tile_size": image_count,
        },
        "extent": {"half_width_m": HALF_EXTENT_M, "height_step_m": HEIGHT_STEP_M, "image_step_m": IMAGE_STEP_M},
        "method": (
            "格子点ごとに、雲頂の高さにある点を衛星が見る走査角を求め、雲頂高度と可視画像の値を取り出した (視差の補正)。"
            "雲頂高度は品質が良い画素だけを雲として使った。可視画像はガンマ 2.2 で明るさを整えた。"
        ),
        "height_note": "雲頂高度は海抜の値として、楕円体高と同じに扱った。",
        "position_frame": "LMA の観測網の中心を原点とする東・北・上 (m)。WGS84 楕円体で計算。",
        "citation": (
            "NOAA GOES-R Series, GOES-16 ABI L2 Cloud Top Height (ACHA) and Cloud and Moisture Imagery (CMIP), "
            f"Mesoscale sector {args.sector[1]}. Accessed via the NOAA Open Data Dissemination Program on AWS."
        ),
    }
    with open(out_dir / "metadata.json", "w", encoding="utf-8") as fh:
        json.dump(metadata, fh, ensure_ascii=False, indent=1)
    print(f"{len(frames)} コマ -> {out_dir}")


if __name__ == "__main__":
    parser = export_parser(__doc__.splitlines()[0], "goes16")
    parser.add_argument("directory", type=Path, help="GOES-16 の .nc ファイルがあるフォルダ")
    parser.add_argument("--sector", choices=["M1", "M2"], default="M1", help="セクター (既定は M1)")
    run_export(parser, convert)
