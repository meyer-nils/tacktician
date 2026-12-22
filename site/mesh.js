// The mesh the router plans on: land and depth as the cells of a quadtree on
// the Web Mercator map, small along coasts and over changing depths and large
// at sea. scripts/build_mesh.py builds it into data/mesh/, one file for each
// map tile at the index's `zoom` with any water on it.
//
// Places on the mesh are in map units: x from 0 at 180 degrees west to 1 at
// 180 east, and y from 0 at the top of the map to 1 at the bottom.

const FOLDER = new URL("./data/mesh/", import.meta.url);

// The side of a cell at each zoom, in map units
const SIDES = Float64Array.from({ length: 32 }, (_, zoom) => 2 ** -zoom);
// Places are looked up as whole numbers of this many to the map's width
const FINE = 30;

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
// cell's zoom, x and y on the map at that zoom, value, and area; and the
// tree, one number for each node: for a node cut in four, where its four
// children start, in the order above, or for a cell, -1 less its number.
//
// Water in one of the areas the index lists, as a wind farm, has the area's
// number `shift` bits up in its byte and its class of depth below, 0 for
// unknown depth. The value given is the class alone, or `unknown`, as for
// water in no area, and the area apart, as bits: bit k set for water in area
// k, numbered from 1, and bit 0 for water in none; none for land. A cell read
// as one where the mesh has several has the bits of all their water.
//
// With `fine(z, x, y)` given, a node it refuses is not cut in four but read
// as one cell, `merged`: not 0 there, but what it hides, 255 for land or
// water of unknown depth and else the class of its shallowest water. It is then of the worst there is in it: land if it
// holds any, else of unknown depth if it holds any such water, else as deep
// as its shallowest; or with `best`, of the best: as deep as its deepest
// water of known depth, else of unknown depth if it holds any water. The
// values `land` and `unknown` are then needed.
//
// With a class of depth `deep` given, a node that holds only water of that
// class or deeper, all in the same areas, is read as one cell too, of its
// shallowest: a boat that
// needs no more has the same water there, in fewer and larger cells. The
// mesh is cut finer than that needs, for every boat and for an even run of
// cell sizes; a search has less to go through without.
export function decode(bytes, zoom, x, y, split = 255, fine = null, best = false, land = 0, unknown = 254, deep = 0, shift = 5) {
  if (deep) fine ??= () => true;
  // (a byte's area, and its value without it)
  const areaOf = (byte) => (byte === split || byte === unknown || byte === land ? 0 : byte >> shift);
  const plain = (byte) => (areaOf(byte) ? byte & ((1 << shift) - 1) || unknown : byte);
  const bits = (byte) => (byte === land || byte === split ? 0 : 1 << areaOf(byte));
  const count = bytes.reduce((leaves, byte) => leaves + (byte === split ? 0 : 1), 0);
  // (read with `fine`, a tile may come to a small part of its cells: it is
  // read into room kept from one tile to the next, and what there is of it
  // copied out)
  if (fine && room.tree.length < bytes.length) {
    const most = bytes.length; // (no tile has more cells than bytes)
    room = { z: new Uint8Array(most), x: new Uint32Array(most), y: new Uint32Array(most), value: new Uint8Array(most), merged: new Uint8Array(most), area: new Uint8Array(most), tree: new Int32Array(most) };
  }
  let cells = fine
    ? { z: room.z, x: room.x, y: room.y, value: room.value, merged: room.merged, area: room.area }
    : { z: new Uint8Array(count), x: new Uint32Array(count), y: new Uint32Array(count), value: new Uint8Array(count), merged: new Uint8Array(count), area: new Uint8Array(count) };
  let tree = fine ? room.tree : new Int32Array(bytes.length);
  // The nodes still to be read, last first, four numbers each: where it
  // goes in the tree, and its place
  let stack = new Int32Array(4 * 256), top = 4, free = 1, leaf = 0;
  stack.set([0, zoom, x, y]);
  for (let at = 0; at < bytes.length; at++) {
    let byte = plain(bytes[at]), area = bits(bytes[at]);
    top -= 4;
    const slot = stack[top], z = stack[top + 1], cx = stack[top + 2], cy = stack[top + 3];
    let merge = byte === split && fine && !fine(z, cx, cy);
    let hides = 0;
    if (!merge && deep && byte === split) {
      // Water that is all `deep` or deeper, with no land in it and all in
      // the same areas, is read as one cell
      let shallowest = 255, to = at, same = -1;
      for (let open = 4; open > 0 && shallowest > 0;) {
        const raw = bytes[++to], below = plain(raw);
        if (below === split) open += 3;
        else {
          open--;
          if (same < 0) same = bits(raw);
          if (below === land || below === unknown || below < deep || bits(raw) !== same) shallowest = 0;
          else if (below < shallowest) shallowest = below;
        }
      }
      if (shallowest > 0) [at, byte, hides, merge, area] = [to, shallowest, shallowest, true, same];
    } else if (merge) {
      // All that is below it, read through to its end
      let shallowest = 255, deepest = -1, anyLand = false, anyUnknown = false;
      for (let open = 4; open > 0;) {
        const raw = bytes[++at], below = plain(raw);
        if (below === split) open += 3;
        else {
          open--;
          area |= bits(raw);
          if (below === land) anyLand = true;
          else if (below === unknown) anyUnknown = true;
          else {
            if (below < shallowest) shallowest = below;
            if (below > deepest) deepest = below;
          }
        }
      }
      // (what the one cell hides: 255 for land or water of unknown depth, else its shallowest water)
      hides = anyLand || anyUnknown ? 255 : shallowest;
      if (best) byte = deepest >= 0 ? deepest : anyUnknown ? unknown : land;
      else byte = anyLand ? land : anyUnknown ? unknown : shallowest;
    }
    if (byte === split) {
      const first = free;
      free += 4;
      tree[slot] = first;
      if (top + 16 > stack.length) {
        const more = new Int32Array(stack.length * 2);
        more.set(stack);
        stack = more;
      }
      // (pushed so that north-west comes off first)
      for (let k = 3; k >= 0; k--, top += 4) {
        stack[top] = first + k;
        stack[top + 1] = z + 1;
        stack[top + 2] = 2 * cx + (k & 1);
        stack[top + 3] = 2 * cy + (k >> 1);
      }
      continue;
    }
    tree[slot] = -1 - leaf;
    cells.z[leaf] = z;
    cells.x[leaf] = cx;
    cells.y[leaf] = cy;
    cells.value[leaf] = byte;
    cells.merged[leaf] = merge ? hides : 0;
    cells.area[leaf] = area;
    leaf++;
  }
  if (fine) {
    cells = Object.fromEntries(Object.entries(cells).map(([key, list]) => [key, list.slice(0, leaf)]));
    tree = tree.slice(0, free);
  }
  return { ...cells, tree };
}
let room = { tree: new Int32Array(0) };

// How fine the mesh is read, as `decode` asks, where only the water near
// some `places`, each `[x, y]` in map units, matters: in full within `full`
// miles of any of them, and further off in cells no smaller than their
// distance from the nearest over `share`. A long passage has no use for every
// rock of a coast it passes a hundred miles off, and could not hold them all.
export function detail(places, full, share) {
  return (z, x, y) => {
    const side = SIDES[z], mx = (x + 0.5) * side, my = (y + 0.5) * side;
    const miles = (21600 * side) / Math.cosh(Math.PI * (1 - 2 * my)); // (the node's side at its latitude)
    let away = Infinity;
    for (const [px, py] of places) away = Math.min(away, Math.hypot(mx - px, my - py));
    // (from its nearest point, at the least, and for the cells it would be cut into)
    const off = (away / side - 0.71) * miles;
    return off <= full || miles / 2 >= off / share;
  };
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

// The coarse level of the mesh, which scripts/build_links.py builds: how its
// water hangs together. The map is cut into nodes, squares at zoom `LINK_Z`;
// a node's openings are the runs of water of known depth along its edges,
// and two are linked if water joins them inside it. Gives, by the number of
// an opening: its `lat` and `lon`, at its middle; and its links, those of
// opening `i` from `first[i]` up to `first[i + 1]`: the opening each leads
// `to`, the deepest `depth` class that passes (255 across the edge two nodes
// share, where any does), its length in `miles`, and its `way`: the number
// of the `VIA` places along it, each a latitude and a longitude in `via`,
// or -1. And `openingsOf`, a Map
// from a node's `x + "/" + y` to the numbers of its openings.
const LINK_Z = 9, VIA = 6, POOL = 8, CELLS_Z = 19; // (as in scripts/build_links.py)
let links = null;
export function meshLinks() {
  links ??= Promise.all([meshIndex(), fetch(new URL("links.bin", FOLDER)).then((response) => {
    if (!response.ok) throw new Error("No links here.");
    return response.arrayBuffer();
  })]).then(([, buffer]) => readLinks(buffer, 2 ** (CELLS_Z - LINK_Z)));
  links.catch(() => (links = null)); // (to be asked again)
  return links;
}

// The links as `meshLinks` gives them, from the file's bytes (see
// scripts/build_links.py for their layout); a node is `side` of its cells across
export function readLinks(buffer, side) {
  const data = new DataView(buffer), nodes = data.getUint32(0, true), across = 2 ** LINK_Z;
  const lat = [], lon = [], from = [], to = [], depth = [], miles = [], way = [], via = [], openingsOf = new Map(), seams = new Map();
  let at = 4;
  for (let n = 0; n < nodes; n++) {
    const x = data.getUint16(at, true), y = data.getUint16(at + 2, true), openings = data.getUint16(at + 4, true), count = data.getUint16(at + 6, true);
    at += 8;
    const base = lat.length;
    openingsOf.set(`${x}/${y}`, Array.from({ length: openings }, (_, k) => base + k));
    for (let k = 0; k < openings; k++, at += 5) {
      const edge = data.getUint8(at), start = data.getUint16(at + 1, true), end = data.getUint16(at + 3, true), middle = (start + end) / 2;
      // Where it is on the map, in its cells: along a line running east (0) or south (1)
      const gx = x * side + (edge < 2 ? middle : edge === 2 ? 0 : side), gy = y * side + (edge >= 2 ? middle : edge === 0 ? 0 : side);
      lat.push(latitude(gy / (across * side)));
      lon.push((gx / (across * side)) * 360 - 180);
      const seam = edge < 2 ? `0/${gy}` : `1/${gx}`, along = (edge < 2 ? x : y) * side;
      if (!seams.has(seam)) seams.set(seam, []);
      seams.get(seam).push([along + start, along + end, base + k, n]);
    }
    for (let k = 0; k < count; k++, at += 7 + 2 * VIA) {
      const a = base + data.getUint16(at, true), b = base + data.getUint16(at + 2, true), d = data.getUint8(at + 4), length = data.getUint16(at + 5, true) / 100;
      from.push(a, b);
      to.push(b, a);
      depth.push(d, d);
      miles.push(length, length);
      way.push(via.length / (2 * VIA), via.length / (2 * VIA));
      for (let v = 0; v < VIA; v++) {
        const row = data.getUint8(at + 7 + 2 * v), column = data.getUint8(at + 8 + 2 * v);
        via.push(latitude((y * side + (row + 0.5) * POOL) / (across * side)), ((x * side + (column + 0.5) * POOL) / (across * side)) * 360 - 180);
      }
    }
  }
  // Across an edge: the openings of the two nodes it parts that overlap along it
  for (const group of seams.values()) {
    group.sort((a, b) => a[0] - b[0]);
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length && group[j][0] < group[i][1]; j++) {
        if (group[i][3] === group[j][3]) continue;
        from.push(group[i][2], group[j][2]);
        to.push(group[j][2], group[i][2]);
        depth.push(255, 255);
        miles.push(0, 0);
        way.push(-1, -1);
      }
    }
  }
  // (the links in the order of the openings they leave)
  const order = Uint32Array.from(from.keys()).sort((a, b) => from[a] - from[b]);
  const first = new Uint32Array(lat.length + 1);
  for (const opening of from) first[opening + 1]++;
  for (let i = 0; i < lat.length; i++) first[i + 1] += first[i];
  return {
    zoom: LINK_Z, lat: Float64Array.from(lat), lon: Float64Array.from(lon), first, openingsOf,
    to: Uint32Array.from(order, (k) => to[k]), depth: Uint8Array.from(order, (k) => depth[k]), miles: Float32Array.from(order, (k) => miles[k]),
    way: Int32Array.from(order, (k) => way[k]), via: Float32Array.from(via), VIA,
  };
}

const tiles = new Map();

// The bytes of the tile at the index's zoom, `x` and `y`, its quadtree as
// written (see scripts/build_mesh.py), or null where the mesh has none. The
// file is fetched once and kept.
export async function meshBytes(x, y) {
  const { have } = await meshIndex();
  const key = `${x}/${y}`;
  if (!have.has(key)) return null;
  if (!tiles.has(key)) {
    tiles.set(key, fetch(new URL(`${key}.bin`, FOLDER))
      .then((response) => {
        if (!response.ok) throw new Error(`mesh tile ${key}: ${response.status}`);
        return response.arrayBuffer();
      })
      .then((buffer) => new Uint8Array(buffer)));
    tiles.get(key).catch(() => tiles.delete(key));
  }
  return tiles.get(key);
}

// The cells of the tile at the index's zoom, `x` and `y`, or null where the
// mesh has none, being all land or outside it; as fine as `fine` allows, if
// given, and merged for the `best` or the worst (see `decode`). The tile's
// file is fetched once and kept. (`deep` as for `decode`.)
export async function meshTile(x, y, fine = null, best = false, deep = 0) {
  const { zoom, split, land, unknown, areaShift } = await meshIndex();
  const bytes = await meshBytes(x, y);
  return bytes && decode(bytes, zoom, x, y, split, fine, best, land, unknown, deep, areaShift);
}

// The mesh over a `[west, south, east, north]` box, or null if the mesh does
// not cover all of it. With `near` given, `{ places, full, share, best, deep }`,
// it is fine only near those `[lat, lon]` places, if any are given, and water
// all of the class `deep` or deeper is in larger cells (see `detail` and `decode`).
export async function loadMesh([west, south, east, north], near = null) {
  const found = await meshIndex().catch(() => null);
  if (!found) return null;
  const [w, s, e, n] = found.region;
  if (west < w || south < s || east > e || north > n) return null;
  const size = 2 ** found.zoom;
  const x0 = Math.floor(((west + 180) / 360) * size), x1 = Math.floor(((east + 180) / 360) * size);
  const y0 = Math.floor(mercator(north) * size), y1 = Math.floor(mercator(south) * size);
  const wanted = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) wanted.push([x, y]);
  // (for each tile, only the places that can be the nearest to any of it)
  const places = near?.places && near.places.map(([lat, lon]) => [(lon + 180) / 360, mercator(lat)]);
  const fineOn = (x, y) => {
    if (!places) return null;
    const mx = (x + 0.5) / size, my = (y + 0.5) / size, reach = 1.5 / size;
    const nearest = places.reduce((least, [px, py]) => Math.min(least, Math.hypot(mx - px, my - py)), Infinity);
    return detail(places.filter(([px, py]) => Math.hypot(mx - px, my - py) <= nearest + reach), near.full, near.share);
  };
  const loaded = await Promise.all(wanted.map(([x, y]) => meshTile(x, y, fineOn(x, y), near?.best, near?.deep)));
  return new Mesh(found, wanted.map(([x, y], k) => [x, y, loaded[k]]), Boolean(places && near.best));
}

// The mesh as it is, in full, on the tiles that some `[lat, lon]` places are
// on: for the page, to read the depths along a route as the router has them
export async function meshOver(places) {
  const found = await meshIndex(), size = 2 ** found.zoom, tiles = new Map();
  for (const [lat, lon] of places) {
    const x = Math.floor(((lon + 180) / 360) * size), y = Math.floor(mercator(lat) * size);
    tiles.set(`${x}/${y}`, [x, y]);
  }
  const wanted = [...tiles.values()], loaded = await Promise.all(wanted.map(([x, y]) => meshTile(x, y)));
  return new Mesh(found, wanted.map(([x, y], k) => [x, y, loaded[k]]));
}

// The cells of some tiles of the mesh, numbered one after the other; a tile
// given no cells is all land. Read for the `best` (see `decode`), a cell
// merged of several is as good as the best water in it, areas too.
export class Mesh {
  constructor(found, given, best = false) {
    this.best = best;
    this.zoom = found.zoom;
    this.finest = found.finest ?? 22; // the zoom of its finest cells
    this.coast = found.coast ?? this.finest; // and of its coasts, but where they have features finer than that
    this.depths = found.depths;
    this.land = found.land;
    this.unknown = found.unknown;
    const count = given.reduce((sum, [, , cells]) => sum + (cells ? cells.z.length : 0), 0);
    this.count = count;
    this.z = new Uint8Array(count);
    this.x = new Uint32Array(count);
    this.y = new Uint32Array(count);
    this.value = new Uint8Array(count);
    this.merged = new Uint8Array(count); // not 0 for a cell read as one where the mesh has several (see `decode`)
    this.area = new Uint8Array(count); // the areas a cell's water is in, as bits (see `decode`)
    this.areas = found.areas ?? []; // their names, from number 1
    // The tiles, row by row over the box of the map they lie in: each one's
    // tree, or null, and the number of its first cell
    this.left = Math.min(...given.map(([x]) => x));
    this.top = Math.min(...given.map(([, y]) => y));
    this.wide = Math.max(...given.map(([x]) => x)) - this.left + 1;
    this.high = Math.max(...given.map(([, y]) => y)) - this.top + 1;
    this.trees = new Array(this.wide * this.high).fill(null);
    this.bases = new Int32Array(this.wide * this.high);
    this.stack = new Int32Array(4 * 128); // (for `within`)
    let base = 0;
    for (const [x, y, cells] of given) {
      if (!cells) continue;
      this.z.set(cells.z, base);
      this.x.set(cells.x, base);
      this.y.set(cells.y, base);
      this.value.set(cells.value, base);
      if (cells.merged) this.merged.set(cells.merged, base);
      if (cells.area) this.area.set(cells.area, base);
      const slot = (y - this.top) * this.wide + x - this.left;
      this.trees[slot] = cells.tree;
      this.bases[slot] = base;
      base += cells.z.length;
    }
  }

  // Where a tile is among the mesh's, or -1 if it has no cells
  slot(tx, ty) {
    const x = tx - this.left, y = ty - this.top;
    if (x < 0 || x >= this.wide || y < 0 || y >= this.high) return -1;
    return this.trees[y * this.wide + x] ? y * this.wide + x : -1;
  }

  // The number of the cell at a place, or -1 where there is none: on a tile
  // that is all land, or one not loaded
  at(px, py) {
    if (!(px >= 0 && px < 1 && py >= 0 && py < 1)) return -1;
    // Down the tile's tree by the bits of the place, as whole numbers
    const ix = Math.floor(px * 2 ** FINE), iy = Math.floor(py * 2 ** FINE), shift = FINE - this.zoom;
    const slot = this.slot(ix >>> shift, iy >>> shift);
    if (slot < 0) return -1;
    const tree = this.trees[slot];
    let node = 0;
    for (let bit = shift - 1; tree[node] >= 0; bit--) node = tree[node] + (((iy >>> bit) & 1) << 1) + ((ix >>> bit) & 1);
    return this.bases[slot] - 1 - tree[node];
  }

  // The side of a cell, and its north-west corner and middle, in map units
  side(cell) {
    return SIDES[this.z[cell]];
  }

  middle(cell) {
    const side = this.side(cell);
    return [(this.x[cell] + 0.5) * side, (this.y[cell] + 0.5) * side];
  }

  // Every cell within a box of map units, as numbers: in a list of its own,
  // or in the list `found`, emptied first, where one is asked for so often
  // that a new list each time would be a great many
  within(left, top, right, bottom, found = []) {
    const size = 2 ** this.zoom, { stack } = this;
    found.length = 0;
    for (let ty = Math.floor(top * size); ty <= Math.floor(bottom * size); ty++) {
      for (let tx = Math.floor(left * size); tx <= Math.floor(right * size); tx++) {
        const slot = this.slot(tx, ty);
        if (slot < 0) continue;
        const tree = this.trees[slot], base = this.bases[slot];
        // Down the tree, into the nodes that reach into the box: those
        // still to look at are on the stack, four numbers each
        stack[0] = 0;
        stack[1] = this.zoom;
        stack[2] = tx;
        stack[3] = ty;
        for (let n = 4; n > 0;) {
          n -= 4;
          const node = stack[n], z = stack[n + 1], x = stack[n + 2], y = stack[n + 3], side = SIDES[z];
          if (x * side > right || (x + 1) * side < left || y * side > bottom || (y + 1) * side < top) continue;
          if (tree[node] < 0) {
            found.push(base - 1 - tree[node]);
            continue;
          }
          for (let k = 0; k < 4; k++, n += 4) {
            stack[n] = tree[node] + k;
            stack[n + 1] = z + 1;
            stack[n + 2] = 2 * x + (k & 1);
            stack[n + 3] = 2 * y + (k >> 1);
          }
        }
      }
    }
    return found;
  }

  // The cells touching a cell, along a side or at a corner
  // (in `found`, as `within` has it)
  around(cell, found = []) {
    const side = this.side(cell), left = this.x[cell] * side, top = this.y[cell] * side, e = side * 1e-6;
    this.within(left - e, top - e, left + side + e, top + side + e, found);
    found.splice(found.indexOf(cell), 1);
    return found;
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
    this.best = mesh.best;
    this.finest = finest;
    this.inner = []; // (the mesh's cells in a box, for `within`)
    // By the mesh's cell: the number of the first of the cells it is split into, or -1
    this.first = new Int32Array(mesh.count).fill(-1);
    const split = [];
    let added = 0;
    for (const cell of mesh.within(left, top, right, bottom)) {
      if (mesh.z[cell] >= finest || mesh.value[cell] === mesh.land) continue;
      this.first[cell] = mesh.count + added;
      split.push(cell);
      added += 4 ** (finest - mesh.z[cell]);
    }
    this.count = mesh.count + added;
    this.parent = new Int32Array(added); // by a split cell's number less the mesh's count: the mesh's cell it is of
    this.z = new Uint8Array(this.count);
    this.x = new Uint32Array(this.count);
    this.y = new Uint32Array(this.count);
    this.value = new Uint8Array(this.count);
    this.area = new Uint8Array(this.count);
    this.areas = mesh.areas;
    this.z.set(mesh.z);
    this.x.set(mesh.x);
    this.y.set(mesh.y);
    this.value.set(mesh.value);
    this.area.set(mesh.area);
    // A cell split is numbered row by row from its north-west corner
    for (const cell of split) {
      const first = this.first[cell];
      const across = 2 ** (finest - mesh.z[cell]), x0 = mesh.x[cell] * across, y0 = mesh.y[cell] * across;
      this.parent.fill(cell, first - mesh.count, first - mesh.count + across * across);
      for (let k = 0; k < across * across; k++) {
        this.z[first + k] = finest;
        this.x[first + k] = x0 + (k % across);
        this.y[first + k] = y0 + Math.floor(k / across);
        this.value[first + k] = mesh.value[cell];
        this.area[first + k] = mesh.area[cell];
      }
    }
  }

  // The mesh's own cell that a cell is, or is split from
  whole(cell) {
    return cell < this.mesh.count ? cell : this.parent[cell - this.mesh.count];
  }

  at(px, py) {
    const cell = this.mesh.at(px, py);
    if (cell < 0) return cell;
    const first = this.first[cell];
    if (first < 0) return cell;
    const across = 2 ** (this.finest - this.mesh.z[cell]), scale = 2 ** this.finest;
    const fx = Math.floor(px * scale) - this.mesh.x[cell] * across, fy = Math.floor(py * scale) - this.mesh.y[cell] * across;
    return first + Math.min(Math.max(fy, 0), across - 1) * across + Math.min(Math.max(fx, 0), across - 1);
  }

  within(left, top, right, bottom, found = []) {
    const scale = 2 ** this.finest;
    found.length = 0;
    for (const cell of this.mesh.within(left, top, right, bottom, this.inner)) {
      const first = this.first[cell];
      if (first < 0) {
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
