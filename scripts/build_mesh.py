"""Build the mesh the router plans on: land and depth for a region, as cells
that are small along coasts and over changing depths, and large at sea.

    uv run scripts/build_mesh.py [west south east north]

in the project's environment, which `uv sync` sets up from pyproject.toml. With
no region, it builds all of EMODnet's: the seas of Europe, from 36 degrees
west to 43 east and 15 degrees north to 85. It works map tile by tile in
`WORKERS` processes: first each tile's cells, kept in the cache, then each
tile graded with the tiles round it and written out.

The sources are downloaded to ~/.cache/tacktician (or $TACKTICIAN_CACHE):

- the coastline, from OpenStreetMap's land polygons, osm/land-polygons-split-4326
  (https://osmdata.openstreetmap.de/download/land-polygons-split-4326.zip);
- the depths, from EMODnet's 2024 grid, emodnet/<tile>_2024.nc
  (https://downloads.emodnet-bathymetry.eu/v12/<tile>_2024.nc.zip), its tiles
  named by row from the north, A to H, and column from the west, 1 to 8.

The mesh is a quadtree on the Web Mercator map, the one map tiles are cut
on, so that its cells are square wherever they are. It is written as one
file for each map tile at `TILE_Z` with any water on it, to
site/data/mesh/<x>/<y>.bin, and site/data/mesh/index.json listing them.

A file holds the tile's quadtree, depth first: one byte for each node,
`SPLIT` for one cut into four, which follow in the order north-west,
north-east, south-west, south-east, or else the cell's value: `LAND`, the
class of the shallowest depth in it, or `UNKNOWN` for water of unknown depth,
such as a harbour the depth grid takes for land.
"""

import hashlib
import json
import os
import shutil
import sys
import time
from collections import Counter
from pathlib import Path

import h5py
import numpy as np
import pyogrio
import rasterio.features
import shapely
from rasterio.transform import Affine
from scipy import ndimage

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "site" / "data" / "mesh"
CACHE = Path(os.environ.get("TACKTICIAN_CACHE", Path.home() / ".cache" / "tacktician"))
LAND_POLYGONS = CACHE / "osm" / "land-polygons-split-4326" / "land_polygons.shp"
EMODNET = CACHE / "emodnet"

REGION = (-36.0, 15.0, 43.0, 85.0)  # west, south, east, north: EMODnet's grid, as far north as the map goes
WORKERS = 6  # processes at work at once; each may need a gigabyte
# Stage one's cells are kept here between builds, under the rules they were
# made by: this script's own text
STAGE = CACHE / "build" / hashlib.sha256(Path(__file__).read_bytes()).hexdigest()[:12]
TILE_Z = 7  # the zoom of the map tiles the mesh is stored in
COARSEST_Z = 9  # no cell of water is larger: some 21 nautical miles at 60 degrees north
DEPTH_Z = 16  # changes in depth are resolved down to this zoom, some 300 metres there,
FINEST_Z = 19  # and the coast to this one, some 38 metres there
PIXELS = 2 ** (FINEST_Z - TILE_Z)  # finest cells along a tile

# Cell values
LAND, UNKNOWN, SPLIT = 0, 254, 255
# The classes of depth, by the shallowest point in a cell: class k + 1 is at
# least `DEPTHS[k]` metres deep, and less than the next
DEPTHS = [0, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 10, 12, 15, 20]
DRYING = 5  # metres: the depth grid's heights up to this may still be sea, drying at low tide
# Metres within which water the depth grid has no depth for, as where its
# coastline and OpenStreetMap's differ, or only a doubtful one (see
# `INTERPOLATED`), takes the nearest depth that is not doubtful: a sounding,
# or one the grid interpolated but that can be trusted. Doubtful water is
# read no shallower than the grid has it, or a single rock would spread over
# the water round it
NEAREST = 250
# Metres from the coast within which a depth the grid interpolated, having no
# soundings there, is doubtful if it is shallower than `TRUSTED`: between its
# coastline and soundings further out it makes harbour entrances look
# shallower than they are, but water it has deeper than that is deep enough
# for a cruising boat. Doubtful water with no better depth near is of
# unknown depth
INTERPOLATED = 500
TRUSTED = 10  # metres
# Metres from the coast within which the depth grid's heights of 0 to `DRYING`
# are taken for points of the coastline it was made with, not for flats that
# dry: in a harbour it has no soundings for it may have only these
COAST_RIM = 150

# EMODnet's tiles
ROWS, COLUMNS = "ABCDEFGH", range(1, 9)


# ------------------------------------------------------------------ the map

def mercator_y(lat):
    """Where a latitude falls on the square Web Mercator map, 0 at the top, 1 at the bottom."""
    sine = np.sin(np.radians(lat))
    return 0.5 - np.log((1 + sine) / (1 - sine)) / (4 * np.pi)


def latitude(y):
    return np.degrees(np.arctan(np.sinh(np.pi * (1 - 2 * np.asarray(y)))))


def tiles(region):
    west, south, east, north = region
    n = 2 ** TILE_Z
    x0, x1 = int((west + 180) / 360 * n), int((east + 180) / 360 * n)
    y0, y1 = int(mercator_y(north) * n), int(mercator_y(south) * n)
    return [(x, y) for y in range(y0, y1 + 1) for x in range(x0, x1 + 1)]


def tile_box(x, y):
    """The west, south, east and north of a map tile at `TILE_Z`, in degrees."""
    n = 2 ** TILE_Z
    return x / n * 360 - 180, float(latitude((y + 1) / n)), (x + 1) / n * 360 - 180, float(latitude(y / n))


# ------------------------------------------------------------------- land

def land_raster(x, y):
    """Whether the middle of each finest cell of a tile is on land, rows from the north."""
    west, south, east, north = tile_box(x, y)
    pad = 0.01
    found = pyogrio.raw.read(LAND_POLYGONS, bbox=(west - pad, south - pad, east + pad, north + pad), return_fids=False)
    geometries = shapely.from_wkb(found[2])
    # In the tile's finest cells: x eastward, y southward, from its north-west corner
    def to_cells(coords):
        lon, lat = coords[:, 0], coords[:, 1]
        return np.column_stack([((lon + 180) / 360 * 2 ** TILE_Z - x) * PIXELS,
                                (mercator_y(np.clip(lat, -85.06, 85.06)) * 2 ** TILE_Z - y) * PIXELS])
    shapes = [(shapely.transform(g, to_cells), 1) for g in geometries if g is not None]
    if not shapes:
        return np.zeros((PIXELS, PIXELS), np.uint8)
    return rasterio.features.rasterize(shapes, out_shape=(PIXELS, PIXELS), transform=Affine.identity(),
                                       fill=0, all_touched=False, dtype=np.uint8)


# ------------------------------------------------------------------ depths

class Depths:
    """EMODnet's grid, read from whichever of its tiles there are, as needed."""

    def __init__(self):
        self.files = {}
        for row, letter in enumerate(ROWS):
            for column in COLUMNS:
                path = EMODNET / f"{letter}{column}_2024.nc"
                if path.exists():
                    f = h5py.File(path, "r")
                    self.files[(letter, column)] = (f, f["lat"][:], f["lon"][:])

    def sample(self, lats, lons):
        """Elevations at points, NaN where there is no data: metres, negative
        at sea; whether each was interpolated, with no soundings there; and
        whether it has neither soundings nor interpolation, as the points of
        the coastline the grid was made with."""
        out = np.full(lats.shape, np.nan, np.float32)
        guessed = np.zeros(lats.shape, bool)
        bare = np.zeros(lats.shape, bool)
        for f, flat, flon in self.files.values():
            inside = (lats >= flat[0]) & (lats <= flat[-1]) & (lons >= flon[0]) & (lons <= flon[-1])
            if not inside.any():
                continue
            dlat, dlon = (flat[-1] - flat[0]) / (len(flat) - 1), (flon[-1] - flon[0]) / (len(flon) - 1)
            i = np.clip(np.rint((lats[inside] - flat[0]) / dlat).astype(int), 0, len(flat) - 1)
            j = np.clip(np.rint((lons[inside] - flon[0]) / dlon).astype(int), 0, len(flon) - 1)
            # Only the block of the grid wanted is read
            i0, i1, j0, j1 = i.min(), i.max() + 1, j.min(), j.max() + 1
            out[inside] = f["elevation"][i0:i1, j0:j1][i - i0, j - j0]
            flag = f["interpolation_flag"][i0:i1, j0:j1][i - i0, j - j0]
            guessed[inside] = flag == 1
            bare[inside] = flag == 127  # (the file's fill value: no flag)
        return out, guessed, bare


def classify(depth):
    """The class of each depth in metres; `UNKNOWN` for NaN."""
    classes = np.searchsorted(DEPTHS, depth, side="right").astype(np.uint8)  # 1 to len(DEPTHS)
    classes[np.isnan(depth)] = UNKNOWN
    return classes


def values(x, y, depths):
    """The value of each finest cell of a tile, rows from the north."""
    land = land_raster(x, y)
    if (land == 1).all():
        return np.full(land.shape, LAND, np.uint8)
    n = 2 ** TILE_Z
    middles = (np.arange(PIXELS) + 0.5) / PIXELS
    lats = latitude((y + middles) / n)
    lons = (x + middles) / n * 360 - 180
    lat_grid, lon_grid = np.meshgrid(lats, lons, indexing="ij")
    elevation, guessed, bare = depths.sample(lat_grid, lon_grid)
    metres = 40075016.7 * np.cos(np.radians(lat_grid)) / 2 ** FINEST_Z  # (the size of a cell)
    ashore = ndimage.distance_transform_edt(land == 0) * metres if (land == 1).any() else np.full(land.shape, np.inf)
    # Up to the drying height the depth grid's land may still be sea, drying;
    # above it, it is no depth. But close to the coast such heights are the
    # points of the coastline the grid was made with, as are those with
    # neither soundings nor interpolation: no depth either.
    elevation[elevation > DRYING] = np.nan
    elevation[(elevation >= 0) & ((ashore <= COAST_RIM) | bare)] = np.nan
    # Nor is a shallow depth the grid interpolated close to the coast to be relied on
    doubtful = guessed & (ashore <= INTERPOLATED) & (elevation > -TRUSTED)
    # Along the coast the depth grid's coastline and OpenStreetMap's differ: a
    # rim of water has no depth. That and the doubtful water take the nearest
    # depth that is not doubtful, if one is near; doubtful water with none is
    # of unknown depth. Where the grid's own doubtful depth is the deeper of
    # the two it stands: it errs to the shallow side, and the other may be the
    # sounding of a rock.
    wanting = np.isnan(elevation) | doubtful
    sounded = (elevation < 0) & ~doubtful
    filled = np.zeros(elevation.shape, bool)
    if wanting.any() and sounded.any():
        away, (rows, columns) = ndimage.distance_transform_edt(~sounded, return_indices=True)
        filled = wanting & (away * metres <= NEAREST)
        elevation[filled] = np.fmin(elevation[rows[filled], columns[filled]], elevation[filled])  # (the rim has none of its own)
    elevation[doubtful & ~filled] = np.nan
    depth = np.where(np.isnan(elevation), np.nan, np.maximum(-elevation, 0))
    value = classify(depth)
    value[land == 1] = LAND
    return value


# --------------------------------------------------------------- quadtree

def leaves(value, x, y):
    """The cells of a tile's quadtree, as a dict of (zoom, x, y) to their value.

    A cell is split while it holds both land and water, or is water coarser
    than `COARSEST_Z`, or holds water of different classes of depth above `DEPTH_Z`; at and
    below that zoom, water takes the class of its shallowest point."""
    land = value == LAND
    found = {}

    def walk(z, cx, cy, r0, c0, size):
        block = value[r0:r0 + size, c0:c0 + size]
        lands = land[r0:r0 + size, c0:c0 + size]
        if lands.all():
            found[(z, cx, cy)] = LAND
            return
        if z >= COARSEST_Z:
            if not lands.any():
                lowest = block.min()
                if z >= DEPTH_Z or (block == lowest).all():
                    found[(z, cx, cy)] = int(lowest)
                    return
            if z == FINEST_Z:
                found[(z, cx, cy)] = int(block[0, 0])
                return
        half = size // 2
        for dy in (0, 1):
            for dx in (0, 1):
                walk(z + 1, 2 * cx + dx, 2 * cy + dy, r0 + dy * half, c0 + dx * half, half)

    walk(TILE_Z, x, y, 0, 0, PIXELS)
    return found


def balance(cells):
    """Splits cells of water until each is at most one zoom coarser than any
    cell of water it touches, along a side or at a corner: the mesh is graded,
    as a finite element mesh is, and the cells grow evenly away from the coast.
    Land is not graded: the router needs no more of it than where it is."""
    def holder(z, x, y):
        """The cell that holds the cell (z, x, y), or None if it is not in the mesh."""
        while z >= TILE_Z:
            if (z, x, y) in cells:
                return (z, x, y)
            z, x, y = z - 1, x // 2, y // 2
        return None

    queue = sorted((cell for cell, value in cells.items() if value != LAND), key=lambda cell: cell[0])  # (the finest first)
    while queue:
        z, x, y = queue.pop()
        if (z, x, y) not in cells or z <= COARSEST_Z + 1:
            continue
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if dx == dy == 0:
                    continue
                # A cell touching this one that is too coarse is split, and
                # split again, until it is no more than one zoom coarser; the
                # cells that makes are seen to in turn
                while (other := holder(z, x + dx, y + dy)) is not None and other[0] < z - 1 and cells[other] != LAND:
                    value = cells.pop(other)
                    oz, ox, oy = other
                    for cy in (0, 1):
                        for cx in (0, 1):
                            child = (oz + 1, 2 * ox + cx, 2 * oy + cy)
                            cells[child] = value
                            queue.append(child)
    return cells


def encode(cells, x, y):
    """A tile's quadtree as bytes, depth first."""
    out = bytearray()

    def walk(z, cx, cy):
        if (z, cx, cy) in cells:
            out.append(cells[(z, cx, cy)])
            return
        out.append(SPLIT)
        for dy in (0, 1):
            for dx in (0, 1):
                walk(z + 1, 2 * cx + dx, 2 * cy + dy)

    walk(TILE_Z, x, y)
    return bytes(out)


# ------------------------------------------------------------------- main

# Each process's own reader of the depth grid
_depths = None


def _start():
    global _depths
    _depths = Depths()


def stage_file(x, y):
    """Where stage one keeps a tile's cells: an empty file for a tile that is all land."""
    return STAGE / f"{x}_{y}.npz"


def cells_of(tile):
    """Stage one, for a tile: its cells, before grading, saved in the cache
    for stage two; gives whether it has any water. Kept from an earlier build
    with the same rules, unless that is gone."""
    x, y = tile
    path = stage_file(x, y)
    if path.exists():
        return path.stat().st_size > 0
    value = values(x, y, _depths)
    if (value == LAND).all():
        path.write_bytes(b"")
        return False
    found = leaves(value, x, y)
    keys = np.array(list(found), dtype=np.uint32).reshape(-1, 3)
    unfinished = path.with_suffix(".tmp.npz")
    np.savez(unfinished, cells=keys, values=np.array(list(found.values()), dtype=np.uint8))
    unfinished.rename(path)
    return True


def load_cells(x, y):
    """The cells of a tile saved by stage one, as a dict, empty if it has none."""
    path = stage_file(x, y)
    if not path.exists() or path.stat().st_size == 0:
        return {}
    data = np.load(path)
    return dict(zip(map(tuple, data["cells"].tolist()), data["values"].tolist()))


def write_tile(tile):
    """Stage two, for a tile: graded with the cells of the tiles round it, so
    that the grading carries across their borders, and written out. Gives
    the bytes written and the count of its cells at each zoom."""
    x, y = tile
    cells = {}
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            cells.update(load_cells(x + dx, y + dy))
    balance(cells)
    data = encode(cells, x, y)
    path = OUT / str(x) / f"{y}.bin"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return len(data), Counter(z for z, cx, cy in cells if (cx >> (z - TILE_Z), cy >> (z - TILE_Z)) == (x, y))


def main():
    from concurrent.futures import ProcessPoolExecutor

    region = tuple(map(float, sys.argv[1:5])) if len(sys.argv) >= 5 else REGION
    started = time.time()
    print(f"depth tiles: {', '.join(f'{a}{b}' for a, b in sorted(Depths().files)) or 'none'}")
    STAGE.mkdir(parents=True, exist_ok=True)
    wanted = tiles(region)
    kept = []
    with ProcessPoolExecutor(WORKERS, initializer=_start) as pool:
        for k, (tile, water) in enumerate(zip(wanted, pool.map(cells_of, wanted, chunksize=1)), 1):
            if water:
                kept.append(tile)
            if k % 25 == 0 or k == len(wanted):
                print(f"cells: {k}/{len(wanted)} tiles, {len(kept)} with water, {time.time() - started:.0f} s", flush=True)
    if OUT.exists():
        shutil.rmtree(OUT)
    total, levels = 0, Counter()
    with ProcessPoolExecutor(WORKERS) as pool:
        for k, (size, counts) in enumerate(pool.map(write_tile, kept, chunksize=1), 1):
            total += size
            levels.update(counts)
            if k % 25 == 0 or k == len(kept):
                print(f"graded and written: {k}/{len(kept)} tiles, {time.time() - started:.0f} s", flush=True)
    index = {
        "zoom": TILE_Z, "coarsest": COARSEST_Z, "finest": FINEST_Z, "depthZoom": DEPTH_Z,
        "depths": DEPTHS, "land": LAND, "unknown": UNKNOWN, "split": SPLIT,
        "region": region, "tiles": [f"{x}/{y}" for x, y in sorted(kept)],
    }
    (OUT / "index.json").write_text(json.dumps(index, separators=(",", ":")) + "\n")
    cells = sum(levels.values())
    print(f"{len(kept)} tiles, {cells} cells, {total / 1e6:.1f} MB; cells by zoom: "
          + " ".join(f"{z}:{levels[z]}" for z in sorted(levels)))
    print(f"done in {time.time() - started:.0f} s")


if __name__ == "__main__":
    main()
