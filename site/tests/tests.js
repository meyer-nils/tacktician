// Routing over open water in a steady breeze, where the answer is known.
// Open this folder's page in a browser to run them.

import { Polar } from "../polar.js";
import { comfort, onCurrent, rate, seaDiscomfort, windDiscomfort } from "../comfort.js";
import { distance, Helm, join, region, RouteError } from "../router.js";
import { toGpx } from "../gpx.js";
import { decode, latitude, mercator, readLinks } from "../mesh.js";
import { DEEP, inArea, LAND, testMesh, tilesOver, UNKNOWN } from "./testmesh.js";
import { AVOID, HARBOUR, planOnMesh, wayByWater } from "../meshroute.js";
import { fromLink, toLink } from "../share.js";
import { fillGaps, perturbed, position, readAt, readWaves } from "../wind.js";
import { light, sunAt } from "../sun.js";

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

// Plans from `START` over a mesh of deep water where `isLand(lon, lat)` says
// what is ashore, in the box round the two ends
function route(end, wind, { isLand = () => false, depart = DEPART, start = START, ...options } = {}) {
  const bbox = region(start, end);
  const mesh = testMesh((lon, lat) => (isLand(lon, lat) ? LAND : DEEP), 15, { tiles: tilesOver(bbox), coarsest: 11 });
  const found = planOnMesh({ start, end, depart, mesh, bbox, wind, polar, ...options });
  return Object.assign(found, { isLand });
}

// Whether the `i`th point of a route is out of the harbours: further from
// its two ends than a boat may always motor
function atSea({ lat, lon }, i) {
  return distance([lat[i], lon[i]], [lat[0], lon[0]]) > HARBOUR && distance([lat[i], lon[i]], [lat.at(-1), lon.at(-1)]) > HARBOUR;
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

// Whether a route stays out of the areas of the `bits`, as `offBad` looks;
// along their edges and through their corners it may go, as along a coast
function offArea(route, mesh, bits) {
  const p = route.points, x = p.lon.map((lon) => (lon + 180) / 360), y = p.lat.map(mercator), e = 1e-9;
  const inside = (px, py) => {
    const cell = mesh.at(px, py);
    return cell >= 0 && Boolean(mesh.area[cell] & bits);
  };
  for (let i = 0; i + 1 < p.lat.length; i++) {
    for (let f = 0; f <= 1; f += 0.005) {
      const px = x[i] + (x[i + 1] - x[i]) * f, py = y[i] + (y[i + 1] - y[i]) * f;
      if (inside(px - e, py - e) && inside(px + e, py - e) && inside(px - e, py + e) && inside(px + e, py + e)) {
        return `at ${latitude(py).toFixed(4)}, ${(px * 360 - 180).toFixed(4)}`;
      }
    }
  }
  return "";
}

const tests = {
  "the sun stands where the almanac has it"() {
    // At Greenwich at noon on the June solstice, some 62 degrees high; at
    // the equator at noon on the March equinox, all but overhead
    const greenwich = sunAt(Date.UTC(2026, 5, 21, 12, 2))(51.4769, 0);
    check(Math.abs(greenwich - 62) < 0.2, `Greenwich at the solstice: ${greenwich.toFixed(2)}°`);
    const equator = sunAt(Date.UTC(2026, 2, 20, 12, 7))(0, 0);
    check(equator > 89.5, `the equator at the equinox: ${equator.toFixed(2)}°`);
    // Pula on 19 December 2026: up a little before 06:40 UTC, down a little
    // before 15:30, and night at midnight
    const pula = (h, m) => sunAt(Date.UTC(2026, 11, 19, h, m))(44.87, 13.85);
    check(light(pula(6, 30)) === "civil twilight" && light(pula(6, 45)) === "daylight", "sunrise at Pula");
    check(light(pula(15, 20)) === "daylight" && light(pula(15, 35)) === "civil twilight", "sunset at Pula");
    check(light(pula(23, 0)) === "night", "midnight at Pula");
  },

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
      check(stops.length <= found.points.lat.length && stops[1][2] === "Turn 1", `waypoints ${stops.map(([, , name]) => name).join(", ")} of ${found.points.lat.length} points`);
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
    const second = route([0.6, 0], steady(90), { start: via, depart: first.summary.arrive });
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
    check(!sailed.points.motoring.some((on, i) => on && atSea(sailed.points, i)), "motored in a sailing breeze");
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
      // (out of the harbours, where the engine may always run)
      const went = points.motoring.slice(0, -1).filter((_, i) => atSea(points, i)).map((on) => (on ? "m" : "s")).join("").replace(/(.)\1+/g, "$1");
      return (expected, what) => check(went === expected, `${what}: ${went}`);
    };
    reach([4, 4])("s", "in a wind to sail in");
    reach([3, 3])("m", "in too light a wind");
    reach([12, 12, 12, 12, 1])("sm", "as the wind dies");
    reach([3, 3, 30])("ms", "as the wind fills in");
    // A wind that is back for less than an hour at a time does not stop it
    const gusty = [4, 3, 4, 3, 4, 3, 4, 3, 4, 3];
    // (it leaves harbour under engine, as it may, and so never stops it)
    reach(gusty)("m", "in a gusty wind");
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

  "a plan comes back from its link as it went in"() {
    const plan = {
      stops: [[44.8263, 13.8321], [-33.9, -151.25], [44.6545, 14.2999]],
      depart: Date.UTC(2026, 11, 14, 8),
      boat: { sailnumber: "ITA/ITA 14&7", type: "First 40.7 · mod" },
      model: "icon_seamless", pace: "90", tack: "30", depth: "", motor: ["", "5"], limits: ["30", ""], avoid: ["no_entry", "structure"],
    };
    const link = toLink("https://tacktician.app/?via=old#top", plan);
    check(link.startsWith("https://tacktician.app/?via=44.8263_13.8321~-33.9000_-151.2500~"), `the link is ${link}`);
    check(link.includes("&t=2026-12-14T08Z&"), "the departure is not an hour of UTC");
    check(JSON.stringify(fromLink(link.split("?")[1])) === JSON.stringify(plan), "the plan read is not the plan shared");
    // The stops alone make a plan; anything less, or a stop that is none, makes none
    check(JSON.stringify(fromLink("?via=1_2~3_4&t=soon&motor=5")) === JSON.stringify({ stops: [[1, 2], [3, 4]] }), "what cannot be read is not left out");
    for (const query of ["", "?via=1_2", "?via=1_2~x_4", "?via=1_2~3_4_5"]) check(fromLink(query) === null, `"${query}" makes a plan`);
    // Keeping out of no area is not keeping out of the usual ones
    check(JSON.stringify(fromLink(toLink("https://tacktician.app/", { stops: [[1, 2], [3, 4]], avoid: [] }).split("?")[1]).avoid) === "[]", "keeping out of none is lost");
  },

  "the mesh's cells in an area read as their depth, with the area apart"() {
    // A tile cut once: deep water in area 4, water of unknown depth in area
    // 5, deep water in none, and water of unknown depth in none
    const bytes = Uint8Array.from([255, (4 << 5) | DEEP, 5 << 5, DEEP, UNKNOWN]);
    const cells = decode(bytes, 7, 64, 64);
    check(cells.value.join() === [DEEP, UNKNOWN, DEEP, UNKNOWN].join(), `values ${cells.value.join()}`);
    check(cells.area.join() === [1 << 4, 1 << 5, 1, 1].join(), `areas ${cells.area.join()}`);
    // Read as one cell, it is of the worst depth, and its water in all of them
    const one = decode(bytes, 7, 64, 64, 255, () => false);
    check(one.value.length === 1 && one.value[0] === UNKNOWN && one.area[0] === ((1 << 4) | (1 << 5) | 1), `merged: ${one.value[0]} in ${one.area[0]}`);
    // Read as one cell for being all deep, only where all of it is in the same areas
    const deep = (first) => decode(Uint8Array.from([255, first, (4 << 5) | DEEP, (4 << 5) | DEEP, (4 << 5) | DEEP]), 7, 64, 64, 255, null, false, LAND, UNKNOWN, DEEP);
    const same = deep((4 << 5) | DEEP), apart = deep(DEEP);
    check(same.value.length === 1 && same.value[0] === DEEP && same.area[0] === 1 << 4, `deep: ${same.value.length} cells in ${same.area[0]}`);
    check(apart.value.length === 4, `deep, partly in no area: ${apart.value.length} cells`);
  },

  "a route keeps out of an area it is to, round it, and sails through one it may"() {
    // Across the way east, a square of no entry; and as it is, closed at times
    const end = [0, 0.5], wind = steady(0), bbox = region(START, end);
    const square = (lon, lat) => lon > 0.2 && lon < 0.3 && Math.abs(lat) < 0.1;
    const over = (number) => testMesh((lon, lat) => (square(lon, lat) ? inArea(number, DEEP) : DEEP), 15,
      { tiles: tilesOver(bbox), coarsest: 11, areas: ["closed_at_times", "anchorage", "restricted_entry", "structure", "no_entry"] });
    const plan = (mesh, avoid) => {
      const found = planOnMesh({ start: START, end, depart: DEPART, mesh, bbox, wind, polar, avoid });
      return found.polish() ?? found;
    };
    const shut = over(5), round = plan(shut, AVOID);
    const inside = offArea(round, shut, 1 << 5);
    check(!inside, `through the area kept out of: ${inside}`);
    check(Math.max(...round.points.lat.map(Math.abs)) >= 0.09, "not round the area"); // (along the cells that hold its edge)
    // Closed at times, by default: straight through
    const open = plan(over(1), AVOID);
    check(Math.max(...open.points.lat.map(Math.abs)) < 0.02, "round an area closed only at times");
    // And with none kept out of, through the one of no entry too
    const through = plan(shut, []);
    check(Math.max(...through.points.lat.map(Math.abs)) < 0.02, "round an area of no entry, though told to keep out of none");
  },

  "from A in an area kept out of, the route leaves it, but not into another"() {
    // A in a square of no entry, opening east onto one of restricted entry
    // and, round them, onto water in none
    const end = [0, 0.5], bbox = region(START, end);
    const shut = (lon, lat) => Math.abs(lon) < 0.08 && Math.abs(lat) < 0.08, next = (lon, lat) => lon >= 0.08 && lon < 0.16 && Math.abs(lat) < 0.08;
    const mesh = testMesh((lon, lat) => (shut(lon, lat) ? inArea(5, DEEP) : next(lon, lat) ? inArea(3, DEEP) : DEEP), 15,
      { tiles: tilesOver(bbox), coarsest: 11, areas: ["closed_at_times", "anchorage", "restricted_entry", "structure", "no_entry"] });
    const plan = (from, to) => {
      const found = planOnMesh({ start: from, end: to, depart: DEPART, mesh, bbox, wind: steady(0), polar, avoid: [...AVOID, "restricted_entry"] });
      return found.polish() ?? found;
    };
    const found = plan(START, end);
    const other = offArea(found, mesh, 1 << 3);
    check(!other, `into the other area: ${other}`);
    // And to B in it, the same way back
    const back = plan(end, START);
    const into = offArea(back, mesh, 1 << 3);
    check(!into, `to B through the other area: ${into}`);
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

  "on the mesh, a boat beats up a long, narrow channel, tacking from bank to bank"() {
    // A band of land twelve miles wide across the whole tile, and a channel
    // through it, straight east and then one askew to the cells, the wind
    // blowing straight down each: the only way is to tack all the way up, for
    // which the search must have places to turn at across the channel
    for (const [slope, width] of [[0, 0.006], [0.3, 0.012]]) {
      const middle = (lon) => -1.3037 + slope * (lon - 1);
      const mesh = testMesh((lon, lat) => (Math.abs(lon - 1) < 0.1 && Math.abs(lat - middle(lon)) > width / 2 ? LAND : DEEP), 18);
      const from = [middle(0.8), 0.8], to = [middle(1.2), 1.2];
      const route = meshRoute(mesh, from, to, steady(90 - (Math.atan(slope) * 180) / Math.PI));
      check(!offBad(route, mesh, (value) => value === LAND), `aground: ${offBad(route, mesh, (value) => value === LAND)}`);
      check(distance([route.points.lat.at(-1), route.points.lon.at(-1)], to) < 1e-6, "does not reach B");
      // No more than a fifth longer than a beat over open water, tacks and all
      const beat = (distance(from, to) * Math.SQRT2) / 6;
      check(route.summary.hours < beat * 1.2, `${route.summary.hours} hours, for a beat of ${beat}`);
    }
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

  "on the mesh, a waypoint is no harbour, nor are A and B out at sea: near them the engine runs only as the wind asks"() {
    // B three miles dead to windward of A, in a wind to sail in, each with an
    // islet a third of a mile west of it: from a harbour the boat motors out,
    // and sails once at sea; from a waypoint it sails from the start, and
    // between waypoints all the way
    const islet = (lon, lat) => Math.abs(lon - 0.994) < 0.001 && (Math.abs(lat + 1) < 0.001 || Math.abs(lat + 1.05) < 0.001);
    const mesh = testMesh((lon, lat) => (islet(lon, lat) ? LAND : DEEP), 18);
    const from = [-1, 1], to = [-1.05, 1], motor = { motorSpeed: 5, motorWind: 3 };
    const shown = (p) => p.motoring.map(Number).join("");
    const harbours = meshRoute(mesh, from, to, steady(180), motor).points;
    check(harbours.motoring[0], `does not motor out of harbour: ${shown(harbours)}`);
    check(harbours.motoring.some((motoring, i) => !motoring && atSea(harbours, i)), `motors all the way: ${shown(harbours)}`);
    const waypoints = meshRoute(mesh, from, to, steady(180), { ...motor, fromHarbour: false, toHarbour: false }).points;
    check(!waypoints.motoring.some(Boolean), `motors between waypoints: ${shown(waypoints)}`);
    const into = meshRoute(mesh, from, to, steady(180), { ...motor, fromHarbour: false }).points;
    check(!into.motoring[0], `motors away from a waypoint: ${shown(into)}`);
    // With no land within half a mile of them, A and B are no harbours:
    // in open water, and with the islets a mile off
    const open = meshRoute(testMesh(() => DEEP, 18), from, to, steady(180), motor).points;
    check(!open.motoring.some(Boolean), `motors out of or into a place at sea: ${shown(open)}`);
    const off = [-1, 1.012], beyond = [-1.05, 1.012];
    const far = meshRoute(mesh, off, beyond, steady(180), motor).points;
    check(!far.motoring.some(Boolean), `motors a mile off the land: ${shown(far)}`);
  },

  "on the mesh, the engine once started coming into harbour stays on to the end"() {
    // A channel one cell of the finest wide, a fifth of a mile south through
    // the land, into a lagoon with B a quarter of a mile east of its inner
    // end; the wind from the south. The channel is dead to windward, so it is
    // motored; across the lagoon, a reach, sailing would be quicker again
    const middle = 1.0007; // (of a column of the finest cells)
    const channel = (lon, lat) => Math.abs(lon - middle) < 0.0006 && lat > -1.0035;
    const lagoon = (lon, lat) => lat < -1.003 && lat > -1.008 && lon > middle - 0.001 && lon < middle + 0.006;
    const mesh = testMesh((lon, lat) => (lat < -1 && !channel(lon, lat) && !lagoon(lon, lat) ? LAND : DEEP), 18);
    const from = [-0.9, middle], to = [-1.0055, middle + 0.004];
    const route = meshRoute(mesh, from, to, steady(180), { motorSpeed: 5, motorWind: 3 });
    const p = route.points, legs = p.lat.length - 1;
    check(distance([p.lat.at(-1), p.lon.at(-1)], to) < 1e-6, "does not reach B");
    const started = p.motoring.findIndex((motoring, i) => motoring && distance([p.lat[i], p.lon[i]], to) <= HARBOUR);
    check(started >= 0 && started < legs - 1, "does not motor up the channel");
    check(p.motoring.slice(started, legs).every(Boolean), `sails again after the engine was started: ${p.motoring.slice(started, legs).map(Number).join("")}`);
    // and it is the reach that is motored: sailed, it would be quicker
    check(p.speed[legs - 1] === 5, `the last leg at ${p.speed[legs - 1]} knots`);
    check(!offBad(route, mesh, (value) => value === LAND), "aground");
  },

  "on the mesh's coarse level, the way by water goes through the openings that join, for a boat they are deep enough for"() {
    // Three nodes in a row at zoom 9, as scripts/build_links.py writes them:
    // the first with an opening on its east edge, the last with one on its
    // west, and the middle one with an opening on either side, linked inside
    // it by water of class 9 over twenty miles, through six places
    const nodes = [
      [256, 256, [[3, 100, 200]], []],
      [257, 256, [[2, 150, 250], [3, 300, 400]], [[0, 1, 9, 2000]]],
      [258, 256, [[2, 350, 450]], []],
    ];
    const bytes = [0, 0, 0, 0], two = (value) => bytes.push(value & 255, value >> 8);
    bytes[0] = nodes.length;
    for (const [x, y, openings, links] of nodes) {
      [x, y, openings.length, links.length].forEach(two);
      for (const [edge, start, end] of openings) bytes.push(edge), two(start), two(end);
      for (const [a, b, depth, length] of links) two(a), two(b), bytes.push(depth), two(length), bytes.push(...Array.from({ length: 12 }, (_, k) => 20 + k));
    }
    const links = readLinks(Uint8Array.from(bytes).buffer, 1024);
    const middle = (x, y) => [latitude((y + 0.5) / 512), ((x + 0.5) / 512) * 360 - 180];
    const from = middle(256, 256), to = middle(258, 256);
    const way = wayByWater(links, from, to, 5);
    // The four openings, and the six places between the middle node's two
    check(way.length === 10, `${way.length} places on the way`);
    check(way.every(([lat, lon]) => lon > from[1] - 0.01 && lon < to[1] + 0.01 && Math.abs(lat - from[0]) < 0.7), "a place off the way");
    check(wayByWater(links, from, to, 10).length === 0, "a way through water too shallow");
    check(wayByWater(links, from, middle(256, 256), 5).length === 0, "a way within one node");
  },

  "a forecast of the ensemble changes the forecast by as much as it differs"() {
    // A north wind of 12 knots, and a difference of 3 knots from the west on a coarser grid
    const forecast = steady(0), difference = { start: forecast.start, hours: [0, 48], lats: [-5, 5], lons: [-5, 5], u: new Float32Array(8).fill(3), v: new Float32Array(8) };
    const changed = perturbed(forecast, difference);
    check(changed.u.every((u, i) => Math.abs(u - forecast.u[i] - 3) < 1e-6) && changed.v.every((v, i) => v === forecast.v[i]), "the difference is not added");
    near(changed.strongest, Math.hypot(12, 3), 1e-6, "strongest wind");
  },

  "the waves are read where the marine service has them, and none ashore"() {
    // Two points by two, at two hours: the north-east one ashore, with no
    // values, as the service answers there
    const start = Date.UTC(2024, 5, 1), at = (series) => ({ wave_height: series[0], wave_direction: series[1], wave_period: series[2] });
    const payload = [
      { hourly: at([[1, 2], [0, 0], [5, 6]]) }, // from the north
      { hourly: at([[1, 2], [90, 90], [5, 6]]) }, // from the east
      { hourly: at([[1, 2], [0, 0], [5, 6]]) },
      { hourly: at([[null, null], [null, null], [null, null]]) },
    ];
    const waves = readWaves(payload, { start, hours: [0, 1], lats: [0, 1], lons: [0, 1] });
    check(Math.abs(waves.v[0] + 1) < 1e-6 && Math.abs(waves.u[0]) < 1e-6, "waves from the north do not run south");
    check(Math.abs(waves.u[1] + 1) < 1e-6, "waves from the east do not run west");
    check(Number.isNaN(waves.height[3]) && Number.isNaN(waves.height[7]), "the point ashore has waves");

    // Read half an hour in, at the middle: of the three points at sea alone
    const [height, period, shared] = readAt(waves, start + 0.5 * 3600000, ["height", "period"])(0.5, 0.5);
    near(height, 1.5, 1e-6, "height in the middle");
    near(period, 5.5, 1e-6, "period in the middle");
    check(shared === 1, "the middle is not well inside");
    check(Number.isNaN(readAt(waves, start, ["height"])(1, 1)[0]), "waves read ashore");
    check(readAt(waves, start, ["height"])(1.5, 0.5) === null, "waves read outside the field");
    // The wind's sea and the swell apart, where the service tells them: the
    // swell's height what is left of the waves' beside the wind's sea
    check(Number.isNaN(waves.windHeight[0]) && Number.isNaN(waves.swellHeight[0]), "a wind sea where the service has none");
    const both = { hourly: { ...at([[5, 5], [270, 270], [6, 6]]), wind_wave_height: [3, null], wind_wave_direction: [0, null], wind_wave_period: [4, null], swell_wave_direction: [90, 90], swell_wave_period: [11, 11] } };
    const apart = readWaves([both], { start, hours: [0, 1], lats: [0], lons: [0] });
    check(apart.windHeight[0] === 3 && apart.windPeriod[0] === 4 && Math.abs(apart.windV[0] + 3) < 1e-6, "the wind's sea is not read");
    near(apart.swellHeight[0], 4, 1e-6, "the swell's height");
    check(apart.swellPeriod[0] === 11 && Math.abs(apart.swellU[0] + 4) < 1e-6, "the swell does not run west from the east");
    check(apart.height[1] === 5 && Number.isNaN(apart.windHeight[1]) && Number.isNaN(apart.swellHeight[1]), "an hour without the wind's sea");
    // and a field with every point known reads as it did, straight between them
    const wind = steady(90, 10), [u] = readAt(wind, wind.start + 3600000)(-2, 3);
    near(u, -10, 1e-6, "the wind's eastward part");
  },

  "a place along an axis is found as a fractional index, the ends held"() {
    const hours = [0, 1, 2, 3, 6, 12];
    check(position(hours, 2.5) === 2.5 && position(hours, 4) === 3 + 1 / 3 && position(hours, 12) === 5, "within the axis");
    check(position(hours, -1) === 0 && position(hours, 20) === 5 && position([7], 3) === 0, "beyond it, or on one of a single point");
    check(position(hours, 3) === 3 && position(hours, 1) === 1, "on its points");
  },

  "a passage is rated for its comfort: by the wind felt, and the waves' height, steepness and direction"() {
    // The wind felt: a beat counts for more than a run in the same wind
    check(windDiscomfort({ tws: 8, twa: 45, speed: 5 }) === 0, "a light wind takes from the comfort");
    check(windDiscomfort({ tws: 20, twa: 45, speed: 6 }) > 0.3, "a beat in 20 knots is easy");
    check(windDiscomfort({ tws: 20, twa: 170, speed: 7 }) === 0, "a run in 20 knots is not easy");
    check(windDiscomfort({ tws: 45, twa: 60, speed: 7 }) === 1, "a gale does not take all the comfort");
    // The sea: small waves take nothing, a long swell less than a short sea
    // of the same height, and a larger boat minds the same sea less
    const sea = (more) => seaDiscomfort({ height: 2, period: 6, angle: 0, length: 10, ...more });
    check(seaDiscomfort({ height: 0.4, period: 4, angle: 0, length: 10 }) === 0, "small waves take from the comfort");
    check(sea() > 0.5 && sea() < 1, `two metres of wind sea from ahead take ${sea()}`);
    check(sea({ period: 11 }) < sea() / 2, "a long swell counts as a wind sea does");
    check(sea({ period: 4.5 }) > sea(), "a short chop counts for no more");
    check(sea({ length: 15 }) < sea() && sea({ length: 7 }) > sea(), "the boat's length does not count");
    check(sea({ length: 0 }) === sea(), "a boat of unknown length is not taken for one of ten metres");
    // and from astern less than from ahead or abeam, where under motor the boat rolls
    check(sea({ angle: 180 }) < sea({ angle: 90 }) && sea({ angle: 60 }) < sea(), "the waves' direction does not count");
    check(sea({ angle: 90, motoring: true }) > sea({ angle: 90 }), "the boat rolls no more under motor");
    // A current against the waves heightens and shortens them, one with them eases them
    const [higher, longer] = onCurrent(4.5, -1.9), [lower, stretched] = onCurrent(4.5, 1.9);
    check(higher > 1.3 && higher < 1.7 && longer > 0.6 && longer < 0.8, `waves against two knots: ${higher} as high, ${longer} as long`);
    check(lower < 1 && lower > 0.7 && stretched > 1, `waves with two knots: ${lower} as high, ${stretched} as long`);
    check(onCurrent(4.5, -8)[0] === onCurrent(4.5, -20)[0] && onCurrent(4.5, -8)[0] < 2.5, "a current that would stop the waves is not held");
    const tide = (current) => seaDiscomfort({ height: 1.1, period: 4.5, angle: 45, length: 10, current });
    check(tide(-1.9) > 2 * tide(0) && tide(1.9) < tide(0), `wind against tide: ${tide(-1.9)}, none: ${tide(0)}, with it: ${tide(1.9)}`);
    check(seaDiscomfort({ height: 2, length: 10, current: -2 }) === seaDiscomfort({ height: 2, length: 10 }), "waves of no known period change with the current");
    // The wind's sea and the swell apart: a chop on a long swell counts for
    // more than the two as one sea of their mean period, and the two are
    // felt together as their energies add
    const chop = { height: 1, period: 3.5, angle: 0, length: 10 }, swell = { height: 1.5, period: 10, angle: 90 };
    check(seaDiscomfort({ ...chop, swell }) > seaDiscomfort({ height: Math.hypot(1, 1.5), period: 7, angle: 45, length: 10 }), "a chop on a swell counts as one long sea");
    check(seaDiscomfort({ ...chop, swell }) > seaDiscomfort(chop) && seaDiscomfort({ ...chop, swell: { height: 0 } }) === seaDiscomfort(chop), "the swell does not add to the wind's sea");
    near(seaDiscomfort({ height: 0, length: 10, swell: { ...swell, height: 3 } }), seaDiscomfort({ ...swell, height: 3, length: 10 }), 1e-9, "a swell alone");
    near(seaDiscomfort({ height: 2, length: 10 }), seaDiscomfort({ height: 2, period: Math.sqrt(2 / (1.56 * 0.04)), angle: 0, length: 10 }), 1e-9, "waves of no known period and direction");

    // A moment, and a passage: half of it easy, half in a hard sea
    const easy = { tws: 10, twa: 90, speed: 6, motoring: false, sea: { height: 0.3, period: 4, angle: 90 } };
    const hard = { ...easy, sea: { height: 4, period: 6, angle: 0 } };
    check(comfort(easy, 10) === 100 && comfort(hard, 10) === 0, "a moment's comfort");
    const all = rate([easy, easy, hard, hard], 10);
    check(all.least === 0 && all.most === 100 && all.seas === 1, "its worst and its best moment, or the waves known");
    // without waves known, the wind alone is rated
    const windy = { tws: 25, twa: 50, speed: 6, sea: null };
    near(comfort(windy), 100 * (1 - windDiscomfort(windy)), 1e-9, "by the wind alone");
    const blind = rate([{ ...easy, sea: null }, windy]);
    check(blind.seas === 0 && blind.most === 100 && blind.least < 50 && blind.least > 20, `by the wind alone: ${blind.least}`);
  },

  "a gap in the wind is filled, not read as a calm"() {
    // Two points by one: the first with gaps, the second with no wind at all
    const series = [[[5, null, 7, null], [90, null, 100, 110]], [[null, null, null, null], [null, null, null, null]]];
    const [first, second] = fillGaps(series, [0], [0, 1], 4);
    check(JSON.stringify(first) === JSON.stringify([[5, 5, 7, 7], [90, 90, 100, 100]]), `the first point reads ${JSON.stringify(first)}`);
    check(JSON.stringify(second) === JSON.stringify(first), "a point with none does not take the nearest's");
    const [leading] = fillGaps([[[null, 4], [null, 30]]], [0], [0], 2);
    check(JSON.stringify(leading) === JSON.stringify([[4, 4], [30, 30]]), "a gap at the start does not take the first after");
  },

  "a route keeps out of waves higher than allowed, and goes round them"() {
    // A patch of 4 m waves astride the direct line east, a calm sea about it
    const lats = [-2, -0.1, -0.05, 0.05, 0.1, 2], lons = [-2, 0.1, 0.2, 0.3, 0.4, 2], frame = lats.length * lons.length;
    const height = new Float32Array(2 * frame);
    for (let t = 0; t < 2; t++) for (const j of [2, 3]) for (const i of [2, 3]) height[t * frame + j * lons.length + i] = 4;
    const wind = steady(0);
    const waves = { start: wind.start, hours: [0, 48], lats, lons, height, period: height.map(() => 6), u: height.map(() => 0), v: height.map((h) => -h) };
    const current = { start: wind.start, hours: [0, 48], lats, lons, u: new Float32Array(2 * frame), v: new Float32Array(2 * frame), strongest: 0, waves };
    const seaAt = (lat, lon) => readAt(waves, wind.start, ["height"])(lon, lat)[0];
    const end = [0, 0.5];

    const free = route(end, wind, { current }), freePeak = Math.max(...free.points.lat.map((lat, i) => seaAt(lat, free.points.lon[i])));
    check(freePeak > 3, `without a limit the reach does not cross the waves: at most ${freePeak.toFixed(2)} m`);
    for (const found of [route(end, wind, { current, maxWaves: 2 })]) {
      for (const shown of [found, found.polish() ?? found]) {
        const p = shown.points;
        for (let i = 0; i < p.lat.length; i++) check(seaAt(p.lat[i], p.lon[i]) <= 2 + 1e-6, `at ${p.lat[i].toFixed(3)}, ${p.lon[i].toFixed(3)} the waves are ${seaAt(p.lat[i], p.lon[i]).toFixed(2)} m`);
        for (let i = 0; i + 1 < p.lat.length; i++) {
          const middle = seaAt((p.lat[i] + p.lat[i + 1]) / 2, (p.lon[i] + p.lon[i + 1]) / 2);
          check(middle <= 2.5, `a leg crosses waves of ${middle.toFixed(2)} m`);
        }
        check(distance([p.lat.at(-1), p.lon.at(-1)], end) < 1e-6, "does not reach B");
        check(shown.summary.hours > free.summary.hours, "no longer than straight through the waves");
      }
    }
  },

  "a route keeps out of wind stronger than allowed: refused where it blows so at A, or everywhere"() {
    refuses(() => route([0, 0.5], steady(0, 12), { maxWind: 10 }), "the wind is 12 kn");
    check(route([0, 0.5], steady(0, 12), { maxWind: 15 }).summary.hours > 0, "refused in a wind within the limit");
  },

    "a departure outside the forecast is refused"() {
    refuses(() => route([0, 0.5], steady(0), { depart: Date.UTC(2024, 6, 1) }), "outside the forecast");
  },
};

let failed = 0;
for (const [name, run] of Object.entries(tests)) {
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

// Opened with `?report`, as scripts/run_tests.py does before a deploy: what
// came of each test, told to the server the page came from
if (new URLSearchParams(location.search).has("report")) {
  await fetch("report", {
    method: "POST",
    body: JSON.stringify({
      title: document.title,
      total: document.getElementById("total").textContent,
      results: [...document.querySelectorAll("#results li")].map((item) => item.textContent),
    }),
  });
}
