// Quickest sailable route between two points, by search over a grid.
//
// Land and the boat's no-go zone are hard constraints rather than penalties: a
// leg that would run aground, or that points closer to the wind than the boat
// can sail, simply is not an edge of the graph. Because the cost of a leg
// depends on when the boat gets there, and time only ever moves forward, the
// changing forecast is respected as the passage runs.

import { GridWind, directionFrom } from "./wind.js";

const REACH = 5; // a leg may span this many cells, which gives the boat 80 headings
const MAX_CELLS = 100_000; // grid cells in the routed region
const MIN_CELL = 0.02; // smallest grid cell, in nautical miles
const MIN_MARGIN = 2; // least room around the direct line, in nautical miles
const MAX_SNAP = 2; // how far an end point may lie from usable water, in nautical miles
const HOUR = 3600000;

export class RouteError extends Error {}
// Raised when the search runs dry: a wider region may still hold a way round
export class NoRouteError extends RouteError {}

const radians = (degrees) => (degrees * Math.PI) / 180;

// Great circle distance in nautical miles between two `[lat, lon]` points
export function distance([lat1, lon1], [lat2, lon2]) {
  const a =
    Math.sin(radians(lat2 - lat1) / 2) ** 2 +
    Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(radians(lon2 - lon1) / 2) ** 2;
  return ((2 * Math.asin(Math.sqrt(a)) * 180) / Math.PI) * 60;
}

// The `[west, south, east, north]` box searched for a route. The margin, a
// share of the direct distance, leaves room for a long tack to either side of
// the direct line, or for the way round a headland when made larger.
export function region(start, end, share = 0.5) {
  const margin = Math.max(share * distance(start, end), MIN_MARGIN) / 60;
  const stretch = 1 / Math.cos(radians((start[0] + end[0]) / 2));
  return [
    Math.min(start[1], end[1]) - margin * stretch,
    Math.max(Math.min(start[0], end[0]) - margin, -85),
    Math.max(start[1], end[1]) + margin * stretch,
    Math.min(Math.max(start[0], end[0]) + margin, 85),
  ];
}

// A grid of roughly square cells over the region around two points, kept
// inside the `within` box if one is given
export function makeGrid(start, end, { margin = 0.5, maxCells = MAX_CELLS, within } = {}) {
  if (distance(start, end) < MIN_CELL) {
    throw new RouteError("A and B are in the same place.");
  }
  const bbox = region(start, end, margin);
  if (within) within.forEach((limit, side) => (bbox[side] = side < 2 ? Math.max(bbox[side], limit) : Math.min(bbox[side], limit)));
  const [west, south, east, north] = bbox;
  const shrink = Math.cos(radians((south + north) / 2));
  const width = (east - west) * 60 * shrink, height = (north - south) * 60;
  const cell = Math.max(Math.sqrt((width * height) / maxCells), MIN_CELL);
  const nx = Math.ceil(width / cell) + 1, ny = Math.ceil(height / cell) + 1;
  return {
    bbox, cell, shrink, nx, ny,
    lons: Float64Array.from({ length: nx }, (_, i) => west + (i * cell) / 60 / shrink),
    lats: Float64Array.from({ length: ny }, (_, j) => south + (j * cell) / 60),
  };
}

// Every leg as its offset in cells, and the cells it passes over
function makeLegs() {
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const legs = [];
  for (let dx = -REACH; dx <= REACH; dx++) {
    for (let dy = -REACH; dy <= REACH; dy++) {
      if ((dx === 0 && dy === 0) || gcd(Math.abs(dx), Math.abs(dy)) !== 1) continue;
      const passed = new Map();
      for (let s = 1; s <= 4 * REACH; s++) {
        for (const nudge of [-1e-6, 1e-6]) {
          const px = Math.round((s * dx) / (4 * REACH) + nudge), py = Math.round((s * dy) / (4 * REACH) + nudge);
          if (px || py) passed.set(`${px},${py}`, [px, py]);
        }
      }
      legs.push({ dx, dy, passed: [...passed.values()] });
    }
  }
  return legs;
}

const LEGS = makeLegs();

// A priority queue of (priority, time, state), smallest priority first
class Queue {
  constructor() {
    this.keys = [];
    this.times = [];
    this.states = [];
  }

  get size() {
    return this.keys.length;
  }

  swap(a, b) {
    for (const list of [this.keys, this.times, this.states]) [list[a], list[b]] = [list[b], list[a]];
  }

  push(key, time, state) {
    let i = this.keys.push(key) - 1;
    this.times.push(time);
    this.states.push(state);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.keys[parent] <= this.keys[i]) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  // Removes the smallest entry and returns its `[time, state]`
  pop() {
    const top = [this.times[0], this.states[0]], last = this.keys.length - 1;
    this.swap(0, last);
    this.keys.pop();
    this.times.pop();
    this.states.pop();
    for (let i = 0; ;) {
      const left = 2 * i + 1, right = left + 1;
      let least = i;
      if (left < last && this.keys[left] < this.keys[least]) least = left;
      if (right < last && this.keys[right] < this.keys[least]) least = right;
      if (least === i) break;
      this.swap(i, least);
      i = least;
    }
    return top;
  }
}

// Numbers the separate stretches of open water on the grid: cells that touch,
// diagonally too, share a number; cells ashore get -1
export function waters(grid, land) {
  const { nx, ny } = grid, label = new Int32Array(land.length).fill(-1);
  let count = 0;
  const stack = [];
  for (let seed = 0; seed < land.length; seed++) {
    if (land[seed] || label[seed] >= 0) continue;
    label[seed] = count;
    stack.push(seed);
    while (stack.length) {
      const at = stack.pop(), x = at % nx, y = (at - x) / nx;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const tx = x + dx, ty = y + dy, to = ty * nx + tx;
          if (tx < 0 || tx >= nx || ty < 0 || ty >= ny || land[to] || label[to] >= 0) continue;
          label[to] = count;
          stack.push(to);
        }
      }
    }
    count++;
  }
  return label;
}

// The cells to start and end on: those nearest the two points that lie on
// the same stretch of water. A point ashore, or in water too shallow, moves to
// open water within `MAX_SNAP`, but never into a pocket with no way out.
function chooseEnds(grid, land, start, end, ashore) {
  const { nx, ny, cell } = grid, reach = Math.max(MAX_SNAP, 2 * cell) / cell;
  const label = waters(grid, land);
  const clamp = (value, top) => Math.min(Math.max(Math.round(value), 0), top);
  // For each stretch of water near a point, its nearest cell and how far off
  const near = ([lat, lon]) => {
    const ix = clamp((lon - grid.lons[0]) / (grid.lons[1] - grid.lons[0]), nx - 1);
    const iy = clamp((lat - grid.lats[0]) / (grid.lats[1] - grid.lats[0]), ny - 1);
    const found = new Map(), r = Math.ceil(reach);
    for (let y = Math.max(iy - r, 0); y <= Math.min(iy + r, ny - 1); y++) {
      for (let x = Math.max(ix - r, 0); x <= Math.min(ix + r, nx - 1); x++) {
        const at = y * nx + x, away = Math.hypot(x - ix, y - iy);
        if (label[at] < 0 || away > reach) continue;
        if (!found.has(label[at]) || away < found.get(label[at])[1]) found.set(label[at], [at, away]);
      }
    }
    return found;
  };
  if (!label.some((water) => water >= 0)) throw new RouteError("There is no water here.");
  const from = near(start), to = near(end);
  if (!from.size) throw new RouteError(`A is ${ashore}.`);
  if (!to.size) throw new RouteError(`B is ${ashore}.`);
  let best = null;
  for (const [water, [origin, a]] of from) {
    if (!to.has(water)) continue;
    const [goal, b] = to.get(water);
    if (!best || a + b < best[2]) best = [origin, goal, a + b];
  }
  // No water links them in this region; a wider one may
  if (!best) throw new NoRouteError("No water connects A and B.");
  return best;
}

// Holding a course over the ground through a current.
//
// The boat points up into the part of the current that would set it off the
// course, by as much as it takes to cancel it, and the part along the course
// adds or takes away. How fast it sails depends on where it points, not on the
// course over the ground: across a current, a course close to the wind may need
// the boat to point inside the no-go zone and so cannot be held, while a
// current on the lee bow lets the boat make good a course closer to the wind
// than it can point.
export class Helm {
  // With a `motorSpeed` in knots the boat motors whenever that is quicker
  constructor(polar, motorSpeed = 0) {
    this.table = polar.table;
    this.motorSpeed = motorSpeed;
    // For each row of the polar, once needed: the fastest the boat goes, and
    // the first whole degree off the wind it can sail
    this.tops = new Float64Array(polar.rows).fill(-1);
    this.edges = new Int16Array(polar.rows);
    this.speed = 0; // through the water, in knots
    this.sailing = 0; // the same under sail alone
    this.heading = 0; // where the bow points, in degrees
    this.relative = 0; // the heading clockwise of the wind, in degrees
  }

  // The fastest the boat goes in the polar row starting at `row`
  fastest(row) {
    return this.tops[this.learn(row)];
  }

  // The first whole degree off the wind the boat can sail, in the polar row
  // starting at `row`
  edge(row) {
    return this.edges[this.learn(row)];
  }

  // The index of the polar row starting at `row` in `tops` and `edges`
  learn(row) {
    const at = row / 360;
    if (this.tops[at] < 0) {
      let top = this.motorSpeed, edge = 0;
      for (let a = 0; a < 360; a++) top = Math.max(top, this.table[row + a]);
      while (edge < 180 && this.wholeAt(row, edge) <= 0) edge++;
      this.tops[at] = top;
      this.edges[at] = edge;
    }
    return at;
  }

  // The speed under sail at `angle` degrees clockwise of the wind, from 0 to
  // 360: linear between whole degrees of the polar row starting at `row`, so
  // that within a degree of the no-go zone the boat slows to nothing
  sailingAt(row, angle) {
    const whole = Math.floor(angle) % 360, f = angle - Math.floor(angle);
    return this.table[row + whole] * (1 - f) + this.table[row + (whole === 359 ? 0 : whole + 1)] * f;
  }

  // The speed through the water at a whole number of degrees off the wind
  wholeAt(row, angle) {
    return Math.max(this.table[row + (angle < 0 ? angle + 360 : angle >= 360 ? angle - 360 : angle)], this.motorSpeed);
  }

  // The boat points `off` degrees to starboard of `course`, or with `turn`
  // -1 to port: sets what describes it, and returns its speed in the water
  steer(row, course, from, turn, off) {
    this.heading = (((course + turn * off) % 360) + 360) % 360;
    this.relative = (((this.heading - from) % 360) + 360) % 360;
    this.sailing = this.sailingAt(row, this.relative);
    this.speed = Math.max(this.sailing, this.motorSpeed);
    return this.speed;
  }

  // The speed made good along `course`, from 0 to 360 degrees, whose unit
  // vector is `east`, `north`, with the wind from `from` degrees, from 0 to
  // 360, and the boat's speeds in the polar row starting at `row`, through a
  // current `u`, `v` in knots. Zero if the course cannot be held. Sets
  // `speed`, `sailing`, `heading` and `relative` for the course held.
  hold(row, from, course, east, north, u = 0, v = 0) {
    const along = u * east + v * north, across = u * north - v * east;
    const ahead = course < from ? course - from + 360 : course - from; // the course off the wind
    if (across === 0) {
      const sailing = this.sailingAt(row, ahead), speed = Math.max(sailing, this.motorSpeed);
      if (speed <= 0) return 0;
      this.sailing = sailing;
      this.speed = speed;
      this.heading = course;
      this.relative = ahead;
      return Math.max(speed + along, 0);
    }
    const at = this.learn(row), top = this.tops[at], edge = this.edges[at], set = Math.abs(across);
    if (set >= top) return 0; // the current is too strong to cross

    // The current sets the boat to starboard of the course when `across` is
    // positive, so the boat points to port of it, and the other way round.
    // Turning off the course into the current, the first angle at which the
    // boat cancels it is the quickest: at every angle that just cancels it,
    // the speed along the course falls as the angle grows. The speed is linear
    // between whole degrees off the wind, so step from one to the next: the
    // `k`th, `base + turn * k` off the wind, is `k - lag` off the course.
    const turn = across > 0 ? -1 : 1, base = turn > 0 ? Math.floor(ahead) : Math.ceil(ahead);
    const lag = turn * (ahead - base);
    // Nearer the course than this, even the boat's top speed would not do
    let k = Math.max(Math.ceil((Math.asin(set / top) * 180) / Math.PI + lag), 1);
    let off = 0, speed = Math.max(this.sailingAt(row, ahead), this.motorSpeed);
    if (k > 1) {
      off = k - 1 - lag;
      speed = this.wholeAt(row, base + turn * (k - 1));
    }
    let short = speed * Math.sin(radians(off)) - set; // how far the boat falls short of cancelling it
    for (; k - lag <= 90; k++) {
      let there = this.wholeAt(row, base + turn * k);
      if (there <= 0) {
        // Inside the no-go zone: carry on from its far side
        const angle = (((base + turn * k) % 360) + 360) % 360;
        k += turn > 0 ? (edge - angle + 360) % 360 : (angle - (360 - edge) + 360) % 360;
        if (k - lag > 90) break;
        there = this.wholeAt(row, base + turn * k);
        off = k - 1 - lag;
        speed = 0;
        short = -set;
      }
      const next = k - lag, over = there * Math.sin(radians(next)) - set;
      if (over >= 0) {
        let angle = off + ((next - off) * -short) / (over - short);
        if (speed <= 0) {
          // Out of the no-go zone, the boat can point no higher than here, not
          // pinching to just cancel the current. If it would cancel it within
          // this degree at full speed, it makes up a little more than it needs
          // to; if well short of it, the course cannot be held.
          if ((Math.asin(set / there) * 180) / Math.PI <= off) return 0;
          angle = next;
        }
        if (this.steer(row, course, from, turn, angle) <= 0) return 0;
        return Math.max(this.speed * Math.cos(radians(angle)) + along, 0);
      }
      off = next;
      speed = there;
      short = over;
    }
    return 0;
  }
}

// Plan the quickest passage from `start` to `end`, both `[lat, lon]`.
//
// `grid` comes from `makeGrid` for the same two points, `land` marks its cells
// ashore row by row from the south, `wind` is a forecast field and `depart` a
// time in milliseconds. A `current` field, in the same form as the wind, adds
// the flow of the water. With a `motorSpeed` in knots the boat motors whenever
// that is quicker than sailing, into the wind included. Each tack or gybe costs
// `tackPenalty` seconds, which keeps the route from zigzagging for no gain.
// `ashore` words what the cells marked in `land` are, for error messages.
//
// Per-point arrays in the result describe the leg leaving that point. Its
// `heading` is where the bow points, which across a current is not the course.
export function plan({ start, end, depart, grid, land, wind, current = null, polar, motorSpeed = 0, tackPenalty = 30, ashore = "on land" }) {
  const hour0 = (depart - wind.start) / HOUR;
  if (!(hour0 >= wind.hours[0] && hour0 <= wind.hours.at(-1))) {
    throw new RouteError("The departure is outside the forecast.");
  }
  const { nx, ny, cell, shrink, lats, lons } = grid;
  const n = nx * ny;
  const [origin, goal] = chooseEnds(grid, land, start, end, ashore);
  if (origin === goal) throw new RouteError("A and B are too close together.");

  // The length and compass course of every leg. The courses bend a little
  // with latitude, so they are worked out per row of the grid.
  const count = LEGS.length;
  const length = new Float64Array(ny * count), course = new Float64Array(ny * count);
  const east = new Float64Array(ny * count), north = new Float64Array(ny * count); // unit vector of each course
  const step = LEGS.map(({ dx, dy }) => dy * nx + dx);
  for (let row = 0; row < ny; row++) {
    LEGS.forEach(({ dx, dy }, k) => {
      const middle = radians(lats[row] + (dy * cell) / 120);
      const x = ((dx * cell) / shrink) * Math.cos(middle), y = dy * cell;
      length[row * count + k] = Math.hypot(x, y);
      course[row * count + k] = ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
      east[row * count + k] = x / length[row * count + k];
      north[row * count + k] = y / length[row * count + k];
    });
  }

  // Whether a leg from a cell stays on the grid and clear of land all the way
  const clear = (ix, iy, leg) => {
    for (const [px, py] of leg.passed) {
      const x = ix + px, y = iy + py;
      if (x < 0 || x >= nx || y < 0 || y >= ny || land[y * nx + x]) return false;
    }
    return true;
  };

  // A* over (cell, tack). The time still needed at the boat's top speed never
  // overestimates, so the route found is the quickest one on this grid.
  const air = new GridWind(wind, lats, lons), sea = current && new GridWind(current, lats, lons);
  const helm = new Helm(polar, motorSpeed);
  const top = Math.max(polar.maxSpeed(wind.strongest), motorSpeed, 0.1) + (current?.strongest ?? 0);
  const goalX = goal % nx, goalY = Math.floor(goal / nx);
  const narrow = (cell / shrink) * Math.cos(radians(Math.max(Math.abs(lats[0]), Math.abs(lats[ny - 1]))));
  const remaining = (at) =>
    (Math.hypot(((at % nx) - goalX) * narrow, (Math.floor(at / nx) - goalY) * cell) * 0.999) / top;

  const penalty = tackPenalty / 3600;

  // The wind and current met setting out from cell `at`, `hour` hours into
  // the forecast, and how they change in the `span` of hours a longest leg
  // takes from there: the wind backs by `shift` degrees, and the boat can
  // then point `edge` degrees off it, and the current changes by `du`, `dv`
  const longest = Math.max(...length);
  const met = { tws: 0, from: 0, speeds: 0, span: 0, shift: 0, edge: 0, u: 0, v: 0, du: 0, dv: 0 };
  const meet = (hour, at) => {
    air.at(hour, at);
    met.tws = Math.hypot(air.u, air.v);
    met.from = directionFrom(air.u, air.v);
    met.speeds = polar.row(met.tws);
    met.span = longest / Math.max(helm.fastest(met.speeds) / 2, 0.5);
    air.at(hour + met.span, at);
    met.shift = ((directionFrom(air.u, air.v) - met.from + 540) % 360) - 180;
    met.edge = helm.edge(polar.row(Math.hypot(air.u, air.v)));
    met.u = met.v = met.du = met.dv = 0;
    if (sea) {
      sea.at(hour, at);
      [met.u, met.v] = [sea.u, sea.v];
      sea.at(hour + met.span, at);
      [met.du, met.dv] = [sea.u - met.u, sea.v - met.v];
    }
  };
  // The current a leg meets, as it is halfway along
  const halfway = (leg) => length[leg] / longest / 2;
  const best = new Float64Array(2 * n).fill(Infinity);
  const cameFrom = new Int32Array(2 * n).fill(-1);
  const queue = new Queue();
  for (const state of [origin, n + origin]) {
    best[state] = 0;
    queue.push(remaining(origin), 0, state);
  }
  let found = -1;
  while (queue.size) {
    const [now, state] = queue.pop();
    if (now > best[state]) continue; // already reached this state sooner
    const side = state >= n ? 1 : 0, here = state - side * n;
    if (here === goal) {
      found = state;
      break;
    }
    const ix = here % nx, iy = (here - ix) / nx;
    meet(hour0 + now, here);
    const { from, speeds, span, shift, edge, u, v, du, dv } = met;
    // No leg from here is quicker than at top speed with all the current behind
    const fastest = helm.fastest(speeds) + Math.max(Math.hypot(u, v), Math.hypot(u + du, v + dv));
    for (let k = 0; k < count; k++) {
      const leg = iy * count + k, soonest = now + length[leg] / fastest, to = here + step[k];
      if (!(soonest < best[to]) && !(soonest < best[n + to])) continue;
      // Nothing made good: inside the no-go zone, or against too strong a current
      const f = halfway(leg);
      const ground = helm.hold(speeds, from, course[leg], east[leg], north[leg], u + du * f, v + dv * f);
      if (ground <= 0) continue;
      // Nor a leg that the wind shifts into the no-go zone before it ends
      const hours = length[leg] / ground, late = (helm.relative - (shift * hours) / span + 720) % 360;
      const off = Math.min(helm.relative, 360 - helm.relative);
      if (Math.min(late, 360 - late) < Math.min(off, edge) - 1e-9) continue;
      // Below 180 degrees off the wind, the wind is over the port side
      const onto = helm.relative < 180 ? 1 : 0;
      const arrival = now + hours + (onto === side ? 0 : penalty);
      const target = onto * n + to;
      if (!(arrival < best[target]) || !clear(ix, iy, LEGS[k])) continue;
      best[target] = arrival;
      cameFrom[target] = state;
      queue.push(arrival + remaining(to), arrival, target);
    }
  }
  if (found < 0) {
    throw new NoRouteError("No sailable route.");
  }

  const states = [found];
  while (cameFrom[states[0]] >= 0) states.unshift(cameFrom[states[0]]);
  const cells = states.map((state) => state % n);

  // Describe each leg by the wind at the moment the boat sets out on it, and
  // the current as it is halfway along
  const points = { lat: [], lon: [], hours: [], speed: [], sog: [], along: [], heading: [], tws: [], twd: [], twa: [], motoring: [] };
  let sailed = 0, motorHours = 0;
  cells.forEach((at, i) => {
    points.lat.push(lats[Math.floor(at / nx)]);
    points.lon.push(lons[at % nx]);
    points.hours.push(best[states[i]]);
    if (i === cells.length - 1) return;
    const row = Math.floor(at / nx), k = step.indexOf(cells[i + 1] - at);
    const leg = row * count + k, f = halfway(leg);
    meet(hour0 + best[states[i]], at);
    const { tws, from: twd } = met, u = met.u + met.du * f, v = met.v + met.dv * f;
    helm.hold(met.speeds, twd, course[leg], east[leg], north[leg], u, v);
    const motoring = motorSpeed > helm.sailing;
    // Where the bow points, which across a current is not the course
    points.heading.push(Math.round(helm.heading) % 360);
    points.tws.push(tws);
    points.twd.push(twd);
    // Signed: positive with the wind over the port side
    points.twa.push(((helm.heading - twd + 540) % 360) - 180);
    points.motoring.push(motoring);
    points.speed.push(helm.speed);
    points.sog.push(length[leg] / (best[states[i + 1]] - best[states[i]] || Infinity));
    // The current along the course: positive when it helps, negative against
    points.along.push(u * east[leg] + v * north[leg]);
    sailed += length[leg];
    if (motoring) motorHours += best[states[i + 1]] - best[states[i]];
  });
  for (const key of ["speed", "sog", "along", "heading", "tws", "twd", "twa", "motoring"]) points[key].push(points[key].at(-1));

  // Where the wind changes sides under sail, the boat tacks or gybes
  const manoeuvres = [];
  for (let i = 1; i < cells.length - 1; i++) {
    const before = points.twa[i - 1], after = points.twa[i];
    if (before * after < 0 && !points.motoring[i] && !points.motoring[i - 1]) {
      manoeuvres.push({ at: i, kind: Math.abs(before) + Math.abs(after) < 180 ? "tack" : "gybe" });
    }
  }

  const hours = points.hours.at(-1), legs = points.tws.slice(0, -1);
  return {
    summary: {
      depart,
      arrive: depart + hours * HOUR,
      hours,
      distance: sailed,
      motorHours,
      tacks: manoeuvres.filter(({ kind }) => kind === "tack").length,
      gybes: manoeuvres.filter(({ kind }) => kind === "gybe").length,
      wind: [Math.min(...legs), Math.max(...legs)],
      cell,
    },
    bbox: grid.bbox,
    points,
    manoeuvres,
  };
}
