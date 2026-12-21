"""Build the coarse level of the mesh: how its water hangs together, for
planning a long passage before the mesh itself is read.

    uv run scripts/build_links.py

It reads the mesh that scripts/build_mesh.py wrote into site/data/mesh/ and
writes site/data/mesh/links.bin beside it. It reads the mesh in cells of zoom
`CELLS_Z`, those finer merged into them, as water if any of them is. The map
is cut into nodes, squares
at zoom `NODE_Z`. A node's openings are the runs of water of known depth along
its four edges; two of them are linked if water joins them inside the node,
with the deepest class of depth that gets from one to the other, and the
length of the way between their middles in hundredths of a nautical mile.
That way is measured on the node's water pooled `POOL` cells to one, any
water in them counting: it is a little short where the water is narrow.

The file, all numbers little-endian: the count of nodes as four bytes, then
for each node its x and y at zoom `NODE_Z`, the count of its openings and of
its links, two bytes each; each opening as its edge (0 north, 1 south, 2
west, 3 east) in one byte and where it starts and ends along it, in finest
cells from the node's north-west corner, two bytes each; each link as its
two openings' numbers, two bytes each, the class in one byte, the length in
two, and `VIA` places evenly along the way between them, each as a row and a
column of the node's pooled cells, one byte each.
"""

import json
import math
import struct
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from scipy import ndimage
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra

MESH = Path(__file__).resolve().parent.parent / "site" / "data" / "mesh"
WORKERS = 6
NODE_Z = 9  # the zoom of the nodes: some 21 nautical miles across at 60 degrees north
CELLS_Z = 19  # the zoom of the cells the links are measured in (as in site/mesh.js)
POOL = 8  # such cells to one, each way, where the ways between openings are measured
VIA = 6  # places kept along each such way


def raster(index, x, y):
    """A tile's cells as an array of the values of its cells of `CELLS_Z`,
    rows from the north: the class of depth, or land or unknown, without the
    area a cell is in (see scripts/build_mesh.py), as the router reads them.
    A cell of the mesh finer than that is merged with the others in its cell:
    the deepest water of known depth in them, or else unknown, or else land."""
    size = 2 ** (index["finest"] - index["zoom"])
    data = (MESH / str(x) / f"{y}.bin").read_bytes()
    out = np.empty((size, size), np.uint8)
    stack = [(size, 0, 0)]  # the side of a node in finest cells, and its row and column
    for value in data:
        side, row, column = stack.pop()
        if value == index["split"]:
            half = side // 2
            stack += [(half, row + half, column + half), (half, row + half, column), (half, row, column + half), (half, row, column)]
        else:
            out[row:row + side, column:column + side] = value
    shift = index.get("areaShift")
    if shift:
        flagged = (out != index["land"]) & (out != index["unknown"]) & (out >> shift > 0)
        depth = out & ((1 << shift) - 1)
        out = np.where(flagged, np.where(depth == 0, index["unknown"], depth), out).astype(np.uint8)
    while out.shape[0] > 2 ** (CELLS_Z - index["zoom"]):
        n = out.shape[0] // 2
        four = out.reshape(n, 2, n, 2)
        known = (four != index["land"]) & (four != index["unknown"])
        out = np.where(known.any(axis=(1, 3)), np.where(known, four, 0).max(axis=(1, 3)),
                       np.where((four == index["unknown"]).any(axis=(1, 3)), index["unknown"], index["land"])).astype(np.uint8)
    return out


def runs(line):
    """The runs of True along a line, as (start, end) pairs."""
    steps = np.diff(np.concatenate(([0], line.astype(np.int8), [0])))
    return list(zip(np.nonzero(steps == 1)[0].tolist(), np.nonzero(steps == -1)[0].tolist()))


def pooled(known, miles):
    """A node's water pooled, as a graph of its pooled cells joined eight ways, in miles."""
    k = known.shape[0] // POOL
    water = known.reshape(k, POOL, k, POOL).any(axis=(1, 3))
    number = np.arange(k * k).reshape(k, k)
    rows, columns, lengths = [], [], []
    for dy, dx, length in ((0, 1, 1), (1, 0, 1), (1, 1, math.sqrt(2)), (1, -1, math.sqrt(2))):
        a = (slice(0, k - dy), slice(max(0, -dx), k - max(0, dx)))
        b = (slice(dy, k), slice(max(0, dx), k + min(0, dx)))
        both = water[a] & water[b]
        rows.append(number[a][both])
        columns.append(number[b][both])
        lengths.append(np.full(both.sum(), length * miles * POOL))
    return coo_matrix((np.concatenate(lengths), (np.concatenate(rows), np.concatenate(columns))), shape=(k * k, k * k)).tocsr()


def node(values, index, miles):
    """A node's openings and links, as bytes, or None if it has no water on its edges."""
    known = (values != index["land"]) & (values != index["unknown"])
    n = values.shape[0]
    edges = [(known[0, :], lambda k: (0, k)), (known[n - 1, :], lambda k: (n - 1, k)), (known[:, 0], lambda k: (k, 0)), (known[:, n - 1], lambda k: (k, n - 1))]
    openings = [(edge, start, end, [at(k) for k in range(start, end)], at((start + end) // 2))
                for edge, (line, at) in enumerate(edges) for start, end in runs(line)]
    if not openings:
        return None
    deepest = np.zeros((len(openings), len(openings)), np.uint8)
    for depth in np.unique(values[known]):  # (from the shallowest class up)
        label, _ = ndimage.label(known & (values >= depth))
        groups = [set(int(label[cell]) for cell in cells) - {0} for _, _, _, cells, _ in openings]
        for i in range(len(openings)):
            for j in range(i):
                if groups[i] & groups[j]:
                    deepest[i, j] = depth
    graph, k = pooled(known, miles), n // POOL
    middles = [(row // POOL) * k + column // POOL for _, _, _, _, (row, column) in openings]
    links = []
    for i in range(len(openings)):
        others = [j for j in range(i) if deepest[i, j]]
        if not others:
            continue
        away, before = dijkstra(graph, directed=False, indices=middles[i], return_predecessors=True)
        for j in others:
            length = away[middles[j]]
            if math.isfinite(length):
                way = [middles[j]]
                while before[way[-1]] >= 0:
                    way.append(before[way[-1]])
            else:  # (joined only cell to cell at a corner, which the pooled graph may miss)
                (r1, c1), (r2, c2) = openings[i][4], openings[j][4]
                length = 1.5 * math.hypot(r1 - r2, c1 - c2) * miles
                way = [middles[j], middles[i]]
            # (the way itself, at `VIA` places evenly along it: a row and a column of pooled cells each)
            via = [way[round(f * (len(way) - 1) / (VIA + 1))] for f in range(1, VIA + 1)]
            links.append((i, j, int(deepest[i, j]), min(round(length * 100), 65535), *(part for cell in via for part in divmod(cell, k))))
    out = bytearray()
    for edge, start, end, _, _ in openings:
        out += struct.pack("<BHH", edge, start, end)
    for link in links:
        out += struct.pack(f"<HHBH{2 * VIA}B", *link)
    return len(openings), len(links), bytes(out)


def tile(args):
    """The nodes of a tile with water on their edges: (x, y, openings, links, bytes) each."""
    index, x, y = args
    values = raster(index, x, y)
    across = 2 ** (NODE_Z - index["zoom"])
    side = values.shape[0] // across
    found = []
    for row in range(across):
        latitude = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y * across + row + 0.5) / 2 ** NODE_Z))))
        miles = 21600 * math.cos(math.radians(latitude)) / 2 ** CELLS_Z  # (a cell)
        for column in range(across):
            got = node(values[row * side:(row + 1) * side, column * side:(column + 1) * side], index, miles)
            if got:
                found.append((x * across + column, y * across + row, *got))
    return found


def main():
    started = time.time()
    index = json.loads((MESH / "index.json").read_text())
    tiles = [(index, *map(int, name.split("/"))) for name in index["tiles"]]
    nodes = []
    with ProcessPoolExecutor(WORKERS) as pool:
        for k, found in enumerate(pool.map(tile, tiles, chunksize=2), 1):
            nodes += found
            if k % 100 == 0 or k == len(tiles):
                print(f"{k}/{len(tiles)} tiles, {time.time() - started:.0f} s", flush=True)
    out = bytearray(struct.pack("<I", len(nodes)))
    for x, y, openings, links, data in sorted(nodes):
        out += struct.pack("<HHHH", x, y, openings, links) + data
    (MESH / "links.bin").write_bytes(out)
    print(f"{len(nodes)} nodes, {sum(n[2] for n in nodes)} openings, {sum(n[3] for n in nodes)} links, {len(out) / 1e6:.2f} MB; done in {time.time() - started:.0f} s")


if __name__ == "__main__":
    main()
