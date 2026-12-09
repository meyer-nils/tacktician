"""Pack the polars of `boats.json` into the two small files the site loads.

    python3 scripts/build_boats.py

`site/data/boats.json` lists every boat for the search, and
`site/data/polars.bin` holds each boat's polar as 84 little-endian 16-bit
numbers, in hundredths: the speed at every angle and wind speed, then the beat
angle, beat VMG, run angle and run VMG at every wind speed.
"""

import json
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "site" / "data"


def main():
    with open(ROOT / "boats.json", encoding="utf-8-sig") as f:
        boats = json.load(f, strict=False)

    angles, speeds = boats[0]["vpp"]["angles"], boats[0]["vpp"]["speeds"]
    index, polars = [], bytearray()
    for boat in boats:
        vpp = boat["vpp"]
        if vpp["angles"] != angles or vpp["speeds"] != speeds:
            raise SystemExit(f"{boat['sailnumber']} is tabulated differently")
        values = [v for angle in angles for v in vpp[str(angle)]]
        for key in ("beat_angle", "beat_vmg", "run_angle", "run_vmg"):
            values += vpp[key]
        polars += struct.pack(f"<{len(values)}H", *(round(v * 100) for v in values))
        index.append(
            [
                (boat["boat"].get("type") or "Unknown").strip(),
                (boat.get("name") or "").strip(),
                boat.get("sailnumber") or "",
            ]
        )

    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "polars.bin").write_bytes(polars)
    with open(OUT / "boats.json", "w", encoding="utf-8") as f:
        json.dump(
            {"angles": angles, "speeds": speeds, "boats": index},
            f,
            ensure_ascii=False,
            separators=(",", ":"),
        )
    print(f"{len(index)} boats, {len(polars) / 1e6:.2f} MB of polars")


if __name__ == "__main__":
    main()
