"""Build the mesh the router plans on: land and depth for a region, as cells
that are small along coasts and over changing depths, and large at sea;
smallest where the coast has features finer than its cells, as rocks,
breakwaters and narrow entrances.

    uv run scripts/build_mesh.py [west south east north]

in the project's environment, which `uv sync` sets up from pyproject.toml. With
no region, it builds all of EMODnet's: the seas of Europe, from 36 degrees
west to 43 east and 15 degrees north to 85. It works map tile by tile in
`WORKERS` processes: first each tile's cells, kept in the cache, then each
tile graded with the tiles round it and written out.

The sources are downloaded to ~/.cache/tacktician (or $TACKTICIAN_CACHE):

- the coastline, from OpenStreetMap's land polygons, osm/land-polygons-split-4326
  (https://osmdata.openstreetmap.de/download/land-polygons-split-4326.zip),
  and the breakwaters and groynes, which they leave out, from OpenStreetMap
  through Overpass, in bands of longitude, areas/breakwaters/<west>.json (see
  `Breakwaters`);
- the fairways, the middle lines of marked channels, and those of the
  rivers and canals ships go on, from OpenStreetMap through Overpass in the
  same bands, areas/fairways/<west>.json and areas/waterways/<west>.json
  (see `Fairways`);
- the depths, from EMODnet's 2024 grid, emodnet/<tile>_2024.nc
  (https://downloads.emodnet-bathymetry.eu/v12/<tile>_2024.nc.zip), its tiles
  named by row from the north, A to H, and column from the west, 1 to 8;
- the areas at sea that are what they are (see `AREAS`), which it downloads
  itself into areas/ when they are not there: wind farms and offshore
  installations from EMODnet Human Activities, areas/windfarmspoly.json and
  areas/platforms.json, anchorages, restricted areas and fish farms from
  OpenStreetMap's sea marks through Overpass, areas/seamarks.json, and the
  few national parks in `PARKS`, areas/parks.json. Delete them to download
  them afresh.

The mesh is a quadtree on the Web Mercator map, the one map tiles are cut
on, so that its cells are square wherever they are. It is written as one
file for each map tile at `TILE_Z` with any water on it, to
site/data/mesh/<x>/<y>.bin, and site/data/mesh/index.json listing them.

A file holds the tile's quadtree, depth first: one byte for each node,
`SPLIT` for one cut into four, which follow in the order north-west,
north-east, south-west, south-east, or else the cell's value: `LAND`, the
class of the shallowest depth in it, or `UNKNOWN` for water of unknown depth,
such as a harbour the depth grid takes for land. Water in one of the `AREAS`
has the area's number times 32 added, `AREA_SHIFT` bits up, to its class,
which is then 0 for unknown depth: water in the areas is still water, and
the router decides what to make of them.
"""

import hashlib
import itertools
import json
import math
import os
import shutil
import sys
import time
import urllib.parse
import urllib.request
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
AREA_FILES = CACHE / "areas"

REGION = (-36.0, 15.0, 43.0, 85.0)  # west, south, east, north: EMODnet's grid, as far north as the map goes
WORKERS = 4  # processes at work at once; each may need three and a half gigabytes
# Stage one's cells are kept here between builds, under the rules they were
# made by: this script's own text
STAGE = CACHE / "build" / hashlib.sha256(Path(__file__).read_bytes()).hexdigest()[:12]
TILE_Z = 7  # the zoom of the map tiles the mesh is stored in
COARSEST_Z = 9  # no cell of water is larger: some 21 nautical miles at 60 degrees north
DEPTH_Z = 16  # changes in depth are resolved down to this zoom, some 300 metres there,
AREA_Z = 18  # the edges of the areas at sea to this one, some 75 metres there,
COAST_Z = 19  # the coast to this one, some 38 metres there,
FINEST_Z = 20  # and where it has features smaller than that (see `fine_land`) to this one, some 19 metres
PIXELS = 2 ** (COAST_Z - TILE_Z)  # cells of the coast along a tile

# Cell values
LAND, UNKNOWN, SPLIT = 0, 254, 255
# The classes of depth, by the shallowest point in a cell: class k + 1 is at
# least `DEPTHS[k]` metres deep, and less than the next
DEPTHS = [0, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 10, 12, 15, 20]
# The areas at sea, numbered from 1 in this order, which is also the order of
# precedence: where two overlap, a cell is in the later. A cell any part of
# which is in an area is in it.
#
# - closed_at_times: closed to boats for part of the time only: an area of
#   restricted or no entry with a period, as a bird sanctuary in the breeding
#   season (seamark:restricted_area:period_start, seamark:period_start or
#   access:conditional), a military area of restricted entry, as a firing
#   range closed while it is in use, or a park in `PARKS` so marked
# - anchorage: an anchorage for ships, as a roadstead off a harbour:
#   OpenStreetMap's seamark:type=anchorage, as an area of at least
#   `ANCHORAGE_AREA`, unless for small craft
# - restricted_entry: entry restricted, as only with a permit:
#   seamark:type=restricted_area with seamark:restricted_area:restriction=
#   restricted_entry, or a park in `PARKS` so marked
# - structure: a structure at sea: an offshore wind farm in production,
#   under construction or a test site, or an offshore installation, as an oil
#   or gas platform, operational or under construction, both from EMODnet
#   Human Activities with `SAFETY_ZONE` round them, or a fish or shellfish
#   farm, seamark:type=marine_farm
# - no_entry: entry prohibited, seamark:type=restricted_area with
#   seamark:restricted_area:restriction=no_entry (or entry_prohibited)
# Traffic separation zones and national parks as such are left out: a
# separation zone may be crossed, and most parks are open to boats.
AREAS = ["closed_at_times", "anchorage", "restricted_entry", "structure", "no_entry"]
ANCHORAGE_AREA = 0.5e6  # square metres: smaller anchorages are for yachts
# National parks whose waters are closed to boats as a whole, if only at
# times, by their OpenStreetMap ids, with the kind of area they are; other
# parks' closures lie within them, mapped as sea marks if at all.
PARKS = {
    ("relation", 10036151): "restricted_entry",  # Cabrera: sailing in needs a permit
    ("relation", 168817): "restricted_entry",  # Illas Atlánticas de Galicia: sailing in needs a permit
    ("way", 37450918): "restricted_entry",  # Illas Atlánticas de Galicia: Cíes
    ("way", 37450920): "restricted_entry",  # Illas Atlánticas de Galicia: Cortegada
    ("way", 436146145): "restricted_entry",  # Brijuni: only to moor at its two harbours
    ("relation", 10047688): "restricted_entry",  # Brijuni
    ("relation", 16057390): "closed_at_times",  # Lower Saxon Wadden Sea, Ruhezone I/51: off the fairways only about high water
    ("relation", 16058589): "closed_at_times",  # Lower Saxon Wadden Sea, Ruhezone I/12
}
# Sea marks left out, by their OpenStreetMap ids: out of date
STALE = {
    ("way", 1098603024),  # Nord Stream 2 leak, 2022: a navigation warning long cancelled
    ("way", 1098908071),  # Nord Stream leak, 2022: Denmark lifted its ban in April 2023
}
AREA_SHIFT = 5  # (the classes of depth fit below: 1 to 17)
SAFETY_ZONE = 500  # metres, as round an offshore installation (UNCLOS, article 60)
# Square metres: water a breakwater cuts off that is smaller than this, as a
# sliver between it and the shore, is land, and the breakwater is kept; water
# larger, as a harbour whose entrance it closes, is not, and it is left out
POCKET_AREA = 10_000
# A closed breakwater, mapped as an area, is a wall's crown if it is long and
# thin: 4π times its area over its perimeter squared, 1 for a circle and 0.79
# for a square, below this, as for a wall at least four times as long as it
# is wide
WALL_ROUNDNESS = 0.5
BAND = 2  # degrees of longitude: the breakwaters and the fairways are downloaded in bands this wide
# Square metres: an island smaller than this, as a rock, is land in any cell
# of `FINEST_Z` any part of it is in, not only in those whose middle it covers,
# in which it might be in none
SMALL_ISLAND = 10_000
# Cells of `FINEST_Z`: land or water narrower than this, as a small island, a
# breakwater or a narrow entrance, is drawn in cells of that zoom, not of
# `COAST_Z`: some 75 metres at 60 degrees north, 110 at 45
NARROW = 4
# Cells of `FINEST_Z`: land narrower than this, as a mole mapped as part of the
# coast, is land in any such cell any part of it is in, as a small island is:
# else it might cover no cell's middle along much of its length
THIN = 1.5
# Such thin land is land in a cell it covers this share of, or more, found on
# a grid of `SAMPLES` by `SAMPLES` points in each cell: not in every cell it
# touches, or the pontoons of a marina and the slivers at the coast's corners
# would fill the water between them. Measured in Istria, a mole crossed from
# water to water meets no land in 2 % of places, against 27 % with none of
# this, 4 % at 0.15 and 7 % at 0.25; 89 % of water narrower than `NARROW`
# stays open, against 93 % and 95 %, and 67 % with the coast in cells of
# `COAST_Z` alone
THIN_SHARE = 0.1
SAMPLES = 4
# Cells of `FINEST_Z`: land on its own, not even at a corner joined to other
# land, in no more than this many, as a speck in a harbour where a pier's end
# just covered a cell's middle, is water, unless a small island or a
# breakwater is in it
SPECK = 4
# Cells of `COAST_Z`: water in no area that is narrower than this between
# areas, as the way into Helgoland through its nature reserve, some 120 metres
# wide, keeps the areas' edges as fine as those cells. In cells of `AREA_Z`,
# twice the size, such a gap running aslant closes where its cells meet only
# at their corners
AREA_GAP = 6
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
# unknown depth, but along a fairway (see `Fairways`), where it keeps the
# grid's depth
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

def in_cells(x, y, zoom=COAST_Z):
    """A function taking coordinates in degrees to a tile's cells of a zoom:
    x eastward, y southward, from its north-west corner."""
    cells = 2 ** (zoom - TILE_Z)
    def to_cells(coords):
        lon, lat = coords[:, 0], coords[:, 1]
        return np.column_stack([((lon + 180) / 360 * 2 ** TILE_Z - x) * cells,
                                (mercator_y(np.clip(lat, -85.06, 85.06)) * 2 ** TILE_Z - y) * cells])
    return to_cells


def cell_metres(zoom, south, north):
    """The side of a cell of a zoom, in metres, between two latitudes."""
    return 40075016.7 * math.cos(math.radians((north + south) / 2)) / 2 ** zoom


def land_polygons(x, y):
    """The land polygons on a tile, in degrees."""
    west, south, east, north = tile_box(x, y)
    pad = 0.01
    found = pyogrio.raw.read(LAND_POLYGONS, bbox=(west - pad, south - pad, east + pad, north + pad), return_fids=False)
    return [g for g in shapely.from_wkb(found[2]) if g is not None]


def drawn(shapes, size):
    """Shapes in a tile's cells drawn on its `size` by `size` cells: 1 where
    they cover a cell's middle."""
    if not shapes:
        return np.zeros((size, size), np.uint8)
    return rasterio.features.rasterize([(g, 1) for g in shapes], out_shape=(size, size), transform=Affine.identity(),
                                       fill=0, dtype=np.uint8)


def land_raster(x, y, polygons):
    """Whether the middle of each cell of `COAST_Z` on a tile is on land, rows from the north."""
    to_cells = in_cells(x, y)
    return drawn([shapely.transform(g, to_cells) for g in polygons], PIXELS)


def fine_land(x, y, polygons, breakwaters):
    """Whether each cell of `FINEST_Z` on a tile is on land, rows from the
    north: where the middle of it is, or any part of it for a small island
    (see `SMALL_ISLAND`), or `THIN_SHARE` of it for land narrower than `THIN`
    of these cells, as a mole mapped as coast; and with the breakwaters. These last three are
    walls, which `with_walls` sees do not close a harbour. The coast is drawn
    in cells of `COAST_Z`, but where land or water is narrower than `NARROW`
    of these, in these (see `refined`). And with it the cells a small island
    or a breakwater is in, which are never a speck (see `SPECK`)."""
    size = 2 ** (FINEST_Z - TILE_Z)
    to_cells = in_cells(x, y, FINEST_Z)
    frame = shapely.box(-2 * THIN, -2 * THIN, size + 2 * THIN, size + 2 * THIN)
    shapes, walls = [], breakwaters.walls(x, y, FINEST_Z)
    for polygon in polygons:
        shape = shapely.intersection(shapely.transform(polygon, to_cells), frame)
        if shape.is_empty:
            continue
        shapes.append(shape)
        if square_metres(polygon) < SMALL_ISLAND:
            walls.append((shape, "touched"))
            continue
        # (what is left out of it where it is opened, shrunk and grown again by half of `THIN`)
        thin = shapely.difference(shape, shapely.buffer(shapely.buffer(shape, -THIN / 2, quad_segs=4), THIN / 2, quad_segs=4))
        walls += [(part, "share") for part in shapely.get_parts(thin) if shapely.area(part) >= THIN_SHARE]
    west, south, east, north = tile_box(x, y)
    land = with_walls(drawn(shapes, size), walls, POCKET_AREA / cell_metres(FINEST_Z, south, north) ** 2)
    features = [k for k, (_, how) in enumerate(walls) if how != "share"]
    return land, walls_drawn(walls, features, size).view(bool)


class Breakwaters:
    """The breakwaters and groynes, OpenStreetMap's man_made=breakwater and
    man_made=groyne, which its land polygons leave out: a wall of them, ten or
    twenty metres wide, would let a route through.

    Each is drawn on the cells of `FINEST_Z` as a line of cells along it, one cell
    joined to the next at least at a corner, which no leg can pass, and one
    mapped as an area also as the cells whose middle it covers. (A closed way
    that is not long and thin is taken for a wall round water, as round a
    basin, and only its line is drawn.) They are walls (see `with_walls`)."""

    def __init__(self):
        self.lines, self.areas = [], []
        seen = set()  # (a way across two bands is in both)
        for path in sorted((AREA_FILES / "breakwaters").glob("*.json")):
            for element in json.loads(path.read_text())["elements"]:
                if element["id"] not in seen:
                    seen.add(element["id"])
                    self.add_way(element)
        self.tree = shapely.STRtree(self.lines)

    def add_way(self, element):
        """Takes in a way from Overpass: its line, and its area if it is one."""
        points = element.get("geometry") or []
        if len(points) >= 2:
            line = shapely.LineString([(p["lon"], p["lat"]) for p in points])
            area = None
            if len(points) >= 4 and points[0] == points[-1]:
                polygon = shapely.make_valid(shapely.Polygon(line.coords))
                metres = square_metres(polygon) if not polygon.is_empty else 0
                perimeter = shapely.length(line) * 111320.0 * math.cos(math.radians(points[0]["lat"]))
                # (long and thin, or small: a wall's crown; else a ring round water)
                if metres and (4 * math.pi * metres / perimeter ** 2 < WALL_ROUNDNESS or metres < POCKET_AREA):
                    area = polygon
            self.lines.append(line)
            self.areas.append(area)

    def walls(self, x, y, zoom):
        """The breakwaters on a tile as walls (see `with_walls`), in its cells of a zoom."""
        west, south, east, north = tile_box(x, y)
        to_cells = in_cells(x, y, zoom)
        found = []
        for k in sorted(self.tree.query(shapely.box(west, south, east, north)).tolist()):
            found.append((shapely.transform(self.lines[k], to_cells), "line"))
            if self.areas[k] is not None:
                found.append((shapely.transform(self.areas[k], to_cells), "line"))
        return found


def walls_drawn(walls, kept, size, numbered=False):
    """The cells walls numbered `kept` are on (see `with_walls`): 1, or if
    `numbered`, each one's number plus one; 0 for none."""
    out = np.zeros((size, size), np.int32 if numbered else np.uint8)
    for how in ("line", "touched"):
        shapes = [(walls[k][0], k + 1 if numbered else 1) for k in kept if walls[k][1] == how]
        if shapes:
            rasterio.features.rasterize(shapes, out=out, transform=Affine.identity(), all_touched=how == "touched")
    shapes = [(walls[k][0], k + 1 if numbered else 1) for k in kept if walls[k][1] == "share"]
    if shapes:
        # On a finer grid, block by block where there are any: each cell
        # takes the share of its points covered, and the largest number among them
        bounds = shapely.bounds(np.array([g for g, _ in shapes]))
        side = 256
        for top in range(0, size, side):
            for left in range(0, size, side):
                here = [shapes[k] for k in np.flatnonzero((bounds[:, 1] < top + side) & (bounds[:, 3] > top)
                                                          & (bounds[:, 0] < left + side) & (bounds[:, 2] > left))]
                if not here:
                    continue
                fine = rasterio.features.rasterize(here, out_shape=(side * SAMPLES, side * SAMPLES), fill=0, dtype=out.dtype,
                                                   transform=Affine(1 / SAMPLES, 0, left, 0, 1 / SAMPLES, top))
                points = fine.reshape(side, SAMPLES, side, SAMPLES)
                covered = (points > 0).sum(axis=(1, 3)) >= THIN_SHARE * SAMPLES ** 2
                block = out[top:top + side, left:left + side]
                block[covered & (block == 0)] = points.max(axis=(1, 3))[covered & (block == 0)]
    return out


def with_walls(land, walls, smallest):
    """A tile's land with walls on it: thin land, which drawn only where it
    covers a cell's middle would let a route through, as breakwaters and
    moles. Each is a shape in the tile's cells and how it is drawn: in a
    line of cells along it, one joined to the next at least at a corner,
    which no leg can pass, and those whose middle it covers ("line"); or in
    every cell any part of it is in ("touched"); or in those it covers
    `THIN_SHARE` of ("share").

    Walls may close a harbour, where its entrance or the water between its
    piers is no more than a cell or two wide. Where they would cut off water
    that was not cut off before, the walls along it are left out, if the
    water so cut off, with any cut off with it by walls joining it, comes
    to `smallest` cells or more; less than that, as a sliver between a wall
    and the shore, is land."""
    size = land.shape[0]
    kept = set(range(len(walls)))
    if not kept or (land == 1).all():
        return land
    water = land == 0
    before = None  # (the pieces of water before, found only if wanted)
    while kept:
        wall = walls_drawn(walls, kept, size).view(bool) & water
        after, count = pieces(water & ~wall)
        # The pieces of water now that do not reach the tile's edge, beyond
        # which they may go on, may be cut off
        edge = np.zeros(count + 1, bool)
        for line in (after[0], after[-1], after[:, 0], after[:, -1]):
            edge[np.unique(line)] = True
        if edge[1:].all():
            return np.where(wall, 1, land).astype(np.uint8)
        if before is None:
            before, _ = pieces(water)
        # Each piece: where it lies, its size, and the water it was part of
        where = ndimage.find_objects(after)
        size_of, of = np.zeros(count + 1, np.int64), np.zeros(count + 1, np.int64)
        for piece, box in enumerate(where, 1):
            mine = after[box] == piece
            size_of[piece] = mine.sum()
            of[piece] = before[box][np.unravel_index(np.argmax(mine), mine.shape)]
        # The pieces cut off: of water now in more than one piece, those
        # not at the edge; where none of them is, all but the largest
        split = np.bincount(of[1:], minlength=of.max() + 1)[of] > 1
        split[0] = False
        at_edge, largest = set(), {}
        for piece in np.flatnonzero(split):
            if edge[piece]:
                at_edge.add(of[piece])
            if size_of[piece] > size_of[largest.get(of[piece], 0)]:
                largest[of[piece]] = piece
        cut_off = [piece for piece in np.flatnonzero(split) if not edge[piece]
                   and (of[piece] in at_edge or largest[of[piece]] != piece)]
        cut = np.zeros(land.shape, bool)
        for piece in cut_off:
            cut[where[piece - 1]] |= after[where[piece - 1]] == piece
        if not cut_off:
            return np.where(wall, 1, land).astype(np.uint8)
        # The water cut off together, with the walls along it
        groups, _ = pieces(cut | (ndimage.binary_dilation(cut) & wall))
        large = [(group, box) for group, box in enumerate(ndimage.find_objects(groups), 1)
                 if box is not None and ((groups[box] == group) & cut[box]).sum() >= smallest]
        if not large:
            return np.where(wall | cut, 1, land).astype(np.uint8)
        # The walls along water cut off together that is large are left out
        numbers = walls_drawn(walls, kept, size, numbered=True)
        dropped = set()
        for group, box in large:
            dropped |= {k - 1 for k in np.unique(numbers[box][(groups[box] == group) & wall[box]]).tolist() if k}
        if not dropped:  # (not to be: water is cut off only by a wall)
            return land
        kept -= dropped
    return land


def pieces(mask, joined=None):
    """The pieces of a mask, cells joined along a side as legs go from one to
    the next, or as `joined` says (see ndimage.label), numbered from 1, and
    their count."""
    out = np.empty(mask.shape, np.uint16)
    try:
        return out, ndimage.label(mask, joined, output=out)
    except RuntimeError:  # (too many for two bytes)
        return ndimage.label(mask, joined)


# ------------------------------------------------------------------- areas

EMODNET_WFS = "https://ows.emodnet-humanactivities.eu/wfs"
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
SEAMARKS = "^(anchorage|restricted_area|marine_farm)$"
SHIPPED = '["waterway"~"^(river|canal)$"]'  # (those of them with a class of ship, or open to ships: see `Fairways`)
HEADERS = {"User-Agent": "tacktician-mesh-build"}


def download_areas():
    """Downloads the sources of the areas, those not yet in the cache."""
    AREA_FILES.mkdir(parents=True, exist_ok=True)
    for layer in ("windfarmspoly", "platforms"):
        path = AREA_FILES / f"{layer}.json"
        if not path.exists():
            query = urllib.parse.urlencode({"service": "WFS", "version": "2.0.0", "request": "GetFeature", "typeNames": f"emodnet:{layer}",
                                            "outputFormat": "application/json", "srsName": "EPSG:4326"})
            print(f"downloading {layer} from EMODnet", flush=True)
            with urllib.request.urlopen(urllib.request.Request(f"{EMODNET_WFS}?{query}", headers=HEADERS), timeout=600) as response:
                data = response.read()
            json.loads(data)  # (it must be what was asked for)
            path.write_bytes(data)
    west, south, east, north = REGION
    # ("out geom", not "out tags geom", which leaves out a relation's members)
    overpass(AREA_FILES / "seamarks.json", "the sea marks' areas",
             f'[out:json][timeout:600];nwr["seamark:type"~"{SEAMARKS}"]({south},{west},{north},{east});out geom;')
    ids = {kind: ",".join(str(id) for k, id in PARKS if k == kind) for kind in ("way", "relation")}
    overpass(AREA_FILES / "parks.json", "the parks",
             f'[out:json][timeout:600];(way(id:{ids["way"]});relation(id:{ids["relation"]}););out geom;')
    # (in bands, each kept when it comes: there are many, and Overpass is often
    # busy; asking for little time and memory, as it lets in small queries first)
    for folder, what, kinds in (("breakwaters", "breakwaters and groynes", ['"man_made"~"^(breakwater|groyne)$"']),
                                ("fairways", "fairways", ['"waterway"="fairway"']),
                                ("waterways", "rivers and canals for ships", [f'{SHIPPED}["CEMT"]["CEMT"!="0"]', f'{SHIPPED}["ship"="yes"]'])):
        (AREA_FILES / folder).mkdir(exist_ok=True)
        for left in range(int(west), int(east), BAND):
            right = min(left + BAND, east)
            ways = "".join(f"way{kind}({south},{left},{north},{right});" for kind in kinds)
            overpass(AREA_FILES / folder / f"{left}.json", f"the {what} from {left} to {right} degrees east",
                     f'[out:json][timeout:180];({ways});out geom;', empty=True)


def overpass(path, what, query, empty=False):
    """Downloads what `query` asks Overpass for to `path`, unless it is there:
    if `empty`, even if it is nothing."""
    if path.exists():
        return
    # Overpass is often busy: each server in turn, and again after a while
    for attempt in range(6):
        for server in OVERPASS:
            print(f"downloading {what} from {server}", flush=True)
            try:
                request = urllib.request.Request(server, urllib.parse.urlencode({"data": query}).encode(), headers=HEADERS)
                with urllib.request.urlopen(request, timeout=900) as response:
                    data = response.read()
                found = json.loads(data)
                if (found.get("elements") or (empty and "elements" in found)) and "remark" not in found:  # (a remark tells of a timeout or error)
                    path.write_bytes(data)
                    return
                print(f"  failed: {found.get('remark', 'nothing found')}", flush=True)
            except Exception as error:  # (busy, timed out, or not what was asked for)
                print(f"  failed: {error}", flush=True)
        time.sleep(60 * (attempt + 1))
    sys.exit("Overpass could not be reached: try again later.")


def widened(geometry, metres):
    """A geometry in degrees with a margin of `metres` round it, drawn on a
    plane in metres about its own latitude."""
    scale = 111320.0 * np.array([math.cos(math.radians(shapely.centroid(geometry).y)), 1])
    flat = shapely.transform(geometry, lambda xy: xy * scale)
    return shapely.transform(shapely.buffer(flat, metres, quad_segs=8), lambda xy: xy / scale)


def osm_polygon(element):
    """A sea mark's area as a polygon, or None if it is a point or not closed."""
    def line(points):
        return shapely.LineString([(p["lon"], p["lat"]) for p in points]) if points and len(points) >= 2 else None
    if element["type"] == "way":
        points = element.get("geometry")
        if not points or len(points) < 4 or points[0] != points[-1]:
            return None
        return shapely.make_valid(shapely.Polygon([(p["lon"], p["lat"]) for p in points]))
    if element["type"] == "relation":
        rings = {"outer": [], "inner": []}
        for member in element.get("members", []):
            if member["type"] == "way" and (ring := line(member.get("geometry"))) is not None:
                rings["inner" if member.get("role") == "inner" else "outer"].append(ring)
        outer = shapely.union_all(shapely.get_parts(shapely.polygonize(rings["outer"])))
        if outer.is_empty:
            return None
        if rings["inner"]:
            outer = shapely.difference(outer, shapely.union_all(shapely.get_parts(shapely.polygonize(rings["inner"]))))
        return shapely.make_valid(outer)
    return None


def seamark_area(tags):
    """Which of `AREAS` a sea mark is, by its tags, or None."""
    kind = tags.get("seamark:type")
    if kind == "anchorage":
        categories = set(tags.get("seamark:anchorage:category", "").split(";"))
        return None if categories & {"small_craft", "small_craft_mooring", "raft"} else "anchorage"
    if kind == "marine_farm":
        return "structure"
    if kind != "restricted_area":
        return None
    def values(key):
        return {v.removeprefix("seamark:") for v in tags.get(key, "").replace(" ", "").split(";") if v}
    restrictions = values("seamark:restricted_area:restriction")
    if "entry_prohibited" in restrictions:
        restrictions.add("no_entry")
    if not restrictions & {"no_entry", "restricted_entry"}:
        return None
    conditional = tags.get("access:conditional", "") + tags.get("boat:conditional", "")
    if (any(tags.get(f"seamark:{k}period_start") or tags.get(f"seamark:{k}period_end") for k in ("restricted_area:", ""))
            or (conditional and "Jan-Dec" not in conditional.replace(" ", ""))):
        return "closed_at_times"
    if "no_entry" in restrictions:
        return "no_entry"
    return "closed_at_times" if "military" in values("seamark:restricted_area:category") else "restricted_entry"


def square_metres(geometry):
    """The area of a geometry in degrees, drawn on a plane about its own latitude."""
    return shapely.area(geometry) * 111320.0 ** 2 * math.cos(math.radians(shapely.centroid(geometry).y))


def load_areas():
    """The areas, as a list of (number, polygon in degrees), in the order of `AREAS`."""
    found = []
    for feature in json.loads((AREA_FILES / "windfarmspoly.json").read_text())["features"]:
        if feature["properties"].get("status") in ("Production", "Construction", "Test site") and feature["geometry"]:
            found.append(("structure", widened(shapely.make_valid(shapely.geometry.shape(feature["geometry"])), SAFETY_ZONE)))
    for feature in json.loads((AREA_FILES / "platforms.json").read_text())["features"]:
        if feature["properties"].get("current_status") in ("Operational", "Under construction") and feature["geometry"]:
            found.append(("structure", widened(shapely.geometry.shape(feature["geometry"]), SAFETY_ZONE)))
    for element in json.loads((AREA_FILES / "seamarks.json").read_text())["elements"]:
        if (element["type"], element["id"]) in STALE or (name := seamark_area(element.get("tags", {}))) is None:
            continue
        if (polygon := osm_polygon(element)) is None or polygon.is_empty:
            continue
        if name == "anchorage" and square_metres(polygon) < ANCHORAGE_AREA:
            continue
        found.append((name, polygon))
    for element in json.loads((AREA_FILES / "parks.json").read_text())["elements"]:
        if (polygon := osm_polygon(element)) is not None and not polygon.is_empty:
            found.append((PARKS[element["type"], element["id"]], polygon))
    found.sort(key=lambda item: AREAS.index(item[0]))
    return [(AREAS.index(name) + 1, polygon) for name, polygon in found]


class Areas:
    """The areas, found by the map tile they fall on."""

    def __init__(self):
        self.areas = load_areas()
        self.tree = shapely.STRtree([polygon for _, polygon in self.areas])

    def raster(self, x, y):
        """The number of the area each finest cell of a tile is in, 0 for none, rows from the north."""
        west, south, east, north = tile_box(x, y)
        hits = sorted(self.tree.query(shapely.box(west, south, east, north)))  # (in the order of precedence)
        out = np.zeros((PIXELS, PIXELS), np.uint8)
        if not len(hits):
            return out
        to_cells = in_cells(x, y)
        # A cell is in an area if its middle is: the edge of the area errs by
        # half a cell to either side, where taking every cell it touches
        # would spread it over the water beside it, as over a channel along
        # its edge. But a structure is in every cell it touches: it is
        # there to be hit. Later shapes are drawn over earlier ones.
        solid = AREAS.index("structure") + 1
        for touched, group in itertools.groupby(hits, key=lambda k: self.areas[k][0] == solid):
            shapes = [(shapely.transform(self.areas[k][1], to_cells), self.areas[k][0]) for k in group]
            rasterio.features.rasterize(shapes, out=out, transform=Affine.identity(), all_touched=touched)
        return out


def area_gaps(area):
    """The cells of a tile in no area where that is narrower than `AREA_GAP`
    between areas (land counts as in none: the water between an area and the
    coast is no gap); beyond the tile it is taken to go on as at its edge."""
    if not area.any():
        return None
    free = np.pad(area == 0, AREA_GAP, mode="edge")
    gaps = (free & ~ndimage.binary_opening(free, np.ones((AREA_GAP, AREA_GAP), bool)))[AREA_GAP:-AREA_GAP, AREA_GAP:-AREA_GAP]
    return gaps if gaps.any() else None


def with_areas(value, area):
    """Cell values with the areas they are in: land stays land, and water in an
    area is its class, 0 for unknown depth, with the area's number above."""
    inside = (area > 0) & (value != LAND)
    depth = np.where(value == UNKNOWN, 0, value)
    return np.where(inside, (area.astype(np.uint16) << AREA_SHIFT) | depth, value).astype(np.uint8)


def parts(value):
    """Cell values parted into their class of depth, `UNKNOWN` for unknown, or
    `LAND`, and the number of the area they are in, 0 for none."""
    value = np.asarray(value)
    flagged = (value != LAND) & (value != UNKNOWN) & (value >> AREA_SHIFT > 0)
    area = np.where(flagged, value >> AREA_SHIFT, 0).astype(np.uint8)
    depth = np.where(flagged, value & ((1 << AREA_SHIFT) - 1), value)
    return np.where(flagged & (depth == 0), UNKNOWN, depth).astype(np.uint8), area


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


def values(x, y, depths, areas, breakwaters, fairways):
    """The value of each cell of `COAST_Z` on a tile, rows from the north,
    those it splits into cells of `FINEST_Z`, and their values (see
    `refined`), the cells along a fairway (see `Fairways`), or None for
    none, and those in a narrow gap between areas (see `area_gaps`), or None
    for none; or None for a tile that is all land."""
    polygons = land_polygons(x, y)
    land = land_raster(x, y, polygons)
    fine, features = fine_land(x, y, polygons, breakwaters)
    if fine.all():
        return None
    area, along = areas.raster(x, y), fairways.raster(x, y)
    value = classify(depths_of(x, y, land, depths, along))
    value[land == 1] = LAND
    if along is not None:
        area[along & (area == AREAS.index("restricted_entry") + 1)] = 0
        area[fairways.raster(x, y, FAIRWAY_STRIP) & (area == AREAS.index("no_entry") + 1)] = 0
    gaps = area_gaps(area)
    value, split, finer = refined(with_areas(value, area), fine)
    del fine
    return (*without_specks(value, split, finer, features), along, gaps)


# Metres: the width of the band along a fairway whose cells keep their own
# depths (see `Fairways`). The depth grid's points are some 115 metres apart
# and its deep ones may lie as far off the line as mapped: measured on
# passages round Rügen and in the Wadden Sea, a band of 60 metres opened
# less than this one
FAIRWAY_BAND = 300
# Metres: where the water along a fairway is nowhere shallower than this, its
# cells are merged as elsewhere, for no cruising boat needs the channel there
FAIRWAY_DEEP = 5
# Metres: the width of the strip along a fairway that is no part of an area
# of no entry: the marked way through it, or past its edge, and no more
FAIRWAY_STRIP = 60


class Fairways:
    """OpenStreetMap's fairways, waterway=fairway: the middle lines of marked
    channels, which say where a channel is, not how deep; and with them the
    middle lines of the rivers and canals that have a class of ship (CEMT) or
    are open to ships, as the channel up an estuary is mapped: the Ems to
    Emden. Where such a line runs over land it changes nothing.

    Water away from the coast is merged into cells of `DEPTH_Z`, each as
    shallow as its shallowest point, and so a channel through shoals that is
    narrower than such a cell takes the depth of the shoals beside it. In a
    band `FAIRWAY_BAND` wide along a fairway the cells are not merged, where
    their depths differ and the shallowest is less than `FAIRWAY_DEEP`: the
    channel stays as deep as the depth grid has it. There, too, a depth the
    grid interpolated close to the coast stands (see `INTERPOLATED`): the
    channel is marked, and a strait less than a kilometre wide with no
    soundings, as the Fehmarnsund, would else be shut from shore to shore.
    Nor is a fairway part of an area of restricted entry, whose edge, as it
    is drawn, often lies across the channel through it; and through an area
    of no entry a strip `FAIRWAY_STRIP` wide along it stays open, a way
    marked through or past it, as out of Greetsiel through the Leybucht."""

    def __init__(self):
        self.lines = []
        seen = set()  # (a way across two bands is in both)
        for path in sorted((AREA_FILES / "fairways").glob("*.json")) + sorted((AREA_FILES / "waterways").glob("*.json")):
            for element in json.loads(path.read_text())["elements"]:
                points = element.get("geometry") or []
                if element["id"] not in seen and len(points) >= 2:
                    seen.add(element["id"])
                    self.lines.append(shapely.LineString([(p["lon"], p["lat"]) for p in points]))
        self.tree = shapely.STRtree(self.lines)

    def raster(self, x, y, width=FAIRWAY_BAND):
        """Whether each cell of `COAST_Z` on a tile is in the band of that
        `width` along a fairway, rows from the north; or None if none is."""
        west, south, east, north = tile_box(x, y)
        found = sorted(self.tree.query(shapely.box(west, south, east, north)).tolist())
        if not found:
            return None
        to_cells, half = in_cells(x, y), width / 2 / cell_metres(COAST_Z, south, north)
        bands = [(shapely.buffer(shapely.transform(self.lines[k], to_cells), half, cap_style="flat"), 1) for k in found]
        return rasterio.features.rasterize(bands, out_shape=(PIXELS, PIXELS), transform=Affine.identity(),
                                           fill=0, all_touched=True, dtype=np.uint8).view(bool)


def depths_of(x, y, land, depths, along):
    """The depth of each cell of `COAST_Z` on a tile, rows from the north, or
    NaN for none, from the depth grid: where `land` is not, if it is to be
    relied on so close to it, as it is `along` a fairway (see `Fairways`)."""
    n = 2 ** TILE_Z
    middles = (np.arange(PIXELS) + 0.5) / PIXELS
    lats = latitude((y + middles) / n)
    lons = (x + middles) / n * 360 - 180
    lat_grid, lon_grid = np.meshgrid(lats, lons, indexing="ij")
    elevation, guessed, bare = depths.sample(lat_grid, lon_grid)
    metres = 40075016.7 * np.cos(np.radians(lat_grid)) / 2 ** COAST_Z  # (the size of a cell)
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
    # (but along a fairway the grid's own depth stands, doubtful as it is)
    unknown = doubtful & ~filled
    if along is not None:
        unknown &= ~along
    elevation[unknown] = np.nan
    return np.where(np.isnan(elevation), np.nan, np.maximum(-elevation, 0))


def refined(value, fine):
    """The values of a tile's cells of `COAST_Z` made to agree with its land in
    cells of `FINEST_Z`, `fine`; which of them are split into those, where
    land or water is narrower than `NARROW` of them and the four differ; and
    the value of each of those: land, or the water of the cell it is in, or
    of the nearest water if that cell is land.

    A cell whose four are all land is land; one whose four are all water,
    but whose middle is on land, is water, of the nearest water's value."""
    n = value.shape[0]
    lands = fine.reshape(n, 2, n, 2).sum(axis=(1, 3))
    square = np.ones((NARROW, NARROW), bool)
    narrow = ((fine == 0) & ~ndimage.binary_opening(fine == 0, square)) | ((fine == 1) & ~ndimage.binary_opening(fine == 1, square))
    split = (lands > 0) & (lands < 4) & narrow.reshape(n, 2, n, 2).any(axis=(1, 3))
    value = np.where(lands == 4, LAND, value).astype(np.uint8)
    water = value
    if ((value == LAND) & ((lands == 0) | split)).any() and (value != LAND).any():
        _, (rows, columns) = ndimage.distance_transform_edt(value == LAND, return_indices=True)
        water = value[rows, columns]
        value = np.where((lands == 0) & (value == LAND), water, value)
    finer = np.where(fine == 1, LAND, np.repeat(np.repeat(water, 2, axis=0), 2, axis=1)).astype(np.uint8)
    return value, split, finer


def without_specks(value, split, finer, features):
    """The values of `refined` with the specks of land made water (see
    `SPECK`): land in cells of `FINEST_Z`, in those of a split cell, as in
    `finer`, and in all four of a cell of `COAST_Z` that is land, in pieces
    joined at a side or a corner. Not those at the tile's edge, which may go
    on beyond it, nor any with a cell of `features` in it. A speck takes the
    value of the nearest water; a cell split for it alone is split no more."""
    n = value.shape[0]
    wide = lambda cells: np.repeat(np.repeat(cells, 2, axis=0), 2, axis=1)
    cells = np.where(wide(split), finer, wide(value))  # (the value of each cell of `FINEST_Z`)
    land = cells == LAND
    found, count = pieces(land, joined=np.ones((3, 3), bool))
    if not count or land.all():
        return value, split, finer
    small = np.bincount(found.ravel(), minlength=count + 1) <= SPECK
    small[0] = False
    for line in (found[0], found[-1], found[:, 0], found[:, -1]):
        small[np.unique(line)] = False
    small[np.unique(found[features])] = False
    if not small.any():
        return value, split, finer
    # Each speck takes the nearest water, which is next to it
    finer = finer.copy()
    gone = np.zeros(value.shape, bool)
    for piece, box in enumerate(ndimage.find_objects(found), 1):
        if box is None or not small[piece]:
            continue
        rows, columns = (slice(max(b.start - 1, 0), b.stop + 1) for b in box)
        speck = found[rows, columns] == piece
        _, (near_rows, near_columns) = ndimage.distance_transform_edt(land[rows, columns], return_indices=True)
        finer[rows, columns][speck] = cells[rows, columns][near_rows, near_columns][speck]
        at = np.nonzero(speck)
        gone[(at[0] + rows.start) // 2, (at[1] + columns.start) // 2] = True
    blocks = finer.reshape(n, 2, n, 2)
    same = (blocks == blocks[:, :1, :, :1]).all(axis=(1, 3))
    value = np.where(gone & (~split | same), blocks[:, 0, :, 0], value).astype(np.uint8)
    split = split & ~(gone & same)
    return value, split, finer


# --------------------------------------------------------------- quadtree

def leaves(value, split, finer, along, gaps, x, y):
    """The cells of a tile's quadtree, as a dict of (zoom, x, y) to their value,
    from its cells of `COAST_Z`, those of them `split` into cells of
    `FINEST_Z`, the values of these, `finer` (see `refined`), the cells
    `along` a fairway, if any, and those in narrow `gaps` between areas, if
    any.

    A cell is split while it holds both land and water, or is water coarser
    than `COARSEST_Z`, or holds water of different classes of depth above
    `DEPTH_Z`, or in different areas above `AREA_Z`, or of different values
    with a cell along a fairway among them and one shallower than
    `FAIRWAY_DEEP` or in another area, or in different areas with a cell in
    a narrow gap between areas among them, or a cell to be split;
    below those zooms, water takes the class of its shallowest point and the
    area most of it is in, the last of them if two have as much."""
    land = value == LAND
    depth, area = parts(value)
    deep = int(classify(np.array([float(FAIRWAY_DEEP)]))[0])
    found = {}

    def walk(z, cx, cy, r0, c0, size):
        block = value[r0:r0 + size, c0:c0 + size]
        lands = land[r0:r0 + size, c0:c0 + size]
        if split[r0:r0 + size, c0:c0 + size].any():
            if z == COAST_Z:
                for dy in (0, 1):
                    for dx in (0, 1):
                        found[(z + 1, 2 * cx + dx, 2 * cy + dy)] = int(finer[2 * r0 + dy, 2 * c0 + dx])
                return
        elif lands.all():
            found[(z, cx, cy)] = LAND
            return
        elif z >= COARSEST_Z:
            if not lands.any():
                if (block == block[0, 0]).all():
                    found[(z, cx, cy)] = int(block[0, 0])
                    return
                areas = area[r0:r0 + size, c0:c0 + size]
                depths = depth[r0:r0 + size, c0:c0 + size]
                lowest = depths.min()
                if (z >= DEPTH_Z and (z >= AREA_Z or (areas == areas[0, 0]).all())
                        and (gaps is None or not gaps[r0:r0 + size, c0:c0 + size].any() or (areas == areas[0, 0]).all())
                        and (along is None or not along[r0:r0 + size, c0:c0 + size].any()
                             or (lowest >= deep and (areas == areas[0, 0]).all()))):
                    counts = np.bincount(areas.ravel())
                    last = np.flatnonzero(counts == counts.max()).max()
                    found[(z, cx, cy)] = int(with_areas(np.array([lowest], np.uint8), np.array([last], np.uint8))[0])
                    return
            if z == COAST_Z:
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

# Each process's own reader of the depth grid, the areas and the breakwaters
_depths = None
_areas = None
_breakwaters = None
_fairways = None


def _start():
    global _depths, _areas, _breakwaters, _fairways
    _depths = Depths()
    _areas = Areas()
    _breakwaters = Breakwaters()
    _fairways = Fairways()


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
    got = values(x, y, _depths, _areas, _breakwaters, _fairways)
    if got is None or ((got[0] == LAND).all() and not got[1].any()):
        path.write_bytes(b"")
        return False
    found = leaves(*got, x, y)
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
    download_areas()
    print("areas: " + ", ".join(f"{count} {AREAS[number - 1]}" for number, count in sorted(Counter(n for n, _ in load_areas()).items())), flush=True)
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
        "zoom": TILE_Z, "coarsest": COARSEST_Z, "finest": FINEST_Z, "coast": COAST_Z, "depthZoom": DEPTH_Z, "areaZoom": AREA_Z,
        "depths": DEPTHS, "land": LAND, "unknown": UNKNOWN, "split": SPLIT, "areas": AREAS, "areaShift": AREA_SHIFT,
        "region": region, "tiles": [f"{x}/{y}" for x, y in sorted(kept)],
    }
    (OUT / "index.json").write_text(json.dumps(index, separators=(",", ":")) + "\n")
    cells = sum(levels.values())
    print(f"{len(kept)} tiles, {cells} cells, {total / 1e6:.1f} MB; cells by zoom: "
          + " ".join(f"{z}:{levels[z]}" for z in sorted(levels)))
    print(f"done in {time.time() - started:.0f} s")


if __name__ == "__main__":
    main()
