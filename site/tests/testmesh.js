// Meshes made up for the tests and the benchmark, much as the build script
// builds one.

import { decode, latitude, Mesh } from "../mesh.js";

export const LAND = 0, UNKNOWN = 254, DEEP = 16;
// Water in area `number`, from 1, of a class of depth or `UNKNOWN`
export const inArea = (number, value) => (number << 5) | (value === UNKNOWN ? 0 : value);
const DEPTHS = [0, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 10, 12, 15, 20];

// A mesh over some map tiles at zoom 7, `[x, y]` each, by default the one
// south-east of 0, 0: `valueAt(lon, lat)` gives the value at a place, `LAND`,
// `UNKNOWN` or a class of depth, and a cell is split while it is coarser than
// zoom `coarsest`, and then down to zoom `finest` while the values at points
// over it differ. Not graded: the router must not need that to be right.
// With the names of `areas` given, a value may be water in one of them, as
// the build script marks it: `inArea(number, value)`.
export function testMesh(valueAt, finest = 15, { tiles = [[64, 64]], coarsest = 13, areas = [] } = {}) {
  const found = { zoom: 7, finest, depths: DEPTHS, land: LAND, unknown: UNKNOWN, areas };
  return new Mesh(found, tiles.map(([tx, ty]) => {
    const bytes = [];
    const walk = (z, x, y) => {
      const side = 2 ** -z, lon = (f) => (x + f) * side * 360 - 180, lat = (f) => latitude((y + f) * side);
      const values = [];
      for (let i = 0; i <= 16; i++) for (let j = 0; j <= 16; j++) values.push(valueAt(lon((i + 0.01) / 16.02), lat((j + 0.01) / 16.02)));
      const middle = valueAt(lon(0.5), lat(0.5));
      if (z === finest || (z >= coarsest && values.every((value) => value === middle))) return bytes.push(middle);
      bytes.push(255);
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) walk(z + 1, 2 * x + dx, 2 * y + dy);
    };
    walk(7, tx, ty);
    return [tx, ty, decode(Uint8Array.from(bytes), 7, tx, ty)];
  }));
}

// The map tiles at zoom 7 that a `[west, south, east, north]` box reaches into
export function tilesOver([west, south, east, north]) {
  const mercator = (lat) => 0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI);
  const tiles = [];
  for (let y = Math.floor(mercator(north) * 128); y <= Math.floor(mercator(south) * 128); y++) {
    for (let x = Math.floor(((west + 180) / 360) * 128); x <= Math.floor(((east + 180) / 360) * 128); x++) tiles.push([x, y]);
  }
  return tiles;
}
