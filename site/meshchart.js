// The mesh the router plans on, drawn on the map: as a chart of its depths,
// every cell in the colour of its class of depth, water of unknown depth in
// violet and land left clear; or the areas at sea asked for, as patches of
// their colours, named where the map is zoomed in. It needs no service but
// the mesh's own files.
import { meshBytes, meshIndex } from "./mesh.js";

export const MESH_ZOOM = 8; // the map's zoom from which the mesh is drawn: below it a view takes too many of its tiles
// Colours from dry to deep, spread evenly over the classes of depth: strong
// where it is shallow and pale where it is deep, so that the open sea, most
// of any view, does not darken the map under it
const RAMP = [[214, 40, 40], [247, 127, 0], [252, 191, 73], [144, 190, 109], [67, 170, 139], [70, 140, 190], [170, 203, 230]];
export const UNKNOWN_COLOUR = "#9a6fc8";
export const AREA_COLOURS = { closed_at_times: "#6a1fd1", anchorage: "#d6249f", restricted_entry: "#e08a00", structure: "#111111", no_entry: "#e00000" };

// The colour of the class `number`, from 1, of `count`
export function classColour(number, count) {
  const at = ((number - 1) / (count - 1)) * (RAMP.length - 1), i = Math.min(Math.floor(at), RAMP.length - 2);
  return `rgb(${RAMP[i].map((c, k) => Math.round(c + (RAMP[i + 1][k] - c) * (at - i))).join(",")})`;
}
// For a key: classes evenly apart, from the shallowest to the deepest, with
// their colours and the depths in metres they begin at
export function meshKey(depths, steps = 6) {
  const numbers = Array.from({ length: steps }, (_, k) => 1 + Math.round((k * (depths.length - 1)) / (steps - 1)));
  return { colors: numbers.map((number) => classColour(number, depths.length)), steps: numbers.map((number) => depths[number - 1]) };
}

// A tile's quadtree made ready to draw: for each of its bytes, a node, where
// the node's own end, and what it shows as one cell: the class of its
// shallowest water of known depth, else `unknown` if it has any water, else
// `land`; and the areas any of its water is in, as bits by their number.
// The last few are kept: one is seven times the size of its tile's file.
const ready = new Map(), KEPT = 12;
function prepared(key, bytes, { split, land, unknown, areaShift }) {
  if (ready.has(key)) {
    const tree = ready.get(key);
    ready.delete(key); // (and put back as the last used)
    ready.set(key, tree);
    return tree;
  }
  const end = new Uint32Array(bytes.length), shows = new Uint8Array(bytes.length), areas = new Uint8Array(bytes.length);
  const below = (1 << areaShift) - 1;
  const read = (at) => {
    const byte = bytes[at];
    if (byte !== split) {
      const area = byte === land || byte === unknown ? 0 : byte >> areaShift;
      shows[at] = area ? byte & below || unknown : byte;
      areas[at] = area ? 1 << area : 0;
      return (end[at] = at + 1);
    }
    let next = at + 1, shallowest = 255, any = false;
    for (let k = 0; k < 4; k++) {
      const child = next;
      next = read(child);
      areas[at] |= areas[child];
      if (shows[child] === unknown) any = true;
      else if (shows[child] !== land) shallowest = Math.min(shallowest, shows[child]);
    }
    shows[at] = shallowest < 255 ? shallowest : any ? unknown : land;
    return (end[at] = next);
  };
  read(0);
  const tree = { bytes, end, shows, areas };
  ready.set(key, tree);
  if (ready.size > KEPT) ready.delete(ready.keys().next().value);
  return tree;
}

// The areas at sea as the map names them, and from which zoom of the map,
// and how much of a map tile one must fill to be named on it
const AREA_NAMES = { closed_at_times: "closed at times", anchorage: "anchorage", restricted_entry: "restricted entry", structure: "structure", no_entry: "no entry" };
const LABEL_ZOOM = 12, LABEL_SHARE = 0.12;
const AREA_FILL = 0.3; // how solid an area's patch is, of 1

// The layer, of the depths; or, given `shown`, of the areas alone: it gives
// the names of those to draw, as asked for at the time. Redraw it when they
// change.
export function meshChart(options, shown = null) {
  const Chart = L.GridLayer.extend({
    createTile(coords, done) {
      const canvas = document.createElement("canvas"), size = this.getTileSize();
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = size.x * ratio;
      canvas.height = size.y * ratio;
      draw(canvas, coords, size.x * ratio, ratio, shown && shown()).then(() => done(null, canvas), (error) => done(error, canvas));
      return canvas;
    },
  });
  return new Chart({ minZoom: MESH_ZOOM, ...options });
}

async function draw(canvas, { x, y, z }, size, ratio, shown) {
  if (shown && !shown.length) return;
  const index = await meshIndex();
  const shift = z - index.zoom, tx = x >> shift, ty = y >> shift, key = `${tx}/${ty}`;
  const bytes = shift >= 0 ? await meshBytes(tx, ty) : null;
  if (!bytes) return;
  const { end, shows, areas } = prepared(key, bytes, index);
  const { split, land, unknown, depths } = index;
  const context = canvas.getContext("2d");
  const colours = depths.map((_, k) => classColour(k + 1, depths.length));
  // The areas asked for, the last of them drawn where a cell is in several
  const fills = index.areas.map((name) => (shown?.includes(name) ? faded(AREA_COLOURS[name] ?? "#000000", AREA_FILL) : null));
  const wanted = fills.reduce((bits, fill, k) => (fill ? bits | (1 << (k + 1)) : bits), 0);
  // How much of the tile each area fills, and about where: for its name
  const filled = index.areas.map(() => [0, 0, 0]);
  const walk = (at, cz, cx, cy) => {
    // The cell in this tile's pixels
    const side = 2 ** (z - cz) * size, left = cx * side - x * size, top = cy * side - y * size;
    if (left >= size || top >= size || left + side <= 0 || top + side <= 0) return;
    if (shown && !(areas[at] & wanted)) return; // (none of the areas in it)
    if (bytes[at] === split && side > 1) {
      for (let k = 0, child = at + 1; k < 4; k++, child = end[child]) walk(child, cz + 1, 2 * cx + (k & 1), 2 * cy + (k >> 1));
      return;
    }
    const value = shows[at];
    if (value === land) return;
    // (whole pixels, so that neighbours leave no seam between them, nor,
    // being seen through, lie over one another)
    const x0 = Math.max(Math.round(left), 0), y0 = Math.max(Math.round(top), 0);
    const x1 = Math.min(Math.round(left + side), size), y1 = Math.min(Math.round(top + side), size);
    if (shown) {
      const k = 31 - Math.clz32(areas[at] & wanted) - 1, pixels = (x1 - x0) * (y1 - y0);
      context.fillStyle = fills[k];
      filled[k][0] += pixels;
      filled[k][1] += pixels * (x0 + x1) / 2;
      filled[k][2] += pixels * (y0 + y1) / 2;
    } else context.fillStyle = value === unknown ? UNKNOWN_COLOUR : colours[value - 1];
    context.fillRect(x0, y0, x1 - x0, y1 - y0);
  };
  walk(0, index.zoom, tx, ty);
  if (!shown || z < LABEL_ZOOM) return;
  // Each area's name, about the middle of what it fills of the tile, and
  // wholly on the tile; on every other tile where it fills them all
  context.font = `600 ${10 * ratio}px system-ui, sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.lineJoin = "round";
  filled.forEach(([pixels, sumX, sumY], k) => {
    const share = pixels / (size * size), name = AREA_NAMES[index.areas[k]] ?? index.areas[k];
    if (share < LABEL_SHARE || (share > 0.9 && (x + y) % 2)) return;
    const half = context.measureText(name).width / 2 + 3 * ratio;
    const at = [Math.min(Math.max(sumX / pixels, half), size - half), Math.min(Math.max(sumY / pixels, 8 * ratio), size - 8 * ratio)];
    context.lineWidth = 3 * ratio;
    context.strokeStyle = "rgba(255,255,255,0.85)";
    context.strokeText(name, ...at);
    context.fillStyle = AREA_COLOURS[index.areas[k]] ?? "#000000";
    context.fillText(name, ...at);
  });
}

// A colour as `#rrggbb`, seen through
const faded = (colour, share) => `rgba(${[1, 3, 5].map((k) => parseInt(colour.slice(k, k + 2), 16)).join(",")},${share})`;
