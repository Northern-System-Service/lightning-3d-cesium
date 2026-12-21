"""書き出しスクリプトで共通に使う座標変換と glb の書き出し。"""

import argparse
import json
import struct
from pathlib import Path

import numpy as np

WGS84_A = 6378137.0
WGS84_E2 = 6.69437999014e-3
EARTH_RADIUS_M = 6371000.0

GLTF_POINTS = 0
GLTF_TRIANGLES = 4


def geodetic_to_ecef(lat_deg, lon_deg, height):
    lat = np.radians(lat_deg)
    lon = np.radians(lon_deg)
    n = WGS84_A / np.sqrt(1.0 - WGS84_E2 * np.sin(lat) ** 2)
    x = (n + height) * np.cos(lat) * np.cos(lon)
    y = (n + height) * np.cos(lat) * np.sin(lon)
    z = (n * (1.0 - WGS84_E2) + height) * np.sin(lat)
    return np.stack([x, y, z], axis=-1)


def local_to_geodetic(x, y, center):
    """中心から東へ x、北へ y (m) の地点の緯度・経度 (度)。

    中心からの方位と距離を球面上でたどる (正距方位図法の逆変換)。
    """
    distance = np.hypot(x, y) / EARTH_RADIUS_M
    bearing = np.arctan2(x, y)
    lat0 = np.radians(center["lat"])
    lon0 = np.radians(center["lon"])
    lat = np.arcsin(np.sin(lat0) * np.cos(distance) + np.cos(lat0) * np.sin(distance) * np.cos(bearing))
    lon = lon0 + np.arctan2(
        np.sin(bearing) * np.sin(distance) * np.cos(lat0),
        np.cos(distance) - np.sin(lat0) * np.sin(lat),
    )
    return np.degrees(lat), np.degrees(lon)


def ellipsoid_normal(lat_deg, lon_deg):
    """楕円体面の外向きの法線 (ECEF の単位ベクトル)。楕円体高はこの向きに測る。"""
    lat = np.radians(lat_deg)
    lon = np.radians(lon_deg)
    return np.stack([np.cos(lat) * np.cos(lon), np.cos(lat) * np.sin(lon), np.sin(lat)], axis=-1)


def enu_rotation(center):
    """ECEF から中心点の東・北・上への回転行列 (行が東・北・上の単位ベクトル)。"""
    lat = np.radians(center["lat"])
    lon = np.radians(center["lon"])
    east = np.array([-np.sin(lon), np.cos(lon), 0.0])
    north = np.array([-np.sin(lat) * np.cos(lon), -np.sin(lat) * np.sin(lon), np.cos(lat)])
    up = np.array([np.cos(lat) * np.cos(lon), np.cos(lat) * np.sin(lon), np.sin(lat)])
    return np.stack([east, north, up])


def ecef_to_enu(points, center):
    """中心点の接平面を基準とする東・北・上 (m) に変換する。"""
    origin = geodetic_to_ecef(center["lat"], center["lon"], center["alt"])
    return (points - origin) @ enu_rotation(center).T


def write_glb(path, positions, attributes, mode=GLTF_POINTS, indices=None, generator="geo3d.py"):
    """位置と付随属性 (いずれも float32) を持つ glb を書く。indices を渡すと添字付きで描く。"""
    count = len(positions)
    arrays = [("POSITION", positions, "VEC3")] + [(name, values, "SCALAR") for name, values in attributes.items()]

    binary = bytearray()
    buffer_views = []
    accessors = []
    primitive_attributes = {}
    for name, values, kind in arrays:
        data = np.ascontiguousarray(values, dtype="<f4").tobytes()
        buffer_views.append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(data), "target": 34962})
        binary.extend(data)
        accessor = {"bufferView": len(buffer_views) - 1, "componentType": 5126, "count": count, "type": kind}
        if name == "POSITION":
            accessor["min"] = positions.min(axis=0).astype(float).tolist()
            accessor["max"] = positions.max(axis=0).astype(float).tolist()
        accessors.append(accessor)
        primitive_attributes[name] = len(accessors) - 1

    primitive = {"attributes": primitive_attributes, "mode": mode}
    if indices is not None:
        data = np.ascontiguousarray(indices, dtype="<u4").tobytes()
        buffer_views.append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(data), "target": 34963})
        binary.extend(data)
        # 5125 は UNSIGNED_INT
        accessors.append({"bufferView": len(buffer_views) - 1, "componentType": 5125, "count": len(indices), "type": "SCALAR"})
        primitive["indices"] = len(accessors) - 1

    gltf = {
        "asset": {"version": "2.0", "generator": generator},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [primitive]}],
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(binary)}],
    }
    json_chunk = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    json_chunk += b" " * (-len(json_chunk) % 4)
    binary.extend(b"\0" * (-len(binary) % 4))

    total = 12 + 8 + len(json_chunk) + 8 + len(binary)
    with open(path, "wb") as fh:
        fh.write(struct.pack("<4sII", b"glTF", 2, total))
        fh.write(struct.pack("<I4s", len(json_chunk), b"JSON"))
        fh.write(json_chunk)
        fh.write(struct.pack("<I4s", len(binary), b"BIN\0"))
        fh.write(binary)


def input_file(value):
    path = Path(value)
    if not path.is_file():
        raise FileNotFoundError(f"入力ファイルが見つかりません: {path}")
    if not path.stat().st_size:
        raise OSError(f"入力ファイルが空です: {path}")
    return path


def export_parser(description, category):
    parser = argparse.ArgumentParser(description=description)
    default = Path(__file__).resolve().parents[1] / "docs" / "data" / category
    parser.add_argument("-o", "--output", type=Path, default=default,
                        help=f"出力先の親フォルダ (既定は docs/data/{category})")
    if category != "lma":
        parser.add_argument("metadata", type=input_file, help="LMA の metadata.json")
    return parser


def run_export(parser, convert):
    try:
        args = parser.parse_args()
        if hasattr(args, "metadata"):
            args.metadata = json.loads(args.metadata.read_text(encoding="utf-8"))
        convert(args)
    except KeyError as exc:
        source = "metadata.json" if hasattr(args, "metadata") else "LMA の入力データ"
        parser.exit(1, f"{source} に必要な項目 ({exc.args[0]}) がありません。\n")
    except (ValueError, OSError, EOFError) as exc:
        parser.exit(1, f"変換できませんでした。{exc}\n")
