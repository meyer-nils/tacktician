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
export const MAX_SNAP = 2; // how far an end point may lie from usable water, in nautical miles
export const STEADY_HOURS = 1; // how long the wind has to hold for the engine to be stopped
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

export const LEGS = makeLegs();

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
  // With a `motorSpeed` in knots the boat has an engine, and while it runs
  // motors whenever that is quicker than sailing
  constructor(polar, motorSpeed = 0) {
    this.table = polar.table;
    this.motorSpeed = motorSpeed;
    this.engine = motorSpeed; // the speed under engine now: nothing while it is stopped
    this.stowed = false; // the sails are down: the boat goes under engine alone, whatever the wind
    // For each row of the polar, once needed: the fastest the boat goes, and
    // the first whole degree off the wind it can sail
    this.tops = new Float64Array(polar.rows).fill(-1);
    this.edges = new Int16Array(polar.rows);
    this.speed = 0; // through the water, in knots
    this.sailing = 0; // the same under sail alone
    this.heading = 0; // where the bow points, in degrees
    this.relative = 0; // the heading clockwise of the wind, in degrees
  }

  // Whether the boat is under engine on the course last held
  get motoring() {
    return this.speed > this.sailing;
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
      while (edge < 180 && this.table[row + edge] <= 0) edge++;
      this.tops[at] = top;
      this.edges[at] = edge;
    }
    return at;
  }

  // The speed under sail at `angle` degrees clockwise of the wind, from 0 to
  // 360: linear between whole degrees of the polar row starting at `row`, so
  // that within a degree of the no-go zone the boat slows to nothing
  sailingAt(row, angle) {
    if (this.stowed) return 0;
    const whole = Math.floor(angle) % 360, f = angle - Math.floor(angle);
    return this.table[row + whole] * (1 - f) + this.table[row + (whole === 359 ? 0 : whole + 1)] * f;
  }

  // The speed through the water at a whole number of degrees off the wind
  wholeAt(row, angle) {
    if (this.stowed) return this.engine;
    return Math.max(this.table[row + (angle < 0 ? angle + 360 : angle >= 360 ? angle - 360 : angle)], this.engine);
  }

  // The boat points `off` degrees to starboard of `course`, or with `turn`
  // -1 to port: sets what describes it, and returns its speed in the water
  steer(row, course, from, turn, off) {
    this.heading = (((course + turn * off) % 360) + 360) % 360;
    this.relative = (((this.heading - from) % 360) + 360) % 360;
    this.sailing = this.sailingAt(row, this.relative);
    this.speed = Math.max(this.sailing, this.engine);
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
      const sailing = this.sailingAt(row, ahead), speed = Math.max(sailing, this.engine);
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
    let off = 0, speed = Math.max(this.sailingAt(row, ahead), this.engine);
    if (k > 1) {
      off = k - 1 - lag;
      speed = this.wholeAt(row, base + turn * (k - 1));
    }
    let short = speed * Math.sin(radians(off)) - set; // how far the boat falls short of cancelling it
    for (let crossed = false; k - lag <= 90; k++) {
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
        // Through the eye of the wind onto the other tack, unless the course
        // itself lay inside the no-go zone on this one
        crossed ||= turn > 0 ? angle > 180 : angle < 180;
      }
      const next = k - lag, over = there * Math.sin(radians(next)) - set;
      if (over >= 0) {
        // Just cancelling it within a degree of the no-go zone, the boat
        // pinches and slows as the polar has it there; not, though, on the
        // far side of the no-go zone, where it would be on the other tack
        // with all but no way on
        if (speed <= 0 && crossed) return 0;
        const angle = off + ((next - off) * -short) / (over - short);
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
// that is quicker than sailing, into the wind included. With a `motorWind`
// it starts the engine only in a wind of fewer knots than that, and then
// keeps it running until the wind is back, to hold for an hour or more;
// `motoring` says it sets out with the engine running. Each tack or gybe costs
// `tackPenalty` seconds, which keeps the route from zigzagging for no gain;
// under engine the wind changes sides for nothing.
// `ashore` words what the cells marked in `land` are, for error messages.
// A departure after the forecast ends is refused unless `late`, when it has
// the forecast's last wind, as a passage running past the end does.
//
// Per-point arrays in the result describe the leg leaving that point. Its
// `heading` is where the bow points, which across a current is not the course.
export function plan({ start, end, depart, grid, land, wind, current = null, polar, motorSpeed = 0, motorWind = Infinity, motoring = false, tackPenalty = 30, ashore = "on land", late = false }) {
  const hour0 = (depart - wind.start) / HOUR;
  if (!(hour0 >= wind.hours[0] && (late || hour0 <= wind.hours.at(-1)))) {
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

  // A* over (cell, tack, engine stopped or running). The time still needed
  // at the boat's top speed never overestimates, so the route found is the
  // quickest one on this grid.
  const air = new GridWind(wind, lats, lons), sea = current && new GridWind(current, lats, lons);
  const helm = new Helm(polar, motorSpeed);
  const top = Math.max(polar.maxSpeed(wind.strongest), motorSpeed, 0.1) + (current?.strongest ?? 0);
  const goalX = goal % nx, goalY = Math.floor(goal / nx);
  const narrow = (cell / shrink) * Math.cos(radians(Math.max(Math.abs(lats[0]), Math.abs(lats[ny - 1]))));
  const remaining = (at) =>
    (Math.hypot(((at % nx) - goalX) * narrow, (Math.floor(at / nx) - goalY) * cell) * 0.999) / top;

  const penalty = tackPenalty / 3600;

  // Whether the engine runs, 0 or 1, if it was `running` until then, in a
  // wind of `tws` knots at cell `at`, `hour` hours into the forecast: started
  // in less than `motorWind`, and stopped once the wind is back to hold. It is
  // judged by the wind alone: were it by the speed on a heading, or towards
  // the goal, the search would pick a heading or a place to sail badly from,
  // to start the engine and go the faster for it. Leaves `air` at another hour.
  const engine = (running, tws, hour, at) => {
    if (!(motorSpeed > 0)) return 0;
    if (tws < motorWind) return 1;
    if (!running) return 0;
    air.at(hour + STEADY_HOURS, at);
    return Math.hypot(air.u, air.v) < motorWind ? 1 : 0;
  };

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
  // A state is its cell, plus `n` on the port tack, plus `2 * n` under engine
  const best = new Float64Array(4 * n).fill(Infinity);
  const cameFrom = new Int32Array(4 * n).fill(-1);
  const queue = new Queue();
  const first = motoring ? 2 * n + origin : origin;
  for (const state of [first, n + first]) {
    best[state] = 0;
    queue.push(remaining(origin), 0, state);
  }
  let found = -1;
  while (queue.size) {
    const [now, state] = queue.pop();
    if (now > best[state]) continue; // already reached this state sooner
    const here = state % n, side = ((state - here) / n) & 1;
    if (here === goal) {
      found = state;
      break;
    }
    const ix = here % nx, iy = (here - ix) / nx;
    meet(hour0 + now, here);
    const { tws, from, speeds, span, shift, edge, u, v, du, dv } = met;
    // The engine is started or stopped here, for every leg from here
    const running = engine(state >= 2 * n ? 1 : 0, tws, hour0 + now, here), under = 2 * n * running;
    helm.engine = running ? motorSpeed : 0;
    // No leg from here is quicker than at top speed with all the current behind
    const fastest = helm.fastest(speeds) + Math.max(Math.hypot(u, v), Math.hypot(u + du, v + dv));
    for (let k = 0; k < count; k++) {
      const leg = iy * count + k, soonest = now + length[leg] / fastest, to = here + step[k];
      if (!(soonest < best[under + to]) && !(soonest < best[under + n + to])) continue;
      // Nothing made good: inside the no-go zone, or against too strong a current
      const f = halfway(leg);
      const ground = helm.hold(speeds, from, course[leg], east[leg], north[leg], u + du * f, v + dv * f);
      if (ground <= 0) continue;
      // Nor, under sail, a leg that the wind shifts into the no-go zone before it ends
      const hours = length[leg] / ground, late = (helm.relative - (shift * hours) / span + 720) % 360;
      const off = Math.min(helm.relative, 360 - helm.relative);
      if (!running && Math.min(late, 360 - late) < Math.min(off, edge) - 1e-9) continue;
      // Below 180 degrees off the wind, the wind is over the port side
      const onto = helm.motoring ? side : helm.relative < 180 ? 1 : 0;
      const arrival = now + hours + (onto === side ? 0 : penalty);
      const target = under + onto * n + to;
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
  // The route as points of the grid, in cells east and north of its
  // south-west corner, with the hours the boat passes them and its tack then
  const corners = states.map((state) => [(state % n) % nx, Math.floor((state % n) / nx)]);
  const hours = states.map((state) => best[state]);
  // (its tack, plus 2 with the engine running)
  const sides = states.map((state) => Math.floor(state / n));

  // The length in nautical miles, compass course and its unit vector of a
  // straight stretch between two points of the grid
  const stretch = (a, b) => {
    const middle = radians(lats[0] + ((a[1] + b[1]) * cell) / 120);
    const x = (((b[0] - a[0]) * cell) / shrink) * Math.cos(middle), y = (b[1] - a[1]) * cell;
    const miles = Math.hypot(x, y);
    return [miles, ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360, x / miles, y / miles];
  };

  // Sails straight from `a` to `b`, setting out `hour` hours into the passage
  // on tack `side`, in pieces no longer than a cell, each timed by the wind
  // and current where and when it starts and ends. Gives the hours it takes,
  // a tack or gybe included, or Infinity if the way is not clear, cannot be
  // sailed or takes the boat past the hour `until`, and the tack the boat
  // ends on. A tack is 0 or 1, plus 2 with the engine running. With a `trace`,
  // adds where and when each piece starts to it, and whether under engine.
  const sail = (a, b, hour, tack, until = Infinity, trace = null) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], span = Math.hypot(dx, dy);
    if (span === 0) return [0, tack];
    let side = tack & 1, running = tack >> 1;
    // Clear of land and on the grid, looked at four times a cell
    const looks = Math.ceil(span * 4);
    for (let s = 0; s <= looks; s++) {
      const x = Math.round(a[0] + (dx * s) / looks), y = Math.round(a[1] + (dy * s) / looks);
      if (x < 0 || x >= nx || y < 0 || y >= ny || land[y * nx + x]) return [Infinity, tack];
    }
    const pieces = Math.ceil(span);
    let time = 0;
    for (let p = 0; p < pieces; p++) {
      const x = a[0] + (dx * p) / pieces, y = a[1] + (dy * p) / pieces, at = Math.round(y) * nx + Math.round(x);
      // Each piece on its own course: a line straight on the grid turns a
      // little with the latitude, which matters close to the wind
      const [piece, bearing, e, n] = stretch([x, y], [a[0] + (dx * (p + 1)) / pieces, a[1] + (dy * (p + 1)) / pieces]);
      if (trace) trace.push([x, y, hour + time, running]);
      const ground = makeGood(hour + time, at, running, bearing, e, n);
      running = helm.engine > 0 ? 1 : 0;
      if (ground <= 0) return [Infinity, side + 2 * running];
      const onto = helm.motoring ? side : helm.relative < 180 ? 1 : 0;
      if (onto !== side) time += penalty;
      side = onto;
      // and as it ends, by when it would end so
      if (hour + time + piece / ground > until) return [Infinity, side + 2 * running];
      const end = Math.round(a[1] + (dy * (p + 1)) / pieces) * nx + Math.round(a[0] + (dx * (p + 1)) / pieces);
      const later = makeGood(hour + time + piece / ground, end, running, bearing, e, n);
      if (later <= 0) return [Infinity, side + 2 * running];
      time += (piece / ground + piece / later) / 2;
    }
    return [time, side + 2 * running];
  };
  // The speed made good along `bearing` from cell `at`, `hour` hours into the
  // passage, the engine `running` until there or not
  const makeGood = (hour, at, running, bearing, e, n) => {
    air.at(hour0 + hour, at);
    if (sea) sea.at(hour0 + hour, at);
    const tws = Math.hypot(air.u, air.v), row = polar.row(tws), from = directionFrom(air.u, air.v);
    const u = sea ? sea.u : 0, v = sea ? sea.v : 0;
    helm.engine = engine(running, tws, hour0 + hour, at) ? motorSpeed : 0;
    return helm.hold(row, from, bearing, e, n, u, v);
  };

  // Describe each leg by the wind at the moment the boat sets out on it, and
  // the current as it is halfway along. A point of the `route` may say, after
  // where it is, whether the boat comes to it under engine; else the engine
  // is as the leg before left it.
  const describe = (route, times) => {
    const points = { lat: [], lon: [], hours: [], speed: [], sog: [], along: [], heading: [], tws: [], twd: [], twa: [], motoring: [] };
    let sailed = 0, motorHours = 0, left = motoring ? 1 : 0;
    route.forEach(([x, y, running = left], i) => {
      points.lat.push(lats[0] + (y * cell) / 60);
      points.lon.push(lons[0] + (x * cell) / 60 / shrink);
      points.hours.push(times[i]);
      if (i === route.length - 1) return;
      const [miles, bearing, e, n] = stretch(route[i], route[i + 1]), f = miles / longest / 2;
      meet(hour0 + times[i], Math.round(y) * nx + Math.round(x));
      const { tws, from: twd } = met, u = met.u + met.du * f, v = met.v + met.dv * f;
      left = engine(running, tws, hour0 + times[i], Math.round(y) * nx + Math.round(x));
      helm.engine = left ? motorSpeed : 0;
      helm.hold(met.speeds, twd, bearing, e, n, u, v);
      const motoring = helm.motoring, took = times[i + 1] - times[i];
      // Where the bow points, which across a current is not the course
      points.heading.push(Math.round(helm.heading) % 360);
      points.tws.push(tws);
      points.twd.push(twd);
      // Signed: positive with the wind over the port side
      points.twa.push(((helm.heading - twd + 540) % 360) - 180);
      points.motoring.push(motoring);
      points.speed.push(helm.speed);
      points.sog.push(miles / (took || Infinity));
      // The current along the course: positive when it helps, negative against
      points.along.push(u * e + v * n);
      sailed += miles;
      if (motoring) motorHours += took;
    });
    for (const key of LEG_KEYS) points[key].push(points[key].at(-1));
    return finish(points, { depart, distance: sailed, motorHours, cell, bbox: grid.bbox });
  };

  // The route on the grid, which `polish` makes quicker if it can, or null
  const result = describe(corners, hours);
  result.polish = () => {
    const better = polish(corners, hours, sides, sail);
    return better && describe(...better);
  };
  return result;
}

// What the router says of each leg, kept at the point it leaves from
export const LEG_KEYS = ["speed", "sog", "along", "heading", "tws", "twd", "twa", "motoring"];

// A route from its points: where it tacks and gybes, and its summary
export function finish(points, { depart, distance, motorHours, cell, bbox }) {
  // Where the wind changes sides under sail, the boat tacks or gybes
  const manoeuvres = [];
  for (let i = 1; i < points.lat.length - 1; i++) {
    const before = points.twa[i - 1], after = points.twa[i];
    if (before * after < 0 && !points.motoring[i] && !points.motoring[i - 1]) {
      manoeuvres.push({ at: i, kind: Math.abs(before) + Math.abs(after) < 180 ? "tack" : "gybe" });
    }
  }
  const total = points.hours.at(-1), legs = points.tws.slice(0, -1);
  return {
    summary: {
      depart,
      arrive: depart + total * HOUR,
      hours: total,
      distance,
      motorHours,
      tacks: manoeuvres.filter(({ kind }) => kind === "tack").length,
      gybes: manoeuvres.filter(({ kind }) => kind === "gybe").length,
      wind: [Math.min(...legs), Math.max(...legs)],
      cell,
    },
    bbox,
    points,
    manoeuvres,
  };
}

// Routes sailed one after the other as one route: each from where the one
// before it ends, setting out when that one arrives. Its `vias` are the
// points where they meet.
export function join(routes) {
  const points = { lat: [], lon: [], hours: [] };
  for (const key of LEG_KEYS) points[key] = [];
  let hours = 0, miles = 0, motorHours = 0;
  const vias = []; // the points where one route ends and the next starts
  routes.forEach(({ points: p, summary }, r) => {
    // (the last point of each but the last route is the first of the next)
    const count = p.lat.length - (r + 1 < routes.length ? 1 : 0);
    if (r) vias.push(points.lat.length);
    for (const key of ["lat", "lon", ...LEG_KEYS]) points[key].push(...p[key].slice(0, count));
    points.hours.push(...p.hours.slice(0, count).map((hour) => hours + hour));
    hours += summary.hours;
    miles += summary.distance;
    motorHours += summary.motorHours;
  });
  const boxes = routes.map(({ bbox }) => bbox);
  return { vias, ...finish(points, {
    depart: routes[0].summary.depart,
    distance: miles,
    motorHours,
    cell: Math.max(...routes.map(({ summary }) => summary.cell)),
    bbox: [Math.min(...boxes.map((box) => box[0])), Math.min(...boxes.map((box) => box[1])),
      Math.max(...boxes.map((box) => box[2])), Math.max(...boxes.map((box) => box[3]))],
  }) };
}

// The route with its legs from point `a` to point `b` replaced by those of
// `piece`, a route planned from about the one to about the other, setting out
// when the route reaches `a`. The route keeps its own points `a` and `b`, and
// what follows is put off, or brought forward, by the time the piece gains or
// loses.
export function splice(route, a, b, piece) {
  const p = route.points, q = piece.points, last = q.lat.length - 1;
  const start = p.hours[a], shift = start + q.hours[last] - p.hours[b];
  const points = {};
  for (const key of ["lat", "lon"]) points[key] = [...p[key].slice(0, a + 1), ...q[key].slice(1, last), ...p[key].slice(b)];
  for (const key of LEG_KEYS) points[key] = [...p[key].slice(0, a), ...q[key].slice(0, last), ...p[key].slice(b)];
  points.hours = [...p.hours.slice(0, a + 1), ...q.hours.slice(1, last).map((h) => start + h), ...p.hours.slice(b).map((h) => h + shift)];
  let miles = 0, motorHours = 0;
  for (let i = 0; i + 1 < points.lat.length; i++) {
    miles += distance([points.lat[i], points.lon[i]], [points.lat[i + 1], points.lon[i + 1]]);
    if (points.motoring[i]) motorHours += points.hours[i + 1] - points.hours[i];
  }
  return finish(points, { ...route.summary, distance: miles, motorHours, bbox: route.bbox });
}

const NUDGES = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

// Straightens a route found on the grid and fine-tunes its corners: the
// grid's headings come in steps, and the best ones lie between them.
//
// `corners` are the route's points, in cells east and north of the grid's
// corner, `hours` when the boat passes each and `sides` its tack there.
// `sail(a, b, hour, side, until, trace)` sails straight from `a` to `b`,
// setting out `hour` hours into the passage on tack `side`: it gives the hours
// that takes, Infinity if it cannot be done or not by the hour `until`, and
// the tack the boat ends on, and with a `trace` adds where and when each piece
// of the way starts, and whether under engine. Returns the new route's points
// and their hours, or null if it is no quicker.
const SPARED = 0.01; // the share of a stretch's time given away to sail it with two tacks fewer
export function polish(corners, hours, sides, sail) {
  // The route as the grid has it, timed as the rest is: leg by leg, in
  // pieces. A leg that cannot be sailed so keeps the time the search gave it.
  const was = [hours[0]], wasOn = [sides[0]];
  for (let j = 1; j < corners.length; j++) {
    const [leg, side] = sail(corners[j - 1], corners[j], was[j - 1], wasOn[j - 1]);
    const sailed = leg < Infinity;
    was.push(was[j - 1] + (sailed ? leg : hours[j] - hours[j - 1]));
    wasOn.push(sailed ? side : sides[j]);
  }

  // Pull the string: from each point kept, sail straight to the furthest
  // later point that this reaches no later than the route did, as far ahead
  // of it as the boat is by then, or else on along the route's own next leg.
  // Past a point that cannot be reached at all, look a little further, and
  // failing that keep the route's next leg as the search had it: `held` has
  // the time and the tack after each such leg at the point it ends on.
  let keep = [corners[0]], times = [hours[0]], tacks = [sides[0]], held = [null];
  for (let i = 0; i < corners.length - 1;) {
    const k = keep.length - 1, ahead = times[k] - was[i];
    let next = null;
    for (let j = i + 1; j < corners.length; j++) {
      const until = j === i + 1 ? Infinity : was[j] + ahead + 1e-9;
      const [straight, side] = sail(corners[i], corners[j], times[k], tacks[k], until);
      if (times[k] + straight <= was[j] + ahead + 1e-9 || (j === i + 1 && straight < Infinity)) {
        next = [j, times[k] + straight, side];
      }
      else if (next || j - i >= 8) break;
    }
    held.push(next ? null : [was[i + 1] - was[i], wasOn[i + 1]]);
    next ??= [i + 1, times[k] + was[i + 1] - was[i], wasOn[i + 1]];
    keep.push(corners[next[0]]);
    times.push(next[1]);
    tacks.push(next[2]);
    i = next[0];
  }

  // Then move each corner a little at a time, each way, while that brings the
  // boat to the next corner sooner
  // The stretch to the `i`th point kept, sailed or as the search had it
  const stage = (i, trace = null) => {
    if (!held[i]) return sail(keep[i - 1], keep[i], times[i - 1], tacks[i - 1], Infinity, trace);
    if (trace) trace.push([...keep[i - 1], times[i - 1]]);
    return held[i];
  };
  const retime = () => {
    for (let i = 1; i < keep.length; i++) {
      const [leg, side] = stage(i);
      times[i] = times[i - 1] + leg;
      tacks[i] = side;
    }
    return times.at(-1);
  };
  let arrival = retime();
  for (let sweep = 0; sweep < 4; sweep++) {
    // Moving a corner changes when the boat reaches those after it, which in
    // a changing wind or tide can leave a later stretch unsailable: then the
    // sweep is undone
    const saved = [keep.slice(), times.slice(), tacks.slice(), held.slice()];
    let given = 0; // hours given away to spare tacks
    // Drop a corner the boat can sail straight past no slower
    for (let i = 1; i < keep.length - 1; i++) {
      if (held[i] || held[i + 1]) continue;
      const [leg, side] = sail(keep[i - 1], keep[i + 1], times[i - 1], tacks[i - 1], times[i + 1] + 1e-9);
      if (!(leg < Infinity)) continue;
      for (const list of [keep, times, tacks, held]) list.splice(i, 1);
      [times[i], tacks[i]] = [times[i - 1] + leg, side];
      i--;
    }
    // (the corners after a change are reached at other times than they were: timed afresh, before more is changed)
    retime();
    // Spare tacks where that is hardly slower: a tack out and back twice
    // over, four legs, sailed with the legs of one kind laid end to end.
    // Both kinds so make one corner of three; or only the second and the
    // fourth, or the first and the third, which makes two, and leaves the
    // other legs their own headings where the wind differs along the way. A
    // search over cells leaves such steps, and so does a wind that shifts a
    // little; nobody tacks four times to gain the `SPARED` share of the
    // stretch.
    for (let i = 1; i < keep.length - 3; i++) {
      if (held[i] || held[i + 1] || held[i + 2] || held[i + 3]) continue;
      const [a, b, c, d, e] = keep.slice(i - 1, i + 4), until = times[i + 3] + (times[i + 3] - times[i - 1]) * SPARED;
      const add = (p, from, to) => [p[0] + to[0] - from[0], p[1] + to[1] - from[1]];
      const ways = [[add(b, c, d)], [add(add(a, b, c), d, e)], [b, add(c, d, e)], [b, add(b, c, d)], [add(a, b, c), add(c, d, e)]];
      for (const way of ways) {
        // Through its corners to `e`: when the boat is at each, and on what tack
        const at = [], on = [];
        let time = times[i - 1], tack = tacks[i - 1], from = a;
        for (const p of [...way, e]) {
          const [leg, side] = sail(from, p, time, tack, until);
          if (!(leg < Infinity)) break;
          at.push((time += leg));
          on.push((tack = side));
          from = p;
        }
        if (at.length <= way.length) continue;
        given += Math.max(time - times[i + 3], 0);
        keep.splice(i, 3, ...way);
        times.splice(i, 4, ...at);
        tacks.splice(i, 4, ...on);
        held.splice(i, 3, ...way.map(() => null));
        i--;
        break;
      }
    }
    retime();
    for (let i = 1; i < keep.length - 1; i++) {
      if (held[i] || held[i + 1]) continue;
      // Through `p` to the next corner: when the boat is at each, and on what tack
      const via = (p, until = Infinity) => {
        const [a, onA] = sail(keep[i - 1], p, times[i - 1], tacks[i - 1], until);
        if (!(a < Infinity)) return null;
        const [b, onB] = sail(p, keep[i + 1], times[i - 1] + a, onA, until);
        return b < Infinity ? [times[i - 1] + a, onA, times[i - 1] + a + b, onB] : null;
      };
      const now = via(keep[i]);
      if (!now) continue;
      [times[i], tacks[i], times[i + 1], tacks[i + 1]] = now;
      for (const step of [8, 4, 2, 1, 0.5, 0.25, 0.125]) {
        for (let moved = true, round = 0; moved && round < 8; round++) {
          moved = false;
          // Each way, and along either leg: sliding a corner along one leg keeps
          // that leg's angle to the wind, which may be the best there is,
          // while it turns the other
          const along = [keep[i - 1], keep[i + 1]].map(([x, y]) => {
            const dx = keep[i][0] - x, dy = keep[i][1] - y, d = Math.hypot(dx, dy) || 1;
            return [dx / d, dy / d];
          });
          for (const [dx, dy] of [...NUDGES, ...along, ...along.map(([x, y]) => [-x, -y])]) {
            const p = [keep[i][0] + dx * step, keep[i][1] + dy * step], there = via(p, times[i + 1]);
            if (!there || !(there[2] < times[i + 1] - 1e-9)) continue;
            keep[i] = p;
            [times[i], tacks[i], times[i + 1], tacks[i + 1]] = there;
            moved = true;
          }
        }
      }
    }
    const before = arrival;
    arrival = retime();
    if (!(arrival <= before + given)) {
      [keep, times, tacks, held] = saved;
      arrival = before;
    }
    if (!(before - arrival > 1e-5) && !given) break;
  }
  // Quicker than the route of the search is when sailed so, in pieces. (The
  // search times each leg in one piece, which over a long passage comes out
  // hours short: against that time no polishing would ever show.)
  if (!(arrival < was.at(-1) - 1e-6)) return null;

  // The polished route, with a point at each corner and every few cells
  // between, as many as the route on the grid has: enough to tell how the
  // wind and boat change on the way, and few enough to draw at ease
  const route = [], at = [];
  for (let i = 1; i < keep.length; i++) {
    const trace = [];
    stage(i, trace);
    trace.forEach(([x, y, hour, running], piece) => {
      if (piece % REACH) return;
      route.push([x, y, running]);
      at.push(hour);
    });
  }
  route.push(keep.at(-1));
  at.push(times.at(-1));
  return [route, at];
}
