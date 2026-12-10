#!/usr/bin/env python3
"""
Builds docs/fires_canada.pmtiles from the Canadian National Fire Database (NFDB)
shapefiles in /tmp/nfdb/ and merges Canadian fire metadata into docs/fires_index.json.
"""
import gc
import glob
import json
import os
import shutil
import subprocess
import sys
import warnings

import geopandas as gpd
import pyogrio
from shapely.geometry import mapping

warnings.filterwarnings("ignore")

NFDB_GLOB = "/tmp/nfdb/NFDB_poly_*.shp"
DOCS_DIR = "docs"
INDEX_PATH = os.path.join(DOCS_DIR, "fires_index.json")
PMTILES_OUT = os.path.join(DOCS_DIR, "fires_canada.pmtiles")
NDJSON_TMP = "/tmp/fires_canada.ndjson"
ID_OFFSET = 1_000_001
HA_TO_ACRES = 2.4710538


def find_tippecanoe():
    for candidate in [
        shutil.which("tippecanoe"),
        "/tmp/tippecanoe/tippecanoe",
        os.path.expanduser("~/.local/bin/tippecanoe"),
    ]:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def round_coordinates(geom_dict, precision=5):
    if not geom_dict:
        return geom_dict

    def round_coords(coords):
        if isinstance(coords, (list, tuple)):
            if len(coords) > 0 and isinstance(coords[0], (int, float)):
                return [round(float(c), precision) for c in coords]
            return [round_coords(c) for c in coords]
        return coords

    if "coordinates" in geom_dict:
        geom_dict["coordinates"] = round_coords(geom_dict["coordinates"])
    return geom_dict


def parse_season(month):
    if 3 <= month <= 5:
        return 1
    if 6 <= month <= 8:
        return 2
    if 9 <= month <= 11:
        return 3
    if month in (12, 1, 2):
        return 4
    return 0


def main():
    tippecanoe = find_tippecanoe()
    if not tippecanoe:
        print("tippecanoe binary not found!", file=sys.stderr)
        sys.exit(1)

    shps = sorted(glob.glob(NFDB_GLOB))
    if not shps:
        print(f"No NFDB shapefiles found matching {NFDB_GLOB}", file=sys.stderr)
        sys.exit(1)

    cols = ["SRC_AGENCY", "FIRE_ID", "FIRENAME", "YEAR", "MONTH", "DAY", "SIZE_HA", "CALC_HA"]
    fire_id = ID_OFFSET
    canada_rows = []
    chunk_size = 2000

    with open(NDJSON_TMP, "w") as ndf:
        for shp in shps:
            info = pyogrio.read_info(shp)
            total = info["features"]
            print(f"Streaming {os.path.basename(shp)} ({total} features in chunks of {chunk_size})...")

            for start in range(0, total, chunk_size):
                gdf = gpd.read_file(
                    shp,
                    columns=cols,
                    skip_features=start,
                    max_features=chunk_size,
                    engine="pyogrio",
                )
                if len(gdf) == 0:
                    break
                gdf = gdf.to_crs("EPSG:4326")

                for row in gdf.itertuples(index=False):
                    geom = row.geometry
                    if geom is None or geom.is_empty:
                        continue

                    try:
                        year = int(row.YEAR) if row.YEAR is not None and str(row.YEAR) != "nan" else 0
                    except (ValueError, TypeError):
                        year = 0
                    if year < 1870 or year > 2026:
                        continue

                    try:
                        month = int(row.MONTH) if row.MONTH is not None and str(row.MONTH) != "nan" else 0
                    except (ValueError, TypeError):
                        month = 0
                    try:
                        day = int(row.DAY) if row.DAY is not None and str(row.DAY) != "nan" else 0
                    except (ValueError, TypeError):
                        day = 0

                    ad = f"{year:04d}-{month:02d}-{day:02d}" if (1 <= month <= 12 and 1 <= day <= 31) else (
                        f"{year:04d}-{month:02d}-01" if 1 <= month <= 12 else ""
                    )
                    se = parse_season(month) if 1 <= month <= 12 else 0

                    ha = row.SIZE_HA if (row.SIZE_HA is not None and row.SIZE_HA > 0) else (row.CALC_HA or 0)
                    try:
                        acres = round(float(ha) * HA_TO_ACRES, 1)
                    except (ValueError, TypeError):
                        acres = 0.0

                    raw_name = str(row.FIRENAME or "").strip()
                    if not raw_name or raw_name.lower() in ("nan", "none", "null"):
                        raw_name = str(row.FIRE_ID or "").strip()
                    if not raw_name or raw_name.lower() in ("nan", "none", "null"):
                        raw_name = "Unnamed"
                    else:
                        raw_name = raw_name.title()

                    agency = str(row.SRC_AGENCY or "").strip().upper()
                    st = agency[:2] if len(agency) >= 2 and agency[:2].isalpha() else "CA"

                    try:
                        geom_simp = geom.simplify(0.0005, preserve_topology=True)
                        if geom_simp is None or geom_simp.is_empty:
                            continue
                        geom_simp = geom_simp.buffer(0)
                        if geom_simp is None or geom_simp.is_empty:
                            continue
                        b = geom_simp.bounds
                        bbox = [round(x, 4) for x in b]

                        feat = {
                            "type": "Feature",
                            "id": fire_id,
                            "properties": {
                                "y": year,
                                "n": raw_name,
                                "ag": agency,
                                "ac": acres,
                                "ad": ad,
                                "cd": "",
                                "st": st,
                                "se": se,
                            },
                            "geometry": round_coordinates(mapping(geom_simp), 5),
                        }
                        ndf.write(json.dumps(feat, separators=(",", ":")) + "\n")
                        canada_rows.append([
                            fire_id, year, raw_name, agency, acres, 14, ad, se, st,
                            bbox[0], bbox[1], bbox[2], bbox[3],
                        ])
                        fire_id += 1
                    except Exception:
                        continue

                del gdf
                gc.collect()
                if (start + chunk_size) % 10000 == 0 or start + chunk_size >= total:
                    print(f"  Processed {min(start + chunk_size, total)}/{total}...")

    print(f"Prepared {len(canada_rows)} Canadian fires.")

    # Merge into docs/fires_index.json (replacing any previous Canada rows >= ID_OFFSET)
    if os.path.exists(INDEX_PATH):
        with open(INDEX_PATH, "r") as f:
            existing = json.load(f).get("rows", [])
        us_rows = [r for r in existing if (r[0] or 0) < ID_OFFSET]
    else:
        us_rows = []

    merged = us_rows + canada_rows
    with open(INDEX_PATH, "w") as f:
        json.dump({"rows": merged}, f, separators=(",", ":"))
    idx_mb = os.path.getsize(INDEX_PATH) / (1024 * 1024)
    print(f"Updated {INDEX_PATH}: {len(us_rows)} US + {len(canada_rows)} Canada = {len(merged)} fires ({idx_mb:.2f} MB)")

    cmd = [
        tippecanoe,
        "-o", PMTILES_OUT,
        "--force",
        "--read-parallel",
        "-l", "fires",
        "-Z", "2",
        "-z", "11",
        "--drop-smallest-as-needed",
        "--extend-zooms-if-still-dropping",
        "--detect-shared-borders",
        "--simplification=5",
        NDJSON_TMP,
    ]
    print("Running tippecanoe for Canada...")
    subprocess.run(cmd, check=True)
    os.remove(NDJSON_TMP)
    pm_mb = os.path.getsize(PMTILES_OUT) / (1024 * 1024)
    print(f"Wrote {PMTILES_OUT}: {pm_mb:.2f} MB")


if __name__ == "__main__":
    main()

