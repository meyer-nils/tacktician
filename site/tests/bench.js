// A benchmark of the router against known answers, to catch regressions in
// the quality of its routes and the honesty of its arrival times.
//
// Every scenario lies in open water, so only the wind, the current and the
// boat shape the route. Where the wind and the current are the same
// everywhere and at all times, the quickest passage is known exactly: tack or
// gybe between the two best headings, with the current carrying the boat as
// it goes. Where they shift, the reference is a time found once by a fine
// isochrone router (1 degree headings, 1 minute steps) on the same fields.
//
// Each route is then sailed again here, leg by leg in half-minute steps, with
// the wind and current where and when the boat is, and the boat pointing as
// it must to hold each leg's course through the current, to within a degree.
// A leg that would need the boat to point inside the no-go zone is counted as
// pinched.

import { makeGrid, plan } from "../router.js";
import { directionFrom } from "../wind.js";
import { TWS_STEP } from "../polar.js";

// The boat the isochrone references were found for: a First 40.7
export const BOAT = 185;

// Scenarios that fail a check for a reason already known, with the reason
export const KNOWN = {
  oscillating_shift: "the wind is read only at the start of each leg, so some legs end inside the no-go zone",
};

// How far behind the reference a group may fall, on average and at worst, in
// percent. Set from the results of December 2026, with a little room.
export const BUDGET = {
  "reach": { mean: 0.5, worst: 2 },
  "beat": { mean: 5, worst: 17 },
  "current": { mean: 3.5, worst: 12 },
  "shifting": { mean: 2, worst: 7 },
};

const START = Date.UTC(2024, 5, 1);
const CENTRE = [55, 4]; // the open North Sea, with no land for 60 miles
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

function scenario(name, group, desc, bearing, nm, wind, current = null) {
  const uniform = group !== "shifting";
  const start = CENTRE, end = destination(start, bearing, nm);
  // A steady field needs only its corners
  const hours = uniform ? [0, 48] : steps(0, 0.25, 145);
  const lats = uniform ? [start[0] - 2, start[0] + 2] : steps(start[0] - 1.2, 0.05, 49);
  const lons = uniform ? [start[1] - 3, start[1] + 3] : steps(start[1] - 2, 0.08, 51);
  return {
    name, group, desc, start, end, uniform,
    wind: field(wind, hours, lats, lons),
    current: current && field(current, hours, lats, lons, true),
    // The steady wind and current, for the exact answer
    steady: uniform && { from: wind()[0], knots: wind()[1], current: current ? flowing(...current()) : [0, 0] },
  };
}

// Reference times in hours from the isochrone router, for the First 40.7
const ISOCHRONE = {
  veer_40deg_over_8h: 6.6375,
  back_40deg_over_8h: 6.6375,
  oscillating_shift: 6.7144,
  pressure_gradient_east: 7.2485,
  dying_breeze_reach: 6.7263,
  filling_from_west_run: 6.5714,
  tidal_beat: 5.9321,
  tidal_foul_then_fair: 4.2047,
};

export function scenarios() {
  const list = [];
  for (const tws of [6, 12, 20]) {
    for (const bearing of [0, 30, 67.5]) {
      for (const twa of [0, 20, 40, 60, 90, 120, 150, 170, 180]) {
        list.push(scenario(`steady_tws${tws}_brg${bearing}_twa${twa}`, twa < 60 ? "beat" : "reach",
          `${tws} kt, course ${bearing}°, ${twa}° off the wind`, bearing, 30, steady((bearing - twa + 360) % 360, tws)));
      }
    }
  }
  for (const [direction, label] of [[90, "cross"], [180, "foul"], [0, "fair"]]) {
    list.push(scenario(`current_${label}_beat`, "current", `12 kt beat, 1.5 kt ${label} current`, 0, 30, steady(0, 12), steady(direction, 1.5)));
    list.push(scenario(`current_${label}_reach`, "current", `12 kt beam reach, 1.5 kt ${label} current`, 0, 30, steady(270, 12), steady(direction, 1.5)));
  }
  list.push(scenario("light_air_4kt_beat", "beat", "4 kt beat, below the lightest ORC wind", 0, 15, steady(0, 4)));
  const lon0 = CENTRE[1], tide = (hour) => Math.sin((2 * Math.PI * hour) / 12.42);
  list.push(
    scenario("veer_40deg_over_8h", "shifting", "Beat; the wind veers 40° over 8 h", 0, 40,
      (h) => [(Math.min(h, 8) / 8) * 40, 12]),
    scenario("back_40deg_over_8h", "shifting", "Beat; the wind backs 40° over 8 h", 0, 40,
      (h) => [(360 - (Math.min(h, 8) / 8) * 40) % 360, 12]),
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

// The least time in hours to make good `[east, north]` nautical miles in a
// steady wind and current. The quickest way mixes at most two headings, so
// try every pair.
export function optimum(polar, [east, north], { from, knots, current: [cu, cv] }) {
  const velocities = [];
  for (let h = 0; h < 360; h += 0.25) {
    const s = speedAt(polar, knots, h - from);
    const x = s * Math.sin(radians(h)) + cu, y = s * Math.cos(radians(h)) + cv;
    if (Math.hypot(x, y) > 1e-9) velocities.push([x, y]);
  }
  let least = Infinity;
  for (let i = 0; i < velocities.length; i++) {
    const [ax, ay] = velocities[i];
    // Along one heading alone
    if (Math.abs(ax * north - ay * east) < 1e-9 * Math.hypot(east, north) && ax * east + ay * north > 0) {
      least = Math.min(least, Math.hypot(east, north) / Math.hypot(ax, ay));
    }
    for (let j = i + 1; j < velocities.length; j++) {
      const [bx, by] = velocities[j], det = ax * by - ay * bx;
      if (Math.abs(det) < 1e-12) continue;
      const a = (east * by - north * bx) / det, b = (ax * north - ay * east) / det;
      if (a >= 0 && b >= 0) least = Math.min(least, a + b);
    }
  }
  return least;
}

// A field's flow at any time and place: bilinear in space, linear in time,
// held at its edges, as wind.js reads it
function sampler(f) {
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

// Sails a route through the fields: the hours it takes, and the hours spent
// on legs the boat could not hold
export function replay(polar, sc, lat, lon) {
  const air = sampler(sc.wind), sea = sc.current && sampler(sc.current), dt = 0.5 / 60;
  let hours = 0, pinched = 0;
  for (let i = 0; i + 1 < lat.length; i++) {
    const a = [lat[i], lon[i]], b = [lat[i + 1], lon[i + 1]], [e, n] = offset(a, b), length = Math.hypot(e, n);
    const course = (degrees(Math.atan2(e, n)) + 360) % 360;
    for (let done = 0; done < length - 1e-12;) {
      const f = done / length, la = a[0] + (b[0] - a[0]) * f, lo = a[1] + (b[1] - a[1]) * f;
      const [u, v] = air(hours, la, lo), tws = Math.hypot(u, v), from = directionFrom(u, v);
      const flow = sea ? sea(hours, la, lo) : [0, 0];
      let ground = madeGood(polar, tws, from, course, flow);
      if (ground === null) {
        // Pinched: the boat makes what progress it can along the course at the
        // best heading, as if it could then make up the ground lost to leeward
        pinched += dt;
        ground = 0;
        for (let h = 0; h < 360; h += 1) {
          const s = speedAt(polar, tws, h - from);
          if (s <= 0) continue;
          const x = s * Math.sin(radians(h)) + flow[0], y = s * Math.cos(radians(h)) + flow[1];
          ground = Math.max(ground, (x * e + y * n) / length);
        }
      }
      if (ground <= 1e-6) return { hours: Infinity, pinched };
      const step = Math.min(ground * dt, length - done);
      hours += step / ground;
      done += step;
    }
  }
  return { hours, pinched };
}

// Routes one scenario and measures the route
export function measure(polar, sc) {
  const grid = makeGrid(sc.start, sc.end);
  const land = new Uint8Array(grid.nx * grid.ny);
  const began = performance.now();
  const route = plan({
    start: sc.start, end: sc.end, depart: START, grid, land,
    wind: sc.wind, current: sc.current, polar, tackPenalty: 0,
  });
  const ms = performance.now() - began;
  const { lat, lon } = route.points, last = lat.length - 1;
  // From and to the cells the route starts and ends on, which the exact
  // answer must share to be fair at this scale
  const reference = sc.uniform
    ? optimum(polar, offset([lat[0], lon[0]], [lat[last], lon[last]]), sc.steady)
    : ISOCHRONE[sc.name];
  const sailed = replay(polar, sc, lat, lon);
  return {
    name: sc.name, group: sc.group, desc: sc.desc,
    hours: route.summary.hours, reference,
    gap: 100 * (route.summary.hours / reference - 1),
    replay: sailed.hours, drift: 100 * (sailed.hours / route.summary.hours - 1), pinched: 60 * sailed.pinched,
    manoeuvres: route.manoeuvres.length, cell: grid.cell, ms,
  };
}

// The checks on one result: a list of what is wrong, empty when all is well
export function faults(r) {
  const found = [];
  // An arrival quicker than the best possible means the router's physics are
  // too kind; the isochrone reference is itself a little slow
  if (r.gap < (r.group === "shifting" ? -1 : -0.2)) found.push(`${r.gap.toFixed(1)}% quicker than possible`);
  if (r.pinched > 1) found.push(`pinched for ${r.pinched.toFixed(0)} min`);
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
