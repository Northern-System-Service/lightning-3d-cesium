"""記事の観測時刻に対応する NEXRAD と GOES-16 の元データを取得します。"""

import argparse
import shutil
import sys
from http.client import HTTPException
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.request import urlopen

DATA = Path(__file__).resolve().parents[1] / "data"
GOES_FILES = (
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631810253_e20211631810310_c20211631811307.nc",
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631811224_e20211631811281_c20211631812296.nc",
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631812224_e20211631812281_c20211631813335.nc",
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631813224_e20211631813281_c20211631814396.nc",
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631814224_e20211631814281_c20211631815358.nc",
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631815224_e20211631815281_c20211631816306.nc",
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631816224_e20211631816281_c20211631817368.nc",
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631817224_e20211631817281_c20211631818266.nc",
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631818224_e20211631818281_c20211631819303.nc",
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631819224_e20211631819281_c20211631820360.nc",
    "OR_ABI-L2-ACHAM1-M6_G16_s20211631820253_e20211631820310_c20211631821326.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631810253_e20211631810310_c20211631810377.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631811224_e20211631811281_c20211631811353.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631812224_e20211631812281_c20211631812349.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631813224_e20211631813281_c20211631813353.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631814224_e20211631814281_c20211631814354.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631815224_e20211631815281_c20211631815354.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631816224_e20211631816281_c20211631816361.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631817224_e20211631817281_c20211631817356.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631818224_e20211631818281_c20211631818353.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631819224_e20211631819281_c20211631819355.nc",
    "OR_ABI-L2-CMIPM1-M6C02_G16_s20211631820253_e20211631820310_c20211631820381.nc",
)


def sources():
    for time in ("180635", "181059", "181523", "181956"):
        name = f"KHTX20210612_{time}_V06"
        yield f"https://unidata-nexrad-level2.s3.amazonaws.com/2021/06/12/KHTX/{name}", DATA / "nexrad" / name
    for name in GOES_FILES:
        product = "ACHAM" if "ACHAM" in name else "CMIPM"
        yield f"https://noaa-goes16.s3.amazonaws.com/ABI-L2-{product}/2021/163/18/{name}", DATA / "goes16" / name


def download(url, path):
    if path.is_file() and path.stat().st_size:
        print(f"取得済みのため省略します: {path.name}")
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with urlopen(url, timeout=60) as response:
        if response.status != 200:
            raise OSError(f"HTTP 応答が正常ではありません: {response.status}")
        size = response.headers.get("Content-Length")
        with NamedTemporaryFile(dir=path.parent, suffix=".part", delete_on_close=False) as temp:
            shutil.copyfileobj(response, temp)
            if not temp.tell() or (size is not None and temp.tell() != int(size)):
                raise OSError("取得したファイルのサイズが不正です。")
            temp.close()
            Path(temp.name).replace(path)
    print(f"取得しました: {path.name}")


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    for url, path in sources():
        try:
            download(url, path)
        except (OSError, HTTPException, ValueError) as exc:
            sys.exit(f"取得できませんでした: {url} ({exc})")


if __name__ == "__main__":
    main()
