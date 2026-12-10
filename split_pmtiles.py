#!/usr/bin/env python3
"""
Splits any docs/*.pmtiles file larger than 90 MB into 90 MB chunks in docs/chunks/,
writes docs/pmtiles_chunks.json for ChunkedFetchSource in docs/app.js, and removes
the oversized original .pmtiles files so every file in docs/ is under GitHub's 100 MB limit.
"""
import glob
import json
import os

DOCS_DIR = "docs"
CHUNKS_DIR = os.path.join(DOCS_DIR, "chunks")
MANIFEST_PATH = os.path.join(DOCS_DIR, "pmtiles_chunks.json")
CHUNK_SIZE = 90 * 1024 * 1024  # 90 MiB (< 100 MB GitHub limit)


def main():
    os.makedirs(CHUNKS_DIR, exist_ok=True)
    manifest = {}
    if os.path.exists(MANIFEST_PATH):
        with open(MANIFEST_PATH, "r") as f:
            manifest = json.load(f)

    for path in sorted(glob.glob(os.path.join(DOCS_DIR, "*.pmtiles"))):
        size = os.path.getsize(path)
        name = os.path.basename(path)
        if size <= CHUNK_SIZE:
            print(f"Keeping {name} ({size / (1024*1024):.1f} MB) as single file.")
            continue

        print(f"Splitting {name} ({size / (1024*1024):.1f} MB) into 90 MiB chunks...")
        chunk_files = []
        with open(path, "rb") as fin:
            idx = 0
            while True:
                data = fin.read(CHUNK_SIZE)
                if not data:
                    break
                cname = f"{name}.{idx:02d}"
                cpath = os.path.join(CHUNKS_DIR, cname)
                with open(cpath, "wb") as fout:
                    fout.write(data)
                chunk_files.append(f"chunks/{cname}")
                idx += 1

        manifest[name] = {
            "totalSize": size,
            "chunkSize": CHUNK_SIZE,
            "chunks": chunk_files,
        }
        os.remove(path)
        print(f"  Created {len(chunk_files)} chunks and removed original {name}.")

    with open(MANIFEST_PATH, "w") as f:
        json.dump(manifest, f, indent=2)
    print(f"Wrote {MANIFEST_PATH}.")


if __name__ == "__main__":
    main()
