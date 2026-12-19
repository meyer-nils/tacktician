// A planned route as a GPX file, for chartplotters and other navigation
// software.
//
// The file holds the route twice: as a route of waypoints, which a
// chartplotter follows, and as a track of every point of the plan, each with
// the time the boat is due there. The waypoints are the start, the places the
// route was planned through, each tack and gybe, every other turn of the
// course, and the destination: sailed straight from one to the next, they
// keep to the plan.

const HOUR = 3600000;

const escape = (text) => String(text).replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
const time = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const place = (lat, lon) => `lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"`;

// How far the straight line between two waypoints may stray from the plan,
// in nautical miles: some ten metres
const STRAY = 0.005;

// The points between `a` and `b` to turn at, for the straight lines from one
// to the next to stay within STRAY of all the points between them. The lines
// are taken as a chartplotter draws them, straight on a Mercator chart.
function turns(lat, lon, a, b) {
  const rad = Math.PI / 180, north = (i) => Math.log(Math.tan(Math.PI / 4 + (lat[i] * rad) / 2));
  const x = lon[b] - lon[a], y = (north(b) - north(a)) / rad, length = Math.hypot(x, y);
  let worst = 0, at = -1;
  for (let i = a + 1; i < b; i++) {
    const dx = lon[i] - lon[a], dy = (north(i) - north(a)) / rad;
    const off = (length ? Math.abs(dx * y - dy * x) / length : Math.hypot(dx, dy)) * 60 * Math.cos(lat[i] * rad);
    if (off > worst) [worst, at] = [off, i];
  }
  return worst > STRAY ? [...turns(lat, lon, a, at), at, ...turns(lat, lon, at, b)] : [];
}

// The GPX text for a route from the router. `boat` names the boat it was
// planned for.
export function toGpx(route, { boat = "" } = {}) {
  const { points: p, summary: s, manoeuvres, vias = [] } = route;
  const at = (i) => s.depart + p.hours[i] * HOUR;
  const clock = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const name = `Tacktician route, ${clock(s.depart)}`;
  const desc = [
    boat && `For ${boat}.`,
    `Departs ${clock(s.depart)}, arrives ${clock(s.arrive)}, ${s.distance.toFixed(1)} nm.`,
    "Planned by experimental software: do not rely on it alone for navigation.",
  ].filter(Boolean).join(" ");

  // The start, the places the route goes through, each tack and gybe, the
  // other turns between those, and the destination, each numbered by kind
  const last = p.lat.length - 1, named = new Map([[0, "A"], [last, "B"]]);
  const counts = { Via: 0, Tack: 0, Gybe: 0, Turn: 0 };
  const number = (i, kind) => named.has(i) || named.set(i, kind);
  for (const i of vias) number(i, "Via");
  for (const { at: i, kind } of manoeuvres) number(i, kind === "tack" ? "Tack" : "Gybe");
  const fixed = [...named.keys()].sort((a, b) => a - b);
  for (let k = 0; k + 1 < fixed.length; k++) for (const i of turns(p.lat, p.lon, fixed[k], fixed[k + 1])) number(i, "Turn");
  const stops = [...named].sort(([a], [b]) => a - b)
    .map(([i, kind]) => [i, kind in counts ? `${kind} ${++counts[kind]}` : kind]);
  const rtept = stops.map(([i, label]) =>
    `    <rtept ${place(p.lat[i], p.lon[i])}><time>${time(at(i))}</time><name>${escape(label)}</name></rtept>`);
  const trkpt = p.lat.map((lat, i) => `      <trkpt ${place(lat, p.lon[i])}><time>${time(at(i))}</time></trkpt>`);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Tacktician https://tacktician.app" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${escape(name)}</name><desc>${escape(desc)}</desc><time>${time(Date.now())}</time></metadata>`,
    `  <rte><name>${escape(name)}</name><desc>${escape(desc)}</desc>`,
    ...rtept,
    "  </rte>",
    `  <trk><name>${escape(name)}</name><desc>${escape(desc)}</desc><trkseg>`,
    ...trkpt,
    "  </trkseg></trk>",
    "</gpx>",
    "",
  ].join("\n");
}
