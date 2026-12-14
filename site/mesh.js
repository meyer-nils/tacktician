// The mesh the router plans on: land and depth as the cells of a quadtree on
// the Web Mercator map, small along coasts and over changing depths and large
// at sea. scripts/build_mesh.py builds it into data/mesh/, one file for each
// map tile at the index's `zoom` with any water on it.
//
// Places on the mesh are in map units: x from 0 at 180 degrees west to 1 at
// 180 east, and y from 0 at the top of the map to 1 at the bottom.

const FOLDER = new URL("./data/mesh/", import.meta.url);

// Where a latitude falls on the square Web Mercator map, from 0 at the top
export function mercator(lat) {
  const sine = Math.sin((lat * Math.PI) / 180);
  return 0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI);
}

// The latitude at a height `y` on the map
export function latitude(y) {
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
}

// The cells of a tile's quadtree, read from its file, depth first: one byte
// for each node, `split` for one cut into four, which follow north-west,
// north-east, south-west and south-east, or the cell's value. Gives each
// cell's zoom, x and y on the map at that zoom, and value; and the tree, one
// number for each node: for a node cut in four, where its four children
// start, in the order above, or for a cell, -1 less its number.
export function decode(bytes, zoom, x, y, split = 255) {
  const count = bytes.reduce((leaves, byte) => leaves + (byte === split ? 0 : 1), 0);
  const cells = { z: new Uint8Array(count), x: new Uint32Array(count), y: new Uint32Array(count), value: new Uint8Array(count) };
  const tree = new Int32Array(bytes.length);
  // The nodes still to be read, last first: where each goes in the tree, and its place
  const stack = [[0, zoom, x, y]];
  let free = 1, leaf = 0;
  for (const byte of bytes) {
    const [slot, z, cx, cy] = stack.pop();
    if (byte === split) {
      const first = free;
      free += 4;
      tree[slot] = first;
      // (pushed so that north-west comes off first)
      stack.push([first + 3, z + 1, 2 * cx + 1, 2 * cy + 1], [first + 2, z + 1, 2 * cx, 2 * cy + 1],
        [first + 1, z + 1, 2 * cx + 1, 2 * cy], [first, z + 1, 2 * cx, 2 * cy]);
      continue;
    }
    tree[slot] = -1 - leaf;
    cells.z[leaf] = z;
    cells.x[leaf] = cx;
    cells.y[leaf] = cy;
    cells.value[leaf] = byte;
    leaf++;
  }
  return { ...cells, tree };
}

let index = null;

// What the mesh covers, and the values its cells take
export function meshIndex() {
  index ??= fetch(new URL("index.json", FOLDER)).then((response) => {
    if (!response.ok) throw new Error("No mesh here.");
    return response.json();
  }).then((found) => ({ ...found, have: new Set(found.tiles) }));
  index.catch(() => (index = null)); // (to be asked again)
  return index;
}

const tiles = new Map();

// The cells of the tile at the index's zoom, `x` and `y`, or null where the
// mesh has none, being all land or outside it
export async function meshTile(x, y) {
  const { zoom, have, split } = await meshIndex();
  const key = `${x}/${y}`;
  if (!have.has(key)) return null;
  if (!tiles.has(key)) {
    tiles.set(key, fetch(new URL(`${key}.bin`, FOLDER))
      .then((response) => {
        if (!response.ok) throw new Error(`mesh tile ${key}: ${response.status}`);
        return response.arrayBuffer();
      })
      .then((buffer) => decode(new Uint8Array(buffer), zoom, x, y, split)));
    tiles.get(key).catch(() => tiles.delete(key));
  }
  return tiles.get(key);
}

// The mesh over a `[west, south, east, north]` box, or null if the mesh does
// not cover all of it
export async function loadMesh([west, south, east, north]) {
  const found = await meshIndex().catch(() => null);
  if (!found) return null;
  const [w, s, e, n] = found.region;
  if (west < w || south < s || east > e || north > n) return null;
  const size = 2 ** found.zoom;
  const x0 = Math.floor(((west + 180) / 360) * size), x1 = Math.floor(((east + 180) / 360) * size);
  const y0 = Math.floor(mercator(north) * size), y1 = Math.floor(mercator(south) * size);
  const wanted = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) wanted.push([x, y]);
  const loaded = await Promise.all(wanted.map(([x, y]) => meshTile(x, y)));
  return new Mesh(found, wanted.map(([x, y], k) => [x, y, loaded[k]]));
}

// The cells of some tiles of the mesh, numbered one after the other; a tile
// given no cells is all land
export class Mesh {
  constructor(found, given) {
    this.zoom = found.zoom;
    this.depths = found.depths;
    this.land = found.land;
    this.unknown = found.unknown;
    const count = given.reduce((sum, [, , cells]) => sum + (cells ? cells.z.length : 0), 0);
    this.count = count;
    this.z = new Uint8Array(count);
    this.x = new Uint32Array(count);
    this.y = new Uint32Array(count);
    this.value = new Uint8Array(count);
    this.trees = new Map(); // by tile: its tree, and the number of its first cell
    let base = 0;
    for (const [x, y, cells] of given) {
      if (!cells) continue;
      this.z.set(cells.z, base);
      this.x.set(cells.x, base);
      this.y.set(cells.y, base);
      this.value.set(cells.value, base);
      this.trees.set(x * 65536 + y, [cells.tree, base]);
      base += cells.z.length;
    }
  }

  // The number of the cell at a place, or -1 where there is none: on a tile
  // that is all land, or one not loaded
  at(px, py) {
    const size = 2 ** this.zoom, tx = Math.floor(px * size), ty = Math.floor(py * size);
    const found = this.trees.get(tx * 65536 + ty);
    if (!found) return -1;
    const [tree, base] = found;
    let node = 0;
    for (let scale = size * 2; tree[node] >= 0; scale *= 2) {
      node = tree[node] + 2 * (Math.floor(py * scale) & 1) + (Math.floor(px * scale) & 1);
    }
    return base - 1 - tree[node];
  }

  // The side of a cell, and its north-west corner and middle, in map units
  side(cell) {
    return 2 ** -this.z[cell];
  }

  middle(cell) {
    const side = this.side(cell);
    return [(this.x[cell] + 0.5) * side, (this.y[cell] + 0.5) * side];
  }

  // Every cell within a box of map units, as numbers
  within(left, top, right, bottom) {
    const size = 2 ** this.zoom, found = [];
    for (let ty = Math.floor(top * size); ty <= Math.floor(bottom * size); ty++) {
      for (let tx = Math.floor(left * size); tx <= Math.floor(right * size); tx++) {
        const tile = this.trees.get(tx * 65536 + ty);
        if (!tile) continue;
        const [tree, base] = tile;
        // Down the tree, into the nodes that reach into the box
        const stack = [[0, this.zoom, tx, ty]];
        while (stack.length) {
          const [node, z, x, y] = stack.pop();
          const side = 2 ** -z;
          if (x * side > right || (x + 1) * side < left || y * side > bottom || (y + 1) * side < top) continue;
          if (tree[node] < 0) {
            found.push(base - 1 - tree[node]);
            continue;
          }
          for (let k = 0; k < 4; k++) stack.push([tree[node] + k, z + 1, 2 * x + (k & 1), 2 * y + (k >> 1)]);
        }
      }
    }
    return found;
  }

  // The cells touching a cell, along a side or at a corner
  around(cell) {
    const side = this.side(cell), left = this.x[cell] * side, top = this.y[cell] * side, e = side * 1e-6;
    return this.within(left - e, top - e, left + side + e, top + side + e).filter((other) => other !== cell);
  }

  // Whether a straight line on the map, from one place to another, stays on
  // cells that `ok(cell)` says the boat may sail: through each cell it crosses
  // in turn, to where it leaves it
  clear(ax, ay, bx, by, ok) {
    const dx = bx - ax, dy = by - ay;
    let t = 0;
    for (let steps = 0; steps < 100000; steps++) {
      const px = ax + dx * t, py = ay + dy * t, cell = this.at(px, py);
      if (cell < 0 || !ok(cell)) return false;
      // Where the line leaves this cell
      const side = this.side(cell), left = this.x[cell] * side, top = this.y[cell] * side;
      const tx = dx > 0 ? (left + side - ax) / dx : dx < 0 ? (left - ax) / dx : Infinity;
      const ty = dy > 0 ? (top + side - ay) / dy : dy < 0 ? (top - ay) / dy : Infinity;
      const out = Math.min(tx, ty);
      if (out >= 1) return true;
      // Through a corner, not between two cells that meet there and may
      // both be land: one of them must be water
      if (Math.abs(tx - ty) < 1e-9) {
        const cx = ax + dx * out, cy = ay + dy * out, e = 1e-12, sx = Math.sign(dx), sy = Math.sign(dy);
        const one = this.at(cx + sx * e, cy - sy * e), other = this.at(cx - sx * e, cy + sy * e);
        if (!(one >= 0 && ok(one)) && !(other >= 0 && ok(other))) return false;
      }
      // (just past the edge, by a fraction of the finest cell)
      t = Math.max(out, t) + 1e-12 / Math.hypot(dx, dy);
    }
    return false;
  }
}

// The mesh as a search sees it: its cells of water coarser than zoom `finest`
// split, over the whole of any that reaches into a box of map units, into
// cells of that zoom. A cell of the mesh keeps its number; the cells it is
// split into are numbered after the mesh's.
export class Refined {
  constructor(mesh, finest, [left, top, right, bottom]) {
    this.mesh = mesh;
    this.zoom = mesh.zoom;
    this.depths = mesh.depths;
    this.land = mesh.land;
    this.unknown = mesh.unknown;
    this.finest = finest;
    this.split = new Map(); // by the mesh's cell: the number of the first of the cells it is split into
    let added = 0;
    for (const cell of mesh.within(left, top, right, bottom)) {
      if (mesh.z[cell] >= finest || mesh.value[cell] === mesh.land) continue;
      this.split.set(cell, mesh.count + added);
      added += 4 ** (finest - mesh.z[cell]);
    }
    this.count = mesh.count + added;
    this.z = new Uint8Array(this.count);
    this.x = new Uint32Array(this.count);
    this.y = new Uint32Array(this.count);
    this.value = new Uint8Array(this.count);
    this.z.set(mesh.z);
    this.x.set(mesh.x);
    this.y.set(mesh.y);
    this.value.set(mesh.value);
    // A cell split is numbered row by row from its north-west corner
    for (const [cell, first] of this.split) {
      const across = 2 ** (finest - mesh.z[cell]), x0 = mesh.x[cell] * across, y0 = mesh.y[cell] * across;
      for (let k = 0; k < across * across; k++) {
        this.z[first + k] = finest;
        this.x[first + k] = x0 + (k % across);
        this.y[first + k] = y0 + Math.floor(k / across);
        this.value[first + k] = mesh.value[cell];
      }
    }
  }

  at(px, py) {
    const cell = this.mesh.at(px, py), first = this.split.get(cell);
    if (first === undefined) return cell;
    const across = 2 ** (this.finest - this.mesh.z[cell]), scale = 2 ** this.finest;
    const fx = Math.floor(px * scale) - this.mesh.x[cell] * across, fy = Math.floor(py * scale) - this.mesh.y[cell] * across;
    return first + Math.min(Math.max(fy, 0), across - 1) * across + Math.min(Math.max(fx, 0), across - 1);
  }

  within(left, top, right, bottom) {
    const found = [], scale = 2 ** this.finest;
    for (const cell of this.mesh.within(left, top, right, bottom)) {
      const first = this.split.get(cell);
      if (first === undefined) {
        found.push(cell);
        continue;
      }
      const across = 2 ** (this.finest - this.mesh.z[cell]), x0 = this.mesh.x[cell] * across, y0 = this.mesh.y[cell] * across;
      const fx0 = Math.max(Math.floor(left * scale) - x0, 0), fx1 = Math.min(Math.floor(right * scale) - x0, across - 1);
      const fy0 = Math.max(Math.floor(top * scale) - y0, 0), fy1 = Math.min(Math.floor(bottom * scale) - y0, across - 1);
      for (let fy = fy0; fy <= fy1; fy++) for (let fx = fx0; fx <= fx1; fx++) found.push(first + fy * across + fx);
    }
    return found;
  }
}
for (const name of ["side", "middle", "around", "clear"]) Refined.prototype[name] = Mesh.prototype[name];
