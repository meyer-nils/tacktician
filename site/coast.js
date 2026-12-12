// Keeping a route off land that the router's grid is too coarse to see.
//
// On a long passage a cell of the grid is a mile or two across, and counts as
// water when at least half of it is; a straight leg between two cells can then
// cut across a cape. So the stretches of a route that pass near the coast are
// looked at again up close: each on a fine grid of its own, with the detailed
// coastline. Where a stretch runs aground there, it is planned again on that
// grid and put in place of what it was.

import { distance, makeGrid, RouteError, splice } from "./router.js";

const NEAR = 2; // cells of the route's grid within which land counts as near
const STRETCH = 15; // nautical miles of route looked at up close at a time
const FINE_CELLS = 40_000; // cells of the grid a stretch is looked at on
const AT_ONCE = 4; // stretches whose coastline and depth are asked for at a time
const ROOM = [0, 0.5, 1.5]; // room round a stretch to plan it again in, a share of its size

// Whether each point of a route lies within `NEAR` cells of land on its grid
function nearLand(route, grid, land) {
  const { nx, ny, lats, lons } = grid, dLat = lats[1] - lats[0], dLon = lons[1] - lons[0];
  return route.points.lat.map((lat, i) => {
    const x = Math.round((route.points.lon[i] - lons[0]) / dLon), y = Math.round((lat - lats[0]) / dLat);
    for (let dy = -NEAR; dy <= NEAR; dy++) {
      for (let dx = -NEAR; dx <= NEAR; dx++) {
        const tx = x + dx, ty = y + dy;
        if (tx >= 0 && tx < nx && ty >= 0 && ty < ny && land[ty * nx + tx]) return true;
      }
    }
    return false;
  });
}

// The stretches of a route to look at up close, each `[from, to]` point
// indices: the legs that start or end near land, in runs no longer than
// `STRETCH` nautical miles
export function stretches(route, grid, land) {
  const near = nearLand(route, grid, land), p = route.points, found = [];
  let from = -1, miles = 0;
  for (let i = 0; i + 1 < p.lat.length; i++) {
    const coastal = near[i] || near[i + 1];
    if (coastal && from < 0) [from, miles] = [i, 0];
    if (coastal) miles += distance([p.lat[i], p.lon[i]], [p.lat[i + 1], p.lon[i + 1]]);
    if (from >= 0 && (!coastal || miles >= STRETCH || i + 2 === p.lat.length)) {
      found.push([from, coastal ? i + 1 : i]);
      from = coastal && i + 2 < p.lat.length ? i + 1 : -1;
      miles = 0;
    }
  }
  return found.filter(([a, b]) => b > a);
}

// Whether land lies on `grid` along the line from one `[lat, lon]` to
// another, looked at four times a cell: true or false at each look, in order
function* looks([lat0, lon0], [lat1, lon1], grid, land) {
  const { nx, ny, lats, lons } = grid, dLat = lats[1] - lats[0], dLon = lons[1] - lons[0];
  const x0 = (lon0 - lons[0]) / dLon, y0 = (lat0 - lats[0]) / dLat;
  const x1 = (lon1 - lons[0]) / dLon, y1 = (lat1 - lats[0]) / dLat;
  const count = Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 4) || 1;
  for (let s = 0; s <= count; s++) {
    const x = Math.round(x0 + ((x1 - x0) * s) / count), y = Math.round(y0 + ((y1 - y0) * s) / count);
    yield x >= 0 && x < nx && y >= 0 && y < ny && Boolean(land[y * nx + x]);
  }
}

const at = (points, i) => [points.lat[i], points.lon[i]];

// Whether the legs of a route from point `a` to `b` touch land on `grid`
export function aground(route, a, b, grid, land) {
  for (let i = a; i < b; i++) {
    for (const ashore of looks(at(route.points, i), at(route.points, i + 1), grid, land)) if (ashore) return true;
  }
  return false;
}

// Whether a straight line from a point of the route to where a new plan of a
// stretch begins or ends stays afloat: off the land the point is on, if it
// is ashore as a pin in a harbour may be, and clear of land from then on, as
// it would not be across a spit to the near side of it
function joins(from, to, grid, land) {
  let afloat = false;
  for (const ashore of looks(from, to, grid, land)) {
    if (afloat && ashore) return false;
    afloat ||= !ashore;
  }
  return true;
}

// The route kept off land up close: the same route if it is clear, or one
// with the stretches that ran aground planned again.
//
// `grid` and `land` are what the route was planned on. `masks(lons, lats)`
// gives the land, and the water too shallow, on a fine grid, or nothing if it
// cannot, and `replan(start, end, depart, grid, land, motoring)` plans a
// stretch on one, which the boat comes to under engine or not. A stretch
// whose close look or new plan fails is left as it was.
export async function keepOffLand(route, { grid, land, masks, replan }) {
  const HOUR = 3600000;
  // The grid just over each stretch, and what is ashore on it: asked for a
  // few at a time, since the waiting is most of the work, but not so many
  // that the map services turn the page away
  let open = 0;
  const waiting = [];
  const soon = (lons, lats) => new Promise((resolve) => {
    const go = () => {
      open++;
      resolve(Promise.resolve(masks(lons, lats)).finally(() => (open--, waiting.shift()?.())));
    };
    if (open < AT_ONCE) go();
    else waiting.push(go);
  });
  const looks = stretches(route, grid, land).map(([from, to]) => {
    const lat = route.points.lat.slice(from, to + 1), lon = route.points.lon.slice(from, to + 1);
    const corners = [[Math.min(...lat), Math.min(...lon)], [Math.max(...lat), Math.max(...lon)]];
    let fine = null;
    try {
      fine = makeGrid(...corners, { margin: ROOM[0], maxCells: FINE_CELLS });
    } catch (error) {
      if (!(error instanceof RouteError)) throw error;
    }
    return { from, to, corners, fine, fineLand: fine && soon(fine.lons, fine.lats) };
  });
  let shift = 0;
  for (const { from, to, corners, ...first } of looks) {
    const a = from + shift, b = to + shift, p = route.points;
    let { fine } = first, fineLand = fine && (await first.fineLand);
    if (!fineLand || !aground(route, a, b, fine, fineLand)) continue;
    // Planned again on that grid, or with more room round it for the way
    // round land the route's grid had missed
    for (const share of ROOM) {
      let piece;
      try {
        if (share !== ROOM[0]) {
          fine = makeGrid(...corners, { margin: share, maxCells: FINE_CELLS });
          fineLand = await masks(fine.lons, fine.lats);
          if (!fineLand) break;
        }
        piece = await replan(at(p, a), at(p, b), route.summary.depart + p.hours[a] * HOUR, fine, fineLand, a > 0 && Boolean(p.motoring[a - 1]));
      } catch (error) {
        if (error instanceof RouteError) continue;
        throw error;
      }
      // Ends the planner moved to other water, as across a spit to the near
      // side of it, would join up over land
      const q = piece.points, last = q.lat.length - 1;
      if (last < 2 || !joins(at(p, a), at(q, 1), fine, fineLand) || !joins(at(p, b), at(q, last - 1), fine, fineLand)) continue;
      route = splice(route, a, b, piece);
      shift += last - (b - a);
      break;
    }
  }
  return route;
}
