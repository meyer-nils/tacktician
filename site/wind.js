// Wind forecasts from the Open-Meteo API.

const OPEN_METEO = "https://api.open-meteo.com/v1/forecast";
const FORECAST_DAYS = 7;
// Open-Meteo counts every point as a call against its free quota (600 a minute,
// 10,000 a day for each visitor), so the grid requested is kept small.
const MAX_POINTS = 6; // forecast points per axis
const CACHE_MS = 30 * 60 * 1000;
const HOUR = 3600000;

export class WeatherError extends Error {}

// The span of the live forecast in milliseconds: from midnight UTC today
export function forecastRange() {
  const start = Math.floor(Date.now() / (24 * HOUR)) * 24 * HOUR;
  return [start, start + (FORECAST_DAYS * 24 - 1) * HOUR];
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

let cache = []; // [fetched at, field]

// The live hourly forecast over a `[west, south, east, north]` box.
//
// The field holds the eastward and northward wind in knots as `u` and `v`,
// indexed `(time * lats.length + lat) * lons.length + lon`, with all three
// axes ascending. `hours` counts from `start`, a time in milliseconds.
//
// A forecast fetched in the last half hour is reused if it covers the box
// about as finely as a new one would, which spares the service's quota.
// `perSide` is the most forecast points asked for along each side.
export async function fetchWind(box, perSide = MAX_POINTS) {
  const west = Math.max(box[0], -180), south = Math.max(box[1], -90);
  const east = Math.min(box[2], 180), north = Math.min(box[3], 90);
  const lons = axis(west, east, perSide), lats = axis(south, north, perSide);
  cache = cache.filter(([at]) => Date.now() - at < CACHE_MS);
  for (const [, field] of cache) {
    if (field.lons[0] <= west && field.lons.at(-1) >= east &&
        field.lats[0] <= south && field.lats.at(-1) >= north &&
        spacing(field.lons) <= 2 * spacing(lons) && spacing(field.lats) <= 2 * spacing(lats)) {
      return field;
    }
  }

  const points = lats.flatMap((lat) => lons.map((lon) => [lat, lon]));
  const query = new URLSearchParams({
    latitude: points.map(([lat]) => lat.toFixed(1)).join(","),
    longitude: points.map(([, lon]) => lon.toFixed(1)).join(","),
    hourly: "wind_speed_10m,wind_direction_10m",
    wind_speed_unit: "kn",
    forecast_days: FORECAST_DAYS,
    timezone: "GMT",
  });
  let response;
  try {
    response = await fetch(`${OPEN_METEO}?${query}`);
  } catch {
    throw new WeatherError("Could not reach the forecast service.");
  }
  if (response.status === 429) {
    // The quota is counted by the minute, the hour and the day
    const { reason = "" } = await response.json().catch(() => ({}));
    const wait = /hour/i.test(reason) ? "within the hour" : /dai|day/i.test(reason) ? "tomorrow" : "in a minute";
    throw new WeatherError(`The forecast service is asking for a pause. Try again ${wait}.`);
  }
  if (!response.ok) throw new WeatherError(`The forecast service failed (${response.status}).`);
  const payload = [await response.json()].flat();

  const times = payload[0].hourly.time.map((time) => Date.parse(`${time}Z`));
  const frame = points.length;
  const u = new Float32Array(times.length * frame), v = new Float32Array(times.length * frame);
  let strongest = 0;
  payload.forEach((point, p) => {
    const speed = point.hourly.wind_speed_10m, from = point.hourly.wind_direction_10m;
    for (let t = 0; t < times.length; t++) {
      // Direction is where the wind comes from; u and v point where it goes.
      const knots = speed[t] ?? 0, bearing = ((from[t] ?? 0) * Math.PI) / 180;
      u[t * frame + p] = -knots * Math.sin(bearing);
      v[t * frame + p] = -knots * Math.cos(bearing);
      strongest = Math.max(strongest, knots);
    }
  });

  const field = {
    start: times[0],
    hours: times.map((time) => (time - times[0]) / HOUR),
    lats, lons, u, v, strongest,
  };
  cache.push([Date.now(), field]);
  return field;
}

// Which two points of an ascending axis a value lies between, and how far
// along. Values beyond the axis take its nearest end.
function bracket(points, value) {
  const last = points.length - 1;
  if (last === 0 || value <= points[0]) return [0, 0];
  if (value >= points[last]) return [last - 1, 1];
  let i = 0;
  while (points[i + 1] <= value) i++;
  return [i, (value - points[i]) / (points[i + 1] - points[i])];
}

// A wind field resampled onto another grid, one time step at a time.
//
// Positions outside the forecast area take the wind at its nearest edge, and
// times outside the forecast hold its first or last step.
export class GridWind {
  constructor(field, lats, lons) {
    this.field = field;
    this.rows = Array.from(lats, (lat) => bracket(field.lats, lat));
    this.columns = Array.from(lons, (lon) => bracket(field.lons, lon));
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
    const [k, f] = bracket(this.field.hours, hour);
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
