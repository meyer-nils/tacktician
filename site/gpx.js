// A planned route as a GPX file, for chartplotters and other navigation
// software.
//
// The file holds the route twice: as a route of waypoints at the start, at
// each tack and gybe and at the destination, which a chartplotter follows,
// and as a track of every point of the plan, each with the time the boat is
// due there.

const HOUR = 3600000;

const escape = (text) => String(text).replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
const time = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const place = (lat, lon) => `lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"`;

// The GPX text for a route from the router. `boat` names the boat it was
// planned for.
export function toGpx(route, { boat = "" } = {}) {
  const { points: p, summary: s, manoeuvres } = route;
  const at = (i) => s.depart + p.hours[i] * HOUR;
  const clock = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const name = `Tacktician route, ${clock(s.depart)}`;
  const desc = [
    boat && `For ${boat}.`,
    `Departs ${clock(s.depart)}, arrives ${clock(s.arrive)}, ${s.distance.toFixed(1)} nm.`,
    "Planned by experimental software: not for navigation.",
  ].filter(Boolean).join(" ");

  // The start, each tack and gybe, numbered by kind, and the destination
  const counts = { tack: 0, gybe: 0 };
  const stops = [
    [0, "A"],
    ...manoeuvres.map(({ at: i, kind }) => [i, `${kind === "tack" ? "Tack" : "Gybe"} ${++counts[kind]}`]),
    [p.lat.length - 1, "B"],
  ];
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
