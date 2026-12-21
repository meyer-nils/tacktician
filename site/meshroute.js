// Quickest sailable route between two points, by search over the mesh: its
// cells are small along coasts and large at sea, so the coast is seen as it
// is and open water costs little.
//
// The search is over the cells of water the boat may sail: deep enough, and
// of known depth. From each cell legs run to the cells some way off in 80
// directions, as far as five of its sides, and to those beside it, each
// clear of anything else all the way: which the search looks at only for
// the legs it would take. The route found is then straightened and its
// corners fine-tuned off the cells (see `polish` in router.js).

import { latitude, loadMesh, mercator, meshIndex, meshLinks, Refined } from "./mesh.js";
import { below, directionFrom, position } from "./wind.js";
import { distance, finish, Helm, LEG_KEYS, LEGS, MAX_SNAP, NoRouteError, polish, RouteError, STEADY_HOURS } from "./router.js";

const HOUR = 3600000;
const MILES = 21600; // nautical miles around the equator, the width of the map
const UNIT_Z = 15; // the route is straightened in cells of this zoom: a third of a mile at 60 degrees
const PIECE = 1; // nautical miles, at most, of a leg timed by the wind in one piece
const POCKET = 20000; // cells of the mesh round an end, of water, that are enough to be out of any pocket
const SHARE = 80; // cells of water are no larger than the passage over this,
const SHORT = 100, SHORT_SHARE = 160; // or for a passage of up to so many miles, over this: finer, where that is soon searched
const BLOCK_BITS = 20, BLOCK = 1 << BLOCK_BITS; // legs kept in one block
// The kinds of area at sea the router keeps out of unless told otherwise (see
// scripts/build_mesh.py): not those of restricted entry, which a boat often
// may sail through, nor those closed only at times, nor anchorages, which
// often lie along the way into a harbour
export const AVOID = ["structure", "no_entry"];
export const HARBOUR = 0.5; // nautical miles from a harbour, as A and B close to land, within which a boat with an engine may always motor: and from land, for them to be harbours

const radians = (degrees) => (degrees * Math.PI) / 180;

// The bits of the mesh's areas (see `decode` in mesh.js) named in `names`
export function areaBits(areas, names) {
  return names.reduce((bits, name) => (areas.includes(name) ? bits | (1 << (areas.indexOf(name) + 1)) : bits), 0);
}

// A forecast field read at any place: sets `u` and `v` to its two
// components there, `hour` hours into it
class PlaceWind {
  constructor(field) {
    this.field = field;
    this.u = 0;
    this.v = 0;
  }

  at(hour, lat, lon) {
    const { field } = this, width = field.lons.length, frame = field.lats.length * width;
    const y = position(field.lats, lat), x = position(field.lons, lon), h = position(field.hours, hour);
    const j = below(y, field.lats.length), i = below(x, field.lons.length), k = below(h, field.hours.length);
    const fj = y - j, fi = x - i, fk = h - k;
    const more = width > 1 ? 1 : 0, row = field.lats.length > 1 ? width : 0, later = field.hours.length > 1 ? frame : 0;
    const read = (data) => {
      const at = k * frame + j * width + i;
      const value = (base) => {
        const south = data[base] * (1 - fi) + data[base + more] * fi;
        const north = data[base + row] * (1 - fi) + data[base + row + more] * fi;
        return south * (1 - fj) + north * fj;
      };
      return fk === 0 ? value(at) : value(at) * (1 - fk) + value(at + later) * fk;
    };
    this.u = read(field.u);
    this.v = read(field.v);
  }
}

// The height of the waves at any place, as `PlaceWind` reads the wind, from
// a field of them (see `readWaves` in wind.js), `hour` hours into it. A
// point of the forecast with none, as ashore, is left out and the others
// read; with none about, the height is NaN, and limits nothing.
class PlaceWaves {
  constructor(field) {
    this.field = field;
  }

  at(hour, lat, lon) {
    const { field } = this, data = field.height, width = field.lons.length, frame = field.lats.length * width;
    const y = position(field.lats, lat), x = position(field.lons, lon), h = position(field.hours, hour);
    const j = below(y, field.lats.length), i = below(x, field.lons.length), k = below(h, field.hours.length);
    const fj = y - j, fi = x - i, fk = h - k;
    const more = width > 1 ? 1 : 0, row = field.lats.length > 1 ? width : 0, later = field.hours.length > 1 ? frame : 0;
    let sum = 0, weight = 0;
    const add = (at, share) => {
      if (share > 0 && data[at] === data[at]) {
        sum += data[at] * share;
        weight += share;
      }
    };
    for (let step = 0; step < 2; step++) {
      const at = k * frame + j * width + i + (step ? later : 0), share = step ? fk : 1 - fk;
      add(at, share * (1 - fj) * (1 - fi));
      add(at + more, share * (1 - fj) * fi);
      add(at + row, share * fj * (1 - fi));
      add(at + row + more, share * fj * fi);
    }
    return weight > 0 ? sum / weight : NaN;
  }
}

// Places in map units, and the same as `[lat, lon]`
const toLatLon = ([x, y]) => [latitude(y), x * 360 - 180];
const toMap = ([lat, lon]) => [(lon + 180) / 360, mercator(lat)];

// The length in nautical miles, compass course and its unit vector of a
// straight leg between two `[lat, lon]` points
function stretch([lat0, lon0], [lat1, lon1]) {
  const x = (lon1 - lon0) * 60 * Math.cos(radians((lat0 + lat1) / 2)), y = (lat1 - lat0) * 60;
  const miles = Math.hypot(x, y) || 1e-12;
  return [miles, ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360, x / miles, y / miles];
}

// The shortest way by water from `start` to `end`, `[lat, lon]` each, for a
// boat that needs the `need` class of depth or deeper, over the `links` of
// the mesh's coarse level (see `meshLinks` in mesh.js): the places it goes
// through, the middles of the openings it takes and places along the way
// between them, in no order, or none if there is no way or the two are in
// one node. It is by distance, not by the wind: enough to tell which waters
// a passage will need.
export function wayByWater(links, start, end, need) {
  const { lat, lon, first, to, depth, miles, openingsOf, zoom, way: wayOf, via, VIA } = links;
  const home = ([la, lo]) => `${Math.floor(((lo + 180) / 360) * 2 ** zoom)}/${Math.floor(mercator(la) * 2 ** zoom)}`;
  const outs = openingsOf.get(home(start)) ?? [], ins = openingsOf.get(home(end)) ?? [];
  if (home(start) === home(end) || !outs.length || !ins.length) return [];
  const best = new Float64Array(lat.length).fill(Infinity), came = new Int32Array(lat.length).fill(-1), by = new Int32Array(lat.length).fill(-1);
  const last = new Float64Array(lat.length).fill(-1);
  for (const opening of ins) last[opening] = distance([lat[opening], lon[opening]], end);
  const queue = new Queue();
  for (const opening of outs) queue.push((best[opening] = distance(start, [lat[opening], lon[opening]])), 0, opening);
  let goal = -1, total = Infinity;
  while (queue.size) {
    const here = queue.pop(), so = best[here];
    if (so >= total) break;
    if (last[here] >= 0 && so + last[here] < total) [goal, total] = [here, so + last[here]];
    for (let k = first[here]; k < first[here + 1]; k++) {
      if (depth[k] < need || !(so + miles[k] < best[to[k]])) continue;
      best[to[k]] = so + miles[k];
      came[to[k]] = here;
      by[to[k]] = wayOf[k];
      queue.push(best[to[k]], 0, to[k]);
    }
  }
  // (the places need be in no order: only the water near them matters)
  const way = [];
  for (let opening = goal; opening >= 0; opening = came[opening]) {
    way.push([lat[opening], lon[opening]]);
    for (let v = 0; by[opening] >= 0 && v < VIA; v++) way.push([via[2 * (by[opening] * VIA + v)], via[2 * (by[opening] * VIA + v) + 1]]);
  }
  return way;
}

// Plans a passage on the mesh over the input's `bbox`, as `planOnMesh` does
// with the rest of the `input`. A long one cannot hold all of the mesh.
//
// A passage of more than `FAR` miles is planned on a mesh fine only round
// the two ends and along the shortest way by water between them, which the
// mesh's coarse level tells. Away from those the mesh is merged into larger
// cells for the worst of what they hold: the route crosses no land, and is
// the best but for narrow water far from that way. On a shorter passage
// among islands the wind often leads another way than the shortest, and that
// would cost too much.
//
// A shorter one whose mesh is small enough, no more than `WHOLE` cells, is
// planned on it as it is. Otherwise, or with no way on the coarse level or
// no route on that mesh, a passage is planned in passes. The mesh is fine only round the two ends at
// first, and merged further off for the best of what the cells hold, so
// that no water is closed that is open. A route found there that keeps to
// cells as the mesh has them, or merged of water all deep enough, is the
// route: nothing finer could better it. Otherwise the mesh is read again,
// fine along that route as well, and the passage planned anew; and so on,
// each pass finer where the last one led, until a route keeps to the mesh's
// own cells. Should that not come about in `PASSES`, the passage is planned
// once on a mesh merged for the worst, less coarsely. How the search comes
// on is `told`, as `{ pass, share }` (see `progress` in `planOnMesh`).
const FAR = 200; // nautical miles: a passage longer than this is planned along the way by water
const WAY = { full: 5, share: 50 }; // miles in full round that way, and how coarse beyond (see `detail` in mesh.js): merged for the worst
const ROUGH = { full: 30, share: 400, best: true }; // the same round the two ends, in the first of the passes
const ALONG = { full: 10, share: 100, best: true }; // and round the routes of the passes before
const CAUTIOUS = { full: 30, share: 800 };
const WHOLE = 1.5e6; // cells of the mesh that a passage can hold whole
const PASSES = 6;
const MESHES = 2; // meshes read that are kept, the latest asked for: each may be tens of megabytes
const meshes = new Map(); // what the mesh was read for -> the mesh
const STEP = 5; // miles between the places taken along a way, at the most
export async function planFar(input, told = () => {}) {
  const { bbox, start, end, minDepth = 0, avoid = AVOID } = input, places = [start, end];
  // The places every `STEP` miles along a way through some
  const along = (way) => {
    for (let i = 0; i + 1 < way.length; i++) {
      const pieces = Math.max(1, Math.ceil(distance(way[i], way[i + 1]) / STEP));
      for (let k = 0; k < pieces; k++) places.push([way[i][0] + ((way[i + 1][0] - way[i][0]) * k) / pieces, way[i][1] + ((way[i + 1][1] - way[i][1]) * k) / pieces]);
    }
  };
  // (water all deep enough for the boat in larger cells, whatever else: see `decode` in mesh.js)
  const { depths, areas = [] } = await meshIndex();
  const need = Math.max(depths.findIndex((depth) => depth >= minDepth), 0) + 1, avoided = areaBits(areas, avoid);
  // (the last few meshes read are kept, the search changing nothing in them:
  // the other departures and the ensemble's forecasts plan on the same)
  const load = async (near) => {
    const key = JSON.stringify([bbox, near, need]);
    let mesh = meshes.get(key);
    meshes.delete(key);
    mesh ??= await loadMesh(bbox, { ...near, deep: need });
    if (!mesh) throw new Error("No mesh here.");
    meshes.set(key, mesh);
    if (meshes.size > MESHES) meshes.delete(meshes.keys().next().value);
    return mesh;
  };
  const links = distance(start, end) > FAR ? await meshLinks().catch(() => null) : null;
  const way = links ? wayByWater(links, start, end, need) : [];
  if (way.length) {
    try {
      return planOnMesh({ ...input, mesh: await load({ places: [...places, ...way], ...WAY }), progress: (share) => told({ pass: 0, share }) });
    } catch (error) {
      if (!(error instanceof NoRouteError)) throw error;
    }
  }
  // (a mesh of no more than `WHOLE` cells is searched as it is, once: in passes it would be searched twice as often as not)
  if (distance(start, end) <= FAR) {
    const mesh = await load(null);
    if (mesh.count <= WHOLE) return planOnMesh({ ...input, mesh, progress: (share) => told({ pass: 0, share }) });
  }
  for (let pass = 0; pass < PASSES; pass++) {
    const mesh = await load({ places, ...(pass ? ALONG : ROUGH) });
    const found = planOnMesh({ ...input, mesh, progress: (share) => told({ pass, share }) });
    const { lat, lon } = found.points, x = lon.map((value) => (value + 180) / 360), y = lat.map(mercator);
    // (a cell merged of water all deep enough, in no area kept out of, hides
    // nothing the boat could not sail)
    const asItIs = (cell) => !mesh.merged[cell] || (mesh.merged[cell] !== 255 && mesh.merged[cell] >= need && !(mesh.area[cell] & avoided));
    if (lat.every((_, i) => i === 0 || mesh.clear(x[i - 1], y[i - 1], x[i], y[i], asItIs))) return found;
    along(lat.map((value, i) => [value, lon[i]]));
  }
  return planOnMesh({ ...input, mesh: await load({ places: [start, end], ...CAUTIOUS }), progress: (share) => told({ pass: PASSES, share }) });
}

// Plans the quickest passage from `start` to `end`, both `[lat, lon]`, over
// the `mesh` within a `[west, south, east, north]` `bbox`, in water at least
// `minDepth` metres deep and of known depth, setting out at the time `depart`:
// in the `wind` and `current` forecast fields, for a boat of the `polar` with
// an engine of `motorSpeed` knots that runs in wind lighter than `motorWind`
// (and from the start, if `motoring`, and always near the start and the end
// where they are harbours: `fromHarbour` and `toHarbour`, as A and B are
// where they lie close to land, and a waypoint between is not), losing `tackPenalty` seconds in each
// tack or gybe, meeting no wind stronger than `maxWind` knots or waves
// higher than `maxWaves` metres, and keeping out of the kinds of area at sea
// named in `avoid` (see `AVOID`), but for one that A or B is in: it may sail
// out of that, not into another. With `late` it may set out after the
// forecast ends, in its last wind. How the search comes on is told to
// `progress`. Gives the route found, whose `polish()` gives it straightened,
// or null if that is no quicker.
export function planOnMesh({ start, end, depart, mesh: whole, bbox, wind, current = null, polar, motorSpeed = 0, motorWind = Infinity, motoring = false, fromHarbour = true, toHarbour = true, tackPenalty = 30, minDepth = 0, maxWind = Infinity, maxWaves = Infinity, avoid = AVOID, late = false, progress = null }) {
  const hour0 = (depart - wind.start) / HOUR;
  if (!(hour0 >= wind.hours[0] && (late || hour0 <= wind.hours.at(-1)))) {
    throw new RouteError("The departure is outside the forecast.");
  }
  // The mesh's cells at sea are as large as a long passage needs; for a
  // shorter one those in the box are split, so that it has room to tack
  const [left, right] = [(bbox[0] + 180) / 360, (bbox[2] + 180) / 360];
  const [upper, lower] = [mercator(bbox[3]), mercator(bbox[1])];
  const passage = distance(start, end);
  const largest = Math.max(passage / (passage <= SHORT ? SHORT_SHARE : SHARE), 0.02); // nautical miles
  const across = MILES * Math.cos(radians(Math.max(Math.abs(bbox[1]), Math.abs(bbox[3]))));
  // (never finer than the mesh's own cells along its coasts and channels, as fine as they are known)
  const mesh = new Refined(whole, Math.min(Math.max(Math.ceil(Math.log2(across / largest)), 0), whole.coast), [left, upper, right, lower]);
  const { count } = mesh;

  // A and B are harbours only close to land, within `HARBOUR` of it: one out
  // at sea, as a buoy or a place off a coast, is as a waypoint, and the
  // engine runs near it only as the wind asks
  const ashore = (point) => {
    const [px, py] = toMap(point), reach = HARBOUR / (MILES * Math.cos(radians(point[0])));
    return mesh.within(px - reach, py - reach, px + reach, py + reach).some((cell) => {
      if (mesh.value[cell] !== mesh.land) return false;
      // (the place of the cell nearest the point)
      const side = mesh.side(cell), x = mesh.x[cell] * side, y = mesh.y[cell] * side;
      return distance(point, toLatLon([Math.min(Math.max(px, x), x + side), Math.min(Math.max(py, y), y + side)])) <= HARBOUR;
    });
  };
  fromHarbour &&= ashore(start);
  toHarbour &&= ashore(end);

  // The cells the boat may sail: water deep enough, of known depth, in no
  // area kept out of, and reaching into the box. `node` gives for each cell
  // -1 if it may not, -2 if it may and the search has not come to it, or
  // else the cell's node; and `held` the bits of the areas kept out of that a
  // cell otherwise sailable is in. (A cell merged for the best, of several,
  // is kept out of only if all its water is.)
  const shallowest = Math.max(mesh.depths.findIndex((depth) => depth >= minDepth), 0) + 1;
  const avoided = areaBits(mesh.areas, avoid);
  const node = new Int32Array(count).fill(-1), held = new Uint8Array(count);
  for (let cell = 0; cell < count; cell++) {
    const value = mesh.value[cell];
    if (value === mesh.land || value === mesh.unknown || value < shallowest) continue;
    const side = mesh.side(cell), x = mesh.x[cell] * side, y = mesh.y[cell] * side;
    if (!(x <= right && x + side >= left && y <= lower && y + side >= upper)) continue;
    const area = mesh.area[cell];
    if (mesh.best ? area & ~avoided : !(area & avoided)) node[cell] = -2;
    else held[cell] = area & avoided;
  }
  const ok = (cell) => node[cell] !== -1;
  const beside = []; // (the cells round one, looked up for a great many: one list for them all)

  // An area kept out of that A or B is in, as a harbour within a roadstead,
  // is open to the route: all of it that joins the cell the point is in, or
  // the nearest cell of water to it within `MAX_SNAP` miles where it is in
  // none, but not into the cells of another kind of area
  const letOut = (point) => {
    const [px, py] = toMap(point), reach = MAX_SNAP / (MILES * Math.cos(radians(point[0])));
    let from = mesh.at(px, py);
    if (from >= 0 && ok(from)) return;
    if (!(from >= 0 && held[from])) {
      const nearest = mesh.within(px - reach, py - reach, px + reach, py + reach).filter((cell) => ok(cell) || held[cell])
        .map((cell) => [cell, distance(point, toLatLon(mesh.middle(cell)))]).filter(([, away]) => away <= MAX_SNAP)
        .sort((a, b) => a[1] - b[1])[0];
      if (!nearest || ok(nearest[0])) return;
      from = nearest[0];
    }
    const own = held[from], queue = [from];
    node[from] = -2;
    for (let at = 0; at < queue.length; at++) {
      for (const other of mesh.around(queue[at], beside)) {
        if (!held[other] || ok(other) || held[other] & ~own) continue;
        node[other] = -2;
        queue.push(other);
      }
    }
  };
  letOut(start);
  letOut(end);

  // The nodes of the search are the start, the end, and each cell the
  // search comes to, numbered as it does: few of the cells in the box, on a
  // long passage. The start is where the boat sets out, in the cell `origin`,
  // and the end where it arrives, in the cell `goal`; a cell is to the router
  // its middle. Each node has its place, in map units and as latitude and
  // longitude, its cell, and how far it is from the end. What the search
  // keeps for each grows with their number.
  const START = 0, END = 1;
  let room = 1 << 14, nodes = 2;
  let mapX = new Float64Array(room), mapY = new Float64Array(room), lats = new Float64Array(room), lons = new Float64Array(room);
  let away = new Float64Array(room), cellOf = new Int32Array(room);
  let best = new Float64Array(4 * room).fill(Infinity), cameFrom = new Int32Array(4 * room).fill(-1);
  let firstLeg = new Int32Array(room).fill(-1), legCount = new Uint16Array(room), legTo = new Int32Array(room).fill(-1);
  const more = (old, fill) => {
    const next = new old.constructor(old.length * 2);
    next.set(old);
    if (fill !== undefined) next.fill(fill, old.length);
    return next;
  };
  const settle = (at, [x, y]) => {
    mapX[at] = x;
    mapY[at] = y;
    [lats[at], lons[at]] = toLatLon([x, y]);
  };
  const place = (at) => [mapX[at], mapY[at]];
  const latLon = (at) => [lats[at], lons[at]];
  // The node of a cell the boat may sail, made at its first asking
  const nodeOf = (cell) => {
    if (node[cell] >= 0) return node[cell];
    if (nodes === room) {
      [mapX, mapY, lats, lons, away, cellOf, legCount] = [mapX, mapY, lats, lons, away, cellOf, legCount].map((list) => more(list));
      [best, cameFrom, firstLeg, legTo] = [more(best, Infinity), more(cameFrom, -1), more(firstLeg, -1), more(legTo, -1)];
      room *= 2;
    }
    const at = nodes++;
    settle(at, mesh.middle(cell));
    cellOf[at] = cell;
    away[at] = distance(latLon(at), goalAt);
    return (node[cell] = at);
  };

  // The cells to start and end on: the one a point is in, if the boat may
  // sail it, or else the nearest within `MAX_SNAP` that is not in a pocket of
  // water with no way out (unless the other end is in the same pocket)
  const near = (point, which) => {
    const [px, py] = toMap(point), lat = point[0];
    const reach = MAX_SNAP / (MILES * Math.cos(radians(lat)));
    const found = mesh.within(px - reach, py - reach, px + reach, py + reach).filter(ok)
      .map((cell) => [cell, distance(point, toLatLon(mesh.middle(cell)))])
      .filter(([, away]) => away <= MAX_SNAP)
      .sort((a, b) => a[1] - b[1]);
    const inside = mesh.at(px, py);
    if (inside >= 0 && ok(inside)) found.unshift([inside, 0]);
    if (!found.length) throw new RouteError(`${which} is on land, in water too shallow or of unknown depth.`);
    return found.map(([cell]) => cell);
  };
  // The cells of water round a cell, up to `POCKET` of them: one beside
  // another, and straight from its middle to the other's, as legs are, not
  // across a corner between land
  const pocket = (cell) => {
    // (counted as the mesh has them, however finely this search splits them)
    const seen = new Set([cell]), queue = [cell], own = new Set([mesh.whole(cell)]);
    for (let at = 0; at < queue.length && own.size < POCKET; at++) {
      const here = queue[at], [hx, hy] = mesh.middle(here);
      for (const other of mesh.around(here, beside)) {
        if (!ok(other) || seen.has(other)) continue;
        const [ox, oy] = mesh.middle(other);
        if (!mesh.clear(hx, hy, ox, oy, ok)) continue;
        seen.add(other);
        own.add(mesh.whole(other));
        queue.push(other);
      }
    }
    seen.open = own.size >= POCKET;
    return seen;
  };
  // (each pocket is looked at once: every cell found in one is known to be in it)
  const pockets = new Map();
  const waterOf = (cell) => {
    if (!pockets.has(cell)) {
      const water = pocket(cell);
      for (const other of water) if (!water.open || !pockets.has(other)) pockets.set(other, water);
    }
    return pockets.get(cell);
  };
  const froms = near(start, "A"), tos = near(end, "B");
  let origin = -1, goal = -1;
  // (nor is a pocket that held no end for the route tried again from another
  // of its cells, or the nearest open water to B looked for twice)
  const tried = new Set();
  let open = null;
  for (const from of froms) {
    const water = waterOf(from), shut = !water.open;
    if (shut && tried.has(water)) continue;
    tried.add(water);
    if (!shut) open ??= [tos.find((cell) => waterOf(cell).open)];
    const to = shut ? tos.find((cell) => water.has(cell)) : open[0];
    if (to === undefined) continue;
    [origin, goal] = [from, to];
    break;
  }
  if (origin < 0) throw new NoRouteError(avoided ? "No water outside the areas kept out of connects A and B." : "No water connects A and B.");
  // The boat sets out where A is, if it may sail there, or else from the
  // middle of the cell it moves to, and arrives at B so
  settle(START, mesh.at(...toMap(start)) === origin ? toMap(start) : mesh.middle(origin));
  settle(END, mesh.at(...toMap(end)) === goal ? toMap(end) : mesh.middle(goal));
  const goalAt = latLon(END);
  away[START] = distance(latLon(START), goalAt);
  cellOf[START] = origin;
  cellOf[END] = goal;
  if (away[START] < 0.01) throw new RouteError("A and B are too close together.");

  // The legs from each node, worked out as the search first comes to it:
  // the nodes they might reach, one after another in `reached`, those from a
  // node starting at its `firstLeg` and `legCount` of them. From the start
  // they run as from the cell it is in, and to the end from wherever they
  // would run to its cell. Whether a leg is clear all the way is looked at
  // only once it would be the quickest way yet to where it leads, most never
  // being that: `checked` holds 0 for a leg not looked at, 1 for one that is
  // clear and 2 for one that is not. Each leg's length in miles is kept with
  // it, as `stretch` has it. (Its length on a flat map with the scale of the
  // latitude it starts at, by which the longest from a node is found, is
  // worked out as needed: kept, it was a third of all the search holds.)
  // They are kept in blocks of `BLOCK`, made as they fill, a node's legs all
  // in one: a long passage has tens of millions, too many to copy over to
  // make room for more.
  const reaches = [], checks = [], lengthses = [];
  let used = 0, fresh = new Int32Array(1024), found0 = 0;
  const legsFrom = (at) => {
    if (firstLeg[at] >= 0) return;
    const cell = cellOf[at], side = mesh.side(cell), mx = mapX[at], my = mapY[at];
    found0 = 0;
    // (`legTo` marks the nodes this node already has a leg to)
    const leg = (other) => {
      if (legTo[other] === at || other === at) return;
      legTo[other] = at;
      if (found0 === fresh.length) fresh = more(fresh);
      fresh[found0++] = other;
    };
    for (const { dx, dy } of LEGS) {
      const other = mesh.at(mx + dx * side, my + dy * side);
      if (other >= 0 && other !== cell && ok(other)) leg(nodeOf(other));
    }
    for (const other of mesh.around(cell, beside)) if (ok(other)) leg(nodeOf(other));
    if (cell === goal || legTo[nodeOf(goal)] === at) leg(END);
    const lat = lats[at], lon = lons[at];
    // (in the block with room for them all)
    if ((used & (BLOCK - 1)) + found0 > BLOCK) used = (used | (BLOCK - 1)) + 1;
    const block = used >> BLOCK_BITS, start = used & (BLOCK - 1);
    if (block === reaches.length) {
      reaches.push(new Int32Array(BLOCK));
      checks.push(new Uint8Array(BLOCK));
      lengthses.push(new Float32Array(BLOCK));
    }
    const reached = reaches[block], lengths = lengthses[block];
    for (let k = 0; k < found0; k++) {
      const to = fresh[k], x = (lons[to] - lon) * 60 * Math.cos(radians((lat + lats[to]) / 2)), y = (lats[to] - lat) * 60;
      reached[start + k] = to;
      lengths[start + k] = Math.hypot(x, y) || 1e-12;
    }
    firstLeg[at] = used;
    legCount[at] = found0;
    used += found0;
  };


  const helm = new Helm(polar, motorSpeed);
  const top = Math.max(polar.maxSpeed(wind.strongest), motorSpeed, 0.1) + (current?.strongest ?? 0);
  const air = new PlaceWind(wind), sea = current && new PlaceWind(current);
  const penalty = tackPenalty / 3600;
  // (the planar lengths of legs can fall a little short of the great circle)
  const remaining = (at) => (away[at] * 0.99) / top;

  // Heavy weather: the boat is never to be where the wind is stronger than
  // `maxWind` knots, or the waves (as the currents' forecast has them, if it
  // does) higher than `maxWaves` metres, when it is there. The search looks
  // at the places it comes to, where a leg starts and ends; the polish at
  // every piece of a leg it sails straight. Neither waits for the weather to
  // pass: a route that cannot get by it otherwise is not found.
  const waveField = maxWaves < Infinity ? current?.waves : null;
  const waves = waveField && new PlaceWaves(waveField);
  const wavesLater = waveField ? (wind.start - waveField.start) / HOUR : 0; // (the hours of the waves' forecast at the start of the wind's)
  const limited = maxWind < Infinity || Boolean(waves);
  let roughs = 0; // the places the search left for heavy weather
  // Whether the wind or the waves at a place are more than allowed, `hour`
  // hours into the wind's forecast: what, or nothing
  const rough = (hour, lat, lon) => {
    if (maxWind < Infinity) {
      air.at(hour, lat, lon);
      const knots = Math.hypot(air.u, air.v);
      if (knots > maxWind) return `the wind is ${knots.toFixed(0)} kn`;
    }
    const height = waves ? waves.at(hour + wavesLater, lat, lon) : NaN;
    return height > maxWaves ? `the waves are ${height.toFixed(1)} m` : "";
  };

  // Whether the engine runs at a `[lat, lon]` place: in a wind too light, and
  // always within `HARBOUR` of where the boat sets out and arrives, if those
  // are harbours, as in and out of one (a waypoint at sea is not)
  const setOut = latLon(START);
  const leaving = ([lat, lon]) => fromHarbour && distance([lat, lon], setOut) <= HARBOUR;
  // (a place is no nearer the end than it is north or south of it)
  const arriving = ([lat, lon]) => toHarbour && Math.abs(lat - goalAt[0]) * 60 <= HARBOUR + 1e-9 && distance([lat, lon], goalAt) <= HARBOUR;
  const engine = (running, tws, hour, [lat, lon]) => {
    if (!(motorSpeed > 0)) return 0;
    if (tws < motorWind || leaving([lat, lon]) || arriving([lat, lon])) return 1;
    if (!running) return 0;
    air.at(hour + STEADY_HOURS, lat, lon);
    return Math.hypot(air.u, air.v) < motorWind ? 1 : 0;
  };
  // Coming in, within `HARBOUR` of the end, the engine once it drives the
  // boat stays on, though sailing would be quicker again: nobody hoists the
  // sails for the last stretch into harbour. So there, whether the engine
  // was running tells whether the boat `came` under it, not only whether it
  // may be used; and if it did, the sails are down. Sets the helm for a
  // place so, and gives whether the engine runs there.
  const power = (came, tws, hour, at) => {
    const running = engine(came, tws, hour, at);
    helm.engine = running ? motorSpeed : 0;
    helm.stowed = Boolean(came) && running > 0 && arriving(at);
    return running;
  };
  // What is kept of the engine after a stretch the helm just held, to a
  // place `near` the end or not
  const kept = (near) => ((near ? helm.motoring : helm.engine > 0) ? 1 : 0);

  // The wind and current met setting out from a place, `hour` hours into
  // the forecast, and how they change in the `span` of hours the longest leg
  // there takes, `longest` miles
  const met = { tws: 0, from: 0, speeds: 0, span: 0, shift: 0, edge: 0, u: 0, v: 0, du: 0, dv: 0 };
  const meet = (hour, [lat, lon], longest) => {
    air.at(hour, lat, lon);
    met.tws = Math.hypot(air.u, air.v);
    met.from = directionFrom(air.u, air.v);
    met.speeds = polar.row(met.tws);
    met.span = longest / Math.max(helm.fastest(met.speeds) / 2, 0.5);
    air.at(hour + met.span, lat, lon);
    met.shift = ((directionFrom(air.u, air.v) - met.from + 540) % 360) - 180;
    met.edge = helm.edge(polar.row(Math.hypot(air.u, air.v)));
    met.u = met.v = met.du = met.dv = 0;
    if (sea) {
      sea.at(hour, lat, lon);
      [met.u, met.v] = [sea.u, sea.v];
      sea.at(hour + met.span, lat, lon);
      [met.du, met.dv] = [sea.u - met.u, sea.v - met.v];
    }
  };

  const atStart = limited && rough(hour0, ...latLon(START));
  if (atStart) throw new RouteError(`At A on setting out, ${atStart}: more than allowed.`);

  // A* over (node, tack, engine stopped or running): a
  // state is four times its node, one more on the other tack, and two more
  // with the engine running
  const queue = new Queue();
  const first = 4 * START + (motoring ? 2 : 0);
  for (const state of [first, first + 1]) {
    best[state] = 0;
    queue.push(remaining(START), 0, state);
  }
  // How far the search has come is told to `progress`, if given, as it goes:
  // the nearest it has been to the end, as a share of the way there from the
  // start. That is rough, and no promise of the time left: the search may
  // come near early and still have most of its work to do.
  let found = -1, nearest = away[START], shown = 0, steps = 0;
  while (queue.size) {
    const state = queue.pop(), now = queue.time;
    if (now > best[state]) continue;
    const here = state >> 2, side = state & 1;
    if (away[here] < nearest) nearest = away[here];
    if (progress && ++steps % 2048 === 0 && 1 - nearest / away[START] >= shown + 0.01) progress((shown = 1 - nearest / away[START]));
    if (limited && here !== START && rough(hour0 + now, lats[here], lons[here])) {
      roughs++;
      continue;
    }
    if (here === END) {
      found = state;
      break;
    }
    legsFrom(here);
    const lat = lats[here], lon = lons[here], at = [lat, lon], from0 = firstLeg[here] & (BLOCK - 1), legs = legCount[here];
    const block = firstLeg[here] >> BLOCK_BITS, reached = reaches[block], checked = checks[block], lengths = lengthses[block];
    // The longest leg still open (the latitude in the middle of a leg, for
    // the scale of its longitude, is near enough that at its start, over the
    // shortest of them)
    let longest = 1e-9;
    const cosine = Math.cos(radians(lat));
    for (let k = from0; k < from0 + legs; k++) {
      if (checked[k] === 2) continue;
      const to = reached[k], flat = Math.hypot((lons[to] - lon) * cosine, lats[to] - lat) * 60;
      if (flat > longest) longest = flat;
    }
    meet(hour0 + now, at, longest);
    const { tws, from, speeds, span, shift, edge, u, v, du, dv } = met;
    const running = power(state & 2, tws, hour0 + now, at), under = 2 * running;
    const fastest = helm.fastest(speeds) + Math.max(Math.hypot(u, v), Math.hypot(u + du, v + dv));
    for (let k = 0; k < legs; k++) {
      if (checked[from0 + k] === 2) continue;
      const to = reached[from0 + k], length = lengths[from0 + k];
      const soonest = now + length / fastest;
      // (near the end the leg itself tells how the engine is left, see `power`)
      const inbound = toHarbour && away[to] <= HARBOUR;
      if (!inbound && !(soonest < best[4 * to + under]) && !(soonest < best[4 * to + under + 1])) continue;
      // (its course and unit vector, as `stretch` has them)
      const x = (lons[to] - lon) * 60 * Math.cos(radians((lat + lats[to]) / 2)), y = (lats[to] - lat) * 60;
      const course = ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
      const f = length / longest / 2;
      const ground = helm.hold(speeds, from, course, x / length, y / length, u + du * f, v + dv * f);
      if (ground <= 0) continue;
      const hours = length / ground, late = (helm.relative - (shift * hours) / span + 720) % 360;
      const off = Math.min(helm.relative, 360 - helm.relative);
      if (!running && Math.min(late, 360 - late) < Math.min(off, edge) - 1e-9) continue;
      const onto = helm.motoring ? side : helm.relative < 180 ? 1 : 0;
      const arrival = now + hours + (onto === side ? 0 : penalty);
      const target = 4 * to + 2 * kept(inbound) + onto;
      if (!(arrival < best[target])) continue;
      if (checked[from0 + k] === 0) {
        checked[from0 + k] = mesh.clear(mapX[here], mapY[here], mapX[to], mapY[to], ok) ? 1 : 2;
        if (checked[from0 + k] === 2) continue;
      }
      best[target] = arrival;
      cameFrom[target] = state;
      queue.push(arrival + remaining(to), arrival, target);
    }
  }
  if (found < 0) {
    throw new NoRouteError(roughs ? "No route keeps within the wind and waves allowed." : avoided ? "No sailable route outside the areas kept out of." : "No sailable route.");
  }

  const states = [found];
  while (cameFrom[states[0]] >= 0) states.unshift(cameFrom[states[0]]);
  // The route in units of the cells at `UNIT_Z`, which the straightening
  // nudges its corners by
  const unit = 2 ** UNIT_Z;
  const corners = states.map((state) => place(state >> 2).map((value) => value * unit));
  const hours = states.map((state) => best[state]);
  const sides = states.map((state) => state & 3);

  // The speed made good along `bearing` from a `[lat, lon]` place, `hour`
  // hours into the passage, the engine `running` until there or not
  const makeGood = (hour, [lat, lon], running, bearing, e, n) => {
    air.at(hour0 + hour, lat, lon);
    if (sea) sea.at(hour0 + hour, lat, lon);
    const tws = Math.hypot(air.u, air.v), row = polar.row(tws), from = directionFrom(air.u, air.v);
    const u = sea ? sea.u : 0, v = sea ? sea.v : 0;
    power(running, tws, hour0 + hour, [lat, lon]);
    return helm.hold(row, from, bearing, e, n, u, v);
  };

  // Sails straight from `a` to `b`, in units, as `polish` in router.js asks:
  // clear of anything the boat may not sail, in pieces no longer than
  // `PIECE` miles, each timed by the wind and current as it starts and ends
  const sail = (a, b, hour, tack, until = Infinity, trace = null) => {
    if (a[0] === b[0] && a[1] === b[1]) return [0, tack];
    let side = tack & 1, running = tack >> 1;
    if (!mesh.clear(a[0] / unit, a[1] / unit, b[0] / unit, b[1] / unit, ok)) return [Infinity, tack];
    const from = toLatLon([a[0] / unit, a[1] / unit]), to = toLatLon([b[0] / unit, b[1] / unit]);
    const pieces = Math.max(1, Math.ceil(stretch(from, to)[0] / PIECE));
    const along = (f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    let time = 0;
    for (let p = 0; p < pieces; p++) {
      const s = along(p / pieces), t = along((p + 1) / pieces);
      const here = toLatLon([s[0] / unit, s[1] / unit]), there = toLatLon([t[0] / unit, t[1] / unit]);
      const [piece, bearing, e, n] = stretch(here, there);
      if (limited && p === 0 && rough(hour0 + hour, ...here)) return [Infinity, side + 2 * running];
      if (trace) trace.push([s[0], s[1], hour + time, running]);
      const ground = makeGood(hour + time, here, running, bearing, e, n);
      running = kept(arriving(there));
      if (ground <= 0) return [Infinity, side + 2 * running];
      const onto = helm.motoring ? side : helm.relative < 180 ? 1 : 0;
      if (onto !== side) time += penalty;
      side = onto;
      if (hour + time + piece / ground > until) return [Infinity, side + 2 * running];
      const later = makeGood(hour + time + piece / ground, there, running, bearing, e, n);
      if (later <= 0) return [Infinity, side + 2 * running];
      // (at the mean of the two speeds, not of the two times: a boat that
      // comes to the edge of what it can point at one end of a piece does
      // not stand still for half of it)
      time += piece / ((ground + later) / 2);
      if (limited && rough(hour0 + hour + time, ...there)) return [Infinity, side + 2 * running];
    }
    return [time, side + 2 * running];
  };

  // Describes each leg of a route of points in units: what the boat and the
  // wind do on it
  const describe = (route, times) => {
    const points = { lat: [], lon: [], hours: [], speed: [], sog: [], along: [], heading: [], tws: [], twd: [], twa: [], motoring: [] };
    let sailed = 0, motorHours = 0, left = motoring ? 1 : 0;
    const places = route.map(([x, y]) => toLatLon([x / unit, y / unit]));
    route.forEach(([, , running = left], i) => {
      const at = places[i];
      points.lat.push(at[0]);
      points.lon.push(at[1]);
      points.hours.push(times[i]);
      if (i === route.length - 1) return;
      const [miles, bearing, e, n] = stretch(at, places[i + 1]);
      meet(hour0 + times[i], at, miles);
      const f = 0.5, { tws, from: twd } = met, u = met.u + met.du * f, v = met.v + met.dv * f;
      power(running, tws, hour0 + times[i], at);
      const took = times[i + 1] - times[i];
      // The current halfway along the leg, as the search times it. A leg
      // sailed in pieces has at its start the current there, and at the edge
      // of what the boat can point may be held in that alone. One held in
      // neither (in the wind further along it, then) is told by its course
      // and the speed it was timed at, not by what the helm last held.
      if (!(helm.hold(met.speeds, twd, bearing, e, n, u, v) > 0) && !(helm.hold(met.speeds, twd, bearing, e, n, met.u, met.v) > 0)) {
        helm.heading = bearing;
        helm.sailing = helm.sailingAt(met.speeds, (bearing - twd + 360) % 360);
        helm.speed = Math.max(miles / (took || Infinity) - (u * e + v * n), 0);
        if (!(helm.engine > 0)) helm.sailing = helm.speed;
      }
      left = kept(arriving(places[i + 1]));
      points.heading.push(Math.round(helm.heading) % 360);
      points.tws.push(tws);
      points.twd.push(twd);
      points.twa.push(((helm.heading - twd + 540) % 360) - 180);
      points.motoring.push(helm.motoring);
      points.speed.push(helm.speed);
      points.sog.push(miles / (took || Infinity));
      points.along.push(u * e + v * n);
      sailed += miles;
      if (helm.motoring) motorHours += took;
    });
    for (const key of LEG_KEYS) points[key].push(points[key].at(-1));
    return finish(points, { depart, distance: sailed, motorHours, cell: 0, bbox });
  };

  const result = describe(corners, hours);
  result.polish = () => {
    const better = polish(corners, hours, sides, sail);
    return better && describe(...better);
  };
  return result;
}

// A priority queue of (priority, time, state), smallest priority first:
// `pop` gives the state, and leaves its time in `time`
class Queue {
  constructor() {
    this.keys = new Float64Array(1 << 12);
    this.times = new Float64Array(1 << 12);
    this.states = new Int32Array(1 << 12);
    this.size = 0;
    this.time = 0;
  }

  push(key, time, state) {
    if (this.size === this.keys.length) {
      for (const name of ["keys", "times", "states"]) {
        const next = new this[name].constructor(this.size * 2);
        next.set(this[name]);
        this[name] = next;
      }
    }
    const { keys, times, states } = this;
    let i = this.size++;
    // (up from the last place, past each parent with a larger key)
    for (; i > 0; ) {
      const parent = (i - 1) >> 1;
      if (keys[parent] <= key) break;
      keys[i] = keys[parent];
      times[i] = times[parent];
      states[i] = states[parent];
      i = parent;
    }
    keys[i] = key;
    times[i] = time;
    states[i] = state;
  }

  pop() {
    const { keys, times, states } = this, top = states[0], last = --this.size;
    this.time = times[0];
    // (the last comes down from the top, past each smaller child)
    const key = keys[last], time = times[last], state = states[last];
    let i = 0;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let least = i, low = key;
      if (l < last && keys[l] < low) [least, low] = [l, keys[l]];
      if (r < last && keys[r] < low) least = r;
      if (least === i) break;
      keys[i] = keys[least];
      times[i] = times[least];
      states[i] = states[least];
      i = least;
    }
    keys[i] = key;
    times[i] = time;
    states[i] = state;
    return top;
  }
}
