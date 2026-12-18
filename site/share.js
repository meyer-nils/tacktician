// A plan as a link: what was asked for, not the route found, so that whoever
// opens it has the passage planned afresh, with the forecast of that moment.
//
// The link names the stops, the hour of departure, the boat and the settings
// in its query, in characters no messenger takes for the end of a link:
//
//   ?via=44.8263_13.8321~44.6545_14.2999&t=2026-12-14T08Z&boat=GER%2FGER6449
//     &type=X-332&model=icon_seamless&pace=90&tack=30&depth=5&motor=6_5&limits=30_2.5
//     &avoid=no_entry~structure
//
// The boat goes by its sail number and type: its place in the list changes
// whenever the list is built again.

const HOUR = 3600000;

// The link to a plan, on the page at `base`. A plan has `stops`, each
// `[lat, lon]`, and may have `depart`, a time in milliseconds, `boat` with its
// `sailnumber` and `type`, the wind `model`, and the fields `pace`, `tack`,
// `depth`, `motor` (the wind to motor below, and the speed) and `limits` (the
// most wind and the highest waves) as they stand on the page, an empty one
// empty, and `avoid`, the names of the kinds of area kept out of.
export function toLink(base, plan) {
  const parts = [`via=${plan.stops.map(([lat, lon]) => `${lat.toFixed(4)}_${lon.toFixed(4)}`).join("~")}`];
  const add = (name, value) => value != null && parts.push(`${name}=${encodeURIComponent(value)}`);
  if (Number.isFinite(plan.depart)) add("t", `${new Date(Math.floor(plan.depart / HOUR) * HOUR).toISOString().slice(0, 13)}Z`);
  add("boat", plan.boat?.sailnumber);
  add("type", plan.boat?.type);
  add("model", plan.model);
  add("pace", plan.pace);
  add("tack", plan.tack);
  add("depth", plan.depth);
  if (plan.motor) add("motor", plan.motor.join("_"));
  if (plan.limits) add("limits", plan.limits.join("_"));
  if (plan.avoid) parts.push(`avoid=${plan.avoid.join("~")}`);
  return `${base.split(/[?#]/)[0]}?${parts.join("&")}`;
}

// The plan in a link's query, or null if it names no stops. What the link
// leaves out, or what cannot be read, is left out of the plan; whether a
// value suits the page is for the page to say.
export function fromLink(query) {
  const given = new URLSearchParams(query);
  const number = /^-?\d+(\.\d+)?$/;
  const stops = (given.get("via") ?? "").split("~").map((stop) => {
    const [lat, lon, ...more] = stop.split("_");
    return !more.length && number.test(lat) && number.test(lon) ? [Number(lat), Number(lon)] : null;
  });
  if (stops.length < 2 || !stops.every(Boolean)) return null;
  const plan = { stops };
  const hour = /^(\d{4}-\d\d-\d\dT\d\d)Z$/.exec(given.get("t") ?? "");
  const depart = hour ? Date.parse(`${hour[1]}:00:00Z`) : NaN;
  if (Number.isFinite(depart)) plan.depart = depart;
  if (given.has("boat") || given.has("type")) {
    plan.boat = { sailnumber: given.get("boat") ?? "", type: given.get("type") ?? "" };
  }
  for (const name of ["model", "pace", "tack", "depth"]) if (given.has(name)) plan[name] = given.get(name);
  const motor = given.get("motor")?.split("_");
  if (motor?.length === 2) plan.motor = motor;
  const limits = given.get("limits")?.split("_");
  if (limits?.length === 2) plan.limits = limits;
  const avoid = given.get("avoid")?.split("~").filter(Boolean);
  if (avoid?.every((name) => /^[a-z_]+$/.test(name))) plan.avoid = avoid;
  return plan;
}
