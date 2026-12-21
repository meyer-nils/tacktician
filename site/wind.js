// Wind and current forecasts from the Open-Meteo API.

const FORECAST_DAYS = 7;
// The weather models the wind can be taken from: what Open-Meteo calls each,
// and how many days it reaches where that is less than a week.
//
// Those with an `ensemble` have a set of forecasts from slightly different
// starts, under that name, which shows how sure the forecast is; the
// automatic choice takes ICON's.
//
// The regional ones are asked for as Open-Meteo's blend with a wider model,
// so that a request reaching past their edge still succeeds. They are offered
// only within their `area`, `[west, south, east, north]` and a little inside
// the true edge, and for the two days all of them reach, so that inside it
// the wind is the model's own.
// Measured against the service in December 2026
const AROME = [-8, 38.5, 12, 55], HARMONIE = [-13, 42, 19, 66], NORDIC = [5, 53.5, 26, 71.5];
export const MODELS = [
  { id: "best_match", name: "Auto", ensemble: "icon_seamless", about: "The model Open-Meteo rates best for each place" },
  { id: "ecmwf_ifs", name: "ECMWF", ensemble: "ecmwf_ifs025", about: "ECMWF IFS, global at 9 km" },
  { id: "gfs_seamless", name: "GFS", ensemble: "gfs_seamless", about: "NOAA GFS, global at 13 km, with HRRR at 3 km over the United States" },
  { id: "icon_seamless", name: "ICON", ensemble: "icon_seamless", about: "DWD ICON: D2 at 2 km around Germany, EU at 7 km over Europe, global at 11 km" },
  { id: "ukmo_seamless", name: "UKMO", days: 6, about: "UK Met Office: UKV at 2 km around Britain, global at 10 km. Six days." },
  { id: "meteofrance_seamless", name: "AROME", days: 2, area: AROME, about: "Météo-France AROME at 1.5 km, around France. Two days." },
  { id: "knmi_seamless", name: "HARMONIE", days: 2, area: HARMONIE, about: "KNMI HARMONIE AROME at 5.5 km over Europe, 2 km around the Netherlands. Two days." },
  { id: "metno_seamless", name: "MET Nordic", days: 2, area: NORDIC, about: "MET Norway at 1 km, over Scandinavia and the Baltic. Two days." },
];

// Whether a model reaches every one of some `[lat, lon]` points
export function covers({ area }, points) {
  return !area || points.every(([lat, lon]) => lon >= area[0] && lat >= area[1] && lon <= area[2] && lat <= area[3]);
}

let model = MODELS[0];
const ends = new Map(); // model id -> the last hour its latest forecast held

// Takes the wind from another model, by its id; one not known leaves it be
export function useModel(id) {
  model = MODELS.find((known) => known.id === id) ?? model;
  return model;
}
// Open-Meteo counts every point as a call against its free quota (600 a minute,
// 10,000 a day for each visitor), so the grid requested is kept small.
const MAX_POINTS = 6; // forecast points per axis
const CACHE_MS = 30 * 60 * 1000;
const HOUR = 3600000;

export class WeatherError extends Error {}

const days = () => model.days ?? FORECAST_DAYS;
const today = () => Math.floor(Date.now() / (24 * HOUR)) * 24 * HOUR; // midnight UTC

// A passage that set out before today is planned with the days before as
// well: the wind and the current as the models have them since, which is
// close to what there was. So many days, at the most, that a request stays
// within the two weeks the service counts as one call.
const PAST_DAYS = 7;
let back = 0; // days before today that are asked for

// Has the forecasts reach back to a time in milliseconds, or no further than
// today if it is not before. Returns the time, or the earliest there is
// weather for if that is later.
export function reachBack(time) {
  back = Math.min(Math.max(Math.ceil((today() - time) / (24 * HOUR)), 0), PAST_DAYS);
  return Math.max(time, forecastRange()[0]);
}

// The span of the live wind forecast in milliseconds: from midnight UTC
// today, or of the first day reached back to, to the model's last hour, or
// the last it gave if it ran short
export function forecastRange() {
  const start = today();
  return [start - back * 24 * HOUR, Math.min(start + (days() * 24 - 1) * HOUR, ends.get(model.id) ?? Infinity)];
}

// Compass direction the wind blows from, in degrees
export function directionFrom(u, v) {
  return ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360;
}

// Forecast points spanning a range, snapped to tenths of a degree so that
// nearby requests ask for the same points
function axis(lower, upper, points) {
  const first = Math.floor(lower * 10);
  const last = Math.max(Math.ceil(upper * 10), first + 1);
  const count = Math.min(last - first, points - 1) + 1;
  return Array.from({ length: count }, (_, i) =>
    Math.round(first + ((last - first) * i) / (count - 1)) / 10);
}

const spacing = (points) => (points[points.length - 1] - points[0]) / (points.length - 1);

// What to ask Open-Meteo for, and how to read it into eastward and northward
// components in knots
const SOURCES = {
  wind: {
    address: "https://api.open-meteo.com/v1/forecast",
    query: { hourly: "wind_speed_10m,wind_direction_10m", wind_speed_unit: "kn" },
    speed: "wind_speed_10m",
    direction: "wind_direction_10m",
    knots: 1,
    fill: true, // (see `fillGaps`)
    // The direction is where the wind comes from; u and v point where it goes
    towards: false,
    name: "forecast",
  },
  current: {
    address: "https://marine-api.open-meteo.com/v1/marine",
    // (with the waves, and of them the wind's sea and the swell apart: a
    // request counts as one call up to ten variables, as these are)
    query: { hourly: "ocean_current_velocity,ocean_current_direction,wave_height,wave_direction,wave_period,wind_wave_height,wind_wave_direction,wind_wave_period,swell_wave_direction,swell_wave_period" },
    speed: "ocean_current_velocity",
    direction: "ocean_current_direction",
    knots: 1 / 1.852, // given in km/h
    // The direction is where the current flows to
    towards: true,
    name: "current forecast",
  },
};

// What the service answers to a request, one forecast for each point asked for
async function ask(address, name) {
  let response;
  try {
    response = await fetch(address);
  } catch {
    throw new WeatherError(`Could not reach the ${name}.`);
  }
  if (response.status === 429) {
    // The quota is counted by the minute, the hour and the day
    const { reason = "" } = await response.json().catch(() => ({}));
    const wait = /hour/i.test(reason) ? "within the hour" : /dai|day/i.test(reason) ? "tomorrow" : "in a minute";
    throw new WeatherError(`Forecast limit reached. Try again ${wait}.`);
  }
  if (!response.ok) throw new WeatherError(`The ${name} failed (${response.status}).`);
  return [await response.json()].flat();
}

// Where a value lies along an ascending axis, as a fractional index: 2.25 is
// a quarter of the way from its third point to its fourth. Values beyond the
// axis take its nearest end. (Found by halves, and given as one number, not
// a pair: a search asks it a great many times.)
export function position(points, value) {
  const last = points.length - 1;
  if (last <= 0 || !(value > points[0])) return 0;
  if (value >= points[last]) return last;
  let low = 0, high = last;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (points[middle] <= value) low = middle;
    else high = middle;
  }
  return low + (value - points[low]) / (points[high] - points[low]);
}

// The same, or null for a value beyond the axis
function along(points, value) {
  return value < points[0] || value > points.at(-1) ? null : position(points, value);
}

// The point of an axis of `count` points that a fractional index falls on or
// after: one before the last at the most, so that there is a next to read
export const below = (at, count) => Math.max(Math.min(Math.floor(at), count - 2), 0);

// The series of speeds and directions at each point of a forecast, each
// `[speeds, directions]` as the service gives them, with their gaps filled
// over `count` hours: an hour with no value at a point takes the last one
// before it there, or failing that the first after, and a point with none at
// all takes the series of the nearest point that has some. (A wind the
// service leaves out is not a calm.) The points are row by row from the
// south-west, at `lats` and `lons`.
export function fillGaps(series, lats, lons, count) {
  const known = (speeds, directions, t) => speeds?.[t] != null && directions?.[t] != null;
  const filled = series.map(([speeds, directions]) => {
    const from = Array.from({ length: count }, (_, t) => (known(speeds, directions, t) ? t : -1));
    for (let t = 1; t < count; t++) if (from[t] < 0) from[t] = from[t - 1];
    for (let t = count - 2; t >= 0; t--) if (from[t] < 0) from[t] = from[t + 1];
    return from.every((t) => t >= 0) ? [from.map((t) => speeds[t]), from.map((t) => directions[t])] : null;
  });
  const width = lons.length, at = (p) => [lats[Math.floor(p / width)], lons[p % width]];
  return filled.map((own, p) => {
    if (own) return own;
    const [lat, lon] = at(p);
    let nearest = null, least = Infinity;
    filled.forEach((other, q) => {
      const [olat, olon] = at(q), away = (olat - lat) ** 2 + (olon - lon) ** 2;
      if (other && away < least) [nearest, least] = [other, away];
    });
    return nearest;
  });
}

// The field in an answer, from its series of speeds and directions by those
// names, for points given row by row from the south-west.
//
// A model's run may end before the days asked for; with the `model` named,
// the hours after it, which come back empty, are left out, so that its last
// wind holds from there. Any other gap in a wind is filled (see `fillGaps`);
// where a current has none, as ashore, it is nil.
function read(payload, lats, lons, source, speedName, directionName, model) {
  let times = payload[0].hourly.time.map((time) => Date.parse(`${time}Z`));
  if (model) {
    let last = times.length;
    while (last > 0 && payload.every((point) => point.hourly[speedName]?.[last - 1] == null)) last--;
    if (!last) throw new WeatherError(`${model} has no forecast here. Try another model.`);
    times = times.slice(0, last);
  }
  const frame = payload.length, sign = source.towards ? 1 : -1;
  const u = new Float32Array(times.length * frame), v = new Float32Array(times.length * frame);
  let series = payload.map(({ hourly }) => [hourly[speedName], hourly[directionName]]);
  if (source.fill) series = fillGaps(series, lats, lons, times.length);
  let strongest = 0;
  series.forEach((given, p) => {
    const [speed = [], direction = []] = given ?? []; // (none, where there is no forecast at all)
    for (let t = 0; t < times.length; t++) {
      const knots = (speed[t] ?? 0) * source.knots, bearing = ((direction[t] ?? 0) * Math.PI) / 180;
      u[t * frame + p] = sign * knots * Math.sin(bearing);
      v[t * frame + p] = sign * knots * Math.cos(bearing);
      strongest = Math.max(strongest, knots);
    }
  });
  return {
    start: times[0],
    hours: times.map((time) => (time - times[0]) / HOUR),
    lats, lons, u, v, strongest,
  };
}

// The waves in an answer of the marine service, on the points and hours of
// the `field` of currents read from it: their significant height in metres
// as `height`, their mean period in seconds as `period`, and the height as a
// flow towards where they run, eastward and northward, as `u` and `v`. Each
// is NaN where the service has none, as ashore, so that it is not read as a
// calm sea. Where the service tells the wind's sea from the swell, the two
// are given apart in the same way, as `windHeight`, `windPeriod`, `windU` and
// `windV`, and `swellHeight`, `swellPeriod`, `swellU` and `swellV`: the
// swell's height is what is left of the waves' beside the wind's sea, as
// their energies add. Elsewhere those are NaN.
export function readWaves(payload, { start, hours, lats, lons }) {
  const frame = payload.length, size = hours.length * frame;
  const series = () => new Float32Array(size).fill(NaN);
  const height = series(), period = series(), u = series(), v = series();
  const windHeight = series(), windPeriod = series(), windU = series(), windV = series();
  const swellHeight = series(), swellPeriod = series(), swellU = series(), swellV = series();
  // (waves come from the direction given, as the wind does, and run the other way)
  const run = (east, north, at, metres, from) => {
    if (from == null) return;
    const bearing = (from * Math.PI) / 180;
    east[at] = -metres * Math.sin(bearing);
    north[at] = -metres * Math.cos(bearing);
  };
  payload.forEach(({ hourly }, p) => {
    const { wave_height: heights, wave_direction: directions, wave_period: periods } = hourly;
    if (!heights) return;
    const { wind_wave_height: seas, wind_wave_direction: seaFrom, wind_wave_period: seaPeriods } = hourly;
    const { swell_wave_direction: swellFrom, swell_wave_period: swellPeriods } = hourly;
    for (let t = 0; t < hours.length; t++) {
      const at = t * frame + p, metres = heights[t];
      if (metres == null) continue;
      height[at] = metres;
      period[at] = periods?.[t] ?? NaN;
      run(u, v, at, metres, directions?.[t]);
      const sea = seas?.[t];
      if (sea == null) continue;
      windHeight[at] = sea;
      windPeriod[at] = seaPeriods?.[t] ?? NaN;
      run(windU, windV, at, sea, seaFrom?.[t]);
      const swell = Math.sqrt(Math.max(metres * metres - sea * sea, 0));
      swellHeight[at] = swell;
      swellPeriod[at] = swellPeriods?.[t] ?? NaN;
      run(swellU, swellV, at, swell, swellFrom?.[t]);
    }
  });
  return { start, hours, lats, lons, height, period, u, v, windHeight, windPeriod, windU, windV, swellHeight, swellPeriod, swellU, swellV };
}

// A reading of a forecast `field` at a `time` in milliseconds: called with a
// position, it gives the values there of the field's series by those `names`,
// by default the two components of its flow, and how far inside the field the
// position lies (0 on its edge, 1 well inside, `EDGE` of its width), or
// nothing outside the field. A point of the forecast with no value, as
// ashore, is left out and the others read; with none about, the value is NaN.
const EDGE = 0.12;
export function readAt(field, time, names = ["u", "v"]) {
  const nx = field.lons.length, ny = field.lats.length, frame = ny * nx;
  // The two forecast steps either side of that moment
  const count = field.hours.length, step = position(field.hours, (time - field.start) / HOUR);
  const k = below(step, count), next = Math.min(k + 1, count - 1), g = next > k ? step - k : 0;
  const series = names.map((name) => field[name]);
  let sum = 0, weight = 0;
  const add = (data, at, share) => {
    const value = data[at];
    if (share > 0 && value === value) { // (not NaN)
      sum += value * share;
      weight += share;
    }
  };
  // (the four points round a place, at one step of the forecast)
  const corners = (data, base, share, a, b) => {
    add(data, base, share * (1 - a) * (1 - b));
    add(data, base + 1, share * (1 - a) * b);
    add(data, base + nx, share * a * (1 - b));
    add(data, base + nx + 1, share * a * b);
  };
  const sample = (data, fx, fy) => {
    const j = Math.min(Math.floor(fy), ny - 2), i = Math.min(Math.floor(fx), nx - 2);
    sum = weight = 0;
    corners(data, k * frame + j * nx + i, 1 - g, fy - j, fx - i);
    corners(data, next * frame + j * nx + i, g, fy - j, fx - i);
    return weight > 0 ? sum / weight : NaN;
  };
  return (lon, lat) => {
    const fx = along(field.lons, lon), fy = along(field.lats, lat);
    if (fx === null || fy === null) return null;
    const x = fx / (nx - 1), y = fy / (ny - 1);
    return [...series.map((data) => sample(data, fx, fy)), Math.min(x, 1 - x, y, 1 - y, EDGE) / EDGE];
  };
}

const caches = { wind: [], current: [] }; // [fetched at, field]

// The live hourly forecast over a `[west, south, east, north]` box: the wind,
// or with `kind` "current" the surface current, tides included, which has
// the waves as `waves` (see `readWaves`).
//
// The field holds the eastward and northward flow in knots as `u` and `v`,
// indexed `(time * lats.length + lat) * lons.length + lon`, with all three
// axes ascending. `hours` counts from `start`, a time in milliseconds. Where
// the forecast has no value, as for currents ashore, the flow is nil.
//
// A forecast fetched in the last half hour is reused if it covers the box
// about as finely as a new one would, and the days reached back to, which
// spares the service's quota.
// `perSide` is the most forecast points asked for along each side.
export async function fetchWind(box, perSide = MAX_POINTS, kind = "wind") {
  const source = SOURCES[kind], chosen = kind === "wind" ? model : null;
  const west = Math.max(box[0], -180), south = Math.max(box[1], -90);
  const east = Math.min(box[2], 180), north = Math.min(box[3], 90);
  const lons = axis(west, east, perSide), lats = axis(south, north, perSide);
  caches[kind] = caches[kind].filter(([at]) => Date.now() - at < CACHE_MS);
  const from = forecastRange()[0];
  for (const [, field] of caches[kind]) {
    if (field.model === chosen?.id && field.start <= from && field.lons[0] <= west && field.lons.at(-1) >= east &&
        field.lats[0] <= south && field.lats.at(-1) >= north &&
        spacing(field.lons) <= 2 * spacing(lons) && spacing(field.lats) <= 2 * spacing(lats)) {
      return field;
    }
  }

  const points = lats.flatMap((lat) => lons.map((lon) => [lat, lon]));
  const query = new URLSearchParams({
    latitude: points.map(([lat]) => lat.toFixed(1)).join(","),
    longitude: points.map(([, lon]) => lon.toFixed(1)).join(","),
    ...source.query,
    forecast_days: chosen ? days() : FORECAST_DAYS,
    timezone: "GMT",
  });
  if (back) query.set("past_days", back);
  if (chosen) query.set("models", chosen.id);
  const payload = await ask(`${source.address}?${query}`, source.name);
  const field = read(payload, lats, lons, source, source.speed, source.direction, chosen?.name);
  if (kind === "current") field.waves = readWaves(payload, field);
  if (chosen) {
    field.model = chosen.id;
    ends.set(chosen.id, field.start + field.hours.at(-1) * HOUR);
  }
  caches[kind].push([Date.now(), field]);
  return field;
}

// How many forecasts of an ensemble are routed
export const ENSEMBLE_SIZE = 10;
const ENSEMBLE_POINTS = 5; // forecast points per axis: the ensembles are coarse
let lastEnsemble = null; // { at, model, box, until, fields }

// How the first forecasts of the chosen model's ensemble differ from its
// unperturbed one, over a box: each a field like `fetchWind`'s, but of the
// difference in wind, from midnight UTC today to the day of `until`, a time
// in milliseconds, at the least. `perturbed` adds one to a forecast. (The
// service keeps little of the ensembles of the days before, so there is none
// for a passage that set out before today.)
//
// The ensemble is run on a coarser grid than the forecast, where a point by
// the coast may stand on land and have little wind; its forecasts taken as
// they are would all differ from the forecast in the same way. Their
// differences from one another are what tells how sure the forecast is.
//
// Every forecast of the ensemble counts against the service's quota, some
// forty for each point, so the grid is coarse and the days are few; the
// answer of the last half hour is used again if it holds what is asked for.
export async function fetchEnsemble(box, until) {
  if (!model.ensemble) throw new WeatherError(`${model.name} has no ensemble.`);
  const west = Math.max(box[0], -180), south = Math.max(box[1], -90);
  const east = Math.min(box[2], 180), north = Math.min(box[3], 90);
  const held = lastEnsemble;
  if (held && Date.now() - held.at < CACHE_MS && held.model === model.ensemble && held.until >= until &&
      held.box[0] <= west && held.box[1] <= south && held.box[2] >= east && held.box[3] >= north) {
    return held.fields;
  }
  const lons = axis(west, east, ENSEMBLE_POINTS), lats = axis(south, north, ENSEMBLE_POINTS);
  const points = lats.flatMap((lat) => lons.map((lon) => [lat, lon]));
  const start = today();
  const days = Math.min(Math.max(Math.ceil((until - start) / (24 * HOUR)), 1), FORECAST_DAYS);
  const query = new URLSearchParams({
    latitude: points.map(([lat]) => lat.toFixed(1)).join(","),
    longitude: points.map(([, lon]) => lon.toFixed(1)).join(","),
    ...SOURCES.wind.query,
    forecast_days: days,
    timezone: "GMT",
    models: model.ensemble,
  });
  const payload = await ask(`https://ensemble-api.open-meteo.com/v1/ensemble?${query}`, "ensemble forecast");
  const fields = [];
  const control = read(payload, lats, lons, SOURCES.wind, SOURCES.wind.speed, SOURCES.wind.direction, "The ensemble");
  for (let member = 1; member <= ENSEMBLE_SIZE; member++) {
    const suffix = `_member${String(member).padStart(2, "0")}`;
    if (!(SOURCES.wind.speed + suffix in payload[0].hourly)) break;
    const field = read(payload, lats, lons, SOURCES.wind, SOURCES.wind.speed + suffix, SOURCES.wind.direction + suffix, "The ensemble");
    // (a forecast that ends before the unperturbed one, or after, differs as long as both run)
    const steps = Math.min(field.hours.length, control.hours.length), frame = lats.length * lons.length;
    field.hours = field.hours.slice(0, steps);
    field.u = field.u.slice(0, steps * frame).map((u, at) => u - control.u[at]);
    field.v = field.v.slice(0, steps * frame).map((v, at) => v - control.v[at]);
    fields.push(field);
  }
  if (!fields.length) throw new WeatherError("The ensemble forecast came back empty.");
  lastEnsemble = {
    at: Date.now(), model: model.ensemble, until: start + days * 24 * HOUR, fields,
    box: [lons[0], lats[0], lons.at(-1), lats.at(-1)],
  };
  return fields;
}

// A wind field resampled onto another grid, one time step at a time.
//
// Positions outside the forecast area take the wind at its nearest edge, and
// times outside the forecast hold its first or last step.
class GridWind {
  constructor(field, lats, lons) {
    this.field = field;
    // (each the point of the field it falls after, and how far on)
    const split = (points, value) => {
      const at = position(points, value), i = below(at, points.length);
      return [i, at - i];
    };
    this.rows = Array.from(lats, (lat) => split(field.lats, lat));
    this.columns = Array.from(lons, (lon) => split(field.lons, lon));
    this.frames = new Map();
    this.u = 0;
    this.v = 0;
  }

  // Both wind components at forecast step `k`, flattened over the grid
  frame(k) {
    if (!this.frames.has(k)) {
      const { field, rows, columns } = this;
      const width = field.lons.length, offset = k * field.lats.length * width;
      const more = Math.min(1, width - 1), below = field.lats.length > 1 ? width : 0;
      const out = [new Float32Array(rows.length * columns.length), new Float32Array(rows.length * columns.length)];
      [field.u, field.v].forEach((data, c) => {
        let cell = 0;
        for (const [j, fj] of rows) {
          for (const [i, fi] of columns) {
            const at = offset + j * width + i;
            const south = data[at] * (1 - fi) + data[at + more] * fi;
            const north = data[at + below] * (1 - fi) + data[at + below + more] * fi;
            out[c][cell++] = south * (1 - fj) + north * fj;
          }
        }
      });
      this.frames.set(k, out);
    }
    return this.frames.get(k);
  }

  // Sets `u` and `v` to the wind at a flat grid index, `hour` hours into the field
  at(hour, cell) {
    const at = position(this.field.hours, hour), k = below(at, this.field.hours.length), f = at - k;
    const [u0, v0] = this.frame(k);
    if (f === 0) {
      this.u = u0[cell];
      this.v = v0[cell];
      return;
    }
    const [u1, v1] = this.frame(k + 1);
    this.u = u0[cell] * (1 - f) + u1[cell] * f;
    this.v = v0[cell] * (1 - f) + v1[cell] * f;
  }
}

// A forecast with a difference from `fetchEnsemble` added: a field on the
// forecast's own points and hours. Past the hours the difference runs, its
// last one holds.
export function perturbed(forecast, difference) {
  const { lats, lons, hours } = forecast, frame = lats.length * lons.length;
  const added = new GridWind(difference, lats, lons), offset = (forecast.start - difference.start) / HOUR;
  const u = new Float32Array(forecast.u.length), v = new Float32Array(forecast.v.length);
  let strongest = 0;
  for (let step = 0; step < hours.length; step++) {
    for (let cell = 0; cell < frame; cell++) {
      const at = step * frame + cell;
      added.at(hours[step] + offset, cell);
      u[at] = forecast.u[at] + added.u;
      v[at] = forecast.v[at] + added.v;
      strongest = Math.max(strongest, Math.hypot(u[at], v[at]));
    }
  }
  return { start: forecast.start, hours, lats, lons, u, v, strongest };
}
