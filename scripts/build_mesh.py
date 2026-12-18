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


# ------------------------------------------------------------------- areas

EMODNET_WFS = "https://ows.emodnet-humanactivities.eu/wfs"
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
SEAMARKS = "^(anchorage|restricted_area|marine_farm)$"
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


def overpass(path, what, query):
    """Downloads what `query` asks Overpass for to `path`, unless it is there."""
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
                if found.get("elements") and "remark" not in found:  # (a remark tells of a timeout or error)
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
        def to_cells(coords):
            lon, lat = coords[:, 0], coords[:, 1]
            return np.column_stack([((lon + 180) / 360 * 2 ** TILE_Z - x) * PIXELS,
                                    (mercator_y(np.clip(lat, -85.06, 85.06)) * 2 ** TILE_Z - y) * PIXELS])
        shapes = [(shapely.transform(self.areas[k][1], to_cells), self.areas[k][0]) for k in hits]
        # (a cell any part of which is in an area is in it; later shapes are drawn over earlier ones)
        return rasterio.features.rasterize(shapes, out_shape=(PIXELS, PIXELS), transform=Affine.identity(),
                                           fill=0, all_touched=True, dtype=np.uint8)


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


def values(x, y, depths, areas):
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
    return with_areas(value, areas.raster(x, y))


# --------------------------------------------------------------- quadtree

def leaves(value, x, y):
    """The cells of a tile's quadtree, as a dict of (zoom, x, y) to their value.

    A cell is split while it holds both land and water, or is water coarser
    than `COARSEST_Z`, or holds water of different classes of depth, or in
    different areas, above `DEPTH_Z`; at and below that zoom, water takes the
    class of its shallowest point and the last of the areas any of it is in."""
    land = value == LAND
    depth, area = parts(value)
    found = {}

    def walk(z, cx, cy, r0, c0, size):
        block = value[r0:r0 + size, c0:c0 + size]
        lands = land[r0:r0 + size, c0:c0 + size]
        if lands.all():
            found[(z, cx, cy)] = LAND
            return
        if z >= COARSEST_Z:
            if not lands.any():
                if (block == block[0, 0]).all():
                    found[(z, cx, cy)] = int(block[0, 0])
                    return
                if z >= DEPTH_Z:
                    lowest = depth[r0:r0 + size, c0:c0 + size].min()
                    last = area[r0:r0 + size, c0:c0 + size].max()
                    found[(z, cx, cy)] = int(with_areas(np.array([lowest], np.uint8), np.array([last], np.uint8))[0])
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

# Each process's own reader of the depth grid, and the areas
_depths = None
_areas = None


def _start():
    global _depths, _areas
    _depths = Depths()
    _areas = Areas()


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
    value = values(x, y, _depths, _areas)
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
        "zoom": TILE_Z, "coarsest": COARSEST_Z, "finest": FINEST_Z, "depthZoom": DEPTH_Z,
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
