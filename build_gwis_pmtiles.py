#!/usr/bin/env python3
"""
Fast, low-RAM builder for 24 years of GWIS GlobFire (2002-2025) from
globfire/globfire_YYYY.gpkg.gz into 4 era PMTiles files (each <100 MB):
  - docs/fires_gwis_2002_2007.pmtiles
  - docs/fires_gwis_2008_2013.pmtiles
  - docs/fires_gwis_2014_2019.pmtiles
  - docs/fires_gwis_2020_2025.pmtiles

Exclusion rules:
  - Always exclude US, Canada, Australia (covered by higher-res agency data).
  - For year >= 2016, also exclude Europe/Mediterranean (covered by EFFIS 2016-2026).
  - For year < 2016, INCLUDE Europe/Mediterranean from GWIS!
"""
import gc
import gzip
import json
import os
import shutil
import subprocess
import sys
import warnings

import geopandas as gpd
import pyogrio
from shapely.geometry import Point, mapping, shape
from shapely.strtree import STRtree

warnings.filterwarnings("ignore")

GLOBFIRE_DIR = "globfire"
COUNTRIES_PATH = os.path.join("docs", "countries.geojson")
DOCS_DIR = "docs"
TMP_GPKG = "/tmp/gf_year.gpkg"
TMP_NDJSON = "/tmp/gf_era.ndjson"
HA_TO_ACRES = 2.4710538
MIN_AREA_HA = 100.0  # ~250 acres (~4 MODIS pixels); removes single-pixel noise

ALWAYS_EXCLUDED = {"United States of America", "Canada", "Australia"}
EUROPE_EXCLUDED = {
    "Albania", "Algeria", "Austria", "Belarus", "Belgium", "Bosnia and Herzegovina",
    "Bulgaria", "Croatia", "Cyprus", "Czech Republic", "Denmark", "Estonia", "Finland",
    "France", "Germany", "Greece", "Hungary", "Ireland", "Italy", "Latvia", "Lithuania",
    "Luxembourg", "Macedonia", "Montenegro", "Morocco", "Netherlands", "Northern Cyprus",
    "Norway", "Poland", "Portugal", "Republic of Serbia", "Romania", "Slovakia",
    "Slovenia", "Spain", "Sweden", "Switzerland", "Tunisia", "Turkey", "Ukraine",
    "United Kingdom", "Lebanon", "Syria", "Israel", "West Bank", "Jordan", "Libya",
    "Egypt", "Kosovo", "Moldova", "Georgia", "Armenia", "Azerbaijan",
}

ERAS = [
    ("2002_2007", range(2002, 2008), 5_000_001),
    ("2008_2013", range(2008, 2014), 7_000_001),
    ("2014_2019", range(2014, 2020), 9_000_001),
    ("2020_2025", range(2020, 2026), 11_000_001),
]


def find_tippecanoe():
    for candidate in [
        shutil.which("tippecanoe"),
        "/tmp/tippecanoe/tippecanoe",
        os.path.expanduser("~/.local/bin/tippecanoe"),
    ]:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def round_coordinates(geom_dict, precision=3):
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


def parse_season(date_str, lat):
    if date_str and len(date_str) >= 7:
        try:
            m = int(date_str[5:7])
            if lat < 0:
                if 9 <= m <= 11:
                    return 1
                if m in (12, 1, 2):
                    return 2
                if 3 <= m <= 5:
                    return 3
                if 6 <= m <= 8:
                    return 4
            else:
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

    with open(COUNTRIES_PATH, "r") as f:
        countries_gj = json.load(f)

    always_geoms = [
        shape(feat["geometry"])
        for feat in countries_gj["features"]
        if feat.get("properties", {}).get("name") in ALWAYS_EXCLUDED
    ]
    all_geoms = [
        shape(feat["geometry"])
        for feat in countries_gj["features"]
        if feat.get("properties", {}).get("name") in (ALWAYS_EXCLUDED | EUROPE_EXCLUDED)
    ]
    tree_pre2016 = STRtree(always_geoms)
    tree_2016plus = STRtree(all_geoms)
    print(f"Exclusion trees ready: {len(always_geoms)} pre-2016, {len(all_geoms)} 2016+.", flush=True)

    for era_name, years, id_start in ERAS:
        pm_out = os.path.join(DOCS_DIR, f"fires_gwis_{era_name}.pmtiles")
        fire_id = id_start
        kept = 0
        print(f"\n=== Building GWIS era {era_name} -> {pm_out} ===", flush=True)

        with open(TMP_NDJSON, "w") as ndf:
            for yr in years:
                gz_path = os.path.join(GLOBFIRE_DIR, f"globfire_{yr}.gpkg.gz")
                if not os.path.exists(gz_path):
                    print(f"  Missing {gz_path}, skipping.", flush=True)
                    continue

                with gzip.open(gz_path, "rb") as fin, open(TMP_GPKG, "wb") as fout:
                    shutil.copyfileobj(fin, fout)

                layer = pyogrio.list_layers(TMP_GPKG)[0][0]
                info = pyogrio.read_info(TMP_GPKG, layer=layer)
                total = info["features"]
                tree = tree_pre2016 if yr < 2016 else tree_2016plus
                yr_kept = 0
                chunk_size = 15000

                for start in range(0, total, chunk_size):
                    gdf = gpd.read_file(
                        TMP_GPKG,
                        layer=layer,
                        columns=["id", "initialdate", "finaldate", "area_ha"],
                        skip_features=start,
                        max_features=chunk_size,
                        engine="pyogrio",
                    )
                    if len(gdf) == 0:
                        break

                    gdf = gdf[gdf["area_ha"].fillna(0) >= MIN_AREA_HA]
                    if len(gdf) == 0:
                        del gdf
                        continue

                    if gdf.crs and gdf.crs.to_epsg() != 4326:
                        gdf = gdf.to_crs("EPSG:4326")
                    gdf["geometry"] = gdf.geometry.simplify(0.002, preserve_topology=False)

                    for row in gdf.itertuples(index=False):
                        geom = row.geometry
                        if geom is None or geom.is_empty:
                            continue

                        b = geom.bounds
                        # Skip antimeridian-wrapping polygons that create horizontal streaks across the Arctic
                        if (b[2] - b[0]) > 100.0:
                            continue
                        cx = (b[0] + b[2]) / 2.0
                        cy = (b[1] + b[3]) / 2.0
                        if len(tree.query(Point(cx, cy), predicate="intersects")) > 0:
                            continue

                        ad = parse_date_str(row.initialdate)
                        cd = parse_date_str(row.finaldate)
                        year = int(ad[:4]) if (len(ad) >= 4 and ad[:4].isdigit()) else yr
                        se = parse_season(ad, cy)
                        acres = round(float(row.area_ha) * HA_TO_ACRES, 1)

                        feat = {
                            "type": "Feature",
                            "id": fire_id,
                            "properties": {
                                "y": year,
                                "n": f"GWIS #{row.id}" if row.id else "Unnamed",
                                "ag": "GWIS",
                                "ac": acres,
                                "ad": ad,
                                "cd": cd,
                                "st": "",
                                "se": se,
                            },
                            "geometry": round_coordinates(mapping(geom), 3),
                        }
                        ndf.write(json.dumps(feat, separators=(",", ":")) + "\n")
                        fire_id += 1
                        kept += 1
                        yr_kept += 1

                    del gdf
                    gc.collect()

                os.remove(TMP_GPKG)
                print(f"  {yr}: kept {yr_kept} fires (>= {int(MIN_AREA_HA)} ha) out of {total}", flush=True)

        print(f"  Running tippecanoe for {era_name} ({kept} fires)...", flush=True)
        cmd = [
            tippecanoe,
            "-o", pm_out,
            "--force",
            "--read-parallel",
            "-l", "fires",
            "-Z", "2",
            "-z", "9",
            "-M", "1500000",
            "--drop-smallest-as-needed",
            "--extend-zooms-if-still-dropping",
            "--simplification=6",
            TMP_NDJSON,
        ]
        subprocess.run(cmd, check=True)
        os.remove(TMP_NDJSON)
        pm_mb = os.path.getsize(pm_out) / (1024 * 1024)
        print(f"  Wrote {pm_out}: {pm_mb:.2f} MB", flush=True)


if __name__ == "__main__":
    main()
