"""Pack the polars of `boats.json` into the two small files the site loads.

    python3 scripts/build_boats.py

`site/data/boats.json` lists every boat for the search, with its type, name,
sail number, and draft and length overall in metres, and which of them are
typical production cruisers to start a first visit with; and
`site/data/polars.bin` holds each boat's polar as 84 little-endian 16-bit
numbers, in hundredths: the speed at every angle and wind speed, then the beat
angle, beat VMG, run angle and run VMG at every wind speed.
"""

import collections
import json
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "site" / "data"

# A typical production boat: from one of the big yards, 9 to 15 m long, and of
# a model common enough to have several certificates
YARDS = [
    "BENETEAU", "OCEANIS", "FIRST", "JEANNEAU", "SUN ODYSSEY", "BAVARIA", "DUFOUR",
    "HANSE", "ELAN", "DEHLER", "HALLBERG", "SALONA", "GRAND SOLEIL", "DEL PARDO",
    "NAJAD", "MOODY", "WAUQUIEZ",
]
NOT_TYPICAL = ["ONE OFF", "FIGARO"]
LENGTH = (9.0, 15.0)
COPIES = 3


def normal(text):
    return " ".join((text or "").upper().replace(".", " ").split())


def typical(boat, copies):
    model, yard = normal(boat["boat"].get("type")), normal(boat["boat"].get("builder"))
    length = boat["boat"].get("sizes", {}).get("loa") or 0
    return (
        copies[model] >= COPIES
        and LENGTH[0] <= length <= LENGTH[1]
        and any(name in model or name in yard for name in YARDS)
        and not any(name in model for name in NOT_TYPICAL)
    )


def main():
    with open(ROOT / "boats.json", encoding="utf-8-sig") as f:
        boats = json.load(f, strict=False)

    angles, speeds = boats[0]["vpp"]["angles"], boats[0]["vpp"]["speeds"]
    copies = collections.Counter(normal(b["boat"].get("type")) for b in boats)
    suggested = [i for i, boat in enumerate(boats) if typical(boat, copies)]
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
                round(boat["boat"].get("sizes", {}).get("draft") or 0, 2),
                round(boat["boat"].get("sizes", {}).get("loa") or 0, 2),
            ]
        )

    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "polars.bin").write_bytes(polars)
    with open(OUT / "boats.json", "w", encoding="utf-8") as f:
        json.dump(
            {"angles": angles, "speeds": speeds, "boats": index, "suggested": suggested},
            f,
            ensure_ascii=False,
            separators=(",", ":"),
        )
    print(f"{len(index)} boats, {len(suggested)} typical, {len(polars) / 1e6:.2f} MB of polars")


if __name__ == "__main__":
    main()
