#!/usr/bin/env python3
"""
Reads ALL US fire perimeters from firedata.gdb (InteragencyFirePerimeterHistory),
deduplicates them, writes docs/fires_index.json (compact metadata index for search
and stats), and builds docs/fires.pmtiles using tippecanoe.
"""
import json
import os
import shutil
import subprocess
import sys
import warnings

import geopandas as gpd
from shapely.geometry import mapping
from shapely.strtree import STRtree

warnings.filterwarnings("ignore")

GDB_PATH = "firedata.gdb"
LAYER = "InteragencyFirePerimeterHistory"
DOCS_DIR = "docs"
INDEX_OUT = os.path.join(DOCS_DIR, "fires_index.json")
PMTILES_OUT = os.path.join(DOCS_DIR, "fires.pmtiles")
NDJSON_TMP = "/tmp/fires_all_us.ndjson"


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


def format_date_cur(d):
    if d is None:
        return ""
    s = str(d).strip()
    if s == "nan" or len(s) < 8 or not s[:8].isdigit():
        return ""
    return f"{s[:4]}-{s[4:6]}-{s[6:8]}"


def parse_season(alarm_str):
    if alarm_str and len(alarm_str) >= 7:
        try:
            m = int(alarm_str[5:7])
            if 3 <= m <= 5:
                return 1  # Spring
            if 6 <= m <= 8:
                return 2  # Summer
            if 9 <= m <= 11:
                return 3  # Fall
            if m in (12, 1, 2):
                return 4  # Winter
        except ValueError:
            pass
    return 0  # Unknown


def main():
    tippecanoe = find_tippecanoe()
    if not tippecanoe:
        print("tippecanoe binary not found!", file=sys.stderr)
        sys.exit(1)

    columns = [
        "FIRE_YEAR_INT",
        "INCIDENT",
        "AGENCY",
        "GIS_ACRES",
        "UNIT_ID",
        "DATE_CUR",
        "geometry",
    ]

    print(f"Reading all features from {GDB_PATH} ({LAYER})...")
    gdf = gpd.read_file(GDB_PATH, layer=LAYER, columns=columns, engine="pyogrio")
    print(f"Loaded {len(gdf)} raw features. Reprojecting to EPSG:4326...")
    gdf = gdf.to_crs("EPSG:4326")

    gdf["FIRE_YEAR_INT"] = gdf["FIRE_YEAR_INT"].fillna(0).astype(int)
    gdf["GIS_ACRES"] = gdf["GIS_ACRES"].fillna(0).round(1)
    gdf["INCIDENT"] = gdf["INCIDENT"].fillna("Unnamed").astype(str).str.strip().str.title()
    gdf["AGENCY"] = gdf["AGENCY"].fillna("").astype(str).str.strip()
    gdf["UNIT_ID"] = gdf["UNIT_ID"].fillna("").astype(str).str.strip().str.upper()

    # Deduplicate by (year, name_lower, state) keeping largest acres & earliest date
    print("Simplifying and deduplicating all US perimeters...")
    deduped = {}
    skipped = 0

    for row in gdf.itertuples(index=False):
        geom = row.geometry
        if geom is None or geom.is_empty:
            skipped += 1
            continue

        unit_id = row.UNIT_ID
        st = unit_id[:2] if len(unit_id) >= 2 and unit_id[:2].isalpha() else ""
        name = row.INCIDENT or "Unnamed"
        year = int(row.FIRE_YEAR_INT)
        acres = round(float(row.GIS_ACRES), 1)
        alarm_str = format_date_cur(row.DATE_CUR)
        # DATE_CUR is the GIS curation/update date; only trust it as fire date
        # when its year matches FIRE_YEAR_INT and it isn't a placeholder Jan 1 date
        if alarm_str and (alarm_str.endswith("-01-01") or int(alarm_str[:4]) != year):
            alarm_str = ""
        se = parse_season(alarm_str)

        key = (year, name.lower(), st)
        existing = deduped.get(key)
        if existing is not None:
            # Keep earliest non-empty date
            dates = [d for d in (existing["ad"], alarm_str) if d]
            earliest = min(dates) if dates else ""
            if acres <= existing["ac"]:
                existing["ad"] = earliest
                existing["se"] = parse_season(earliest)
                continue
            else:
                alarm_str = earliest
                se = parse_season(earliest)

        deduped[key] = {
            "y": year,
            "n": name,
            "ag": row.AGENCY,
            "ac": acres,
            "c": 14,
            "ad": alarm_str,
            "se": se,
            "st": st,
            "geom": geom,
        }

    print(f"Deduplicated by name to {len(deduped)} unique fires (skipped {skipped} empty geometries).")

    # Spatial deduplication: remove duplicate same-year agency submissions with >75% IoU
    # Prefer the record with richer metadata (date, name, agency) and higher geometry detail
    print("Running same-year spatial deduplication (IoU > 0.75)...")
    by_year = {}
    for rec in deduped.values():
        by_year.setdefault(rec["y"], []).append(rec)

    def richness_key(r):
        has_date = 1 if r["ad"] else 0
        has_name = 1 if r["n"] and r["n"] != "Unnamed" else 0
        has_ag = 1 if r["ag"] else 0
        try:
            n_pts = len(r["geom"].exterior.coords) if r["geom"].geom_type == "Polygon" else sum(len(p.exterior.coords) for p in r["geom"].geoms)
        except Exception:
            n_pts = 0
        return (has_date + has_name + has_ag, has_date, n_pts, r["ac"])

    spatially_deduped = []
    spatial_removed = 0
    for yr, recs in by_year.items():
        recs.sort(key=richness_key, reverse=True)
        kept_geoms = []
        kept_recs = []
        for rec in recs:
            g = rec["geom"]
            if kept_geoms:
                tree = STRtree(kept_geoms) if len(kept_geoms) > 25 else None
                candidates = tree.query(g, predicate="intersects") if tree is not None else range(len(kept_geoms))
                is_dup = False
                g_area = g.area
                if g_area > 0:
                    for idx in candidates:
                        kg = kept_geoms[idx]
                        if not g.intersects(kg):
                            continue
                        inter_area = g.intersection(kg).area
                        union_area = g_area + kg.area - inter_area
                        if union_area > 0 and (inter_area / union_area) > 0.75:
                            is_dup = True
                            break
                if is_dup:
                    spatial_removed += 1
                    continue
            kept_geoms.append(g)
            kept_recs.append(rec)
        spatially_deduped.extend(kept_recs)

    print(f"Spatial dedup removed {spatial_removed} duplicate agency polygons -> {len(spatially_deduped)} fires.")

    rows = []
    written = 0
    with open(NDJSON_TMP, "w") as ndf:
        for fire_id, rec in enumerate(spatially_deduped, start=1):
            geom = rec["geom"]
            try:
                geom_simp = geom.simplify(0.0003, preserve_topology=True)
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
                        "y": rec["y"],
                        "n": rec["n"],
                        "ag": rec["ag"],
                        "ac": rec["ac"],
                        "c": rec["c"],
                        "ad": rec["ad"],
                        "cd": "",
                        "st": rec["st"],
                        "se": rec["se"],
                    },
                    "geometry": round_coordinates(mapping(geom_simp), 5),
                }
                ndf.write(json.dumps(feat, separators=(",", ":")) + "\n")
                rows.append([
                    fire_id,
                    rec["y"],
                    rec["n"],
                    rec["ag"],
                    rec["ac"],
                    rec["c"],
                    rec["ad"],
                    rec["se"],
                    rec["st"],
                    bbox[0],
                    bbox[1],
                    bbox[2],
                    bbox[3],
                ])
                written += 1
            except Exception:
                continue

    with open(INDEX_OUT, "w") as f:
        json.dump({"rows": rows}, f, separators=(",", ":"))
    idx_mb = os.path.getsize(INDEX_OUT) / (1024 * 1024)
    print(f"Wrote {INDEX_OUT}: {written} fires ({idx_mb:.2f} MB)")

    cmd = [
        tippecanoe,
        "-o", PMTILES_OUT,
        "--force",
        "--read-parallel",
        "-l", "fires",
        "-Z", "2",
        "-z", "12",
        "--drop-smallest-as-needed",
        "--extend-zooms-if-still-dropping",
        "--detect-shared-borders",
        "--simplification=5",
        NDJSON_TMP,
    ]
    print("Running tippecanoe...")
    subprocess.run(cmd, check=True)
    os.remove(NDJSON_TMP)
    pm_mb = os.path.getsize(PMTILES_OUT) / (1024 * 1024)
    print(f"Wrote {PMTILES_OUT}: {pm_mb:.2f} MB")


if __name__ == "__main__":
    main()
