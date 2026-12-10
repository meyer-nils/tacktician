// Land, from the water polygons of OpenFreeMap's vector tiles.

const TILEJSON = "https://tiles.openfreemap.org/planet";
const TILES_ACROSS = 6; // tiles spanning the longer side of the region, unless asked otherwise
const MAX_ZOOM = 14; // the deepest zoom the tiles are served at

export class LandError extends Error {}

// ---------------------------------------------------- reading vector tiles

// Just enough of the protocol buffer format to pull polygons out of a tile
class Reader {
  constructor(bytes, start = 0, end = bytes.length) {
    this.bytes = bytes;
    this.at = start;
    this.end = end;
  }

  varint() {
    let value = 0, scale = 1, byte;
    do {
      byte = this.bytes[this.at++];
      value += (byte & 127) * scale;
      scale *= 128;
    } while (byte & 128);
    return value;
  }

  // Calls `visit(field, reader)` for every field; a field left unread is skipped
  fields(visit) {
    while (this.at < this.end) {
      const key = this.varint(), type = key & 7, before = this.at;
      const length = type === 2 ? this.varint() : 0, body = this.at;
      visit(key >> 3, type, type === 2 ? new Reader(this.bytes, body, body + length) : this);
      if (type === 2) this.at = body + length;
      else if (type === 1) this.at = before + 8;
      else if (type === 5) this.at = before + 4;
      else if (this.at === before) this.varint();
    }
  }
}

const text = new TextDecoder();

// The polygons of one layer as lists of rings, in tile units from 0 to `extent`
function polygons(bytes, wanted) {
  const found = { extent: 4096, features: [] };
  new Reader(bytes).fields((field, type, layer) => {
    if (field !== 3 || type !== 2) return;
    let name = "", extent = 4096;
    const features = [];
    layer.fields((key, kind, value) => {
      if (key === 1) name = text.decode(value.bytes.subarray(value.at, value.end));
      else if (key === 5) extent = value.varint();
      else if (key === 2) features.push(value);
    });
    if (name !== wanted) return;
    found.extent = extent;
    for (const feature of features) {
      let shape = 0, geometry = null;
      feature.fields((key, kind, value) => {
        if (key === 3) shape = value.varint();
        else if (key === 4) geometry = value;
      });
      if (shape !== 3 || !geometry) continue; // polygons only

      // Commands: 1 starts a ring, 2 draws lines, 7 closes; coordinates are
      // zigzag-encoded steps from the previous point.
      const rings = [];
      let x = 0, y = 0, ring = null;
      while (geometry.at < geometry.end) {
        const command = geometry.varint(), count = command >> 3;
        if ((command & 7) === 7) continue;
        for (let i = 0; i < count; i++) {
          const dx = geometry.varint(), dy = geometry.varint();
          x += (dx >>> 1) ^ -(dx & 1);
          y += (dy >>> 1) ^ -(dy & 1);
          if ((command & 7) === 1) rings.push((ring = []));
          ring.push(x, y);
        }
      }
      found.features.push(rings);
    }
  });
  return found;
}

// ------------------------------------------------------------------ tiles

let template; // the tile address, which changes with every release of the map
const tiles = new Map();

async function water(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (!tiles.has(key)) {
    tiles.set(key, (async () => {
      template ??= fetch(TILEJSON).then((response) => response.json()).then((json) => json.tiles[0]);
      const address = (await template).replace("{z}", z).replace("{x}", x).replace("{y}", y);
      const response = await fetch(address);
      if (!response.ok) throw new Error(`tile ${key}: ${response.status}`);
      return polygons(new Uint8Array(await response.arrayBuffer()), "water");
    })());
    tiles.get(key).catch(() => tiles.delete(key)); // let a failure be retried
  }
  return tiles.get(key);
}

// Where a latitude falls on the square Web Mercator map, from 0 at the top
function mercator(lat) {
  const sine = Math.sin((lat * Math.PI) / 180);
  return 0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI);
}

// Whether each cell of the grid `lats` x `lons` is on land, row by row from
// the south: 1 on land, 0 afloat. Both axes are evenly spaced.
//
// The water is drawn onto a canvas with one pixel per cell, so a cell counts
// as afloat when at least half of it is water. The coastline comes from tiles
// at the zoom where `across` of them span the region: the more, the finer.
export async function landMask(lons, lats, across = TILES_ACROSS) {
  const nx = lons.length, ny = lats.length;
  const dLon = (lons[nx - 1] - lons[0]) / (nx - 1), dLat = (lats[ny - 1] - lats[0]) / (ny - 1);
  const west = lons[0] - dLon / 2, east = lons[nx - 1] + dLon / 2;
  const south = lats[0] - dLat / 2, north = lats[ny - 1] + dLat / 2;

  // The zoom at which a few tiles span the region
  const span = Math.max((east - west) / 360, mercator(south) - mercator(north));
  const z = Math.max(0, Math.min(MAX_ZOOM, Math.floor(Math.log2(across / span))));
  const size = 2 ** z;
  const column = (lon) => Math.floor(((lon + 180) / 360) * size);
  const row = (lat) => Math.min(size - 1, Math.max(0, Math.floor(mercator(lat) * size)));

  const wanted = [];
  for (let x = column(west); x <= column(east); x++) {
    for (let y = row(north); y <= row(south); y++) wanted.push([x, y]);
  }
  let loaded;
  try {
    loaded = await Promise.all(wanted.map(([x, y]) => water(z, ((x % size) + size) % size, y)));
  } catch {
    throw new LandError("Could not load the coastline.");
  }

  const canvas = document.createElement("canvas");
  canvas.width = nx;
  canvas.height = ny;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.fillStyle = "#000";
  loaded.forEach(({ extent, features }, t) => {
    const [tileX, tileY] = wanted[t];
    for (const rings of features) {
      context.beginPath();
      for (const ring of rings) {
        for (let i = 0; i < ring.length; i += 2) {
          const lon = ((tileX + ring[i] / extent) / size) * 360 - 180;
          const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (tileY + ring[i + 1] / extent)) / size))) * 180) / Math.PI;
          const px = (lon - west) / dLon, py = (lat - south) / dLat;
          if (i) context.lineTo(px, py);
          else context.moveTo(px, py);
        }
        context.closePath();
      }
      context.fill("evenodd");
    }
  });

  const pixels = context.getImageData(0, 0, nx, ny).data;
  const land = new Uint8Array(nx * ny);
  for (let cell = 0; cell < land.length; cell++) land[cell] = pixels[cell * 4 + 3] < 128 ? 1 : 0;
  return land;
}
