// Routing over open water in a steady breeze, where the answer is known.
// Open this folder's page in a browser to run them.

import { readMask } from "../depth.js";
import { Polar } from "../polar.js";
import { distance, Helm, join, makeGrid, plan, RouteError } from "../router.js";
import { toGpx } from "../gpx.js";
import { keepOffLand } from "../coast.js";
import { latitude, mercator, Mesh, decode } from "../mesh.js";
import { planOnMesh } from "../meshroute.js";
import { fromLink, toLink } from "../share.js";

const DEPART = Date.UTC(2024, 5, 1, 12);
const SPEEDS = [6, 8, 10, 12, 14, 16, 20];
const ANGLES = [52, 60, 75, 90, 110, 120, 135, 150];
const START = [0, 0];

// A boat doing 6 knots on every point of sail, tacking through 90 degrees
const polar = new Polar({
  speeds: SPEEDS,
  angles: ANGLES,
  rows: ANGLES.map(() => SPEEDS.map(() => 6)),
  beatAngle: SPEEDS.map(() => 45),
  beatVmg: SPEEDS.map(() => 6 * Math.cos(Math.PI / 4)),
  runAngle: SPEEDS.map(() => 180),
  runVmg: SPEEDS.map(() => 6),
});

// The same wind everywhere, blowing from `direction`
function steady(direction, knots = 12) {
  const bearing = (direction * Math.PI) / 180;
  return {
    start: Date.UTC(2024, 5, 1),
    hours: [0, 48],
    lats: [-5, 5],
    lons: [-5, 5],
    u: new Float32Array(8).fill(-knots * Math.sin(bearing)),
    v: new Float32Array(8).fill(-knots * Math.cos(bearing)),
    strongest: knots,
  };
}

// Plans over a grid where `isLand(lon, lat)` says what is ashore
function route(end, wind, { isLand = () => false, depart = DEPART, ...options } = {}) {
  const grid = makeGrid(START, end);
  const land = new Uint8Array(grid.nx * grid.ny);
  grid.lats.forEach((lat, j) => grid.lons.forEach((lon, i) => {
    land[j * grid.nx + i] = isLand(lon, lat) ? 1 : 0;
  }));
  return { ...plan({ start: START, end, depart, grid, land, wind, polar, ...options }), isLand };
}

function near(actual, expected, tolerance, what) {
  if (!(Math.abs(actual - expected) <= tolerance * Math.abs(expected))) {
    throw new Error(`${what}: ${actual} is not within ${tolerance * 100}% of ${expected}`);
  }
}

function check(condition, what) {
  if (!condition) throw new Error(what);
}

function refuses(run, message) {
  try {
    run();
  } catch (error) {
    check(error instanceof RouteError && error.message.includes(message), `refused with "${error.message}"`);
    return;
  }
  throw new Error("was not refused");
}

// A mesh over the map tile at zoom 7 south-east of 0, 0, much as the build
// script builds one: `valueAt(lon, lat)` gives the value at a place, `LAND`,
// `UNKNOWN` or a class of depth, and a cell is split while it is coarser than
// zoom 13, and then down to zoom `finest` while the values at points over it
// differ. Not graded: the router must not need that to be right.
const LAND = 0, UNKNOWN = 254, DEEP = 16;
function testMesh(valueAt, finest = 15) {
  const bytes = [];
  const walk = (z, x, y) => {
    const side = 2 ** -z, lon = (f) => (x + f) * side * 360 - 180, lat = (f) => latitude((y + f) * side);
    const values = [];
    for (let i = 0; i <= 16; i++) for (let j = 0; j <= 16; j++) values.push(valueAt(lon((i + 0.01) / 16.02), lat((j + 0.01) / 16.02)));
    const middle = valueAt(lon(0.5), lat(0.5));
    if (z === finest || (z >= 13 && values.every((value) => value === middle))) return bytes.push(middle);
    bytes.push(255);
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) walk(z + 1, 2 * x + dx, 2 * y + dy);
  };
  walk(7, 64, 64);
  const found = { zoom: 7, depths: [0, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 10, 12, 15, 20], land: LAND, unknown: UNKNOWN };
  return new Mesh(found, [[64, 64, decode(Uint8Array.from(bytes), 7, 64, 64)]]);
}

// Plans over a test mesh from `from` to `to`, `[lat, lon]`, in the box round them
function meshRoute(mesh, from, to, wind, options = {}) {
  const bbox = [0.01, -2.8, 2.8, -0.01];
  const found = planOnMesh({ start: from, end: to, depart: DEPART, mesh, bbox, wind, polar, ...options });
  return found.polish() ?? found;
}

// Whether a route stays off the cells `bad(value)` says it may not sail,
// looked at closely along its legs, which are straight on the map
function offBad(route, mesh, bad) {
  const p = route.points, x = p.lon.map((lon) => (lon + 180) / 360), y = p.lat.map(mercator);
  for (let i = 0; i + 1 < p.lat.length; i++) {
    for (let f = 0; f <= 1; f += 0.005) {
      const px = x[i] + (x[i + 1] - x[i]) * f, py = y[i] + (y[i + 1] - y[i]) * f, cell = mesh.at(px, py);
      if (cell < 0 || bad(mesh.value[cell])) return `on ${mesh.value[cell]} at ${latitude(py)}, ${px * 360 - 180}`;
    }
  }
  return "";
}

// Tests that wait for something run after the others
const later = {
  async "a cape the grid is too coarse to see is sailed round"() {
    // A coast a quarter of a mile west of a reach north, and a cape off it,
    // half a mile high, that reaches across the route but is missing from the
    // coarse map the route is planned on
    const coast = (lon) => lon < -0.004;
    const cape = (lon, lat) => coast(lon) || (lat > 0.24 && lat < 0.25 && lon < 0.005);
    const { first, clear } = await offLand(coast, cape);
    check(clear.points.lat.some((lat, i) => lat > 0.24 && lat < 0.25 && clear.points.lon[i] >= 0.005), "did not go round the cape");
    check(clear.summary.hours > first.summary.hours && clear.summary.hours < first.summary.hours * 1.05,
      `${clear.summary.hours} hours round the cape, against ${first.summary.hours} across it`);
  },

  async "a spit reaching out of sight of the stretch is sailed round, not across"() {
    // The same, but the spit, a third of a mile high, reaches three and a half
    // miles out: past the grid just over the stretch, on which the planner
    // would move the end of the stretch across it to the near side
    const coast = (lon) => lon < -0.004;
    const spit = (lon, lat) => coast(lon) || (lat > 0.24 && lat < 0.245 && lon < 0.06);
    const { clear } = await offLand(coast, spit);
    check(clear.points.lat.some((lat, i) => lat > 0.24 && lat < 0.245 && clear.points.lon[i] >= 0.06), "did not go round the spit");
  },
};

// A reach north planned on a coarse map with only the `coast`, then kept off
// the `land` up close, checked to be clear of it, to keep its ends and to keep
// time running forward
async function offLand(coast, land) {
  const end = [0.5, 0], wind = steady(90);
  const first = route(end, wind, { isLand: coast });
  const grid = makeGrid(START, end), coarse = new Uint8Array(grid.nx * grid.ny);
  grid.lats.forEach((lat, j) => grid.lons.forEach((lon, i) => (coarse[j * grid.nx + i] = coast(lon) ? 1 : 0)));
  const masks = async (lons, lats) => {
    const fine = new Uint8Array(lons.length * lats.length);
    lats.forEach((lat, j) => lons.forEach((lon, i) => (fine[j * lons.length + i] = land(lon, lat) ? 1 : 0)));
    return fine;
  };
  const replan = async (start, to, depart, fine, fineLand) =>
    plan({ start, end: to, depart, grid: fine, land: fineLand, wind, polar });
  const clear = await keepOffLand(first, { grid, land: coarse, masks, replan });

  const p = clear.points, n = p.lat.length;
  for (let i = 0; i + 1 < n; i++) {
    for (let f = 0; f <= 1; f += 0.02) {
      const lat = p.lat[i] + (p.lat[i + 1] - p.lat[i]) * f, lon = p.lon[i] + (p.lon[i + 1] - p.lon[i]) * f;
      check(!land(lon + 0.0005, lat) || !land(lon - 0.0005, lat) || !land(lon, lat + 0.0005), `aground at ${lat}, ${lon}`);
    }
  }
  check(p.lat[0] === first.points.lat[0] && p.lat[n - 1] === first.points.lat.at(-1), "moved the start or the end");
  check(p.hours.every((hour, i) => !i || hour > p.hours[i - 1]), "time runs backwards");
  return { first, clear };
}

const tests = {
  "the polar has a no-go zone"() {
    check(polar.speed(30, 12) === 0, "sails at 30 degrees to the wind");
    near(polar.speed(90, 12), 6, 1e-6, "speed on a reach");
    near(polar.speed(90, 3), 1.5, 1e-6, "speed in half the lightest wind, a quarter of it");
    near(polar.speed(90, 40), 6, 1e-6, "speed above the table");
  },

  "a reach is sailed straight"() {
    const end = [0, 0.5], { summary, manoeuvres } = route(end, steady(0));
    near(summary.distance, distance(START, end), 0.01, "distance");
    near(summary.hours, distance(START, end) / 6, 0.01, "duration");
    check(manoeuvres.length === 0, "tacked on a reach");
  },

  "a current along the course speeds the boat up, one across slows it"() {
    // 6 knots through the water on a course due east, the wind from the north
    const helm = new Helm(polar), row = polar.row(12);
    const east = (u, v) => helm.hold(row, 0, 90, 1, 0, u, v);
    near(east(2, 0), 8, 1e-9, "fair current");
    near(east(-2, 0), 4, 1e-9, "foul current");
    near(east(0, 2), Math.sqrt(32), 1e-5, "cross current");
    // Pointing south of east into a current that sets north
    near(helm.heading, 90 + (Math.asin(2 / 6) * 180) / Math.PI, 1e-5, "heading");
    check(east(0, 7) === 0, "made way across a current stronger than the boat");
  },

  "the boat's speed comes from where it points, not from its course"() {
    // Close-hauled at 45 degrees with the wind from the north
    const helm = new Helm(polar), row = polar.row(12), rad = Math.PI / 180;
    const [e, n] = [Math.sin(45 * rad), Math.cos(45 * rad)];
    // A current setting east would need the boat to point inside the no-go zone
    check(helm.hold(row, 0, 45, e, n, 1, 0) === 0, "held a course that needs pointing too high");
    // One setting west lifts the boat: it makes good 40 degrees off the wind
    const [e40, n40] = [Math.sin(40 * rad), Math.cos(40 * rad)];
    const made = helm.hold(row, 0, 40, e40, n40, -1, 0);
    check(made > 0 && helm.heading >= 45, `made ${made} knots pointing ${helm.heading} degrees`);
    // The boat's own velocity plus the current lies along the course
    const x = 6 * Math.sin(helm.heading * rad) - 1, y = 6 * Math.cos(helm.heading * rad);
    near(Math.atan2(x, y) / rad, 40, 1e-4, "course made good");
    near(Math.hypot(x, y), made, 1e-4, "speed made good");
  },

  "a beat into a foul current is no quicker than it can be"() {
    // Tacking at 45 degrees makes good 6 cos 45 knots to windward, less the current
    const end = [0.5, 0], { summary } = route(end, steady(0), { current: steady(0, 1.5) });
    const least = distance(START, end) / (6 * Math.SQRT1_2 - 1.5);
    check(summary.hours >= least * 0.999, `${summary.hours} hours, quicker than ${least}`);
    // The nearest of the grid's headings to the best course made good, 57
    // degrees, is 59, which costs more here than in still water
    near(summary.hours, least, 0.07, "duration");
  },

  "a beat across a current points no closer than the boat can"() {
    const { points } = route([0.5, 0], steady(0), { current: steady(270, 1.5) });
    check(points.twa.every((twa) => Math.abs(twa) >= 44.5), "pointed inside the no-go zone");
  },

  "a reach is quicker with a fair current"() {
    const end = [0, 0.5];
    // Water flowing east at 2 knots: steady() takes where a flow comes from
    const fair = route(end, steady(0), { current: steady(270, 2) });
    near(fair.summary.hours, distance(START, end) / 8, 0.01, "duration");
  },

  "a beat is tacked"() {
    const end = [0.5, 0], { summary, points, manoeuvres } = route(end, steady(0));
    // Tacking through 90 degrees sails the square root of two times the distance
    near(summary.distance, distance(START, end) * Math.SQRT2, 0.03, "distance");
    check(points.twa.every((twa) => Math.abs(twa) >= 44), "sailed inside the no-go zone");
    check(manoeuvres.length >= 1 && manoeuvres.length <= 3, `${manoeuvres.length} tacks`);
    check(manoeuvres.every(({ kind }) => kind === "tack"), "gybed on a beat");
  },

  "polishing finds the best angle to the wind between the grid's headings"() {
    // A boat that points at 40 degrees, between the grid's headings of 38.7 and 45
    const pointer = new Polar({
      speeds: SPEEDS,
      angles: ANGLES,
      rows: ANGLES.map(() => SPEEDS.map(() => 6)),
      beatAngle: SPEEDS.map(() => 40),
      beatVmg: SPEEDS.map(() => 6 * Math.cos((40 * Math.PI) / 180)),
      runAngle: SPEEDS.map(() => 180),
      runVmg: SPEEDS.map(() => 6),
    });
    const end = [0.5, 0], first = route(end, steady(0), { polar: pointer }), best = first.polish();
    check(best && best.summary.hours < first.summary.hours, "not made quicker");
    near(best.summary.hours, distance(START, end) / (6 * Math.cos((40 * Math.PI) / 180)), 0.005, "duration");
    check(best.points.twa.every((twa) => Math.abs(twa) >= 39), "pointed inside the no-go zone");
  },

  "a route goes out as GPX, its tacks as waypoints"() {
    const found = route([0.5, 0], steady(0)), gpx = toGpx(found, { boat: "First & 40" });
    const names = [...gpx.matchAll(/<rtept[^>]*><time>[^<]*<\/time><name>([^<]*)<\/name>/g)].map(([, name]) => name);
    check(names[0] === "A" && names.at(-1) === "B", `waypoints ${names.join(", ")}`);
    check(names.filter((name) => /^(Tack|Gybe) /.test(name)).length === found.manoeuvres.length && names[1] === "Tack 1", `waypoints ${names.join(", ")}`);
    check((gpx.match(/<trkpt /g) ?? []).length === found.points.lat.length, "a point of the route missing from the track");
    check(gpx.includes(`<time>${new Date(DEPART).toISOString().replace(".000", "")}</time></trkpt>`), "the track does not start at the departure");
    check(gpx.includes("First &#38; 40") && !gpx.includes("First & 40"), "the boat's name is not escaped");
  },

  "the GPX route turns wherever the plan does"() {
    // A reach north round a cape, under sail and under engine: no tack on the way
    const cape = (lon, lat) => lat > 0.24 && lat < 0.26 && lon < 0.1;
    for (const options of [{}, { motorSpeed: 7 }]) {
      const found = route([0.5, 0], steady(options.motorSpeed ? 0 : 90), { isLand: cape, ...options });
      const stops = [...toGpx(found).matchAll(/<rtept lat="([^"]*)" lon="([^"]*)">.*?<name>([^<]*)/g)].map(([, lat, lon, name]) => [+lat, +lon, name]);
      check(stops.length < found.points.lat.length / 2 && stops[1][2] === "Turn 1", `waypoints ${stops.map(([, , name]) => name).join(", ")}`);
      // Each point of the plan is on the way from one waypoint to the next
      const p = found.points;
      let miles = 0, k = 0;
      for (let i = 0; i < p.lat.length; i++) {
        if (Math.abs(p.lat[i] - stops[k + 1][0]) < 1e-6 && Math.abs(p.lon[i] - stops[k + 1][1]) < 1e-6 && k + 2 < stops.length) k++;
        const [from, to] = [stops[k], stops[k + 1]], here = [p.lat[i], p.lon[i]];
        const round = distance(from, here) + distance(here, to) - distance(from, to);
        check(round < 1e-4, `the waypoints pass ${here} by`);
      }
      for (let i = 0; i + 1 < stops.length; i++) miles += distance(stops[i], stops[i + 1]);
      check(!cape(stops[3][1], stops[3][0]) && stops.some(([lat, lon]) => lat > 0.24 && lat < 0.26 && lon >= 0.1), "no waypoint off the cape");
      near(miles, found.summary.distance, 0.001, "distance from waypoint to waypoint");
    }
  },

  "the GPX route calls at the places the route goes through"() {
    const via = [0.3, 0.3], first = route(via, steady(90));
    const grid = makeGrid(via, [0.6, 0]), land = new Uint8Array(grid.nx * grid.ny);
    const second = plan({ start: via, end: [0.6, 0], depart: first.summary.arrive, grid, land, wind: steady(90), polar });
    const both = join([first, second]), at = both.vias[0];
    check(both.vias.length === 1 && at === first.points.lat.length - 1, `through points ${both.vias}`);
    const stop = toGpx(both).match(/<rtept lat="([^"]*)" lon="([^"]*)">[^\n]*<name>Via 1</);
    check(stop, "the place is not a waypoint");
    check(Math.abs(stop[1] - both.points.lat[at]) < 1e-6 && Math.abs(stop[2] - both.points.lon[at]) < 1e-6, "the waypoint is not at the place");
  },

  "the engine goes straight upwind"() {
    const end = [0.5, 0], { summary, points } = route(end, steady(0), { motorSpeed: 7 });
    check(points.motoring.every(Boolean), "sailed part of the way");
    near(summary.hours, distance(START, end) / 7, 0.01, "duration");
  },

  "the engine runs only in a wind too light to sail in"() {
    // In 12 knots of wind, more than three, the boat beats
    const end = [0.5, 0], motor = { motorSpeed: 5, motorWind: 3 };
    const sailed = route(end, steady(0), motor);
    check(!sailed.points.motoring.some(Boolean) && sailed.summary.motorHours === 0, "motored in a sailing breeze");
    check(sailed.summary.tacks >= 1, "did not beat");
    // In a knot of wind it motors straight there
    const calm = route(end, steady(0, 1), motor);
    check(calm.points.motoring.every(Boolean) && calm.summary.tacks === 0, "sailed in next to no wind");
    near(calm.summary.hours, distance(START, end) / 5, 0.01, "duration");
    near(calm.summary.motorHours, calm.summary.hours, 1e-9, "hours under engine");
  },

  "the engine, once started, runs until the wind is back to hold"() {
    // A reach in a wind from the east of so many knots, one hour after the
    // other, with the engine started in less than 3.8: where it motors, where it sails
    const reach = (knots, options = {}) => {
      const wind = steady(90), frames = knots.map((speed) => steady(90, speed));
      for (const key of ["u", "v"]) wind[key] = Float32Array.from(frames.flatMap((frame) => [...frame[key].slice(0, 4)]));
      wind.hours = knots.map((_, hour) => 12 + hour);
      wind.strongest = Math.max(...knots);
      const { points } = route([0.5, 0], wind, { motorSpeed: 5, motorWind: 3.8, ...options });
      const went = points.motoring.slice(0, -1).map((on) => (on ? "m" : "s")).join("").replace(/(.)\1+/g, "$1");
      return (expected, what) => check(went === expected, `${what}: ${went}`);
    };
    reach([4, 4])("s", "in a wind to sail in");
    reach([3, 3])("m", "in too light a wind");
    reach([12, 12, 12, 12, 1])("sm", "as the wind dies");
    reach([3, 30])("ms", "as the wind fills in");
    // A wind that is back for less than an hour at a time does not stop it
    const gusty = [4, 3, 4, 3, 4, 3, 4, 3, 4, 3];
    reach(gusty)("sm", "in a gusty wind");
    reach(gusty, { motoring: true })("m", "in a gusty wind, setting out under engine");
  },

  "the route goes around land"() {
    // A wall across the direct line, open at its northern end
    const isLand = (lon, lat) => Math.abs(lon - 0.25) < 0.02 && lat < 0.1;
    const { points } = route([0, 0.5], steady(180), { isLand });
    check(Math.max(...points.lat) >= 0.1, "did not round the wall");
    check(!points.lat.some((lat, i) => isLand(points.lon[i], lat)), "a point is ashore");
  },

  "a landlocked destination is refused"() {
    const isLand = (lon, lat) => Math.hypot(lon - 0.5, lat) < 0.1;
    refuses(() => route([0, 0.5], steady(0), { isLand }), "on land");
  },

  "a shoal anywhere in a cell makes it too shallow"() {
    // A picture of a 2 x 2 grid at two pixels to a cell: all deep (blue) but
    // for one shallow (red) pixel in the top row, and one pixel without data
    const pixels = new Uint8ClampedArray(64);
    for (let at = 0; at < 64; at += 4) pixels.set([0, 0, 255, 255], at);
    pixels.set([255, 0, 0, 255], 4);
    pixels.set([0, 0, 0, 0], 60);
    // and inland (green) pixels: three of the four in the south-west cell, one
    // in the south-east, which is mostly sea
    for (const at of [32, 36, 48, 56]) pixels.set([0, 255, 0, 255], at);
    const { shallow, inland } = readMask(pixels, 2, 2, 2);
    check(shallow.join() === "0,0,1,0", "the shoal is not in the north-west cell");
    check(inland.join() === "1,0,0,0", "the inland water is not in the south-west cell");
    check(readMask(new Uint8ClampedArray(64), 2, 2, 2) === null, "an empty picture counts as data");
  },

  "a plan comes back from its link as it went in"() {
    const plan = {
      stops: [[44.8263, 13.8321], [-33.9, -151.25], [44.6545, 14.2999]],
      depart: Date.UTC(2026, 11, 14, 8),
      boat: { sailnumber: "ITA/ITA 14&7", type: "First 40.7 · mod" },
      model: "icon_seamless", pace: "90", tack: "30", depth: "", motor: ["", "5"],
    };
    const link = toLink("https://tacktician.app/?via=old#top", plan);
    check(link.startsWith("https://tacktician.app/?via=44.8263_13.8321~-33.9000_-151.2500~"), `the link is ${link}`);
    check(link.includes("&t=2026-12-14T08Z&"), "the departure is not an hour of UTC");
    check(JSON.stringify(fromLink(link.split("?")[1])) === JSON.stringify(plan), "the plan read is not the plan shared");
    // The stops alone make a plan; anything less, or a stop that is none, makes none
    check(JSON.stringify(fromLink("?via=1_2~3_4&t=soon&motor=5")) === JSON.stringify({ stops: [[1, 2], [3, 4]] }), "what cannot be read is not left out");
    for (const query of ["", "?via=1_2", "?via=1_2~x_4", "?via=1_2~3_4_5"]) check(fromLink(query) === null, `"${query}" makes a plan`);
  },

  "on the mesh, a reach over open water is sailed straight, from A to B"() {
    const mesh = testMesh(() => DEEP), from = [-0.5, 0.5], to = [-0.5, 1.5];
    const route = meshRoute(mesh, from, to, steady(0));
    near(route.summary.distance, distance(from, to), 0.01, "distance");
    near(route.summary.hours, distance(from, to) / 6, 0.01, "duration");
    check(distance([route.points.lat[0], route.points.lon[0]], from) < 1e-6, "does not start at A");
    check(distance([route.points.lat.at(-1), route.points.lon.at(-1)], to) < 1e-6, "does not end at B");
  },

  "on the mesh, an island is sailed round, close by, and not across"() {
    // An island five miles across in the way of a reach east, its coast seen
    // only by the fine cells along it
    const island = (lon, lat) => Math.hypot(lon - 1, lat + 0.5) < 0.04;
    const mesh = testMesh((lon, lat) => (island(lon, lat) ? LAND : DEEP));
    const from = [-0.5, 0.8], to = [-0.5, 1.2], route = meshRoute(mesh, from, to, steady(0));
    check(!offBad(route, mesh, (value) => value === LAND), `aground: ${offBad(route, mesh, (value) => value === LAND)}`);
    // Round it, but closely: no more than a few per cent further than over it
    check(route.summary.distance < distance(from, to) * 1.05, `${route.summary.distance} miles round the island`);
  },

  "on the mesh, a narrow gap in a barrier is the way through"() {
    // A barrier of land from north to south across the whole tile, with a gap
    // a quarter of a mile wide in it; the coarse cells at sea see neither
    const barrier = (lon, lat) => Math.abs(lon - 1) < 0.01 && Math.abs(lat + 1.3) > 0.002;
    const mesh = testMesh((lon, lat) => (barrier(lon, lat) ? LAND : DEEP), 16);
    const route = meshRoute(mesh, [-1, 0.6], [-1.6, 1.4], steady(0));
    check(!offBad(route, mesh, (value) => value === LAND), `aground: ${offBad(route, mesh, (value) => value === LAND)}`);
    const p = route.points, k = p.lon.findIndex((lon) => lon > 1);
    const crossing = p.lat[k - 1] + ((p.lat[k] - p.lat[k - 1]) * (1 - p.lon[k - 1])) / (p.lon[k] - p.lon[k - 1]);
    check(Math.abs(crossing + 1.3) < 0.002, `crosses the barrier at ${crossing}, not through the gap`);
  },

  "on the mesh, water too shallow or of unknown depth is not sailed, and a pin there is moved off it"() {
    // A shoal of one metre and a patch of unknown depth across the direct line,
    // and B in more water of unknown depth, half a mile from water known deep
    const shoal = (lon, lat) => Math.abs(lon - 0.9) < 0.02 && Math.abs(lat + 0.5) < 0.05;
    const unknown = (lon, lat) => (Math.abs(lon - 1.1) < 0.02 && Math.abs(lat + 0.5) < 0.05) || (lon > 1.392 && Math.abs(lat + 0.5) < 0.01);
    const mesh = testMesh((lon, lat) => (shoal(lon, lat) ? 3 : unknown(lon, lat) ? UNKNOWN : DEEP));
    const to = [-0.5, 1.4], route = meshRoute(mesh, [-0.5, 0.6], to, steady(0), { minDepth: 2 });
    const bad = (value) => value === UNKNOWN || (value !== LAND && value < 4);
    check(!offBad(route, mesh, bad), `in water it may not sail: ${offBad(route, mesh, bad)}`);
    const end = [route.points.lat.at(-1), route.points.lon.at(-1)];
    check(distance(end, to) > 0.4 && distance(end, to) < 0.7, `ends ${distance(end, to)} miles from B`);
    // With no depth to keep, the shoal is sailed over, but never water of unknown depth
    const over = meshRoute(mesh, [-0.5, 0.6], [-0.5, 1.3], steady(0));
    check(over.summary.distance < route.summary.distance, "the shoal is avoided with no depth to keep");
    check(!offBad(over, mesh, (value) => value === UNKNOWN), "sails water of unknown depth");
  },

  "on the mesh, an end is not put in a pocket of water with no way out"() {
    // B on a lagoon closed off by land, its nearest water; open water further
    // off, within reach, is where the route ends instead
    const lagoon = (lon, lat) => Math.hypot(lon - 1.5, lat + 0.5) < 0.006;
    const ring = (lon, lat) => !lagoon(lon, lat) && Math.hypot(lon - 1.5, lat + 0.5) < 0.012;
    const mesh = testMesh((lon, lat) => (lagoon(lon, lat) ? DEEP : ring(lon, lat) || lon > 1.5 ? LAND : DEEP), 16);
    const to = [-0.5, 1.5], route = meshRoute(mesh, [-0.5, 1], to, steady(0));
    const end = [route.points.lat.at(-1), route.points.lon.at(-1)];
    check(Math.hypot(end[1] - 1.5, end[0] + 0.5) > 0.011, `ends at ${end}, in the lagoon`);
    check(!offBad(route, mesh, (value) => value === LAND), "aground");
  },

    "on the mesh, a boat with an engine motors up a harbour too narrow to tack in, dead to windward"() {
    // A basin one cell of the finest wide, a twelfth of a mile, reaching a
    // third of a mile south into the land, B at its head, and the wind from
    // the south; the engine is to start only in less wind than there is, but
    // motoring in and out of harbour is allowed within half a mile of A and B
    const middle = 1.0007; // (of a column of the finest cells)
    const basin = (lon, lat) => Math.abs(lon - middle) < 0.0006 && lat > -1.006;
    const mesh = testMesh((lon, lat) => (lat < -1 && !basin(lon, lat) ? LAND : DEEP), 18);
    const from = [-0.9, middle], to = [-1.005, middle];
    refuses(() => meshRoute(mesh, from, to, steady(180)), "No sailable route");
    const route = meshRoute(mesh, from, to, steady(180), { motorSpeed: 5, motorWind: 3 });
    const p = route.points, last = p.lat.length - 2;
    check(distance([p.lat.at(-1), p.lon.at(-1)], to) < 1e-6, "does not reach B");
    check(p.motoring[last], "does not motor in");
    // and only there: out at sea, in this wind, it sails
    check(p.motoring.slice(0, -1).some((motoring, i) => !motoring && distance([p.lat[i], p.lon[i]], to) > 1), "motors all the way");
    check(!offBad(route, mesh, (value) => value === LAND), "aground");
  },

    "a departure outside the forecast is refused"() {
    refuses(() => route([0, 0.5], steady(0), { depart: Date.UTC(2024, 6, 1) }), "outside the forecast");
  },
};

let failed = 0;
for (const [name, run] of [...Object.entries(tests), ...Object.entries(later)]) {
  const item = document.createElement("li");
  try {
    await run();
    item.className = "pass";
    item.textContent = `✓ ${name}`;
  } catch (error) {
    failed++;
    item.className = "fail";
    item.textContent = `✗ ${name}\n   ${error.message}`;
  }
  document.getElementById("results").append(item);
}
document.getElementById("total").textContent = failed ? `${failed} failed` : "All passed";
document.title = failed ? "FAILED" : "PASSED";
