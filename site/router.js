// What a route is made of, whatever it is searched on: the helm that holds a
// course through wind and current, the headings a search may take, the
// polish that straightens what it finds, and how routes are summed up and
// joined. The search itself, over the mesh, is in meshroute.js.

const REACH = 5; // a leg may span this many cells, which gives the boat 80 headings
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

// Every leg a search may take from a cell, as its offset in cells: each way
// there is to a cell up to `REACH` off that does not pass through another's middle
function makeLegs() {
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const legs = [];
  for (let dx = -REACH; dx <= REACH; dx++) {
    for (let dy = -REACH; dy <= REACH; dy++) {
      if ((dx || dy) && gcd(Math.abs(dx), Math.abs(dy)) === 1) legs.push({ dx, dy });
    }
  }
  return legs;
}

export const LEGS = makeLegs();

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
const STRETCH = 16; // corners of a route polished together
const BRIEF = 0.25, SPARED = 0.01; // hours a board must last to be worth its tacks, and the share of a stretch's time given to be rid of a shorter one
const TRUSTED = 0.01; // how far over the search's time a polished route's may be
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
  // (from the corner `from` on: those before it are reached as they were)
  const retime = (from = 1) => {
    for (let i = from; i < keep.length; i++) {
      const [leg, side] = stage(i);
      times[i] = times[i - 1] + leg;
      tacks[i] = side;
    }
    return times.at(-1);
  };
  let arrival = retime();
  for (let sweep = 0; sweep < 4; sweep++) {
    const began = arrival;
    let spared = false;
    // The route is gone over a stretch of `STRETCH` corners at a time, from
    // `lo` up to `hi`. Moving a corner changes when the boat reaches those
    // after it, which in a changing wind or tide can leave a later leg
    // unsailable or slower: then what was done to the stretch is undone, and
    // that alone. (Undone for the whole route at once, a long passage kept
    // none of its polish for one such leg.)
    for (let lo = 1, hi; lo < keep.length - 1; lo = Math.max(hi, lo + 1)) {
    hi = Math.min(lo + STRETCH, keep.length - 1);
    const saved = [keep.slice(), times.slice(), tacks.slice(), held.slice()], top = hi;
    let given = 0; // hours given away to be rid of brief boards
    // Drop a corner the boat can sail straight past no slower
    for (let i = lo; i < Math.min(hi, keep.length - 1); i++) {
      if (held[i] || held[i + 1]) continue;
      const [leg, side] = sail(keep[i - 1], keep[i + 1], times[i - 1], tacks[i - 1], times[i + 1] + 1e-9);
      if (!(leg < Infinity)) continue;
      for (const list of [keep, times, tacks, held]) list.splice(i, 1);
      [times[i], tacks[i]] = [times[i - 1] + leg, side];
      i--;
      hi--;
    }
    // (the corners after a change are reached at other times than they were: timed afresh, before more is changed)
    retime(lo);
    // Spare tacks where that is no slower: a tack out and back twice over,
    // four legs, sailed with the legs of one kind laid end to end. Both
    // kinds so make one corner of three; or only the second and the fourth,
    // or the first and the third, which makes two, and leaves the other legs
    // their own headings where the wind differs along the way. A search over
    // cells leaves such steps. (Where the wind swings to and fro the steps
    // are tacks on its shifts, and quicker: those stay, unless one is so
    // brief that nobody would sail it.)
    for (let i = lo; i < Math.min(hi, keep.length - 3); i++) {
      if (held[i] || held[i + 1] || held[i + 2] || held[i + 3]) continue;
      const [a, b, c, d, e] = keep.slice(i - 1, i + 4), whole = times[i + 3] - times[i - 1];
      // (a board of a few minutes is not worth its two tacks, though it gain a little: to be rid of one the stretch may take `SPARED` longer)
      const brief = Math.min(times[i + 1] - times[i], times[i + 2] - times[i + 1]) < BRIEF;
      const until = times[i + 3] + (brief ? whole * SPARED : 1e-9);
      const add = (p, from, to) => [p[0] + to[0] - from[0], p[1] + to[1] - from[1]];
      const ways = [[add(b, c, d)], [add(add(a, b, c), d, e)], [b, add(c, d, e)], [b, add(b, c, d)], [add(a, b, c), d]];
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
        hi -= 3 - way.length;
        break;
      }
    }
    retime(lo);
    for (let i = lo; i < Math.min(hi, keep.length - 1); i++) {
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
    arrival = retime(lo);
    if (!(arrival <= before + given)) {
      [keep, times, tacks, held] = saved;
      [arrival, hi] = [before, top];
    } else if (given) spared = true;
    }
    if (!(began - arrival > 1e-5) && !spared) break;
  }
  // Quicker than the route of the search is when sailed so, in pieces. (The
  // search times each leg in one piece, which over a long passage comes out
  // hours short: against that time no polishing would ever show.) But not
  // more than `TRUSTED` over the search's own time: then some leg lies at
  // the very edge of what the boat can point, where a little more tide
  // stops it in one timing and not in the other, and the search's route is
  // the better one to show.
  if (!(arrival < was.at(-1) - 1e-6) || arrival > hours.at(-1) * (1 + TRUSTED)) return null;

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
