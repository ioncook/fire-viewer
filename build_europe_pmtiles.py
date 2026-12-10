#!/usr/bin/env python3
"""
Fast, low-RAM builder for docs/fires_europe.pmtiles from Copernicus EFFIS
(/tmp/effis/effis_layer/modis.ba.poly.shp), merging metadata into docs/fires_index.json.
"""
import gc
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

SHP_PATH = "/tmp/effis/effis_layer/modis.ba.poly.shp"
DOCS_DIR = "docs"
INDEX_PATH = os.path.join(DOCS_DIR, "fires_index.json")
PMTILES_OUT = os.path.join(DOCS_DIR, "fires_europe.pmtiles")
NDJSON_TMP = "/tmp/fires_europe.ndjson"
ID_OFFSET = 3_000_001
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


def round_coordinates(geom_dict, precision=4):
    if not geom_dict:
        return geom_dict

    def round_coords(coords):
        if isinstance(coords, (list, tuple)):
            if len(coords) > 0 and isinstance(coords[0], (int, float)):
                return [round(float(c), precision) for c in coords[:2]]
            return [round_coords(c) for c in coords]
        return coords

    if "coordinates" in geom_dict:
        geom_dict["coordinates"] = round_coords(geom_dict["coordinates"])
    return geom_dict


def parse_date_str(val):
    if val is None:
        return ""
    s = str(val).strip()
    if len(s) >= 10 and s[4] == "-" and s[7] == "-":
        return s[:10]
    return ""


def parse_nh_season(date_str):
    if date_str and len(date_str) >= 7:
        try:
            m = int(date_str[5:7])
            if 3 <= m <= 5:
                return 1
            if 6 <= m <= 8:
                return 2
            if 9 <= m <= 11:
                return 3
            if m in (12, 1, 2):
                return 4
        except ValueError:
            pass
    return 0


def main():
    tippecanoe = find_tippecanoe()
    if not tippecanoe:
        print("tippecanoe binary not found!", file=sys.stderr)
        sys.exit(1)

    cols = ["FIREDATE", "FINALDATE", "COUNTRY", "PROVINCE", "COMMUNE", "AREA_HA"]
    info = pyogrio.read_info(SHP_PATH)
    total = info["features"]
    print(f"Streaming EFFIS ({total} features)...", flush=True)

    fire_id = ID_OFFSET
    eu_rows = []
    chunk_size = 5000

    with open(NDJSON_TMP, "w") as ndf:
        for start in range(0, total, chunk_size):
            gdf = gpd.read_file(
                SHP_PATH,
                columns=cols,
                skip_features=start,
                max_features=chunk_size,
                engine="pyogrio",
            )
            if len(gdf) == 0:
                break

            if gdf.crs and gdf.crs.to_epsg() != 4326:
                gdf = gdf.to_crs("EPSG:4326")
            gdf["geometry"] = gdf.geometry.simplify(0.0005, preserve_topology=False)

            for row in gdf.itertuples(index=False):
                geom = row.geometry
                if geom is None or geom.is_empty:
                    continue

                ad = parse_date_str(row.FIREDATE)
                cd = parse_date_str(row.FINALDATE)
                year = int(ad[:4]) if (len(ad) >= 4 and ad[:4].isdigit()) else 0
                if year < 1990 or year > 2027:
                    continue

                se = parse_nh_season(ad)
                try:
                    acres = round(float(row.AREA_HA) * HA_TO_ACRES, 1) if row.AREA_HA else 0.0
                except (ValueError, TypeError):
                    acres = 0.0

                commune = str(row.COMMUNE or "").strip()
                prov = str(row.PROVINCE or "").strip()
                country = str(row.COUNTRY or "EU").strip().upper()
                if commune and commune.lower() not in ("nan", "none", "null", "not applicable"):
                    name = commune.title()
                elif prov and prov.lower() not in ("nan", "none", "null", "not applicable"):
                    name = prov.title()
                else:
                    name = "Unnamed"

                st = country[:2] if len(country) >= 2 else "EU"

                try:
                    b = geom.bounds
                    bbox = [round(x, 4) for x in b]
                    feat = {
                        "type": "Feature",
                        "id": fire_id,
                        "properties": {
                            "y": year,
                            "n": name,
                            "ag": "EFFIS",
                            "ac": acres,
                            "ad": ad,
                            "cd": cd,
                            "st": st,
                            "se": se,
                        },
                        "geometry": round_coordinates(mapping(geom), 4),
                    }
                    ndf.write(json.dumps(feat, separators=(",", ":")) + "\n")
                    eu_rows.append([
                        fire_id, year, name, "EFFIS", acres, 14, ad, se, st,
                        bbox[0], bbox[1], bbox[2], bbox[3],
                    ])
                    fire_id += 1
                except Exception:
                    continue

            del gdf
            gc.collect()
            processed = min(start + chunk_size, total)
            if processed % 25000 == 0 or processed >= total:
                print(f"  Processed {processed}/{total} ({len(eu_rows)} kept)...", flush=True)

    print(f"Prepared {len(eu_rows)} EFFIS fires.", flush=True)

    if os.path.exists(INDEX_PATH):
        with open(INDEX_PATH, "r") as f:
            existing = json.load(f).get("rows", [])
        other_rows = [r for r in existing if not (ID_OFFSET <= (r[0] or 0) < 4_000_000)]
    else:
        other_rows = []

    merged = other_rows + eu_rows
    with open(INDEX_PATH, "w") as f:
        json.dump({"rows": merged}, f, separators=(",", ":"))
    idx_mb = os.path.getsize(INDEX_PATH) / (1024 * 1024)
    print(f"Updated {INDEX_PATH}: {len(merged)} total fires ({idx_mb:.2f} MB)", flush=True)

    cmd = [
        tippecanoe,
        "-o", PMTILES_OUT,
        "--force",
        "--read-parallel",
        "-l", "fires",
        "-Z", "2",
        "-z", "11",
        "-M", "2000000",
        "--drop-smallest-as-needed",
        "--extend-zooms-if-still-dropping",
        "--detect-shared-borders",
        "--simplification=5",
        NDJSON_TMP,
    ]
    print("Running tippecanoe for Europe (EFFIS)...", flush=True)
    subprocess.run(cmd, check=True)
    os.remove(NDJSON_TMP)
    pm_mb = os.path.getsize(PMTILES_OUT) / (1024 * 1024)
    print(f"Wrote {PMTILES_OUT}: {pm_mb:.2f} MB", flush=True)


if __name__ == "__main__":
    main()
