#!/usr/bin/env python3
"""
Fast, low-RAM builder for docs/fires_australia.pmtiles from Geoscience Australia's
Historical Bushfire Boundaries v3.0 GDB (/tmp/au_fires/Bushfire_Boundaries_Historical_2024_V3.gdb),
merging Australian bushfire metadata into docs/fires_index.json.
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

GDB_PATH = "/tmp/au_fires/Bushfire_Boundaries_Historical_2024_V3.gdb"
LAYER = "Bushfire_Boundaries_Historical_V3"
DOCS_DIR = "docs"
INDEX_PATH = os.path.join(DOCS_DIR, "fires_index.json")
PMTILES_WEST = os.path.join(DOCS_DIR, "fires_australia_west.pmtiles")
PMTILES_EAST = os.path.join(DOCS_DIR, "fires_australia_east.pmtiles")
NDJSON_WEST = "/tmp/fires_australia_west.ndjson"
NDJSON_EAST = "/tmp/fires_australia_east.ndjson"
SPLIT_LNG = 138.0
ID_OFFSET = 2_000_001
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
    if not s or s.lower() in ("nan", "nat", "none", "null"):
        return ""
    if len(s) >= 10 and s[4] == "-" and s[7] == "-":
        return s[:10]
    return ""


def parse_au_season(date_str):
    """Southern Hemisphere seasons: 1=Spring(Sep-Nov), 2=Summer(Dec-Feb), 3=Fall(Mar-May), 4=Winter(Jun-Aug)."""
    if date_str and len(date_str) >= 7:
        try:
            m = int(date_str[5:7])
            if 9 <= m <= 11:
                return 1  # Spring
            if m in (12, 1, 2):
                return 2  # Summer
            if 3 <= m <= 5:
                return 3  # Fall
            if 6 <= m <= 8:
                return 4  # Winter
        except ValueError:
            pass
    return 0


def main():
    tippecanoe = find_tippecanoe()
    if not tippecanoe:
        print("tippecanoe binary not found!", file=sys.stderr)
        sys.exit(1)

    cols = ["fire_id", "fire_name", "fire_type", "ignition_date", "capture_date", "extinguish_date", "area_ha", "state", "agency"]
    info = pyogrio.read_info(GDB_PATH, layer=LAYER)
    total_all = info["features"]
    print(f"Streaming {LAYER} ({total_all} total features, filtering out prescribed burns)...", flush=True)

    fire_id = ID_OFFSET
    au_rows = []
    chunk_size = 5000

    with open(NDJSON_WEST, "w") as ndf_w, open(NDJSON_EAST, "w") as ndf_e:
        for start in range(0, total_all, chunk_size):
            gdf = gpd.read_file(
                GDB_PATH,
                layer=LAYER,
                columns=cols,
                skip_features=start,
                max_features=chunk_size,
                engine="pyogrio",
            )
            if len(gdf) == 0:
                break

            # Filter out prescribed burns in-memory (fast O(N) instead of O(N^2) FileGDB WHERE+skip)
            gdf = gdf[~gdf["fire_type"].isin(["Prescribed Burn", "Prescribed burn"])]
            if len(gdf) == 0:
                del gdf
                continue

            gdf = gdf.to_crs("EPSG:4326")
            # Fast C-level vectorized simplification (tippecanoe handles topology/clipping)
            gdf["geometry"] = gdf.geometry.simplify(0.0005, preserve_topology=False)

            for row in gdf.itertuples(index=False):
                geom = row.geometry
                if geom is None or geom.is_empty:
                    continue

                ad = parse_date_str(row.ignition_date) or parse_date_str(row.capture_date)
                cd = parse_date_str(row.extinguish_date)
                year = int(ad[:4]) if (len(ad) >= 4 and ad[:4].isdigit()) else 0
                if year < 1870 or year > 2026:
                    continue

                se = parse_au_season(ad)
                try:
                    acres = round(float(row.area_ha) * HA_TO_ACRES, 1) if row.area_ha else 0.0
                except (ValueError, TypeError):
                    acres = 0.0

                raw_name = str(row.fire_name or "").strip()
                if not raw_name or raw_name.lower() in ("nan", "none", "null", "unknown"):
                    raw_name = str(row.fire_id or "").strip()
                if not raw_name or raw_name.lower() in ("nan", "none", "null"):
                    raw_name = "Unnamed"
                else:
                    raw_name = raw_name.title()

                st = str(row.state or "AU").strip().upper()
                if not st or st in ("NAN", "NONE", "NULL"):
                    st = "AU"
                ag = str(row.agency or "").strip()
                if ag.lower() in ("nan", "none", "null"):
                    ag = ""

                try:
                    b = geom.bounds
                    bbox = [round(x, 4) for x in b]
                    feat = {
                        "type": "Feature",
                        "id": fire_id,
                        "properties": {
                            "y": year,
                            "n": raw_name,
                            "ag": ag,
                            "ac": acres,
                            "ad": ad,
                            "cd": cd,
                            "st": st,
                            "se": se,
                        },
                        "geometry": round_coordinates(mapping(geom), 4),
                    }
                    line = json.dumps(feat, separators=(",", ":")) + "\n"
                    center_lng = (bbox[0] + bbox[2]) / 2.0
                    if center_lng < SPLIT_LNG:
                        ndf_w.write(line)
                    else:
                        ndf_e.write(line)
                    au_rows.append([
                        fire_id, year, raw_name, ag, acres, 14, ad, se, st,
                        bbox[0], bbox[1], bbox[2], bbox[3],
                    ])
                    fire_id += 1
                except Exception:
                    continue

            del gdf
            gc.collect()
            processed = min(start + chunk_size, total_all)
            if processed % 25000 == 0 or processed >= total_all:
                print(f"  Processed {processed}/{total_all} ({len(au_rows)} bushfires kept)...", flush=True)

    print(f"Prepared {len(au_rows)} Australian bushfires.")

    # Merge into docs/fires_index.json (replacing any previous AU rows >= ID_OFFSET and < 3_000_000)
    if os.path.exists(INDEX_PATH):
        with open(INDEX_PATH, "r") as f:
            existing = json.load(f).get("rows", [])
        other_rows = [r for r in existing if not (ID_OFFSET <= (r[0] or 0) < 3_000_000)]
    else:
        other_rows = []

    merged = other_rows + au_rows
    with open(INDEX_PATH, "w") as f:
        json.dump({"rows": merged}, f, separators=(",", ":"))
    idx_mb = os.path.getsize(INDEX_PATH) / (1024 * 1024)
    print(f"Updated {INDEX_PATH}: {len(merged)} total fires ({idx_mb:.2f} MB)")

    for label, ndjson_in, pm_out in [
        ("Australia West", NDJSON_WEST, PMTILES_WEST),
        ("Australia East", NDJSON_EAST, PMTILES_EAST),
    ]:
        cmd = [
            tippecanoe,
            "-o", pm_out,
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
            ndjson_in,
        ]
        print(f"Running tippecanoe for {label}...", flush=True)
        subprocess.run(cmd, check=True)
        os.remove(ndjson_in)
        pm_mb = os.path.getsize(pm_out) / (1024 * 1024)
        print(f"Wrote {pm_out}: {pm_mb:.2f} MB", flush=True)


if __name__ == "__main__":
    main()
