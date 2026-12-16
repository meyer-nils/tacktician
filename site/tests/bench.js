// A benchmark of the router against known answers, to catch regressions in
// the quality of its routes and the honesty of its arrival times.
//
// Where the wind and the current are the same everywhere and at all times,
// the quickest passage is known exactly, reckoned flat. In open water the
// boat tacks or gybes between its two best headings, with the current
// carrying it as it goes. Around land, the quickest way runs straight from
// corner to corner of the land, each stretch sailed as in open water; with
// no time lost in a tack, the shortest such way through the corners is the
// quickest. Reckoned flat at one latitude, though, a way that tacks far north
// or south of the line comes out a little long, so the route's own way, each
// piece sailed as quickly as it can be, is the reference where that is
// quicker; and no piece may be sailed quicker than that. Where the wind and
// current shift, the reference is a time found once by a fine isochrone
// router (1 degree headings, 1 minute steps) on the same fields.
//
// Each route is then sailed again here, leg by leg in half-minute steps, with
// the wind and current where and when the boat is, and the boat pointing as
// it must to hold each leg's course through the current, to within a degree.
// A leg that would need the boat to point inside the no-go zone is counted as
// pinched, and one that runs well inside land as aground.

import { planOnMesh } from "../meshroute.js";
import { region } from "../router.js";
import { DEEP, LAND, testMesh, tilesOver } from "./testmesh.js";
import { directionFrom } from "../wind.js";
import { TWS_STEP } from "../polar.js";

// The boat the isochrone references were found for: a First 40.7
export const BOAT = 185;

// Scenarios that fail a check for a reason already known, with the reason
export const KNOWN = {};

// How far behind the reference a group may fall, on average and at worst, in
// percent. Set from the results of December 2026, with a little room: those
// of the planner on the mesh for a shifting wind, where it is 0.39 and 1.26
// behind, and of the planner on a grid before it for the rest.
export const BUDGET = {
  "reach": { mean: 0.1, worst: 0.5 },
  "beat": { mean: 0.3, worst: 1 },
  "current": { mean: 0.3, worst: 0.6 },
  "shifting": { mean: 0.45, worst: 1.4 },
  "coastal": { mean: 0.4, worst: 0.8 },
  "long": { mean: 0.2, worst: 0.3 },
};

const START = Date.UTC(2024, 5, 1);
const FINEST = 17; // the zoom of the mesh's cells along land: some 170 metres there
const CENTRE = [55, 4]; // the open North Sea, with no real land for 60 miles
const radians = (degrees) => (degrees * Math.PI) / 180;
const degrees = (radians) => (radians * 180) / Math.PI;

// The point `nm` nautical miles from `[lat, lon]` on a compass bearing
function destination([lat, lon], bearing, nm) {
  const d = nm / 3437.74677, b = radians(bearing), p1 = radians(lat), l1 = radians(lon);
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [degrees(p2), degrees(l2)];
}

// The offset in nautical miles east and north from one point to another,
// flat at their middle latitude as the router's legs are
function offset(p, q) {
  return [(q[1] - p[1]) * 60 * Math.cos(radians((p[0] + q[0]) / 2)), (q[0] - p[0]) * 60];
}

const steps = (from, step, count) => Array.from({ length: count }, (_, i) => Math.round((from + i * step) * 1e4) / 1e4);

// A field in the form wind.js produces, from `flow(hour, lat, lon)` giving a
// direction and a speed in knots. The direction is where the wind comes from,
// or with `towards` where the current goes.
function field(flow, hours, lats, lons, towards = false) {
  const size = hours.length * lats.length * lons.length;
  const u = new Float32Array(size), v = new Float32Array(size), sign = towards ? 1 : -1;
  let at = 0, strongest = 0;
  for (const hour of hours) {
    for (const lat of lats) {
      for (const lon of lons) {
        const [direction, knots] = flow(hour, lat, lon);
        [u[at], v[at]] = flowing(direction, sign * knots);
        strongest = Math.max(strongest, Math.hypot(u[at], v[at]));
        at++;
      }
    }
  }
  return { start: START, hours, lats, lons, u, v, strongest };
}

const steady = (direction, knots) => () => [direction, knots];
const flowing = (direction, knots) => [knots * Math.sin(radians(direction)), knots * Math.cos(radians(direction))];
const clamp = (x, low, high) => Math.min(Math.max(x, low), high);

// `land` is a list of polygons, each a list of `[lat, lon]` corners
function scenario(name, group, desc, bearing, nm, wind, current = null, land = []) {
  const uniform = group !== "shifting";
  const start = CENTRE, end = destination(start, bearing, nm);
  // A steady field needs only its corners
  const hours = uniform ? [0, 48] : steps(0, 0.25, 145);
  const lats = uniform ? [start[0] - 2, start[0] + 2] : steps(start[0] - 1.2, 0.05, 49);
  const lons = uniform ? [start[1] - 3, start[1] + 3] : steps(start[1] - 2, 0.08, 51);
  return {
    name, group, desc, start, end, uniform, land,
    wind: field(wind, hours, lats, lons),
    current: current && field(current, hours, lats, lons, true),
    // The steady wind and current, for the exact answer
    steady: uniform && { from: wind()[0], knots: wind()[1], current: current ? flowing(...current()) : [0, 0] },
  };
}

// Reference times in hours from the isochrone router, for the First 40.7
const ISOCHRONE = {
  veer_40deg_over_8h: 6.6375,
  oscillating_shift: 6.7144,
  pressure_gradient_east: 7.2485,
  dying_breeze_reach: 6.7263,
  filling_from_west_run: 6.5714,
  tidal_beat: 5.9321,
  tidal_foul_then_fair: 4.2047,
};

// A point `[north, east]` nautical miles from the start, as `[lat, lon]`
const at = ([north, east]) => [CENTRE[0] + north / 60, CENTRE[1] + east / (60 * Math.cos(radians(CENTRE[0])))];

export function scenarios() {
  const list = [];
  // In a steady wind, light to fresh: dead to windward, just free of the
  // no-go zone, across the wind, on a broad reach and dead before it. The
  // course is along the grid, a little off it, or well between its headings,
  // a different one for each wind and angle in turn.
  const COURSES = [0, 30, 67.5];
  [6, 12, 20].forEach((tws, i) => {
    [0, 40, 90, 150, 180].forEach((twa, j) => {
      const bearing = COURSES[(i + j) % COURSES.length];
      list.push(scenario(`steady_tws${tws}_brg${bearing}_twa${twa}`, twa < 60 ? "beat" : "reach",
        `${tws} kt, course ${bearing}°, ${twa}° off the wind`, bearing, 30, steady((bearing - twa + 360) % 360, tws)));
    });
  });
  // A current across the course, which the boat has to point up against, and
  // one along it
  for (const [direction, label, points] of [[90, "cross", ["beat", "reach"]], [180, "foul", ["beat"]], [0, "fair", ["reach"]]]) {
    if (points.includes("beat")) list.push(scenario(`current_${label}_beat`, "current", `12 kt beat, 1.5 kt ${label} current`, 0, 30, steady(0, 12), steady(direction, 1.5)));
    if (points.includes("reach")) list.push(scenario(`current_${label}_reach`, "current", `12 kt beam reach, 1.5 kt ${label} current`, 0, 30, steady(270, 12), steady(direction, 1.5)));
  }
  list.push(scenario("light_air_4kt_beat", "beat", "4 kt beat, below the lightest ORC wind", 0, 15, steady(0, 4)));
  // Land as boxes, in nautical miles east and north of the start
  const box = (west, south, east, north) => [[south, west], [south, east], [north, east], [north, west]].map(at);
  const headland = [box(14, -40, 16, 5)], island = [[[0, 11], [4, 15], [0, 19], [-4, 15]].map(([x, y]) => at([y, x]))];
  const channel = [box(-40, 14, -0.25, 16), box(0.25, 14, 40, 16)];
  const bay = [box(-3, -3, -2.5, 4), box(2.5, -3, 3, 4), box(-3, 3.5, 3, 4)];
  list.push(
    scenario("headland_reach", "coastal", "Reach east round a headland 5 nm north of the line", 90, 30, steady(0, 12), null, headland),
    scenario("headland_beat", "coastal", "Beat east round a headland", 90, 30, steady(90, 12), null, headland),
    scenario("island_beat", "coastal", "Beat north past an island on the line", 0, 30, steady(0, 12), null, island),
    scenario("channel_beat", "coastal", "Beat north through a channel 0.5 nm wide", 0, 30, steady(0, 12), null, channel),
    scenario("bay_beat_out", "coastal", "Beat south out of a bay, then run north", 0, 30, steady(180, 12), null, bay),
  );
  // On a long passage the grid is at its coarsest
  list.push(
    scenario("long_beat_300", "long", "300 nm beat", 30, 300, steady(30, 12)),
    scenario("long_reach_300", "long", "300 nm beam reach", 30, 300, steady(300, 12)),
  );
  const lon0 = CENTRE[1], tide = (hour) => Math.sin((2 * Math.PI * hour) / 12.42);
  list.push(
    scenario("veer_40deg_over_8h", "shifting", "Beat; the wind veers 40° over 8 h", 0, 40,
      (h) => [(Math.min(h, 8) / 8) * 40, 12]),
    scenario("oscillating_shift", "shifting", "Beat; the wind swings ±15° every 3 h", 0, 40,
      (h) => [(15 * Math.sin((2 * Math.PI * h) / 3) + 360) % 360, 12]),
    scenario("pressure_gradient_east", "shifting", "Beat; 8 kt in the west, 16 kt 12 nm east", 0, 40,
      (h, lat, lon) => [0, 8 + 8 * clamp((lon - (lon0 - 0.35)) / 0.7, 0, 1)]),
    scenario("dying_breeze_reach", "shifting", "Reach; the wind fades from 14 to 3 kt", 90, 50,
      (h) => [0, Math.max(14 - 1.2 * h, 3)]),
    scenario("filling_from_west_run", "shifting", "Run; a new breeze fills in from the west", 0, 40,
      (h, lat, lon) => [180, 5 + (10 * clamp(h - (lon - lon0) * 6, 0, 6)) / 6]),
    scenario("tidal_beat", "shifting", "Beat in 10 kt; 2 kt cross tide", 0, 30, steady(0, 10),
      (h) => [tide(h) >= 0 ? 90 : 270, 2 * Math.abs(tide(h))]),
    scenario("tidal_foul_then_fair", "shifting", "Reach in 12 kt; 2 kt tide, foul then fair", 0, 30, steady(270, 12),
      (h) => [tide(h - 3.1) >= 0 ? 0 : 180, 2 * Math.abs(tide(h - 3.1))]),
  );
  return list;
}

// Boat speed at any wind speed and angle, linear between whole degrees
function speedAt(polar, tws, angle) {
  const row = Math.min(Math.round(tws / TWS_STEP), polar.rows - 1) * 360;
  const a = ((angle % 360) + 360) % 360, a0 = Math.floor(a), f = a - a0;
  return polar.table[row + (a0 % 360)] * (1 - f) + polar.table[row + ((a0 + 1) % 360)] * f;
}

// The boat's velocities over the ground, every quarter degree, in a steady
// wind and current
function overGround(polar, { from, knots, current: [cu, cv] }) {
  const out = [];
  for (let h = 0; h < 360; h += 0.25) {
    const s = speedAt(polar, knots, h - from);
    const x = s * Math.sin(radians(h)) + cu, y = s * Math.cos(radians(h)) + cv;
    if (Math.hypot(x, y) > 1e-9) out.push([x, y]);
  }
  return out;
}

// The quickest way to make good any `[east, north]` nautical miles in a
// steady wind and current: a function of the offset, giving the `hours` it
// takes and the `legs` sailed, each a velocity and hours. The quickest way
// mixes at most two velocities, those either side of the offset on the edge
// of their convex hull, which holds the velocity made good in all directions.
export function quickest(polar, steady) {
  const points = overGround(polar, steady).concat([[0, 0]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => {
    const chain = [];
    for (const p of list) {
      while (chain.length >= 2 && cross(chain.at(-2), chain.at(-1), p) <= 0) chain.pop();
      chain.push(p);
    }
    return chain.slice(0, -1);
  };
  const hull = half(points).concat(half([...points].reverse())); // anticlockwise
  // Each edge as an outward normal and its distance from the origin
  const edges = hull.map((p, i) => {
    const q = hull[(i + 1) % hull.length], normal = [q[1] - p[1], p[0] - q[0]];
    return [normal, normal[0] * p[0] + normal[1] * p[1]];
  });
  if (edges.some(([, distance]) => distance <= 1e-9)) {
    // The boat cannot make way in every direction: try every pair instead
    return (offset) => optimum(polar, offset, steady);
  }
  return ([east, north]) => {
    // The offset leaves the hull through the edge where its gauge is largest
    let hours = 0, edge = 0;
    edges.forEach(([[a, b], distance], i) => {
      const t = (a * east + b * north) / distance;
      if (t > hours) [hours, edge] = [t, i];
    });
    if (!(hours > 0)) return { hours: 0, legs: [] };
    const p = hull[edge], q = hull[(edge + 1) % hull.length], along = [q[0] - p[0], q[1] - p[1]];
    const share = Math.abs(along[0]) > Math.abs(along[1])
      ? (east / hours - p[0]) / along[0] : (north / hours - p[1]) / along[1];
    const f = clamp(share, 0, 1);
    return { hours, legs: [[p, hours * (1 - f)], [q, hours * f]] };
  };
}

// The same for one offset, by trying every pair of velocities
export function optimum(polar, [east, north], steady) {
  const velocities = overGround(polar, steady);
  let least = Infinity, legs = [];
  for (let i = 0; i < velocities.length; i++) {
    const [ax, ay] = velocities[i];
    // Along one heading alone
    if (Math.abs(ax * north - ay * east) < 1e-9 * Math.hypot(east, north) && ax * east + ay * north > 0) {
      const t = Math.hypot(east, north) / Math.hypot(ax, ay);
      if (t < least) [least, legs] = [t, [[velocities[i], t]]];
    }
    for (let j = i + 1; j < velocities.length; j++) {
      const [bx, by] = velocities[j], det = ax * by - ay * bx;
      if (Math.abs(det) < 1e-12) continue;
      const a = (east * by - north * bx) / det, b = (ax * north - ay * east) / det;
      if (a >= 0 && b >= 0 && a + b < least) [least, legs] = [a + b, [[velocities[i], a], [velocities[j], b]]];
    }
  }
  return { hours: least, legs };
}

// Whether `[lat, lon]` lies inside a polygon of `[lat, lon]` corners
function inside(polygon, [lat, lon]) {
  let odd = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ai, oi] = polygon[i], [aj, oj] = polygon[j];
    if ((ai > lat) !== (aj > lat) && lon < oi + ((lat - ai) * (oj - oi)) / (aj - ai)) odd = !odd;
  }
  return odd;
}

const ashore = (land, point) => land.some((polygon) => inside(polygon, point));

// Whether segments `ab` and `cd` cross, each through the other's middle
function crossing(a, b, c, d) {
  const side = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
}

// The quickest way from `start` to `end`, both `[lat, lon]`, round land in a
// steady wind and current: the shortest way in time from corner to corner of
// the land, each stretch in a straight line. Gives the `hours` it takes, and
// its `path` of `[lat, lon]` points, drawn with one tack or gybe on each
// stretch where that keeps clear of land.
export function roundLand(polar, steady, land, start, end) {
  const time = quickest(polar, steady);
  // Each corner moved a few metres out from its polygon's middle, to sail by
  const corners = land.flatMap((polygon) => {
    const middle = [0, 1].map((c) => polygon.reduce((sum, p) => sum + p[c], 0) / polygon.length);
    return polygon.map((p) => p.map((value, c) => value + (value - middle[c]) * 1e-4));
  }).filter((p) => !ashore(land, p));
  const nodes = [start, end, ...corners];
  const clear = (a, b) => !ashore(land, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]) &&
    !land.some((polygon) => polygon.some((p, i) => crossing(a, b, p, polygon[(i + 1) % polygon.length])));
  const hours = nodes.map((_, i) => (i === 0 ? 0 : Infinity)), done = nodes.map(() => false);
  const before = nodes.map(() => -1);
  for (;;) {
    let i = -1;
    nodes.forEach((_, k) => { if (!done[k] && (i < 0 || hours[k] < hours[i])) i = k; });
    if (i < 0 || hours[i] === Infinity) return { hours: Infinity, path: [] };
    if (i === 1) break;
    done[i] = true;
    nodes.forEach((node, k) => {
      if (done[k] || !clear(nodes[i], node)) return;
      const t = hours[i] + time(offset(nodes[i], node)).hours;
      if (t < hours[k]) [hours[k], before[k]] = [t, i];
    });
  }
  const chain = [1];
  while (before[chain[0]] >= 0) chain.unshift(before[chain[0]]);
  const path = [start];
  for (let c = 1; c < chain.length; c++) {
    const [lat, lon] = nodes[chain[c - 1]], [[[x, y], t] = [[0, 0], 0]] = time(offset([lat, lon], nodes[chain[c]])).legs;
    // Where the first of the two headings gives way to the second
    const turn = [lat + (y * t) / 60, lon + (x * t) / (60 * Math.cos(radians(lat)))];
    if (clear([lat, lon], turn) && clear(turn, nodes[chain[c]])) path.push(turn);
    path.push(nodes[chain[c]]);
  }
  return { hours: hours[1], path };
}

// A field's flow at any time and place: bilinear in space, linear in time,
// held at its edges, as wind.js reads it
export function sampler(f) {
  const bracket = (points, value) => {
    const last = points.length - 1;
    if (last === 0 || value <= points[0]) return [0, 0];
    if (value >= points[last]) return [last - 1, 1];
    let i = 0;
    while (points[i + 1] <= value) i++;
    return [i, (value - points[i]) / (points[i + 1] - points[i])];
  };
  const nx = f.lons.length, ny = f.lats.length;
  return (hour, lat, lon) => {
    const [k, fk] = bracket(f.hours, hour), [j, fj] = bracket(f.lats, lat), [i, fi] = bracket(f.lons, lon);
    const i1 = Math.min(i + 1, nx - 1), j1 = Math.min(j + 1, ny - 1), k1 = Math.min(k + 1, f.hours.length - 1);
    return [f.u, f.v].map((data) => {
      const plane = (kk) => {
        const at = (jj, ii) => data[(kk * ny + jj) * nx + ii];
        return (at(j, i) * (1 - fi) + at(j, i1) * fi) * (1 - fj) + (at(j1, i) * (1 - fi) + at(j1, i1) * fi) * fj;
      };
      return plane(k) * (1 - fk) + plane(k1) * fk;
    });
  };
}

// The quickest the boat can make good a course through a current, pointing
// wherever it needs to and keeping within a degree of the course: null if no
// heading holds it
function madeGood(polar, tws, from, course, [cu, cv]) {
  const e = Math.sin(radians(course)), n = Math.cos(radians(course));
  if (cu === 0 && cv === 0) {
    const s = speedAt(polar, tws, course - from);
    return s > 0 ? s : null;
  }
  const within = Math.tan(radians(1));
  let best = null, before = null;
  for (let h = course - 90; h <= course + 90; h += 0.25) {
    const s = speedAt(polar, tws, h - from);
    const x = s * Math.sin(radians(h)) + cu, y = s * Math.cos(radians(h)) + cv;
    const now = { sailing: s > 0, cross: x * n - y * e, along: x * e + y * n };
    let along = null;
    if (now.sailing && now.along > 0 && Math.abs(now.cross) <= within * now.along) along = now.along;
    if (before && before.sailing && now.sailing && before.cross * now.cross <= 0) {
      const f = before.cross === now.cross ? 0 : before.cross / (before.cross - now.cross);
      along = Math.max(along ?? 0, before.along + (now.along - before.along) * f);
    }
    if (along > 0 && (best === null || along > best)) best = along;
    before = now;
  }
  return best;
}

// Sails a route through the fields: the hours it takes, the hours spent on
// legs the boat could not hold, and those spent well inside land: further
// than `cell` nautical miles, which a route on the router's grid may cut
export function replay(polar, sc, lat, lon, cell) {
  const air = sampler(sc.wind), sea = sc.current && sampler(sc.current), dt = 0.5 / 60;
  let hours = 0, pinched = 0, aground = 0;
  const trouble = []; // [leg, "pinched" or "aground"]
  for (let i = 0; i + 1 < lat.length; i++) {
    const a = [lat[i], lon[i]], b = [lat[i + 1], lon[i + 1]], [e, n] = offset(a, b), length = Math.hypot(e, n);
    const course = (degrees(Math.atan2(e, n)) + 360) % 360;
    for (let done = 0; done < length - 1e-12;) {
      const f = done / length, la = a[0] + (b[0] - a[0]) * f, lo = a[1] + (b[1] - a[1]) * f;
      const [u, v] = air(hours, la, lo), tws = Math.hypot(u, v), from = directionFrom(u, v);
      const flow = sea ? sea(hours, la, lo) : [0, 0];
      const across = [[cell / 60, 0], [-cell / 60, 0], [0, cell / (60 * Math.cos(radians(la)))], [0, -cell / (60 * Math.cos(radians(la)))]];
      if (sc.land.length && across.every(([dl, dn]) => ashore(sc.land, [la + dl, lo + dn]))) {
        aground += dt;
        if (trouble.at(-1)?.[0] !== i) trouble.push([i, "aground"]);
      }
      let ground = madeGood(polar, tws, from, course, flow);
      if (ground === null) {
        // Pinched: the boat makes what progress it can along the course at the
        // best heading, as if it could then make up the ground lost to leeward
        pinched += dt;
        if (trouble.at(-1)?.[0] !== i) trouble.push([i, "pinched"]);
        ground = 0;
        for (let h = 0; h < 360; h += 1) {
          const s = speedAt(polar, tws, h - from);
          if (s <= 0) continue;
          const x = s * Math.sin(radians(h)) + flow[0], y = s * Math.cos(radians(h)) + flow[1];
          ground = Math.max(ground, (x * e + y * n) / length);
        }
      }
      if (ground <= 1e-6) return { hours: Infinity, pinched, aground, trouble };
      const step = Math.min(ground * dt, length - done);
      hours += step / ground;
      done += step;
    }
  }
  return { hours, pinched, aground, trouble };
}

// Each tack or gybe costs the routes a second. The references are reckoned
// with none lost; but with tacks for nothing, a beat in a steady wind can be
// sailed with one tack or with forty in the same time, and the router has no
// reason to pick the route anyone would sail. A second settles it, and adds
// next to nothing to the times compared.
const TACK_SECONDS = 1;

// Routes one scenario, polishes the route, and measures it
export function measure(polar, sc) {
  // On a mesh of deep water with the scenario's land, as fine along it as `FINEST`
  const bbox = region(sc.start, sc.end);
  const mesh = testMesh((lo, la) => (ashore(sc.land, [la, lo]) ? LAND : DEEP), FINEST, { tiles: tilesOver(bbox), coarsest: 9 });
  const cell = (21600 * Math.cos(radians(sc.start[0]))) / 2 ** FINEST; // (its finest cells, in miles)
  const began = performance.now();
  const first = planOnMesh({
    start: sc.start, end: sc.end, depart: START, mesh, bbox,
    wind: sc.wind, current: sc.current, polar, tackPenalty: TACK_SECONDS,
  });
  const ms = performance.now() - began;
  const route = first.polish?.() ?? first, polished = performance.now() - began - ms;
  const { lat, lon } = route.points, last = lat.length - 1;
  // From and to the cells the route starts and ends on, which the exact
  // answer must share to be fair at this scale
  const exact = sc.uniform && roundLand(polar, sc.steady, sc.land, [lat[0], lon[0]], [lat[last], lon[last]]);
  // The route's own way, each piece sailed as quickly as it can be
  let own = Infinity;
  if (sc.uniform) {
    const time = quickest(polar, sc.steady);
    own = lat.slice(1).reduce((sum, _, i) => sum + time(offset([lat[i], lon[i]], [lat[i + 1], lon[i + 1]])).hours, 0);
  }
  const reference = exact ? Math.min(exact.hours, own) : ISOCHRONE[sc.name];
  const sailed = replay(polar, sc, lat, lon, cell);
  return {
    name: sc.name, group: sc.group, desc: sc.desc,
    hours: route.summary.hours, reference,
    gap: 100 * (route.summary.hours / reference - 1),
    // Over its own way: below zero, some piece was sailed quicker than it can be
    over: sc.uniform ? 100 * (route.summary.hours / own - 1) : 0,
    // The route as the search has it, before it is polished
    grid: 100 * (first.summary.hours / reference - 1),
    replay: sailed.hours, drift: 100 * (sailed.hours / route.summary.hours - 1),
    pinched: 60 * sailed.pinched, aground: 60 * sailed.aground,
    manoeuvres: route.manoeuvres.length, cell, ms, polished,
    // For drawing: the route, the quickest way where it is known, and the
    // legs that went wrong when sailed again
    points: route.points, turns: route.manoeuvres, best: exact ? exact.path : null, trouble: sailed.trouble,
  };
}

// The checks on one result: a list of what is wrong, empty when all is well
export function faults(r) {
  const found = [];
  // An arrival quicker than the best possible means the router's physics are
  // too kind. The isochrone reference is itself a little slow, and on a grid
  // a route may cut the corners of land by a little.
  const slack = { shifting: 1, coastal: 1 }[r.group] ?? 0.2;
  if (r.gap < -slack) found.push(`${r.gap.toFixed(1)}% quicker than possible`);
  if (r.over < -0.05) found.push(`${r.over.toFixed(2)}% quicker than its own way can be sailed`);
  if (r.pinched > 1) found.push(`pinched for ${r.pinched.toFixed(0)} min`);
  if (r.aground > 0) found.push(`aground for ${r.aground.toFixed(0)} min`);
  // Sailed again, a route may come in a little early: the replay lets the
  // boat stray a degree off each leg, so it cuts a few corners
  if (!(r.drift <= 1)) found.push(`takes ${r.drift.toFixed(1)}% longer than its ETA to sail`);
  if (r.drift < -2) found.push(`sails in ${(-r.drift).toFixed(1)}% less than its ETA`);
  return found;
}

// The checks on all results: how far each group falls behind, against its budget
export function groups(results) {
  return Object.entries(BUDGET).map(([group, budget]) => {
    const gaps = results.filter((r) => r.group === group).map((r) => r.gap);
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length, worst = Math.max(...gaps);
    return { group, count: gaps.length, mean, worst, budget, ok: mean <= budget.mean && worst <= budget.worst };
  });
}
