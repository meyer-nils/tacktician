import { comfort, rate } from "./comfort.js";
import { chartTile } from "./depth.js";
import { mercator, meshIndex, meshOver } from "./mesh.js";
import { AREA_COLOURS, MESH_ZOOM, meshChart, meshKey, UNKNOWN_COLOUR } from "./meshchart.js";
import { toGpx } from "./gpx.js";
import { landMask, LandError } from "./land.js";
import { Boats } from "./polar.js";
import { distance, join, NoRouteError, region, RouteError } from "./router.js";
import { fromLink, toLink } from "./share.js";
import { sunAt } from "./sun.js";
import { covers, directionFrom, ENSEMBLE_SIZE, fetchEnsemble, fetchWind, forecastRange, MODELS, perturbed, reachBack, readAt, useModel, WeatherError } from "./wind.js";

const $ = (id) => document.getElementById(id);
const SVG = "http://www.w3.org/2000/svg";

// Slow to fast speed over the ground
const SPEED_RAMP = ["#a5d8c8", "#3aa99a", "#1f77a8", "#1b2a6b"];
const SPEED_STEPS = [0, 2, 4, 6, 8, 10]; // knots, evenly along the ramp; faster has its last colour
const MOTOR_COLOR = "#c2410c"; // the route where the boat motors
// The route's colours by its comfort, from none of it to all, and the
// percentages along them
const COMFORT_RAMP = ["#9a1701", "#dc391b", "#eca01b", "#8fbf6a", "#2f9e8f"];
const COMFORT_STEPS = [0, 25, 50, 75, 100];
const PLAYBACK_SECONDS = 12;

const saved = JSON.parse(localStorage.getItem("tacktician") || "{}");
// A plan someone shared, if the page was opened by its link: it goes before
// what the last visit left, and is kept in its place only once something is
// changed. The address loses it, so that loading the page again starts from
// what was kept.
const shared = fromLink(location.search);
let borrowed = Boolean(shared);
if (shared) history.replaceState(null, "", location.pathname);
// What a field starts with: the shared plan's value, else the last visit's
const left = (name) => (shared && name in shared ? shared[name] : saved[name]);

// Routes are planned only where the mesh of coast and depth reaches, the seas
// of Europe for now, so the pins, the places searched for and the map keep
// to its region. Should its index not load, nothing can be planned anyway;
// they keep then only away from the poles, where the map's projection ends,
// and to one turn round the globe.
const WORLD = [-180, -85, 180, 85]; // west, south, east, north
const LIMITS = await meshIndex().then(({ region }) => region, () => WORLD);
const VIEW_MARGIN = 15; // degrees of the map shown beyond that, to bring a place at its edge clear of the panel
function covered(point) {
  const [west, south, east, north] = LIMITS;
  return Array.isArray(point) && point[0] >= south && point[0] <= north && point[1] >= west && point[1] <= east;
}

// The places the route goes through, from its start to its end, each with
// the name of the place searched for that its pin stands on, if any: as left
// on the last visit, or else from Pula to Unije
const MAX_VIAS = 5; // waypoints between the start and the end
const aStop = (at, name) => covered(at) && { at: [at[0], at[1]], name: String(name ?? "") };
let stops = shared
  ? shared.stops.map((at) => aStop(at))
  : Array.isArray(saved.stops) ? saved.stops.map((one) => aStop(one?.at, one?.name)) : [];
if (stops.length < 2 || stops.length > MAX_VIAS + 2 || !stops.every(Boolean)) stops = [aStop([44.8263, 13.8321]), aStop([44.6545, 14.2999])];

const state = {
  stops,
  boats: null,
  boat: null,
  route: null,
  hours: 0,
  playing: false,
  request: 0,
  views: { wind: null, current: null }, // the forecasts over the view, of each kind once shown
  routeWind: null, // the forecast the route on show was planned with
  routeCurrent: null, // and the currents
  // What the map and the chart over the timeline show: by default the wind as
  // particles alone and the boat's speed, or the wind, the current, the
  // depth, the comfort or the daylight in full
  // (the waves, once a view of their own, are now part of Comfort)
  show: saved.show === "waves" ? "comfort" : ["wind", "current", "depth", "comfort", "daylight"].includes(saved.show) ? saved.show : "default",
  flowLand: null, // the land in view, to keep the currents off it
  flowLandRequest: 0,
  framing: "", // how the view follows the next route: "always", "never", or as needed
  planFraming: "", // the same for the route being planned
  windRequests: { wind: 0, current: 0 },
  planned: null, // the finished plan, leg by leg, for the ensemble to route again
  fan: null, // the ensemble's routes of the route on show
  departures: null, // the routes of other departures, and the search for them
  said: ["", false], // what the finished plan had to say, and whether it is an error
};

// ---------------------------------------------------------------- helpers

function mix(a, b, f) {
  const ca = parseInt(a.slice(1), 16), cb = parseInt(b.slice(1), 16);
  const channel = (shift) =>
    Math.round(((ca >> shift) & 255) * (1 - f) + ((cb >> shift) & 255) * f);
  return `rgb(${channel(16)},${channel(8)},${channel(0)})`;
}

function ramp(colors, f) {
  const x = Math.min(Math.max(f, 0), 1) * (colors.length - 1);
  const i = Math.min(Math.floor(x), colors.length - 2);
  return mix(colors[i], colors[i + 1], x - i);
}

function coordinates([lat, lon]) {
  const part = (value, positive, negative) => {
    const degrees = Math.floor(Math.abs(value));
    const minutes = ((Math.abs(value) - degrees) * 60).toFixed(1).padStart(4, "0");
    return `${degrees}°${minutes}′${value >= 0 ? positive : negative}`;
  };
  return `${part(lat, "N", "S")}  ${part(lon, "E", "W")}`;
}

function span(hours) {
  const minutes = Math.round(hours * 60);
  const d = Math.floor(minutes / 1440), h = Math.floor((minutes % 1440) / 60), m = minutes % 60;
  if (d) return `${d} d ${h} h`;
  return h ? `${h} h ${String(m).padStart(2, "0")} min` : `${m} min`;
}

const clock = new Intl.DateTimeFormat(undefined, {
  weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
});
// (the moment on the slider, as the day over the hour, as the passage's
// figures are set)
const clockDay = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
const clockHour = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const shortClock = new Intl.DateTimeFormat(undefined, {
  weekday: "short", hour: "2-digit", minute: "2-digit",
});

// The small pictures on the buttons, drawn as lines of one weight
const icon = (path, solid = false) =>
  `<svg class="icon${solid ? " solid" : ""}" width="14" height="14" viewBox="0 0 12 12" aria-hidden="true"><path d="${path}"/></svg>`;
const ICONS = {
  swap: icon("M4 10.5v-9M1.5 4 4 1.5 6.5 4M8 1.5v9M5.5 8 8 10.5 10.5 8"),
  add: icon("M6 2v8M2 6h8"),
  remove: icon("M2.5 2.5l7 7M9.5 2.5l-7 7"),
  play: icon("M3.8 2v8L10.2 6z", true),
  pause: icon("M3.5 2.2v7.6M8.5 2.2v7.6", true),
};

function debounce(fn, wait) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

// The settings as they stand on the page, an empty one empty: what is kept
// from visit to visit, and what a shared plan's link carries
const settings = () => ({
  model: useModel().id,
  pace: $("pace").value,
  tack: $("penalty").value,
  depth: $("draft").value,
  motor: [$("motor-wind").value, $("motor-speed").value],
  limits: [$("max-wind").value, $("max-waves").value],
  avoid: avoided(),
});
// The kinds of area at sea the route keeps out of, as ticked (see `AVOID` in meshroute.js)
const avoided = () => [...$("avoid").querySelectorAll("input")].filter((box) => box.checked).map((box) => box.value);

function remember() {
  showSummary(); // (what is kept is what the folded panel sums up)
  if (borrowed) return;
  localStorage.setItem("tacktician", JSON.stringify({ stops: state.stops, boat: state.boat && state.boat.id, show: state.show, ...settings() }));
}

// -------------------------------------------------------------------- map

const map = L.map("map", {
  zoomControl: false,
  minZoom: 4,
  maxBounds: [
    [Math.max(LIMITS[1] - VIEW_MARGIN, WORLD[1]), Math.max(LIMITS[0] - VIEW_MARGIN, WORLD[0])],
    [Math.min(LIMITS[3] + VIEW_MARGIN, WORLD[3]), Math.min(LIMITS[2] + VIEW_MARGIN, WORLD[2])],
  ],
  maxBoundsViscosity: 1,
}).setView(state.stops[0].at, 10);
// What lies beyond the region is shaded: the whole map, with the region a hole in it
{
  const [west, south, east, north] = LIMITS;
  L.polygon([
    [[-90, -360], [90, -360], [90, 360], [-90, 360]],
    [[south, west], [north, west], [north, east], [south, east]],
  ], { stroke: false, fillColor: "#0f172a", fillOpacity: 0.2, interactive: false }).addTo(map);
}
L.control.zoom({ position: "topright" }).addTo(map);
map.attributionControl.setPrefix('<a href="https://leafletjs.com">Leaflet</a>');
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 18,
  className: "basemap",
  // The map's own credit, and a link to the page that credits every source
  // a route draws on, and names its terms
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · <a href="data.html">Data sources</a>',
}).addTo(map);

// Above the base map: our shading by depth or by the strength of the wind or
// the current, then OpenSeaMap's buoys and lights, then the animation
for (const [name, level] of [["depth", 250], ["shade", 255], ["areas", 257], ["seamarks", 260], ["wind", 300]]) {
  const pane = map.createPane(name);
  pane.style.zIndex = level;
  pane.style.pointerEvents = "none";
}
const seamarks = L.tileLayer("https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png", {
  maxZoom: 18,
  pane: "seamarks",
});
// The colours of EMODnet's chart and the depths in metres they stand for, as
// the legend shows them; below 2000 m the chart darkens on to navy at 3500 m
const DEPTH_COLORS = ["#ff666a", "#f90018", "#ffff0d", "#d8fb00", "#6afb00", "#0000f6", "#0b17fa"];
const DEPTH_STEPS = [0, 10, 50, 150, 450, 1000, 2000];
const DEEPEST = ["#00003e", 3500];

// The depth chart. Zoomed in, from `MESH_ZOOM`, it is the mesh the router
// plans on (see meshchart.js).
// Zoomed out, where a view would take too many of the mesh's tiles, it is
// EMODnet's own chart, from tiles it has drawn in advance, and below it,
// showing where EMODnet has no data, NOAA's grid painted in the same
// colours. The pane fades them together, so they do not add up where two are.
map.getPane("depth").style.opacity = 0.55;
const NoaaChart = L.TileLayer.extend({ getTileUrl: (tile) => chartTile(tile, [...DEPTH_COLORS, DEEPEST[0]], [...DEPTH_STEPS, DEEPEST[1]]) });
const depthLayer = L.layerGroup([
  new NoaaChart("", { maxZoom: MESH_ZOOM - 1, pane: "depth", zIndex: 1 }),
  L.tileLayer("https://tiles.emodnet-bathymetry.eu/latest/mean_multicolour/web_mercator/{z}/{x}/{y}.png", { maxZoom: MESH_ZOOM - 1, pane: "depth", zIndex: 2 }),
  meshChart({ maxZoom: 18, pane: "depth", zIndex: 3 }),
]);
// The areas at sea ticked to keep out of, as the mesh has them, as patches
// of their colours, named where the map is zoomed in: in every view, zoomed
// in as far as the mesh is drawn. The key to them is by their ticks in the
// settings.
const areasLayer = meshChart({ maxZoom: 18, pane: "areas" }, () => avoided()).addTo(map);
for (const box of $("avoid").querySelectorAll("input")) {
  const swatch = document.createElement("i");
  swatch.style.background = AREA_COLOURS[box.value];
  box.after(swatch);
}
let meshDepths = null; // the mesh's classes of depth, for the key, once its index is read

seamarks.addTo(map);
if (state.show === "depth") depthLayer.addTo(map);

// One switch, on the timeline, says what the map and the chart over the
// timeline show: the wind or the current, as particles that move with it over
// a shading by its strength, the depth, the comfort, as the colours of the
// route over the waves' crests, which run with them, or the daylight, as a
// shading of the night under them. By default, under Speed, the map has the
// wind's particles alone and the route coloured by its speed over the
// ground, which the chart plots.
const flowKind = () => ({ default: "wind", wind: "wind", current: "current", comfort: "waves", daylight: "wind" })[state.show] ?? null; // what the particles follow
// (the waves come with the currents)
const needs = (kind) => flowKind() === kind || (kind === "current" && flowKind() === "waves");
for (const [value, text] of [["default", "Speed"], ["comfort", "Comfort"], ["wind", "Wind"], ["current", "Current"], ["depth", "Depth"], ["daylight", "Daylight"]]) {
  const chip = document.createElement("button");
  Object.assign(chip, { type: "button", textContent: text });
  chip.setAttribute("role", "radio");
  chip.setAttribute("aria-checked", state.show === value);
  chip.onclick = () => {
    if (state.show === value) return;
    state.show = value;
    for (const other of $("show").children) other.setAttribute("aria-checked", other === chip);
    remember();
    showWeather();
  };
  $("show").append(chip);
}

// The ensemble's routes, and those of other departures, lie under the route
// itself
map.createPane("fan").style.zIndex = 390;
const fanLayer = L.layerGroup().addTo(map);
const departLayer = L.layerGroup().addTo(map);
const routeLayer = L.layerGroup().addTo(map);

// The stretches of a route sailed alike, under sail or under motor: each
// `[its first point, its last, whether under motor]`
function stretches(points) {
  const found = [], legs = points.lat.length - 1;
  for (let i = 0; i < legs; i++) {
    const from = i, motoring = Boolean(points.motoring[i]);
    while (i + 1 < legs && Boolean(points.motoring[i + 1]) === motoring) i++;
    found.push([from, i + 1, motoring]);
  }
  return found;
}

function pin(kind, letter) {
  return L.divIcon({
    className: "",
    html: `<div class="marker-pin ${kind}">${letter}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

// What a stop is called: A where the route starts, B where it ends, and the
// waypoints between by their number
const letter = (i) => (i === 0 ? "A" : i === state.stops.length - 1 ? "B" : String(i));
const role = (i) => (i === 0 ? "start" : i === state.stops.length - 1 ? "end" : "via");
// What the status says a leg is, before what it says of it: only with waypoints
const naming = (k) => (state.stops.length > 2 ? `${letter(k)} to ${letter(k + 1)}: ` : "");
// The legs of a route as the one route they make
const whole = (legs) => (legs.length > 1 ? join(legs) : legs[0]);
let markers = [], fields = []; // the pin on the map and the search field of each stop
const toPlan = L.layerGroup().addTo(map); // legs still to be planned

// A pin the route could not start or end on, being ashore or in water too
// shallow, is moved to where the route does; returns what was said about it.
// `ends` are the stops the route starts and ends on; a stop left out stays.
// `known` adds to the words for the water, as " of known depth".
function snapPins(found, deep, ends, known = "") {
  const notes = [];
  for (const [which, at] of [[ends[0], 0], [ends[1], found.points.lat.length - 1]]) {
    if (which === null) continue;
    const to = [found.points.lat[at], found.points.lon[at]];
    const away = distance(state.stops[which].at, to);
    if (away <= 0.05) continue; // (close enough)
    place(which, L.latLng(to), state.stops[which].name); // (still the place searched for)
    notes.push(`Moved ${letter(which)} ${away.toFixed(2)} nm to ${deep ? `${deep} m of water` : "open water"}${known}.`);
  }
  return notes.join(" ");
}

// What stands beside a pin: the name of the place it was searched to, or
// else where it is
const label = (which) => (fields[which].field.value = state.stops[which].name || coordinates(state.stops[which].at));

// Moves a pin, unless that would take it out of the region: to a place
// searched for, if given its `name`
function place(which, latlng, name = "") {
  if (!covered([latlng.lat, latlng.lng])) {
    markers[which].setLatLng(state.stops[which].at);
    status(onlyWithin(LIMITS), true);
    return false;
  }
  state.stops[which] = { at: [latlng.lat, latlng.lng], name };
  markers[which].setLatLng(latlng);
  label(which);
  remember();
  return true;
}

// The stops in the panel, each a row with its search field, and their pins on
// the map: drawn afresh whenever a stop is added or taken away, or they swap
function listStops() {
  markers.forEach((marker) => marker.remove());
  fields.forEach(({ list }) => list.remove()); // (the lists of places found, kept apart from their rows: see `dropBelow`)
  const side = (text, title, onclick) => {
    const button = document.createElement("button");
    Object.assign(button, { type: "button", className: "side", innerHTML: text, title, onclick });
    button.setAttribute("aria-label", title);
    return button;
  };
  const last = state.stops.length - 1;
  markers = [];
  fields = [];
  $("stops").replaceChildren(...state.stops.map((one, which) => {
    const row = document.createElement("div"), badge = document.createElement("span"), name = document.createElement("span");
    const field = document.createElement("input"), list = document.createElement("ul");
    row.className = "waypoint combo";
    badge.className = `pin ${role(which)}`;
    badge.textContent = letter(which);
    name.textContent = which === 0 ? "Start" : which === last ? "End" : "Via";
    Object.assign(field, { type: "text", autocomplete: "off", spellcheck: false, title: "Search a marina, bay or island" });
    field.setAttribute("aria-label", `${name.textContent}: search a marina, bay or island`);
    Object.assign(list, { className: "place-list", hidden: true });
    // A click on what stands beside a pin searches for a place to put it;
    // left without choosing one, the pin and what stands beside it stay
    field.addEventListener("input", () => searchPlaces(which));
    field.addEventListener("focus", () => field.select());
    field.addEventListener("blur", () => {
      list.hidden = true;
      if (fields[which]?.field === field) label(which);
    });
    field.addEventListener("keydown", (event) => event.key === "Escape" && field.blur());
    row.append(badge, name, field);
    document.body.append(list);
    // Beside the rows: the swap at the start, the way to take a waypoint
    // away, and at the end the way to add one
    if (which === 0) {
      row.append(side(ICONS.swap, "Swap start and end", () => {
        state.stops.reverse();
        changeStops();
      }));
    } else if (which < last) {
      row.append(side(ICONS.remove, "Remove this waypoint", () => {
        state.stops.splice(which, 1);
        changeStops();
      }));
    } else if (state.stops.length < MAX_VIAS + 2) {
      row.append(side(ICONS.add, "Add a waypoint", () => addVia()));
    }
    fields.push({ field, list });

    const marker = L.marker(one.at, { icon: pin(role(which), letter(which)), draggable: true, zIndexOffset: 500 }).addTo(map);
    // A pin being dragged stops at the edge of the region
    marker.on("drag", () => {
      const { lat, lng } = marker.getLatLng(), [west, south, east, north] = LIMITS;
      if (!covered([lat, lng])) marker.setLatLng([Math.min(Math.max(lat, south), north), Math.min(Math.max(lng, west), east)]);
    });
    marker.on("dragend", () => {
      if (!place(which, marker.getLatLng())) return;
      state.framing = "never"; // the view stays where the pin was dragged to
      plan();
    });
    markers.push(marker);
    return row;
  }));
  state.stops.forEach((_, which) => label(which));
}

// After the stops changed in number or order: shown, kept, and planned
function changeStops() {
  listStops();
  remember();
  plan();
}

// Adds a waypoint before the end: at a point given, or else halfway along
// the last leg, to be dragged or searched to where it should be
function addVia(latlng = null, name = "") {
  if (state.stops.length >= MAX_VIAS + 2) return;
  const [from, to] = state.stops.slice(-2).map(({ at }) => at);
  const at = latlng ? [latlng.lat, latlng.lng] : [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
  if (!covered(at)) return;
  state.stops.splice(-1, 0, { at, name });
  changeStops();
  if (!latlng) fields.at(-2).field.focus();
}
listStops();

// A click on the map offers to move a pin there. While that offer is open, a
// click elsewhere on the map, or Escape, only closes it. The map closes an
// open popup just before it reports the click, so whether one was open is
// noted first.
//
// A finger's double tap zooms in instead. The map takes two taps for a double
// one only if they are a fifth of a second apart, which is quicker than most
// fingers; so a tap waits a moment for a second one before it offers, and
// the second zooms, unless the map has just done so itself.
const DOUBLE_TAP = 350; // milliseconds between the two taps, at the most
let offerWasOpen = false, lastTap = 0, lastZoom = 0, offering = 0;
// When a touch on the map last put the route's settings away, or folded the
// panel: that touch does no more
let dismissedAt = 0;
map.on("preclick", () => (offerWasOpen = Boolean(map._popup?.isOpen())));
map.on("dblclick", () => (lastZoom = Date.now()));
map.on("click", ({ latlng }) => {
  if (Date.now() - dismissedAt < 700) return;
  if (pointer !== "touch") return offerWasOpen || offer(latlng);
  clearTimeout(offering);
  if (Date.now() - lastTap < DOUBLE_TAP) {
    lastTap = 0;
    // (after the map's own double tap, which is told of the same tap)
    setTimeout(() => Date.now() - lastZoom < DOUBLE_TAP || map.setZoomAround(latlng, map.getZoom() + 1));
  } else {
    lastTap = Date.now();
    if (!offerWasOpen) offering = setTimeout(() => offer(latlng), DOUBLE_TAP);
  }
});

// Offers to move a pin to a point of the map, or to add a waypoint there,
// if it lies in the region
function offer(latlng) {
  if (!covered([latlng.lat, latlng.lng])) return status(onlyWithin(LIMITS), true);
  const choice = document.createElement("div");
  choice.className = "place";
  const button = (text, act) => {
    const one = document.createElement("button");
    one.textContent = text;
    one.onclick = () => {
      map.closePopup();
      act();
    };
    choice.append(one);
  };
  const move = (which) => () => {
    if (!place(which, latlng)) return;
    state.framing = "always"; // show the whole new passage
    plan();
  };
  button("Start here", move(0));
  if (state.stops.length < MAX_VIAS + 2) button("Via here", () => addVia(latlng));
  button("End here", move(state.stops.length - 1));
  L.popup({ closeButton: false }).setLatLng(latlng).setContent(choice).openOn(map);
}

// A search by name for the places a cruise goes to, in OpenStreetMap's names
// through Photon: the pin searched for goes to the one picked
const PLACES = "https://photon.komoot.io/api/";
// The kinds of place looked for, as OpenStreetMap tags them, and what each is called
const KINDS = {
  "leisure:marina": "Marina", "harbour": "Harbour", ":harbour": "Harbour",
  "natural:bay": "Bay", "natural:strait": "Strait", "natural:cape": "Cape", "natural:peninsula": "Peninsula",
  "place:island": "Island", "place:islet": "Islet", "place:archipelago": "Islands",
};
const kind = ({ osm_key: key, osm_value: value }) => KINDS[`${key}:${value}`] ?? KINDS[key] ?? KINDS[`:${value}`];
const harbours = (properties) => ["Marina", "Harbour"].includes(kind(properties));
let placeSearch = 0;
const searchPlaces = debounce(async (which) => {
  const { field, list } = fields[which], words = field.value.trim(), ticket = ++placeSearch;
  if (words.length < 3 || document.activeElement !== field) return (list.hidden = true);
  // Only places in the region are asked for, and those near what the map shows come first
  const { lat, lng } = map.getCenter();
  const query = new URLSearchParams({ q: words, limit: 12, lang: "en", lat: lat.toFixed(2), lon: lng.toFixed(2), bbox: LIMITS.join(",") });
  for (const tag of Object.keys(KINDS)) query.append("osm_tag", tag);
  let found = [];
  try {
    const response = await fetch(`${PLACES}?${query}`);
    found = response.ok ? (await response.json()).features : [];
  } catch {
    // no answer: nothing found
  }
  if (ticket !== placeSearch || document.activeElement !== field) return;
  found = found.filter(({ geometry, properties }) => geometry?.type === "Point" && properties.name && covered([...geometry.coordinates].reverse()));
  // One of each: OpenStreetMap often has a place twice, as a point and an outline
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.02;
  found = found.filter((place, i) => !found.slice(0, i).some((earlier) =>
    earlier.properties.name === place.properties.name && near(earlier.geometry.coordinates, place.geometry.coordinates)));
  // Marinas and harbours before the rest, each as Photon ranked them
  found.sort((a, b) => harbours(b.properties) - harbours(a.properties));
  found = found.slice(0, 8);
  list.replaceChildren(...found.map(({ geometry, properties }) => {
    const item = document.createElement("li"), where = document.createElement("small");
    item.textContent = properties.name;
    where.textContent = [kind(properties),
      properties.city ?? properties.county ?? properties.state, properties.country,
      // how far from the middle of the map, which tells places of one name apart
      `${Math.round(distance([lat, lng], [...geometry.coordinates].reverse()))} nm away`].filter(Boolean).join(" · ");
    item.append(where);
    // (before the field loses the focus, which closes the list)
    item.onmousedown = (event) => {
      event.preventDefault();
      const [lon, lat] = geometry.coordinates;
      if (place(which, L.latLng(lat, lon), properties.name)) {
        state.framing = "always"; // show the whole new passage
        plan();
      }
      field.blur();
    };
    return item;
  }));
  if (!found.length) {
    const none = document.createElement("li");
    none.className = "empty";
    none.textContent = "Nothing found";
    list.append(none);
  }
  list.hidden = false;
  // (as wide as the stop's row, and the button beside it)
  dropBelow(list, field.parentElement, 44);
}, 300);

// A list of choices under its field, over the map: kept out of the panel,
// which would cut off what reaches out of it, as a child of the page's body.
// It is placed by the field's place on the screen, `wider` than what it hangs
// from by so many pixels, and moved with it.
function dropBelow(list, under, wider = 0) {
  list.under = [under, wider];
  const box = under.getBoundingClientRect(), top = box.bottom + 2;
  Object.assign(list.style, {
    left: `${box.left}px`, top: `${top}px`, width: `${box.width + wider}px`,
    maxHeight: `${Math.max(Math.min(260, window.innerHeight - top - 12), 120)}px`,
  });
}
for (const [target, kind] of [[window, "resize"], [$("panel"), "scroll"]]) {
  target.addEventListener(kind, () => {
    for (const list of document.querySelectorAll("#boat-list:not([hidden]), .place-list:not([hidden])")) dropBelow(list, ...list.under);
  }, { passive: true });
}
// The map's controls sit just below the panel on a small screen; its height
// changes with the stops, so it is followed
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--panel-height", `${$("panel").offsetHeight}px`);
}).observe($("panel"));

// On a small screen, narrow or short, the panel folds to a line that sums up
// the plan, and so the page begins (see index.html): a tap on the line opens
// it, and the arrow by its title, a touch on the map or a route planned fold
// it again. (A large screen shows the panel whole, folded or not.)
function foldPanel(folded) {
  $("panel").classList.toggle("folded", folded);
  $("summary").setAttribute("aria-expanded", String(!folded));
}
$("summary").onclick = () => foldPanel(false);
$("fold").onclick = () => foldPanel(true);
map.getContainer().addEventListener("pointerdown", () => {
  if ($("panel").classList.contains("folded")) return;
  foldPanel(true);
  dismissedAt = Date.now();
}, true);
// A route planned folds it, to be seen, whatever was changed for it: unless
// a place or a boat is being typed, or the route's settings are open
function foldForRoute() {
  if (!document.activeElement?.matches('#panel input[type="text"]') && !$("settings").matches(":popover-open")) foldPanel(true);
}
// What the folded panel says: the passage, and when it sets out, in what
// type of boat and with what wind
function showSummary() {
  const name = (stop) => stop.name || coordinates(stop.at), stops = state.stops, vias = stops.length - 2;
  $("summary-passage").textContent = `${name(stops[0])} → ${name(stops.at(-1))}` + (vias ? ` · ${vias} waypoint${vias > 1 ? "s" : ""}` : "");
  $("summary-detail").textContent = [firstDeparture && shortClock.format(new Date(departTime())), state.boat && (state.boat.type || boatName(state.boat)), useModel().name]
    .filter(Boolean).join(" · ");
}

// The timeline keeps clear of the credits, which wrap where there is little room
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--credits", `${map.attributionControl.getContainer().offsetHeight}px`);
}).observe(map.attributionControl.getContainer());

function frame(bounds) {
  const wide = window.innerWidth > 720, panel = $("panel").getBoundingClientRect();
  // (the timeline, with its chart, over the credits: on a short screen, as
  // it is there, about half of it)
  const bottomRight = [40, Math.min(160, window.innerHeight / 2)];
  // Right of the panel on a wide screen, below it on a small one; on a wide,
  // short one, where it is folded to a corner, whichever shows the passage larger
  const beside = [panel.right + 40, 40], below = [20, panel.bottom + 20];
  const sides = !wide ? [below] : wideScreen.matches ? [beside] : [beside, below];
  const zoom = (topLeft) => map.getBoundsZoom(bounds, false, L.point(topLeft).add(bottomRight));
  const topLeft = sides.reduce((best, side) => (zoom(side) > zoom(best) ? side : best));
  map.fitBounds(bounds, { paddingTopLeft: topLeft, paddingBottomRight: bottomRight });
}

// ------------------------------------------------------------------- boat

function drawPolar(curves) {
  const svg = $("polar");
  svg.replaceChildren();
  const add = (name, attributes, text) => {
    const node = document.createElementNS(SVG, name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    svg.append(node);
    return node;
  };

  // Seen as on the wind instrument in the cockpit: the bow points up, and a
  // point lies at the angle the wind comes from, so port tack, with the wind
  // over the port side, is on the left
  // (the picture ends just under the circle: see its viewBox in index.html)
  const cx = 110, cy = 106, radius = 90;
  const top = Math.max(...curves.flatMap((curve) => curve.speeds));
  const ring = top > 12 ? 4 : 2;
  const limit = Math.ceil(top / ring) * ring;
  const point = (angle, speed) => {
    const a = (angle * Math.PI) / 180, r = (speed / limit) * radius;
    return [cx + r * Math.sin(a), cy - r * Math.cos(a)];
  };

  // The grid is a translucent dark, so that it shows alike over the white and
  // over the shaded no-go zone beneath it
  const GRID = "#16202b";

  // The no-go zone either side of the wind, as wide as the boat's beat angle
  // in the wind of the moment: at first that of the middle curve
  const noGo = add("path", { fill: "#d9443a", "fill-opacity": 0.09, stroke: "none" });
  state.showNoGo = (angle) => {
    const [x1, y1] = point(-angle, limit), [x2, y2] = point(angle, limit);
    noGo.setAttribute("d", `M${cx},${cy}L${x1.toFixed(1)},${y1.toFixed(1)}A${radius},${radius} 0 0 1 ${x2.toFixed(1)},${y2.toFixed(1)}Z`);
  };
  state.showNoGo(curves[Math.floor(curves.length / 2)].angles[0]);

  for (let speed = ring; speed <= limit; speed += ring) {
    const r = (speed / limit) * radius;
    add("circle", { cx, cy, r, fill: "none", stroke: GRID, "stroke-opacity": 0.12 });
    add("text", { x: cx + 3, y: cy - r + 10 }, speed);
  }
  for (const angle of [0, 45, 90, 135, 180, -45, -90, -135]) {
    const [x, y] = point(angle, limit);
    add("line", { x1: cx, y1: cy, x2: x, y2: y, stroke: GRID, "stroke-opacity": 0.12 });
    const [tx, ty] = point(angle, limit * 1.1);
    if (angle % 180) add("text", { x: tx, y: ty + 3, "text-anchor": "middle" }, `${Math.abs(angle)}°`);
  }
  // (the tack the boat is on, during playback, stands out: see `seek`)
  state.polarTacks = [add("text", { x: cx - radius, y: 10 }, "port tack"), add("text", { x: cx + radius, y: 10, "text-anchor": "end" }, "starboard tack")];

  curves.forEach((curve, i) => {
    // (in the colour that wind has in the shading of the map, a little
    // darker, to stand as a thin line on white)
    const color = ramp(POLAR_COLORS, Math.min(curve.tws / SHADE_STEPS.wind.at(-1), 1));
    const d = [1, -1].map((side) => curve.angles
      .map((angle, j) => (j ? "L" : "M") + point(side * angle, curve.speeds[j]).map((v) => v.toFixed(1)))
      .join("")).join("");
    add("path", { d, fill: "none", stroke: color, "stroke-width": 1.6 });
    const y = 28 + i * 15;
    add("line", { x1: 226, y1: y, x2: 240, y2: y, stroke: color, "stroke-width": 2.5 });
    add("text", { x: 245, y: y + 3.5 }, `${curve.tws} kn`);
  });
  add("text", { x: 226, y: 14 }, "True wind");

  // The boat's current point of sail during playback
  state.polarDot = add("circle", { r: 4.5, fill: "#e8590c", stroke: "#fff", "stroke-width": 1.5, visibility: "hidden" });
  state.polarPoint = point;
}

// How hard the boat is sailed: the share of its polar's speeds it makes, as
// the slider says, and as it was left on the last visit
const pace = () => Number($("pace").value) / 100;
function showPace() {
  const slider = $("pace");
  $("pace-label").textContent = `${slider.value}% of the polar`;
  // (the handle's centre stops half its width short of either end of the bar)
  slider.style.setProperty("--played", `calc(8px + (100% - 16px) * ${(slider.value - slider.min) / (slider.max - slider.min)})`);
}
if (left("pace") >= Number($("pace").min) && left("pace") <= Number($("pace").max)) $("pace").value = left("pace");
showPace();
$("pace").oninput = showPace;
$("pace").onchange = () => {
  if (!state.boat) return;
  chooseBoat(state.boat.id);
  plan();
};

function chooseBoat(id) {
  const polar = state.boats.polar(id).scaled(pace());
  state.boat = { ...state.boats.list[id], polar };
  $("boat").value = boatName(state.boat);
  drawPolar(polar.chart());
  remember();
}

// The least depth sailed starts at what a boat draws: when another boat is
// picked, whatever stood there before
function draftOf(boat) {
  if (!(boat.draft > 0)) return;
  $("draft").value = boat.draft;
  remember();
}
// The boat's speed under motor, from its length: three quarters of its hull
// speed, 2.43 √(waterline in metres) knots, the waterline taken as 0.88 of
// the length overall; to the half knot
function motorOf(boat) {
  if (!(boat.length > 0)) return;
  $("motor-speed").value = Math.round(2 * 0.75 * 2.43 * Math.sqrt(0.88 * boat.length)) / 2;
  remember();
}

function boatName(boat) {
  return boat.name ? `${boat.type} · ${boat.name}` : boat.type;
}

const search = debounce(() => {
  const list = $("boat-list");
  const found = state.boats.search($("boat").value);
  list.replaceChildren();
  for (const boat of found) {
    const item = document.createElement("li");
    item.textContent = boat.type;
    const detail = document.createElement("small");
    detail.textContent = [boat.name, boat.sailnumber].filter(Boolean).join(" · ");
    item.append(detail);
    // mousedown, so the choice lands before the input loses focus
    item.onmousedown = (event) => {
      event.preventDefault();
      list.hidden = true;
      chooseBoat(boat.id);
      draftOf(boat);
      motorOf(boat);
      $("boat").blur();
      plan();
    };
    list.append(item);
  }
  if (!found.length) {
    const none = document.createElement("li");
    none.className = "empty";
    none.textContent = "No boat matches.";
    list.append(none);
  }
  list.hidden = false;
  dropBelow(list, $("boat"));
}, 150);

$("boat").addEventListener("input", search);
$("boat").addEventListener("focus", () => $("boat").select());
$("boat").addEventListener("blur", () => {
  $("boat-list").hidden = true;
  if (state.boat) $("boat").value = boatName(state.boat);
});

// --------------------------------------------------------------- forecast

// The slider counts whole hours, from the next one to the end of the forecast.
// A shared plan that set out before then has it start at that hour instead,
// as far back as there is weather for, with the next hour `soonest` along it.
const HOUR = 3600000;
let firstDeparture = 0, soonest = 0;
const sharedDeparture = reachBack(shared?.depart ?? Infinity);
const departTime = () => firstDeparture + Number($("depart").value) * HOUR;

function showDeparture() {
  $("depart-label").textContent = clock.format(new Date(departTime()));
  // (the handle's centre stops half its width short of either end of the bar)
  $("depart").style.setProperty("--played", `calc(8px + (100% - 16px) * ${Number($("depart").value) / (Number($("depart").max) || 1)})`);
  $("earlier").disabled = $("depart").value === $("depart").min;
  $("soonest").disabled = Number($("depart").value) === soonest;
  $("later").disabled = $("depart").value === $("depart").max;
  showSummary();
  readStart(); // (with no route, the instruments read at A at the departure)
}

function fitDeparture() {
  const next = Math.ceil(Date.now() / HOUR) * HOUR, was = firstDeparture && departTime();
  firstDeparture = Math.min(next, sharedDeparture);
  soonest = (next - firstDeparture) / HOUR;
  const last = forecastRange()[1], hours = Math.floor((last - firstDeparture) / HOUR);
  $("depart").max = hours;
  // The departure stays where it was, or starts at the shared plan's
  if (was || sharedDeparture < Infinity) $("depart").value = Math.round(((was || sharedDeparture) - firstDeparture) / HOUR);

  // Name the days along the slider, each where it begins
  $("days").replaceChildren();
  const midnight = new Date(firstDeparture);
  midnight.setHours(24, 0, 0, 0);
  for (; midnight.getTime() < last; midnight.setDate(midnight.getDate() + 1)) {
    const day = document.createElement("span");
    day.textContent = midnight.toLocaleDateString(undefined, { weekday: "short" });
    day.style.left = `${((midnight.getTime() - firstDeparture) / HOUR / hours) * 100}%`;
    $("days").append(day);
  }
  showDeparture();
  drawDepartureWind();
}

// Dragging shows the time; letting go, or a pause in stepping, plans the route
const replan = debounce(() => plan(), 500);
function step(hours) {
  const slider = $("depart");
  slider.value = hours === null ? soonest : Number(slider.value) + hours;
  showDeparture();
  if (!state.route) followWind(); // (the map shows the departure's moment)
  replan();
}
$("depart").oninput = () => {
  showDeparture();
  if (!state.route) followWind(); // (the map shows the departure's moment)
};
$("earlier").onclick = () => step(-1);
$("later").onclick = () => step(1);
$("soonest").onclick = () => step(null);

$("depart").onchange = () => plan();

// The wind at the start, hour by hour over the departures the slider offers,
// as a chart above it. It is read from a forecast the page holds that reaches
// the start, the route's or the map's, and else from one of a few points
// fetched for it alone.
const startWind = { key: "", field: null, found: null }; // the points fetched for the start alone, once asked for, and the field last found for it
async function drawDepartureWind() {
  const box = $("depart-wind"), [lat, lon] = state.stops[0].at, model = useModel().id;
  const covers = (field) => field?.model === model && readAt(field, 0)(lon, lat) !== null;
  let field = [state.routeWind, state.views.wind?.field].find(covers);
  if (!field) {
    const key = `${model} ${lat} ${lon}`;
    if (startWind.key !== key) {
      startWind.key = key;
      startWind.field = fetchWind([lon - 0.05, lat - 0.05, lon + 0.05, lat + 0.05], 2).catch(() => {
        if (startWind.key === key) startWind.key = ""; // (to be asked again)
        return null;
      });
    }
    field = await startWind.field;
    // (the start or the model may have changed meanwhile: that call draws)
    if (startWind.key !== key && startWind.key) return;
    if (!covers(field)) {
      box.hidden = true;
      return;
    }
  }
  const hours = Number($("depart").max);
  // Knots at each hour, held at the forecast's last beyond its end
  const speeds = Array.from({ length: hours + 1 }, (_, h) => Math.hypot(...readAt(field, firstDeparture + h * HOUR)(lon, lat).slice(0, 2)));
  const most = Math.max(...speeds, 1), x = (h) => ((h / (hours || 1)) * 1000).toFixed(1), y = (value) => (100 - (value / most) * 92).toFixed(1);
  const line = speeds.map((value, h) => `${h ? "L" : "M"}${x(h)},${y(value)}`).join("");
  const svg = box.querySelector("svg");
  // The light at the start, every quarter of an hour: the sun's colour by
  // day, grey from the end of civil twilight on, and between them a blend
  const sunny = [214, 160, 20], dark = [74, 90, 108], stops = [];
  for (let q = 0; q <= hours * 4; q++) {
    const f = Math.min(Math.max((sunAt(firstDeparture + q * HOUR / 4)(lat, lon) + 6) / 6, 0), 1);
    const stop = document.createElementNS(SVG, "stop");
    stop.setAttribute("offset", (q / (hours * 4 || 1)).toFixed(4));
    stop.setAttribute("stop-color", `rgb(${sunny.map((value, c) => Math.round(dark[c] + (value - dark[c]) * f)).join(",")})`);
    stops.push(stop);
  }
  svg.querySelector("#depart-light").replaceChildren(...stops);
  svg.querySelector(".line").setAttribute("d", line);
  svg.querySelector(".with").setAttribute("d", `${line}L${x(hours)},100L0,100Z`);
  box.hidden = false;
  startWind.found = field;
  readStart(); // (the instruments read the wind at A from it, with no route)
}

// The route's settings pop up beside the gear by the boat: right of the
// panel on a wide screen, under the gear on a small one, and within the
// window. (A click elsewhere puts them away, and on the map does no more.)
function placeSettings() {
  const card = $("settings"), gear = $("settings-open").getBoundingClientRect(), wide = window.innerWidth > 720;
  const top = wide ? gear.top - 16 : gear.bottom + 8, height = card.getBoundingClientRect().height;
  card.style.left = `${wide ? $("panel").getBoundingClientRect().right + 12 : 8}px`;
  card.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`;
}
$("settings").addEventListener("beforetoggle", ({ newState }) => newState === "open" && placeSettings());
$("settings").addEventListener("toggle", ({ newState }) => {
  $("settings-open").setAttribute("aria-expanded", newState === "open");
  if (newState === "open") placeSettings(); // (now that its height is known)
  else dismissedAt = Date.now();
});
window.addEventListener("resize", () => $("settings").matches(":popover-open") && placeSettings());

// Their numbers, as they were left on the last visit: empty ones too
const numbers = [["penalty", left("tack")], ["draft", left("depth")], ["motor-wind", left("motor")?.[0]], ["motor-speed", left("motor")?.[1]],
  ["max-wind", left("limits")?.[0]], ["max-waves", left("limits")?.[1]]];
for (const [id, was] of numbers) {
  const field = $(id);
  if (was === "" || (was != null && Number(was) >= Number(field.min) && Number(was) <= Number(field.max))) field.value = was;
  field.onchange = () => {
    remember();
    plan();
  };
}
// And the areas kept out of, as ticked then
for (const box of $("avoid").querySelectorAll("input")) {
  if (Array.isArray(left("avoid"))) box.checked = left("avoid").includes(box.value);
  box.onchange = () => {
    remember();
    areasLayer.redraw();
    plan();
  };
}
areasLayer.redraw(); // (with the ticks of the last visit)

// The weather models to take the wind from, the one of the last visit chosen.
// Another model redraws the wind on the map and plans the route again; the
// departure keeps to what the model forecasts.
function chooseModel(id) {
  if (id === useModel().id) return false;
  useModel(id);
  for (const chip of $("models").children) chip.setAttribute("aria-checked", chip.value === id);
  showModel();
  remember();
  fitDeparture();
  state.views.wind = null;
  loadFlow();
  return true;
}

// A model that does not reach every stop of the passage cannot be chosen,
// and gives way to the automatic choice if it was
function fitModels() {
  for (const chip of $("models").children) {
    const model = MODELS.find(({ id }) => id === chip.value);
    chip.disabled = !covers(model, state.stops.map(({ at }) => at));
    chip.title = chip.disabled ? `${model.name} does not reach this passage. ${model.about}` : model.about;
    if (chip.disabled && model === useModel()) chooseModel(MODELS[0].id);
  }
  showModel();
}

// The models' one line slides sideways: under a finger, and for a mouse
// under its wheel too. It fades at an edge with more models beyond it, and
// brings the one in use into view.
function fadeModels() {
  const line = $("models"), { scrollLeft, scrollWidth, clientWidth } = line;
  line.classList.toggle("more-before", scrollLeft > 1);
  line.classList.toggle("more-after", scrollLeft + clientWidth < scrollWidth - 1);
}
function showModel() {
  const line = $("models"), chip = line.querySelector('[aria-checked="true"]');
  if (!chip) return;
  // (within the line alone: the panel is not to scroll for it)
  if (chip.offsetLeft < line.scrollLeft) line.scrollLeft = chip.offsetLeft - 28;
  else if (chip.offsetLeft + chip.offsetWidth > line.scrollLeft + line.clientWidth) line.scrollLeft = chip.offsetLeft + chip.offsetWidth - line.clientWidth + 28;
  fadeModels();
}
$("models").addEventListener("scroll", fadeModels, { passive: true });
$("models").addEventListener("wheel", (event) => {
  const line = $("models");
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || line.scrollWidth <= line.clientWidth) return;
  line.scrollLeft += event.deltaY;
  event.preventDefault();
}, { passive: false });
new ResizeObserver(fadeModels).observe($("models"));

useModel(left("model"));
for (const { id, name } of MODELS) {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.value = id;
  chip.textContent = name;
  chip.setAttribute("role", "radio");
  chip.setAttribute("aria-checked", id === useModel().id);
  chip.onclick = () => chooseModel(id) && plan();
  $("models").append(chip);
}
fitModels(); // (which brings the chosen one into sight)

// The route on show as a GPX file, named for its departure
$("gpx").onclick = () => {
  if (!state.route) return;
  const text = toGpx(state.route, { boat: [state.boat.type, state.boat.name].filter(Boolean).join(" · ") });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text], { type: "application/gpx+xml" }));
  link.download = `tacktician-${new Date(state.route.summary.depart).toISOString().slice(0, 16).replace(/[T:]/g, "-")}.gpx`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000); // (once the download has started)
};

// The plan on show as a link, for someone else to have the passage planned
// with the same boat, settings and departure, and the forecast of their day:
// handed to the phone's sharing, or copied where there is none
$("share").onclick = async () => {
  const link = toLink(location.href, { stops: state.stops.map(({ at }) => at), depart: departure(), boat: state.boat, ...settings() });
  const label = $("share").querySelector("span"), say = (text) => {
    label.textContent = text;
    setTimeout(() => (label.textContent = "Share"), 2000);
  };
  try {
    if (navigator.share && matchMedia("(pointer: coarse)").matches) await navigator.share({ title: document.title, url: link });
    else {
      await navigator.clipboard.writeText(link);
      say("Link copied");
    }
  } catch (error) {
    // (sharing given up is no failure; a browser that will not copy shows the link to be copied by hand)
    if (error.name !== "AbortError") prompt("The link to this plan:", link);
  }
};

// ------------------------------------------------------------------- wind

// The wind is shown as streaks drifting across the map: particles carried
// along by the forecast, each leaving a short fading trail. The forecast
// behind them is fetched for a wider area than the view and reused until the
// view leaves it.

function departure() {
  return state.route ? state.route.summary.depart : departTime();
}

// Currents only run on water, but the forecast for the view is coarse and
// smears them over the coast; a land mask of the view keeps them off it
async function loadFlowLand() {
  if (!needs("current")) return;
  const bounds = map.getBounds().pad(0.1), size = map.getSize();
  const nx = Math.ceil(size.x / (FLOW_STEP / 2)), ny = Math.ceil(size.y / (FLOW_STEP / 2));
  const lons = Float64Array.from({ length: nx }, (_, i) => bounds.getWest() + ((bounds.getEast() - bounds.getWest()) * i) / (nx - 1));
  const lats = Float64Array.from({ length: ny }, (_, j) => bounds.getSouth() + ((bounds.getNorth() - bounds.getSouth()) * j) / (ny - 1));
  const ticket = ++state.flowLandRequest;
  try {
    const mask = await landMask(lons, lats, 3); // on screen only, so a rough coast will do
    if (ticket !== state.flowLandRequest) return;
    state.flowLand = { bounds, lons, lats, mask };
    chartWind(true);
  } catch {
    // Without the coast the currents are drawn everywhere, as before
  }
}

// Whether a point lies ashore, as far as the land mask of the view knows
function ashore(at) {
  const land = state.flowLand;
  if (!land || !land.bounds.contains(at)) return false;
  const { lons, lats, mask } = land;
  const i = Math.round(((at.lng - lons[0]) / (lons.at(-1) - lons[0])) * (lons.length - 1));
  const j = Math.round(((at.lat - lats[0]) / (lats.at(-1) - lats[0])) * (lats.length - 1));
  return Boolean(mask[j * lons.length + i]);
}

// Fetches the forecasts the map shows, where the ones held do not do for the view
function loadFlow() {
  loadFlowLand();
  for (const kind of ["wind", "current"]) if (needs(kind)) loadView(kind);
}

async function loadView(kind) {
  const bounds = map.getBounds();
  const view = L.latLngBounds(
    [Math.max(bounds.getSouth(), -85), Math.max(bounds.getWest(), -180)],
    [Math.min(bounds.getNorth(), 85), Math.min(bounds.getEast(), 180)],
  );
  const have = state.views[kind];
  const width = (box) => box.getEast() - box.getWest();
  if (have && have.bounds.contains(view) && width(have.bounds) < 10 * width(view)) return chartWind(true);
  const area = view.pad(0.4), ticket = ++state.windRequests[kind];
  try {
    const field = await fetchWind([area.getWest(), area.getSouth(), area.getEast(), area.getNorth()], 7, kind);
    if (ticket !== state.windRequests[kind]) return; // a newer request is on its way
    state.views[kind] = {
      field,
      bounds: L.latLngBounds([field.lats[0], field.lons[0]], [field.lats.at(-1), field.lons.at(-1)]),
    };
    chartWind();
    readStart(); // (with no route, the instruments may read at A from it)
    if (kind === "wind") drawDepartureWind();
    else if (state.show === "comfort") colourRoute(), drawTrace(); // (where the route's own forecast has no waves)
  } catch {
    // The map is usable without the animation, and the route reports its own
    // errors. The forecast service allows only so many requests a minute, so
    // try again.
    setTimeout(() => ticket === state.windRequests[kind] && needs(kind) && loadView(kind), 65000);
  }
}

const refreshWind = debounce(loadFlow, 600);
map.on("moveend", refreshWind);

const FLOW_STEP = 24; // pixels between the points the wind is worked out at
const FLOW_DENSITY = 1 / 1400; // particles per pixel of map
// How each kind is drawn: how many pixels a particle moves in a sixtieth of
// a second per knot, the shades from light to strong flow, the speed in knots
// (or the height of the waves in metres) from which the strongest shade is
// used, and below which nothing is drawn. The waves' particles are their
// crests, `crest` pixels long at the most, across the way they run, fading
// in and out over a `life` of their own, with a shorter trail, and only a
// `share` of the particles drawn, being longer.
const FLOWS = {
  wind: {
    speed: 0.11,
    shades: ["rgba(74,90,108,0.5)", "rgba(52,68,88,0.7)", "rgba(30,44,62,0.85)", "rgba(14,24,40,0.95)"],
    strong: 24,
    least: 0,
  },
  current: {
    speed: 1.1,
    // Six steps, so that the weak drift of most of the Mediterranean stays
    // faint beside a tidal stream
    shades: ["rgba(16,128,150,0.12)", "rgba(16,128,150,0.28)", "rgba(11,110,132,0.45)",
      "rgba(9,98,120,0.65)", "rgba(7,88,108,0.82)", "rgba(4,66,82,0.95)"],
    strong: 2,
    least: 0.08,
  },
  waves: {
    speed: 0.04,
    shades: ["rgba(22,52,86,0.4)", "rgba(18,44,76,0.6)", "rgba(12,34,62,0.8)", "rgba(6,22,44,0.95)"],
    strong: 4,
    least: 0.05,
    crest: 11,
    life: 150,
    fade: 0.8,
    share: 0.45,
  },
};
// The speed waves run at in deep water, in knots for each second of their
// period: g / 2π metres a second
const WAVE_KNOTS = (9.81 / (2 * Math.PI)) * (3600 / 1852);
const WAVE_PERIOD = 6; // seconds, where the forecast gives none
const FLOW_LIFE = 90; // sixtieths of a second before a particle starts afresh elsewhere
const FLOW_FADE = 0.93; // share of a trail left after a sixtieth of a second

const flow = {
  canvas: L.DomUtil.create("canvas", "leaflet-zoom-hide", map.getPane("wind")),
  particles: [],
  columns: 0,
  rows: 0,
  u: null, // the wind in knots at each point of the screen grid, NaN where unknown
  v: null,
  strength: null, // for the waves, their height there in metres: they run at the speed their period gives
};
flow.context = flow.canvas.getContext("2d");

// Fits the canvas to the map and keeps it over the view as the map is dragged
function placeFlow() {
  const size = map.getSize(), scale = window.devicePixelRatio || 1;
  if (flow.canvas.width !== Math.round(size.x * scale) || flow.canvas.height !== Math.round(size.y * scale)) {
    flow.canvas.width = Math.round(size.x * scale);
    flow.canvas.height = Math.round(size.y * scale);
    flow.canvas.style.width = `${size.x}px`;
    flow.canvas.style.height = `${size.y}px`;
    flow.particles = Array.from({ length: Math.round(size.x * size.y * FLOW_DENSITY) }, () => ({ age: FLOW_LIFE }));
  }
  flow.context.setTransform(scale, 0, 0, scale, 0, 0);
  flow.context.clearRect(0, 0, size.x, size.y);
  L.DomUtil.setPosition(flow.canvas, map.containerPointToLayerPoint([0, 0]));
}

// Works out the wind, the current or the waves at the moment on the
// timeline for a grid of points across the screen, which the particles then
// read as they move. The trails drawn so far are wiped unless the view is
// the same as before.
function chartWind(keepTrails = false) {
  if (!keepTrails || !flowKind()) placeFlow();
  drawShade();
  flow.u = flow.v = flow.strength = null;
  if (!flowKind()) return;
  const size = map.getSize(), waves = flowKind() === "waves";
  flow.columns = Math.ceil(size.x / FLOW_STEP) + 1;
  flow.rows = Math.ceil(size.y / FLOW_STEP) + 1;
  flow.u = new Float32Array(flow.columns * flow.rows).fill(NaN);
  flow.v = new Float32Array(flow.columns * flow.rows).fill(NaN);
  if (waves) flow.strength = new Float32Array(flow.columns * flow.rows).fill(NaN);
  const read = waves ? reader("waves", SEA_SERIES) : reader(flowKind());
  for (let row = 0, cell = 0; row < flow.rows; row++) {
    for (let column = 0; column < flow.columns; column++, cell++) {
      const at = map.containerPointToLatLng([column * FLOW_STEP, row * FLOW_STEP]);
      const here = read(at.lng, at.lat);
      if (!here) continue;
      if (!waves) {
        [flow.u[cell], flow.v[cell]] = here;
        continue;
      }
      // The way the waves run, at the speed of their period: of the wind's
      // sea or the swell, whichever is higher, where the forecast tells them
      // apart, since the two together run no one way. None where the
      // forecast's points about have them running ways far apart.
      const [height] = here, apart = here[4] === here[4], swell = apart && here[8] > here[4];
      const [high, period, u, v] = here.slice(swell ? 8 : apart ? 4 : 0), way = Math.hypot(u, v);
      if (!(way > high / 2)) continue;
      const knots = WAVE_KNOTS * (period === period ? period : WAVE_PERIOD);
      flow.u[cell] = (u / way) * knots;
      flow.v[cell] = (v / way) * knots;
      flow.strength[cell] = height;
    }
  }
}

// A reading of the wind, the current or the waves on the map at the moment
// on the timeline: called with a position, it gives the two components of
// the wind or the current in knots, or the height of the waves in metres (or
// the waves' series by those `names`, see `readWaves` in wind.js), or
// nothing where none is known or, at sea, ashore.
//
// The forecast for the view is coarse when zoomed out; the one the route
// was planned with is finer. Where the route's reaches it is used instead,
// blended in over a margin along its edges, so that what is shown around the
// route is what the router used. (The waves come with the currents.)
function reader(kind, names = kind === "waves" ? ["height"] : ["u", "v"]) {
  const water = kind !== "wind", waves = kind === "waves";
  const of = (field) => (waves ? field?.waves : field);
  const routed = of(water ? state.routeCurrent : state.routeWind), view = of(state.views[water ? "current" : "wind"]?.field);
  const time = moment();
  const wide = view && readAt(view, time, names), near = routed && readAt(routed, time, names);
  // (a value not known, as of the waves ashore, is none)
  const known = (here) => (here && here[0] === here[0] ? here : null);
  return (lng, lat) => {
    if (water && ashore({ lat, lng })) return null;
    const coarse = known(wide?.(lng, lat)), fine = known(near?.(lng, lat));
    if (!coarse && !fine) return null;
    const share = coarse ? (fine?.[names.length] ?? 0) : 1;
    return names.map((_, n) => (fine?.[n] ?? 0) * share + (coarse?.[n] ?? 0) * (1 - share));
  };
}

// The shading by strength: its colours from calm to strong, and the knots
// each stands for, of wind and of current, or the metres of the waves' height.
// The wind's steps are even, and the polar diagram draws each curve in the
// colour of its wind. The waves' are the bounds of the WMO's states of the
// sea: calm to smooth, slight, moderate, rough, very rough, high and above.
const SHADE_COLORS = ["#a9d3ea", "#6fc3a0", "#b9d657", "#f3d24b", "#f09a3e", "#e0533c", "#a3277c"];
const SHADE_STEPS = { wind: [0, 5, 10, 15, 20, 25, 30], current: [0, 0.25, 0.5, 1, 1.5, 2, 3] };
const SHADE_UNITS = { wind: "kn", current: "kn" };
const SHADE_STEP = 12; // pixels of map to each point shaded
const SHADE_RGB = SHADE_COLORS.map((color) => [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16)));
// (the shading's colours a quarter of the way to the ink, for the polar diagram)
const POLAR_COLORS = SHADE_RGB.map((rgb) =>
  `#${rgb.map((value, c) => Math.round(value * 0.75 + [0x16, 0x20, 0x2b][c] * 0.25).toString(16).padStart(2, "0")).join("")}`);
// The night: as dark as it gets when the sun is `NIGHT_DEPTH` degrees below
// the horizon, the end of astronomical twilight, and clear from the horizon up
const NIGHT_RGB = [11, 26, 51], NIGHT_DEPTH = 18;
const NIGHT_COLORS = [0, 1 / 3, 2 / 3, 1].map((alpha) => `rgba(${NIGHT_RGB.join(",")},${alpha})`);
const NIGHT_STEPS = [0, -6, -12, -18];
const shadeCanvas = L.DomUtil.create("canvas", "leaflet-zoom-hide", map.getPane("shade"));

// Shades the map by the strength of the wind or the current at the moment on
// the timeline: a small picture, one pixel to each point worked out, which
// the browser stretches smoothly over the view
function drawShade() {
  const kind = state.show;
  shadeCanvas.hidden = !(kind in SHADE_STEPS) && kind !== "daylight";
  if (shadeCanvas.hidden) return;
  map.getPane("shade").style.opacity = kind === "daylight" ? 0.55 : 0.4;
  const size = map.getSize();
  const columns = Math.ceil(size.x / SHADE_STEP) + 1, rows = Math.ceil(size.y / SHADE_STEP) + 1;
  if (shadeCanvas.width !== columns || shadeCanvas.height !== rows) {
    shadeCanvas.width = columns;
    shadeCanvas.height = rows;
    shadeCanvas.style.width = `${columns * SHADE_STEP}px`;
    shadeCanvas.style.height = `${rows * SHADE_STEP}px`;
  }
  // (a pixel stands for the point at its middle)
  L.DomUtil.setPosition(shadeCanvas, map.containerPointToLayerPoint([-SHADE_STEP / 2, -SHADE_STEP / 2]));
  const context = shadeCanvas.getContext("2d"), image = context.createImageData(columns, rows);
  const read = kind === "daylight" ? null : reader(kind), steps = SHADE_STEPS[kind];
  const sun = kind === "daylight" && sunAt(moment());
  // On this map a column has one longitude and a row one latitude
  const lons = Array.from({ length: columns }, (_, column) => map.containerPointToLatLng([column * SHADE_STEP, 0]).lng);
  const lats = Array.from({ length: rows }, (_, row) => map.containerPointToLatLng([0, row * SHADE_STEP]).lat);
  for (let row = 0, pixel = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++, pixel += 4) {
      if (sun) {
        for (let c = 0; c < 3; c++) image.data[pixel + c] = NIGHT_RGB[c];
        image.data[pixel + 3] = Math.min(Math.max(-sun(lats[row], lons[column]) / NIGHT_DEPTH, 0), 1) * 255;
        continue;
      }
      const here = read(lons[column], lats[row]);
      if (!here) continue;
      const value = Math.hypot(here[0], here[1]);
      let i = 0;
      while (i < steps.length - 2 && value >= steps[i + 1]) i++;
      const f = Math.min((value - steps[i]) / (steps[i + 1] - steps[i]), 1);
      for (let c = 0; c < 3; c++) image.data[pixel + c] = SHADE_RGB[i][c] + (SHADE_RGB[i + 1][c] - SHADE_RGB[i][c]) * f;
      image.data[pixel + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
}

// The moment on the timeline, in milliseconds
const moment = () => departure() + (state.route ? state.hours : 0) * HOUR;

// The fields of waves known, the finest first: the route's own, the other
// legs' of the plan, and the view's
function waveFields() {
  return [state.routeCurrent, ...(state.planned?.legs ?? []).map(({ current }) => current), state.views.current?.field]
    .map((field) => field?.waves).filter(Boolean);
}

// The waves `hours` after a route set out, where it is then: their height in
// metres, period in seconds, and flow `u` and `v` (see `readWaves` in
// wind.js), or null where none are known
const WAVE_SERIES = ["height", "period", "u", "v"];
// (and with the wind's sea and the swell apart, each alike)
const SEA_SERIES = [...WAVE_SERIES, "windHeight", "windPeriod", "windU", "windV", "swellHeight", "swellPeriod", "swellU", "swellV"];
function wavesAt(route, hours, names = WAVE_SERIES) {
  const { lat, lon } = whereAt(route, hours), time = route.summary.depart + hours * HOUR;
  for (const field of waveFields()) {
    const here = readAt(field, time, names)(lon, lat);
    if (here && here[0] === here[0]) return here;
  }
  return null;
}

// The current `hours` after a route set out, where it is then, eastward and
// northward in knots, or null where none is known
function currentAt(route, hours) {
  const { lat, lon } = whereAt(route, hours), time = route.summary.depart + hours * HOUR;
  for (const field of [state.routeCurrent, ...(state.planned?.legs ?? []).map(({ current }) => current), state.views.current?.field]) {
    const here = field && readAt(field, time)(lon, lat);
    if (here && here[0] === here[0]) return here;
  }
  return null;
}

// What the boat meets `hours` after a route set out, as comfort.js rates it:
// the wind as the route has it, and the waves where they are known, by the
// angle off the bow they come from and the current they run with or
// against; the wind's sea and the swell each for itself, where the forecast
// tells them apart
function momentAt(route, hours) {
  const p = route.points, { i } = whereAt(route, hours);
  const waves = wavesAt(route, hours, SEA_SERIES), flow = waves && currentAt(route, hours);
  // Waves of a height and a period, running as `u` and `v`: with where
  // they come from off the bow, and the current their way
  const system = (height, period, u, v) => {
    const run = Math.hypot(u, v);
    return {
      height, period,
      angle: run > 0 ? Math.abs(((directionFrom(u, v) - p.heading[i] + 540) % 360) - 180) : NaN,
      current: flow && run > 0 ? (flow[0] * u + flow[1] * v) / run : 0,
    };
  };
  return {
    tws: p.tws[i], twa: p.twa[i], speed: p.speed[i], motoring: p.motoring[i],
    sea: waves && (waves[4] === waves[4]
      ? { ...system(...waves.slice(4, 8)), swell: system(...waves.slice(8, 12)) }
      : system(...waves.slice(0, 4))),
  };
}
// The comfort then, from 0 to 100
const comfortAt = (route, hours) => comfort(momentAt(route, hours), state.boat?.length);
// How comfortable a route is, from moments evenly apart in time along it
const COMFORT_MOMENTS = 121;
const comfortOf = (route) => rate(Array.from({ length: COMFORT_MOMENTS }, (_, k) =>
  momentAt(route, (k / (COMFORT_MOMENTS - 1)) * route.summary.hours)), state.boat?.length);
// A comfort as its range, from the worst moment of a passage to the best
const comfortRange = ({ least, most }) => `${[...new Set([least, most].map((value) => value.toFixed(0)))].join("–")} %`;
// The comfort among a route's figures: its range, as the wind's is given
function comfortStat(route) {
  const comfort = comfortOf(route), { seas } = comfort;
  return ["Comfort", comfortRange(comfort).replace(" %", " <small>%</small>"),
    "How easy the passage is on the crew, from the wind felt on board and the waves, by their height against the boat's length, their steepness and where they come from, the wind's sea and the swell each for itself, and steeper where they run against the current: 100 % in a light wind and a flat sea. From the passage's worst moment to its best." +
    (seas < 0.5 ? " The waves are not known here: by the wind alone." : seas < 1 ? " The waves are not known all the way: there by the wind alone." : "")];
}

// While the timeline plays the wind changes every frame; a few times a second
// is often enough to follow it
let charted = 0;
function followWind() {
  if (performance.now() - charted < 150) return;
  charted = performance.now();
  chartWind(true);
}

let drawn = 0;
function drawFlow(now) {
  requestAnimationFrame(drawFlow);
  // Paced by the clock, not the frame, so screens of any refresh rate agree;
  // one unit is a sixtieth of a second
  const beat = Math.min((now - drawn) / (1000 / 60), 3);
  drawn = now;
  if (!flow.u || map._animatingZoom) return;
  const size = map.getSize(), context = flow.context;

  // Fade what is there, then draw each particle's latest step
  const { speed, shades, strong, least, crest = 0, life = FLOW_LIFE, fade = FLOW_FADE, share = 1 } = FLOWS[flowKind()];
  context.globalCompositeOperation = "destination-in";
  context.fillStyle = `rgba(0,0,0,${fade ** beat})`;
  context.fillRect(0, 0, size.x, size.y);
  context.globalCompositeOperation = "source-over";
  context.lineWidth = crest ? 1.6 : 1.4;
  context.lineCap = "round";

  // A crest fades in as it starts and out as it ends: drawn in one of
  // `PHASES` strengths by its age, each of them for each shade
  const PHASES = crest ? 3 : 1;
  const strokes = Array.from({ length: shades.length * PHASES }, () => []);
  const drawing = Math.round(flow.particles.length * share);
  for (let n = 0; n < drawing; n++) {
    const particle = flow.particles[n];
    if ((particle.age += beat) >= life) {
      particle.x = Math.random() * size.x;
      particle.y = Math.random() * size.y;
      particle.age = Math.floor(Math.random() * life * 0.5);
    }
    const at = Math.round(particle.y / FLOW_STEP) * flow.columns + Math.round(particle.x / FLOW_STEP);
    const u = flow.u[at], v = flow.v[at];
    const knots = Math.hypot(u, v), strength = flow.strength ? flow.strength[at] : knots;
    // (a crest needs a way to run: it lies across it)
    if (!(strength >= least) || (crest && !(knots > 0)) || particle.x < 0 || particle.y < 0 || particle.x > size.x || particle.y > size.y) {
      // Off the map, nothing known, or still water (as ashore): start afresh
      particle.age = life;
      continue;
    }
    // North is up the screen, so a flow north moves a particle up
    const x = particle.x + u * speed * beat, y = particle.y - v * speed * beat;
    const shade = Math.min(Math.floor((strength / strong) * shades.length), shades.length - 1);
    if (crest) {
      // Across the way it runs, longer for higher waves, and bowed forward
      const ex = u / knots, ey = -v / knots, half = (crest / 2) * (0.45 + 0.55 * Math.min(strength / strong, 1));
      const phase = Math.min(Math.floor(Math.sin((Math.PI * particle.age) / life) * PHASES), PHASES - 1);
      strokes[shade * PHASES + Math.max(phase, 0)].push(
        x + ey * half, y - ex * half, x + ex * half * 0.8, y + ey * half * 0.8, x - ey * half, y + ex * half);
    } else {
      strokes[shade].push(particle.x, particle.y, x, y);
    }
    particle.x = x;
    particle.y = y;
  }
  strokes.forEach((lines, k) => {
    if (!lines.length) return;
    context.strokeStyle = shades[Math.floor(k / PHASES)];
    context.globalAlpha = ((k % PHASES) + 1) / PHASES;
    context.beginPath();
    if (crest) {
      for (let i = 0; i < lines.length; i += 6) {
        context.moveTo(lines[i], lines[i + 1]);
        context.quadraticCurveTo(lines[i + 2], lines[i + 3], lines[i + 4], lines[i + 5]);
      }
    } else {
      for (let i = 0; i < lines.length; i += 4) {
        context.moveTo(lines[i], lines[i + 1]);
        context.lineTo(lines[i + 2], lines[i + 3]);
      }
    }
    context.stroke();
  });
  context.globalAlpha = 1;
}

map.on("move resize zoomend", () => chartWind());
chartWind();
requestAnimationFrame(drawFlow);

// ------------------------------------------------------------------ depth

// The engine, as the router takes it: the boat's speed under it, and the wind
// speed below which it is started. Without either, the boat only sails.
function motor() {
  const wind = Math.max(Number($("motor-wind").value) || 0, 0);
  return { motorSpeed: wind ? Math.max(Number($("motor-speed").value) || 0, 0) : 0, motorWind: wind };
}
const minDepth = () => Math.max(Number($("draft").value) || 0, 0);
// The most wind and the highest waves the route may meet: with either empty, any
function limits() {
  const most = (id) => (Number($(id).value) > 0 ? Number($(id).value) : Infinity);
  return { maxWind: most("max-wind"), maxWaves: most("max-waves") };
}

// What the shading stands for: a bar running down, from the top shallow, as
// depth runs on a chart, or calm. By default, with nothing shaded, it is the
// key to the colours of the route on show instead: its speed over the ground,
// on one scale for every route, or under Comfort to those of its comfort.
// Over a shading the route is plainly dark.
const legend = L.control({ position: "topright" });
legend.onAdd = () => {
  const kind = state.show, ofMesh = kind === "depth" && meshDepths && map.getZoom() >= MESH_ZOOM;
  const [title, colors, steps] = ofMesh ? ["depth, m", ...Object.values(meshKey(meshDepths))]
    : kind === "depth" ? ["depth, m", DEPTH_COLORS, DEPTH_STEPS]
    : kind === "comfort" ? ["comfort, %", [...COMFORT_RAMP].reverse(), [...COMFORT_STEPS].reverse()]
    : kind === "default" ? ["SOG, kn", SPEED_RAMP, SPEED_STEPS]
    : kind === "daylight" ? ["sun angle", NIGHT_COLORS, NIGHT_STEPS.map((step) => `${String(step).replace("-", "−")}°`)]
    : [`${kind}, ${SHADE_UNITS[kind]}`, SHADE_COLORS, SHADE_STEPS[kind]];
  const box = L.DomUtil.create("div", kind === "default" || kind === "comfort" ? "map-legend route" : "map-legend");
  L.DomUtil.create("small", "", box).textContent = title;
  const scale = L.DomUtil.create("div", "scale", box);
  L.DomUtil.create("i", "", scale).style.background = `linear-gradient(180deg, ${colors.join(",")})`;
  const ticks = L.DomUtil.create("div", "ticks", scale);
  for (const step of steps) L.DomUtil.create("span", "", ticks).textContent = step;
  if (ofMesh) {
    // And what else the mesh shows: water of unknown depth
    const line = L.DomUtil.create("div", "", L.DomUtil.create("div", "more", box));
    L.DomUtil.create("i", "", line).style.background = UNKNOWN_COLOUR;
    L.DomUtil.create("span", "", line).textContent = "unknown";
  }
  return box;
};
// (the key to the depths changes with the chart, at `MESH_ZOOM`)
let keyOfMesh = null;
map.on("zoomend", () => {
  const ofMesh = map.getZoom() >= MESH_ZOOM;
  if (state.show === "depth" && ofMesh !== keyOfMesh) showLegend();
  keyOfMesh = ofMesh;
});
function showLegend() {
  legend.remove();
  const coloured = state.show === "default" || state.show === "comfort"; // (the route, not the map)
  if (!coloured || state.route) legend.addTo(map);
  map.getContainer().classList.toggle("plain-route", !coloured);
}
showLegend();
meshIndex().then((index) => {
  meshDepths = index.depths;
  if (state.show === "depth") showLegend();
}, () => {});

// Shows what the switch on the timeline asks for
function showWeather() {
  if (state.show === "depth") depthLayer.addTo(map);
  else depthLayer.remove();
  showLegend();
  colourRoute();
  drawTrace();
  chartWind();
  loadFlow();
}

// ------------------------------------------------------------------ route

// The status, on the timeline (with no route to show, alone there): what is
// going on, or what went wrong. A failure to plan offers to try again;
// anything else that changes replans by itself.
function status(text, isError = false, retry = false) {
  $("status").textContent = text;
  $("status").style.removeProperty("--progress");
  $("status").classList.toggle("error", isError);
  $("status").classList.toggle("busy", text.endsWith("…"));
  if (retry) {
    const again = document.createElement("button");
    again.type = "button";
    again.textContent = "Try again";
    again.onclick = () => plan();
    $("status").append(" ", again);
  }
  fitTimeline();
}

// The timeline is there with a route to show, or with something to say
function fitTimeline() {
  $("timeline").hidden = !state.route && !$("status").textContent;
  $("timeline").classList.toggle("bare", !state.route);
}

// How far around the direct line to look, as a share of its length: wider
// each time nothing is found, for the way round a cape or a whole peninsula
const MARGINS = [0.5, 1.5, 4];

// The router works in a worker of its own, so that the map and its animation
// carry on while it searches. A newer request stops a search under way, whose
// answer would only be thrown away.
let router = null, asked = 0;
const loaded = Date.now(); // when the page was
const waiting = new Map(); // what to do with each answer still to come, by question

// Stopped: what a question gets when the search it waits on is stopped
class Stopped extends Error {}

// (asked for afresh with each page: a browser may keep a worker's script
// past a reload, and an older router would not answer this page)
const newRouter = () => new Worker(new URL(`./worker.js?${loaded}`, import.meta.url), { type: "module" });
// What a router says went wrong, as the error it was
const failure = ({ kind, message }) => new ({ NoRouteError, RouteError }[kind] ?? Error)(message);
// What a router is asked for a route planned and polished in one
const forRoute = (input) => ({ ask: "route", boat: state.boat.id, pace: pace(), input });

function startRouter() {
  router = newRouter();
  router.onmessage = ({ data: { id, route, error, progress } }) => {
    if (progress) return waiting.get(id)?.told?.(progress);
    const answer = waiting.get(id);
    waiting.delete(id);
    if (!answer) return;
    if (!error) return answer.resolve(route);
    answer.reject(failure(error));
  };
  router.onerror = (event) => {
    for (const { reject } of waiting.values()) reject(new Error(event.message));
    waiting.clear();
  };
}
startRouter();

// Asks the router to `plan` a route or `polish` the last one; how its
// search comes on meanwhile is `told`, if that is given
function ask(question, told = null) {
  return new Promise((resolve, reject) => {
    const id = ++asked;
    waiting.set(id, { resolve, reject, told });
    router.postMessage({ id, ...question });
  });
}

// Stops the search under way, if any, and has a fresh router ready
function stopRouter() {
  if (!waiting.size) return;
  router.terminate();
  for (const { reject } of waiting.values()) reject(new Stopped());
  waiting.clear();
  startRouter();
}

// The many routes of the other departures and of the ensemble are planned by
// a pool of routers of their own, side by side: as many as the computer has
// cores to spare, and no more than `POOL`, each holding a mesh or two. Each is
// asked for one route at a time, planned and polished in one, and the routes
// come as they are found. The routers are made as they are needed, and
// stopped all at once, when a run is done or given up.
const POOL = Math.max(1, Math.min((navigator.hardwareConcurrency || 2) - 1, 4));
const pool = { workers: [], idle: [], queue: [], running: new Map() }; // (running: a router -> its question)
function poolRoute(input) {
  return new Promise((resolve, reject) => {
    pool.queue.push({ question: forRoute(input), resolve, reject });
    dispatch();
  });
}
// Hands the questions waiting to routers free for them, making more while there may be
function dispatch() {
  while (pool.queue.length) {
    let worker = pool.idle.pop();
    if (!worker) {
      if (pool.workers.length >= POOL) return;
      worker = newRouter();
      const answered = (settle) => {
        const task = pool.running.get(worker);
        pool.running.delete(worker);
        pool.idle.push(worker);
        if (task) settle(task);
        dispatch();
      };
      worker.onmessage = ({ data: { route, error } }) => answered((task) => (error ? task.reject(failure(error)) : task.resolve(route)));
      worker.onerror = (event) => answered((task) => task.reject(new Error(event.message)));
      pool.workers.push(worker);
    }
    const task = pool.queue.shift();
    pool.running.set(worker, task);
    worker.postMessage({ id: 0, ...task.question });
  }
}
// Stops the pool, and whatever waits on it is told it was `Stopped`
function stopPool() {
  for (const worker of pool.workers) worker.terminate();
  for (const task of [...pool.running.values(), ...pool.queue]) task.reject(new Stopped());
  Object.assign(pool, { workers: [], idle: [], queue: [], running: new Map() });
}

async function plan() {
  if (!state.boat) return;
  fitModels();
  drawDepartureWind(); // (the start may have moved, or the model changed)
  stopRouter();
  const request = ++state.request;
  // A placed pin sets how the view follows this route; anything else, as needed
  const framing = state.framing;
  state.framing = "";
  state.planFraming = framing;
  stop();
  toPlan.clearLayers();
  clearFan();
  // The route that was on show goes, and its timeline with it: the wind on
  // the map is that at the departure again
  clear();
  chartWind(true);
  // Leg by leg from stop to stop, each setting out when the one before
  // arrives: what is said of a leg is kept, and all of it shown at the end
  const count = state.stops.length - 1, legs = [], said = [], contexts = [];
  let k = 0;
  status(`${naming(0)}Planning…`);
  try {
    for (let depart = departTime(); k < count; k++) {
      const leg = {
        k, depart, legs, contexts,
        last: k === count - 1, // (whether it arrives at B: the stops between are no harbours)
        // What the leg has to say: while it is at work, or at its end
        say(text, isError = false) {
          if (text.endsWith("…")) return status(naming(k) + text);
          said[k] = text && { text: naming(k) + text, isError };
        },
      };
      for (const [attempt, margin] of MARGINS.entries()) {
        try {
          await planWithin(request, margin, leg);
          break;
        } catch (error) {
          if (!(error instanceof NoRouteError) || attempt === MARGINS.length - 1) throw error;
          if (request !== state.request) return;
          status(`${naming(k)}Searching a wider area…`);
        }
      }
      if (request !== state.request || !legs[k]) return;
      depart = legs[k].summary.arrive;
    }
    toPlan.clearLayers();
    state.planned = { legs: legs.map((route, at) => ({ route, ...contexts[at] })) };
    fitEnsemble();
    const all = said.filter(Boolean);
    state.said = [all.map(({ text }) => text).join(" "), all.some(({ isError }) => isError)];
    sayPlan();
    foldForRoute();
  } catch (error) {
    if (request !== state.request) return;
    clear();
    toPlan.clearLayers();
    refreshWind();
    const known = [RouteError, WeatherError, LandError].some((kind) => error instanceof kind);
    if (!known) console.error(error);
    // A service that failed may answer next time; a route that cannot be found will not
    // (a message that already says when to try again needs no link to do it)
    status(known ? naming(k) + error.message : "Something went wrong.", true,
      !(error instanceof RouteError) && !/Try again/.test(error.message));
  }
}

// Says, once the planning is done, what the finished plan has to say of the
// route on show: what its legs said, whether it sails on past the end of the
// forecast, in its last wind, and then `more`, if there is more
function sayPlan(more = "") {
  const end = forecastRange()[1];
  status([
    state.said[0],
    state.route?.summary.depart < Date.now() && "This departure has passed: the wind is as the model has it since.",
    state.route?.summary.arrive > end && `Forecast ends ${clock.format(new Date(end))}; its last wind is used after that.`,
    more,
  ].filter(Boolean).join(" "), state.said[1]);
}

// Plans one leg of the route over the mesh, within the region round the
// direct line that `margin` makes, as a share of its length, but no larger
// than the mesh: shows the route with it, or throws if there is none. The
// `leg` is the `k`th, from stop `k` to the next, setting out at `depart`; the
// `legs` before it are planned, and it has its own `say` on the status.
async function planWithin(request, margin, leg) {
  const { k } = leg;
  // (as placed, before any is moved to water)
  const pins = { start: state.stops[k].at, end: state.stops[k + 1].at };
  const reach = await meshIndex().then(({ region }) => region, () => null);
  if (!reach) throw new LandError("Could not load the map of coast and depth.");
  const [west, south, east, north] = reach;
  const inside = ([lat, lon]) => lon >= west && lon <= east && lat >= south && lat <= north;
  if (!inside(pins.start) || !inside(pins.end)) throw new RouteError(onlyWithin(reach));
  const box = region(pins.start, pins.end, margin);
  const bbox = [Math.max(box[0], west), Math.max(box[1], south), Math.min(box[2], east), Math.min(box[3], north)];
  return planMeshLeg(request, bbox, leg, pins);
}

// What to say of a place outside the `[west, south, east, north]` box that routes are planned in
function onlyWithin([west, south, east, north]) {
  const lat = (value) => `${Math.abs(value)}°${value < 0 ? "S" : "N"}`, lon = (value) => `${Math.abs(value)}°${value < 0 ? "W" : "E"}`;
  return `Routes can be planned only where Tacktician has its map of coast and depth, so far from ${lat(south)} to ${lat(north)} and ${lon(west)} to ${lon(east)}.`;
}

// The forecast for a leg's region: a little more than the region, so that
// nudging a pin reuses it, and more forecast points over a large region; and
// the currents, or null if there are none to be had
async function forecastFor([west, south, east, north]) {
  const span = Math.max(east - west, north - south), slack = 0.15 * span;
  const box = [west - slack, south - slack, east + slack, north + slack], perSide = span > 8 ? 9 : undefined;
  return Promise.all([fetchWind(box, perSide), fetchWind(box, perSide, "current").catch(() => null)]);
}

// Plans the `leg` on the mesh, over its cells in the region `bbox`, with the
// coast and the depths as they are: from A and to B, or the nearest water of
// known depth deep enough. Shows the route, then the route polished, and
// says what there is to say of it.
async function planMeshLeg(request, bbox, leg, pins) {
  const { k } = leg, status = leg.say, draft = minDepth();
  const [wind, current] = await forecastFor(bbox);
  if (request !== state.request) return;
  state.routeWind = wind;
  state.routeCurrent = current;
  if (k === 0) drawDepartureWind();
  const context = leg.contexts[k] = {
    bbox, wind, current, tackPenalty: Number($("penalty").value) || 0, ...motor(), ...limits(), minDepth: draft, avoid: avoided(),
    // (the engine always allowed in and out of harbour, at A and B where they lie close to land, not at a waypoint between)
    fromHarbour: k === 0, toHarbour: leg.last,
  };
  const found = await ask({
    ask: "mesh",
    boat: state.boat.id, pace: pace(),
    input: {
      start: pins.start, end: pins.end, depart: leg.depart, bbox, wind, current,
      tackPenalty: context.tackPenalty, motorSpeed: context.motorSpeed, motorWind: context.motorWind, minDepth: draft,
      fromHarbour: context.fromHarbour, toHarbour: context.toHarbour,
      maxWind: context.maxWind, maxWaves: context.maxWaves, avoid: context.avoid,
      late: k > 0, // (a later leg may set out after the forecast ends, in its last wind)
      motoring: k > 0 && Boolean(leg.legs[k - 1].points.motoring.at(-1)), // (and under motor, if the last ended so)
    },
  }, ({ pass, share }) => {
    // A bar under the status for how far the search has come: rough, and for
    // a long passage planned in several passes, begun anew with each
    if (request !== state.request) return;
    status(pass ? `Planning, pass ${pass + 1}…` : "Planning…");
    $("status").style.setProperty("--progress", share.toFixed(2));
  });
  if (request !== state.request) return;
  // Shows a route in place of the one on show, keeping the place on the timeline
  const replace = (route) => {
    const first = k === 0 && !leg.legs[0], moment = state.hours;
    leg.legs[k] = route;
    show(whole(leg.legs));
    if (first) refreshWind();
    else seek(moment);
    toPlan.clearLayers();
    const rest = state.stops.slice(k + 1).map(({ at }) => at);
    if (rest.length > 1) L.polyline(rest, { className: "to-plan", color: "#1b2733", weight: 3, interactive: false }).addTo(toPlan);
  };
  replace(found);
  // A pin the route could not start or end at, in water it may not sail,
  // goes to where it does; only the start of the whole route is moved to
  // where a leg starts, a waypoint being where the leg before it ends
  const notes = [
    snapPins(found, draft, [k === 0 ? 0 : null, k + 1], " of known depth"),
    !current && (context.maxWaves < Infinity ? "Currents and waves unavailable: left out." : "Currents unavailable: left out."),
  ].filter(Boolean).join(" ");
  status([notes, "Polishing the route…"].filter(Boolean).join(" "));
  const better = await ask({ ask: "polish" });
  if (request !== state.request) throw new Stopped();
  if (better) replace(better);
  status(notes);
}

// A boat on the map, seen from above, `size` pixels long: turned by its `g`
const boatIcon = (size, fill, stroke) => L.divIcon({
  className: "boat",
  html: `<svg width="${size}" height="${size}" viewBox="-15 -15 30 30"><g><path d="M0,-13C5,-6 6,2 4,11H-4C-6,2 -5,-6 0,-13Z" fill="${fill}" stroke="#fff" stroke-width="${stroke}"/></g></svg>`,
  iconSize: [size, size],
});

function clear() {
  state.route = null;
  routeLayer.clearLayers();
  showLegend();
  fitTimeline();
  readStart(); // (with no route, the instruments read at A)
  if (state.polarDot) state.polarDot.setAttribute("visibility", "hidden");
  for (const label of state.polarTacks ?? []) label.classList.remove("on");
  $("polar").classList.remove("motoring");
}

function show(route) {
  clear();
  state.route = route;
  const p = route.points, s = route.summary;
  const line = p.lat.map((lat, i) => [lat, p.lon[i]]);
  showLegend();

  // The track on a white casing, one segment per leg, coloured by its speed
  // over the ground or its comfort (see `colourRoute`)
  L.polyline(line, { color: "#fff", weight: 8, opacity: 0.95, interactive: false }).addTo(routeLayer);
  state.legLines = [];
  for (let i = 0; i < line.length - 1; i++) {
    if (p.motoring[i]) continue;
    state.legLines.push([i, L.polyline([line[i], line[i + 1]], { className: "leg", weight: 4, lineCap: "round", interactive: false }).addTo(routeLayer)]);
  }
  colourRoute();
  // and each stretch under motor as one dashed line, in a colour of its own
  for (const [from, to, motoring] of stretches(p)) {
    if (motoring) L.polyline(line.slice(from, to + 1), { className: "leg", color: MOTOR_COLOR, weight: 4, dashArray: "7 7", lineCap: "butt", interactive: false }).addTo(routeLayer);
  }
  // A tack is a dot and a gybe a diamond, white on the route; a click on
  // either is not a click on the map
  for (const { at, kind } of route.manoeuvres) {
    const mark = kind === "tack"
      ? L.circleMarker(line[at], {
        radius: 4, color: "#16202b", weight: 1.5, fillColor: "#fff", fillOpacity: 1,
        bubblingMouseEvents: false,
      })
      : L.marker(line[at], {
        icon: L.divIcon({
          className: "gybe",
          html: '<svg width="14" height="14" viewBox="-7 -7 14 14">' +
            '<rect x="-4" y="-4" width="8" height="8" transform="rotate(45)" fill="#fff" stroke="#16202b" stroke-width="1.5"/></svg>',
          iconSize: [14, 14],
        }),
      });
    mark.bindTooltip(kind === "tack" ? "Tack" : "Gybe").addTo(routeLayer);
  }

  // The boat that the timeline moves along the track
  state.boatMarker = L.marker(line[0], { icon: boatIcon(30, "#e8590c", 2), interactive: false, zIndexOffset: 400 }).addTo(routeLayer);
  state.boatShape = state.boatMarker.getElement().querySelector("g");

  // Summary, with the waves the boat meets where they are known
  const seas = Array.from({ length: 61 }, (_, k) => wavesAt(route, (k / 60) * s.hours)?.[0]).filter((height) => height !== undefined);
  const stats = [
    ["Duration", span(s.hours)],
    ["Arrival", shortClock.format(new Date(s.arrive))],
    ["Distance", `${s.distance.toFixed(1)} <small>nm</small>`],
    ["Average", `${(s.distance / s.hours).toFixed(1)} <small>kn</small>`],
    ["Wind", `${[...new Set(s.wind.map((knots) => knots.toFixed(0)))].join("–")} <small>kn</small>`],
    ...(seas.length ? [["Waves", `${[...new Set([Math.min(...seas), Math.max(...seas)].map((metres) => metres.toFixed(1)))].join("–")} <small>m</small>`]] : []),
    ["Tacks · gybes", `${s.tacks} · ${s.gybes}`],
    ...(s.motorHours > 0 ? [["Under motor", span(s.motorHours)]] : []),
    comfortStat(route),
  ];
  $("stats").innerHTML = stats.map(([k, v, title]) => `<div${title ? ` title="${title}"` : ""}><dt>${k}</dt><dd>${v}</dd></div>`).join("");
  fitTimeline();

  const bounds = L.latLngBounds(line);
  // The view follows the route as the last change to the pins asked: after a
  // click it shows the whole passage, after a drag it stays put, and
  // otherwise it moves only if the route would not fit
  const fits = map.getBounds().pad(-0.1).contains(bounds);
  if (state.request === 1 || state.planFraming === "always" || (state.planFraming !== "never" && !fits)) frame(bounds);
  drawTrace();
  seek(0);
}

// Colours the legs of the route on show: by their speed over the ground or,
// under Comfort, by their comfort half way along each
function colourRoute() {
  const route = state.route;
  if (!route) return;
  const p = route.points, byComfort = state.show === "comfort";
  for (const [i, leg] of state.legLines) {
    leg.setStyle({ color: byComfort
      ? ramp(COMFORT_RAMP, comfortAt(route, (p.hours[i] + p.hours[i + 1]) / 2) / 100)
      : ramp(SPEED_RAMP, p.sog[i] / SPEED_STEPS.at(-1)) });
  }
}

// The sea bed along a route, as the router has it: the mesh of the tiles it
// passes over, asked for once (null while it is, false if it cannot be had),
// with the chart drawn and the instruments read again when it comes
const seabeds = new WeakMap(); // route -> mesh
const SEABED_STEP = 0.05; // degrees, at the most, between the places along the route whose tiles are asked for
function seabed(route) {
  if (!seabeds.has(route)) {
    seabeds.set(route, null);
    const p = route.points, places = [];
    for (let i = 0; i < p.lat.length; i++) {
      const last = i + 1 === p.lat.length, steps = last ? 1 : Math.ceil(Math.max(Math.abs(p.lat[i + 1] - p.lat[i]), Math.abs(p.lon[i + 1] - p.lon[i])) / SEABED_STEP);
      for (let k = 0; k < steps; k++) {
        const f = last ? 0 : k / steps;
        places.push([p.lat[i] + ((p.lat[i + 1] ?? p.lat[i]) - p.lat[i]) * f, p.lon[i] + ((p.lon[i + 1] ?? p.lon[i]) - p.lon[i]) * f]);
      }
    }
    meshOver(places).then(
      (mesh) => seabeds.set(route, mesh),
      () => seabeds.set(route, false),
    ).then(() => {
      if (state.route !== route) return;
      drawTrace();
      seek(state.hours); // (for the depth on the instruments)
    });
  }
  return seabeds.get(route);
}

// The depth under the boat `hours` after a route set out, as the router's
// class of depth there: `[least, most]` metres, the shallowest within some
// way of the place in that band (`most` Infinity in the deepest, nil on
// land); null while the sea bed is asked for, or where the depth is not known
function bandAt(route, hours) {
  const mesh = seabed(route);
  if (!mesh) return null;
  const { lat, lon } = whereAt(route, hours);
  return bandOf(mesh, lat, lon);
}
// (the same at a `lat`, `lon` place on a `mesh`)
function bandOf(mesh, lat, lon) {
  const cell = mesh.at((lon + 180) / 360, mercator(lat));
  if (cell < 0) return null;
  const value = mesh.value[cell];
  if (value === mesh.land) return [0, 0];
  if (value === mesh.unknown) return null;
  return [mesh.depths[value - 1], mesh.depths[value] ?? Infinity];
}

// The small chart above the timeline, of what the switch beside it says: the
// boat's speed over the ground; the wind over the passage; the current
// along the course, above the line where it helps and below where it is
// against; the comfort, on one scale for every passage; the sun's altitude;
// or the sea bed under the route, with the least depth to sail in as a line
function drawTrace() {
  const route = state.route;
  if (!route) return;
  const p = route.points, total = route.summary.hours, all = timelineHours(), kind = state.show;
  const trace = $("trace"), svg = trace.querySelector("svg");
  trace.className = kind;
  // The stretches under motor on the bar, dashed in their colour as on the map
  $("motor-marks").style.setProperty("--motor", MOTOR_COLOR);
  $("motor-marks").replaceChildren(...stretches(p).filter(([, , motoring]) => motoring).map(([from, to]) => {
    const mark = document.createElement("i");
    mark.style.left = `${(p.hours[from] / all) * 100}%`;
    mark.style.width = `${((p.hours[to] - p.hours[from]) / all) * 100}%`;
    return mark;
  }));
  // The tacks and gybes on the bar, when they come, marked as on the map
  $("turn-marks").replaceChildren(...route.manoeuvres.map((turn) => {
    const mark = document.createElement("i");
    mark.style.left = `${(p.hours[turn.at] / all) * 100}%`;
    mark.className = turn.kind;
    return mark;
  }));

  // Where each value falls along the chart, of a thousand
  let xs = p.hours.map((hours) => (hours / all) * 1000), values, y = () => 0, base = 100, floor = (value) => value;
  // With an ensemble, the range of the wind its routes meet at each moment
  const band = [];
  if (kind === "default") {
    // The speed over the ground, each leg's over the whole of it, to the top
    // of the route's scale or beyond
    const legs = xs.length - 1;
    values = Array.from({ length: 2 * legs }, (_, k) => p.sog[k >> 1]);
    xs = values.map((_, k) => xs[(k + 1) >> 1]);
    const most = Math.max(...values, SPEED_STEPS.at(-2));
    y = (value) => 100 - (value / most) * 92;
  } else if (kind === "wind") {
    values = p.tws;
    if (state.fan?.routes.length) {
      for (let i = 0; i <= 100; i++) {
        const hours = (i / 100) * all;
        const met = [route, ...state.fan.routes].filter((one) => one.summary.hours >= hours).map((one) => whereAt(one, hours).tws);
        band.push(met.length ? [Math.min(...met), Math.max(...met)] : band.at(-1));
      }
    }
    const most = Math.max(...values, ...band.map(([, high]) => high), 1);
    y = (value) => 100 - (value / most) * 92;
  } else if (kind === "current") {
    values = p.along;
    const most = Math.max(...values.map(Math.abs), 0.2);
    base = 50;
    y = (value) => 50 - (value / most) * 46;
    floor = (value) => Math.max(value, 0);
  } else if (kind === "comfort") {
    // The comfort where the boat is, of a hundred: to the passage's end
    const SAMPLES = 240;
    xs = Array.from({ length: SAMPLES + 1 }, (_, k) => (k / SAMPLES) * (total / all) * 1000);
    values = xs.map((_, k) => comfortAt(route, (k / SAMPLES) * total));
    y = (value) => 100 - (value / 100) * 92;
  } else if (kind === "daylight") {
    // The sun's altitude where the boat is, above the line by day and below
    // it by night (after the arrival, where the boat has arrived)
    const SAMPLES = 240;
    xs = Array.from({ length: SAMPLES + 1 }, (_, k) => (k / SAMPLES) * 1000);
    values = xs.map((x) => {
      const hours = (x / 1000) * all, { lat, lon } = whereAt(route, hours);
      return sunAt(route.summary.depart + hours * HOUR)(lat, lon);
    });
    const most = Math.max(...values.map(Math.abs), 10);
    base = 50;
    y = (value) => 50 - (value / most) * 46;
    floor = (value) => Math.max(value, 0);
  } else {
    // The sea bed, deeper further down, at points evenly spread over the
    // passage's time, as the router's classes of depth have it: the
    // shallowest of the band, and the deepest band, of 20 m and more, at the
    // foot of the chart
    const ready = seabed(route), draft = minDepth(), SAMPLES = 240;
    const most = Math.max((ready ? ready.depths.at(-1) : 20) * 1.25, draft * 1.5);
    values = !ready ? [] : Array.from({ length: SAMPLES + 1 }, (_, k) => {
      const band = bandAt(route, (k / SAMPLES) * total);
      return !band ? 0 : band[1] === Infinity ? most : band[0];
    });
    xs = values.map((_, k) => (k / SAMPLES) * (total / all) * 1000);
    y = (value) => 4 + (Math.min(value, most) / most) * 96;
    svg.querySelector(".zero").setAttribute("y1", y(draft));
    svg.querySelector(".zero").setAttribute("y2", y(draft));
    svg.querySelector(".zero").style.display = draft && ready ? "" : "none";
  }
  const at = (value, i) => `${xs[i].toFixed(1)},${y(value).toFixed(1)}`;
  // The area between the line and the base, split where it crosses it
  const area = (keep) => (values.length ? `M0,${base}` + values.map((value, i) => `L${at(keep(value), i)}`).join("") + `L${xs.at(-1).toFixed(1)},${base}Z` : "");
  svg.querySelector(".line").setAttribute("d", values.map((value, i) => `${i ? "L" : "M"}${at(value, i)}`).join(""));
  svg.querySelector(".with").setAttribute("d", area(floor));
  svg.querySelector(".against").setAttribute("d", kind === "current" || kind === "daylight" ? area((value) => Math.min(value, 0)) : "");
  svg.querySelector(".band").setAttribute("d", band.length
    ? band.map(([, high], i) => `${i ? "L" : "M"}${(i / (band.length - 1)) * 1000},${y(high).toFixed(1)}`).join("") +
      band.map(([low], i) => `L${(i / (band.length - 1)) * 1000},${y(low).toFixed(1)}`).reverse().join("") + "Z"
    : "");
  if (kind !== "depth") {
    svg.querySelector(".zero").setAttribute("y1", base);
    svg.querySelector(".zero").setAttribute("y2", base);
    svg.querySelector(".zero").style.display = "";
  }
}

// --------------------------------------------------------------- ensemble

// How long the timeline is: the passage, and with an ensemble on show, on to
// the last of its routes to arrive, but no more than half as long again, so
// that one straggler does not squeeze the passage itself
const TIMELINE_STRETCH = 1.5;
function timelineHours() {
  const own = state.route.summary.hours;
  return Math.min(Math.max(own, ...(state.fan?.routes ?? []).map(({ summary }) => summary.hours)), own * TIMELINE_STRETCH);
}

// The instruments, where they are on show, at the moment on the timeline,
// with the boat on the `i`th leg of the `route`: as the gauges in its
// cockpit would read
const wideScreen = window.matchMedia("(min-width: 721px) and (min-height: 561px)"); // (where there are instruments: a small screen, narrow or short, does without)
// (what the gauges show, as they show it)
const gauge = (id, text) => ($(id).innerHTML = text);
const knots = (value) => `${value.toFixed(1)}<small> kn</small>`;
const bearing = (degrees) => `${String(Math.round(((degrees % 360) + 360) % 360) % 360).padStart(3, "0")}°`;
// (as the router's class of depth there: a band, the shallowest about in it;
// with the mesh not yet there, nothing)
const depthText = (mesh, band) => !mesh ? "–" : !band ? "?" : band[1] === Infinity ? `&gt; ${band[0]}<small> m</small>`
  : band[1] > 0 ? `${band[0]}–${band[1]}<small> m</small>` : "–";

function readGauges(route, i) {
  if (!wideScreen.matches) return;
  const p = route.points, hours = state.hours;
  // (an angle off the bow, positive with the wind over the port side)
  const off = (angle) => `${Math.round(Math.abs(angle))}°<small> ${angle > 0 ? "P" : "S"}</small>`;
  gauge("g-stw", knots(p.speed[i]));
  gauge("g-sog", knots(p.sog[i]));
  gauge("g-hdg", bearing(p.heading[i]));
  // The course over the ground: along the leg
  const north = p.lat[i + 1] - p.lat[i], east = (p.lon[i + 1] - p.lon[i]) * Math.cos((p.lat[i] * Math.PI) / 180);
  gauge("g-cog", bearing((Math.atan2(east, north) * 180) / Math.PI));
  gauge("g-tws", knots(p.tws[i]));
  gauge("g-twa", off(p.twa[i]));
  // The wind the boat feels: the true wind, less the boat's own way through
  // the water
  const a = (Math.abs(p.twa[i]) * Math.PI) / 180, across = p.tws[i] * Math.sin(a), ahead = p.tws[i] * Math.cos(a) + p.speed[i];
  gauge("g-aws", knots(Math.hypot(across, ahead)));
  gauge("g-awa", off(Math.sign(p.twa[i]) * ((Math.atan2(across, ahead) * 180) / Math.PI)));
  gauge("g-twd", bearing(p.twd[i]));
  const along = p.along[i];
  gauge("g-current", `${Math.abs(along) < 0.05 ? "" : along > 0 ? "+" : "−"}${Math.abs(along).toFixed(1)}<small> kn</small>`);
  const sea = wavesAt(route, hours);
  gauge("g-waves", sea ? `${sea[0].toFixed(1)}<small> m</small>` : "–");
  gauge("g-depth", depthText(seabed(route), bandAt(route, hours)));
  $("gauges").hidden = false;
}
wideScreen.addEventListener("change", () => (state.route ? seek(state.hours) : readStart()));

// With no route to show, the instruments read as they would at A at the
// departure, the boat not yet under way: the wind, the current, the waves,
// the depth and the light there, from what forecasts there are for it, and
// nothing that needs the boat to sail
const startSea = { key: "", mesh: null }; // the mesh about A, for its depth
function readStart() {
  if (!wideScreen.matches || state.route) return;
  const [lat, lon] = state.stops[0].at, time = departTime();
  // The first of some fields that reaches A, read there at the departure
  const first = (fields, names) => {
    for (const field of fields) {
      const here = field && readAt(field, time, names)(lon, lat);
      if (here && here[0] === here[0]) return here;
    }
    return null;
  };
  const model = useModel().id;
  const wind = first([state.routeWind, startWind.found, state.views.wind?.field].filter((field) => field?.model === model), ["u", "v"]);
  const flow = first([state.routeCurrent, state.views.current?.field], ["u", "v"]);
  const sea = first(waveFields(), WAVE_SERIES);
  // (the depth: the mesh's tile there, once loaded)
  const key = `${lat},${lon}`;
  if (startSea.key !== key) {
    Object.assign(startSea, { key, mesh: null });
    meshOver([[lat, lon]]).then((mesh) => startSea.key === key && ((startSea.mesh = mesh), readStart()), () => {});
  }
  for (const id of ["g-stw", "g-sog", "g-hdg", "g-cog", "g-twa", "g-aws", "g-awa"]) gauge(id, "–");
  gauge("g-tws", wind ? knots(Math.hypot(wind[0], wind[1])) : "–");
  gauge("g-twd", wind ? bearing(directionFrom(wind[0], wind[1])) : "–");
  // (the current's drift: there is no course yet for it to help or hinder)
  gauge("g-current", flow ? knots(Math.hypot(flow[0], flow[1])) : "–");
  gauge("g-waves", sea ? `${sea[0].toFixed(1)}<small> m</small>` : "–");
  gauge("g-depth", depthText(startSea.mesh, startSea.mesh && bandOf(startSea.mesh, lat, lon)));
  $("gauges").hidden = false;
}

// Where a route is `hours` after it set out, on its `i`th leg, and the wind
// it has there; once it has arrived, its end
function whereAt(route, hours) {
  const p = route.points;
  let i = 0;
  while (i < p.hours.length - 2 && p.hours[i + 1] <= hours) i++;
  const f = Math.min(Math.max((hours - p.hours[i]) / (p.hours[i + 1] - p.hours[i]), 0), 1);
  return {
    lat: p.lat[i] + (p.lat[i + 1] - p.lat[i]) * f,
    lon: p.lon[i] + (p.lon[i + 1] - p.lon[i]) * f,
    tws: p.tws[i],
    heading: p.heading[i],
    i,
  };
}

// The button is there for a finished plan with a model that has an ensemble
function fitEnsemble() {
  const button = $("ensemble"), model = useModel(), fan = state.fan, busy = Boolean(fan?.busy);
  // (there is no ensemble of the days before today)
  const past = state.planned?.legs[0].route.summary.depart < Math.floor(Date.now() / (24 * HOUR)) * 24 * HOUR;
  button.disabled = !state.planned || !model.ensemble || past;
  button.classList.toggle("busy", busy);
  // Under way it counts its routes, and stops at a click
  button.querySelector("span").textContent = busy ? `${fan.routes.length + fan.failed} of ${fan.total} · Stop` : "Ensemble";
  const named = MODELS.find(({ id }) => id === model.ensemble)?.name;
  button.title = !model.ensemble
    ? `${model.name} has no ensemble. Auto, ECMWF, GFS and ICON have one.`
    : past ? "There is no ensemble for a departure before today."
    : fan && !busy && !fan.error
      ? `${fan.routes.length} routes of the ${named} ensemble${fan.failed ? `; ${fan.failed} found no way` : ""}. The dots on the timeline are their arrivals.`
      : `Route ${ENSEMBLE_SIZE} forecasts of the ${named} ensemble, to see how sure this route is`;
  fitOptimize();
}

// ------------------------------------------------------ the best departure

// The departures tried for the quickest passage: so many hours apart, up to
// so many before and after the one chosen
const OPTIMIZE_STEP = 3, OPTIMIZE_REACH = 12;
// The line of the quickest of them, in the accent colour, and of the most
// comfortable, in green
const QUICKEST = { color: "#0b5fa5", weight: 3, opacity: 0.9 };
const EASIEST = { color: "#1a7f5a", weight: 3, opacity: 0.9 };

// The button is there for a finished plan; under way it counts the
// departures tried, and stops at a click
function fitOptimize() {
  const run = state.departures, busy = Boolean(run?.busy);
  $("optimize").disabled = !state.planned;
  $("optimize").classList.toggle("busy", busy);
  $("optimize").querySelector("span").textContent = busy ? `${run.done} of ${run.total} · Stop` : "Best departure";
}

// Stops the search under way, if any: the routes found so far stay
function stopOptimize() {
  if (!state.departures?.busy) return;
  state.departures.busy = false;
  stopPool();
  fitOptimize();
}

// Takes the other departures' routes off the map, stopping the search for more
function clearDepartures() {
  if (state.departures?.busy) stopPool();
  state.departures = null;
  departLayer.clearLayers();
  fitOptimize();
}

// Routes the finished plan again for departures around the one chosen, and
// shows each route as it is found, the quickest passage and the most
// comfortable highlighted. They do
// not set out with the route on show, so no boat sails them along the
// timeline, and the wind on the map is not theirs: pointed at, a route says
// when it leaves; clicked, the departure goes there and the route is planned
// anew. A new plan, the ensemble or the button again stops it.
async function runOptimize() {
  const planned = state.planned, slider = $("depart"), chosen = Number(slider.value);
  if (!planned) return;
  // The ensemble's routes set out with the route on show, these do not: the
  // map shows one or the other (and the two share the pool of routers, which
  // is stopped for this). The timeline no longer runs on to its last arrival.
  if (state.fan) {
    clearEnsemble();
    drawTrace();
    seek(state.hours);
  }
  clearDepartures();
  const values = [];
  for (let value = chosen - OPTIMIZE_REACH; value <= chosen + OPTIMIZE_REACH; value += OPTIMIZE_STEP) {
    if (value >= Number(slider.min) && value <= Number(slider.max)) values.push(value);
  }
  // `chosen` is the departure on show routed again, to be timed as the others
  // are; `tapped` the route a finger last tapped once
  const run = state.departures = { busy: true, done: 0, total: values.length, chosen: null, options: [], quickest: null, easiest: null, tapped: null };
  fitOptimize();
  const live = () => state.departures === run && run.busy;
  try {
    // All the departures at once, in the pool of routers, those nearest the
    // one chosen first, and each shown as it is found (a departure's legs
    // one after another, each setting out as the one before arrives)
    values.sort((a, b) => Math.abs(a - chosen) - Math.abs(b - chosen));
    await Promise.all(values.map(async (value) => {
      let legs = null;
      try {
        legs = await routeAgain(planned, firstDeparture + value * HOUR);
      } catch (error) {
        if (!(error instanceof RouteError)) throw error; // (no way through then)
      }
      if (!live()) return;
      run.done++;
      if (legs) {
        if (value === chosen) run.chosen = rated(whole(legs));
        else run.options.push(drawDeparture(legs, value));
        markBest(run);
      }
      fitOptimize();
    }));
  } catch (error) {
    if (error instanceof Stopped) return;
    console.error(error);
    return sayPlan("The other departures could not be tried: something went wrong."); // (and not nothing at all)
  } finally {
    if (state.departures === run) {
      run.busy = false;
      stopPool(); // (done, or given up: the routers and their meshes go)
      fitOptimize();
    }
  }
  // What came of it, after what the plan itself had to say
  const within = `within ${OPTIMIZE_REACH} hours`, pick = "Pick a route on the map to leave then.";
  if (!run.options.length) return sayPlan(`No other departure ${within} finds a way.`);
  const best = run.quickest?.route.summary, easy = run.easiest?.route;
  if (!best && !easy) return sayPlan(`No departure ${within} makes a quicker or a more comfortable passage. ${pick}`);
  const leaving = ({ depart }) => `Leaving ${shortClock.format(new Date(depart))}`;
  const gain = run.chosen ? `, ${span(run.chosen.summary.hours - best?.hours)} quicker` : "";
  // (the comfort of each is told against that of the passage on show, also
  // where none is more comfortable)
  const comfortTold = (route) => `comfort ${comfortRange(route.comfort)}${run.chosen ? ` against ${comfortRange(run.chosen.comfort)}` : ""}`;
  sayPlan((run.quickest && run.quickest === run.easiest
    ? `${leaving(best)} makes the quickest passage${gain}, and the most comfortable, ${comfortTold(easy)}: the route in blue.`
    : [best && `${leaving(best)} makes the quickest passage${gain}, ${comfortTold(run.quickest.route)}: the route in blue.`,
      easy ? `${leaving(easy.summary)} makes the most comfortable, ${comfortTold(easy)}: the route in green.` : "None is more comfortable."].join(" ").trim()) + ` ${pick}`);
}

$("optimize").onclick = () => (state.departures?.busy ? stopOptimize() : runOptimize());

// A route with its comfort (see `comfortOf`), worked out once
const rated = (route) => Object.assign(route, { comfort: comfortOf(route) });
// Whether a passage is more comfortable than another: at its worst moment,
// or else at its best, each to a point, as they are told
const easier = (a, b) => {
  const [least, most] = [Math.round(a.least) - Math.round(b.least), Math.round(a.most) - Math.round(b.most)];
  return least > 0 || (least === 0 && most > 0);
};

// Highlights the quickest passage of the other departures, unless the one on
// show is as quick, to a minute, and the most comfortable, unless the one on
// show is as comfortable
function markBest(run) {
  const own = run.chosen?.summary.hours ?? Infinity;
  const best = run.options.reduce((a, b) => (!a || b.route.summary.hours < a.route.summary.hours ? b : a), null);
  run.quickest = best && best.route.summary.hours < own - 1 / 60 ? best : null;
  const easy = run.options.reduce((a, b) => (!a || easier(b.route.comfort, a.route.comfort) ? b : a), null);
  run.easiest = easy && (!run.chosen || easier(easy.route.comfort, run.chosen.comfort)) ? easy : null;
  for (const option of run.options) option.quieten();
  run.easiest?.line.bringToFront();
  run.quickest?.line.bringToFront();
}

// The kind of pointer that last went down on the page: "touch" for a finger,
// which cannot point at a route before it taps it
let pointer = "mouse";
addEventListener("pointerdown", (event) => (pointer = event.pointerType), true);

// Another departure's route on the map: a thin line like an ensemble's, the
// quickest in the accent colour and the most comfortable in green. Pointed
// at, it says when it leaves and arrives, and how comfortable it is;
// clicked, it is taken. A finger's first tap does what pointing
// does, and a second on the same route what a click does.
function drawDeparture(legs, value) {
  const run = state.departures, route = rated(whole(legs)), s = route.summary;
  const [line, reach] = thinLine(route, departLayer);
  const option = { route, legs, value, line };
  const style = () => (run.quickest === option ? QUICKEST : run.easiest === option ? EASIEST : FAN_QUIET);
  option.quieten = () => line.setStyle(style());
  reach.bindTooltip(() =>
    `Leaves ${shortClock.format(new Date(s.depart))} · arrives ${shortClock.format(new Date(s.arrive))} · ${span(s.hours)}` +
    (s.motorHours > 0 ? ` · ${span(s.motorHours)} under motor` : "") +
    ` · comfort ${comfortRange(route.comfort)}` +
    (run.quickest === option ? " · quickest" : "") +
    (run.easiest === option ? " · most comfortable" : "") +
    (pointer === "touch" ? "<br>Tap again to leave then" : ""), { sticky: true });
  const highlight = () => {
    for (const other of run.options) other.quieten();
    line.setStyle({ ...style(), weight: 3, opacity: 0.9 });
  };
  reach.on("mouseover", highlight);
  // (a tap elsewhere moves a finger's pointer off the route)
  reach.on("mouseout", () => {
    option.quieten();
    if (run.tapped === option) run.tapped = null;
  });
  reach.on("click", () => {
    if (pointer === "touch" && run.tapped !== option) {
      run.tapped = option;
      return highlight();
    }
    takeDeparture(option);
  });
  return option;
}

// Takes the ensemble's routes off the map and the timeline, stopping it
function clearEnsemble() {
  if (state.fan?.busy) stopPool();
  state.fan = null;
  fanLayer.clearLayers();
  $("arrival-marks").replaceChildren();
  fitEnsemble();
}

// The finished plan goes, and with it all that was routed again from it
function clearFan() {
  state.planned = null;
  clearDepartures();
  clearEnsemble();
}

// What the ensemble's routes say so far, on the timeline, which runs on
// towards the last of them to arrive: a dot on its bar where each arrives, this route's
// own in the accent colour, and the wind they meet as a band in the chart
function showFan() {
  const fan = state.fan, route = state.route;
  if (!fan || !route) return;
  const total = timelineHours();
  $("arrival-marks").replaceChildren(...(fan.routes.length ? [route, ...fan.routes] : []).map(({ summary }, at) => {
    const mark = document.createElement("i");
    // (one that arrives after the timeline ends stands hollow at its end)
    mark.style.left = `${Math.min(summary.hours / total, 1) * 100}%`;
    mark.className = !at ? "own" : summary.hours > total ? "late" : "";
    return mark;
  }));
  if (fan.error) status(fan.error, true);
  fitEnsemble();
  drawTrace();
  seek(state.hours);
}

// A thin line along a route, in `layer`, that darkens where several run
// together and is dashed where the boat motors. Gives the line, and a wide
// one over it that does not show, to be pointed at or tapped through, since
// the thin one is hard to hit; a click on it is not a click on the map.
const FAN_QUIET = { color: "#1b2733", weight: 2, opacity: 0.3 };
function thinLine(route, layer) {
  const p = route.points;
  const track = p.lat.map((lat, i) => [lat, p.lon[i]]);
  // (one line for each stretch under sail or under motor)
  const line = L.featureGroup().addTo(layer);
  for (const [from, to, motoring] of stretches(p)) {
    L.polyline(track.slice(from, to + 1), {
      ...FAN_QUIET, pane: "fan", lineJoin: "round", interactive: false,
      ...(motoring ? { dashArray: "5 5", lineCap: "butt" } : {}),
    }).addTo(line);
  }
  const reach = L.polyline(track, { pane: "fan", weight: 22, opacity: 0, lineJoin: "round", bubblingMouseEvents: false }).addTo(layer);
  return [line, reach];
}

// A route of the ensemble on the map: a thin line, and a small boat that sails
// it with the timeline
function drawMember(member) {
  const p = member.points, s = member.summary;
  const [line, reach] = thinLine(member, fanLayer);
  reach.bindTooltip(`Arrives ${shortClock.format(new Date(s.arrive))} · ${span(s.hours)} · ${s.distance.toFixed(1)} nm`, { sticky: true });
  member.quieten = () => line.setStyle(FAN_QUIET);
  reach.on("mouseover click", () => {
    for (const other of state.fan?.routes ?? []) other.quieten?.();
    line.setStyle({ weight: 3, opacity: 0.9 });
  });
  reach.on("mouseout", member.quieten);
  // Its boat, like the route's own but small and grey, and under it
  member.boat = L.marker([p.lat[0], p.lon[0]], { icon: boatIcon(18, "#6b7785", 3), interactive: false, zIndexOffset: 300 }).addTo(fanLayer);
  member.boatShape = member.boat.getElement().querySelector("g");
}

// The route the plan's own router plans for `input`, polished if that makes it quicker
const planPolished = (input) => ask(forRoute(input));

// A leg of a finished plan routed again, from its `context`: between the same
// points and through the same water, setting out at `depart` after the leg
// `before`, if any, under engine if that ended so, in `wind`
async function routeLeg(context, depart, before, wind, plan = planPolished) {
  const { route, bbox, minDepth: depth, current, tackPenalty, motorSpeed, motorWind, maxWind, maxWaves, avoid, fromHarbour, toHarbour } = context;
  const p = route.points, end = p.lat.length - 1;
  return plan({
    start: [p.lat[0], p.lon[0]], end: [p.lat[end], p.lon[end]], bbox, minDepth: depth,
    depart, wind, current, tackPenalty, motorSpeed, motorWind, maxWind, maxWaves, avoid, fromHarbour, toHarbour, late: true,
    motoring: Boolean(before?.points.motoring.at(-1)),
  });
}

// The legs of a finished plan routed again, setting out at `depart`: each in
// its own forecast, or in what `changed` makes of it
async function routeAgain(planned, depart, changed = (wind) => wind) {
  const legs = [];
  for (const context of planned.legs) {
    const before = legs.at(-1);
    legs.push(await routeLeg(context, before?.summary.arrive ?? depart, before, changed(context.wind), poolRoute));
  }
  return legs;
}

// Takes another departure's route as the search found it: the departure goes
// there and the route is on show at once, since it was planned and polished
// on the plan's own mesh and in its forecast. The legs after one that
// arrives at another time for it are routed again. Anything gone wrong, and
// the departure is planned afresh.
async function takeDeparture({ value, legs }) {
  const planned = state.planned;
  stopRouter();
  const request = ++state.request;
  stop();
  clearFan(); // (with no plan, the ensemble and the search wait for this one)
  $("depart").value = value;
  showDeparture();
  state.planFraming = ""; // (the view moves only if the route would not fit)
  show(whole(legs));
  refreshWind();
  try {
    for (let k = 0; k < legs.length; k++) {
      const context = planned.legs[k], before = legs[k - 1], was = legs[k];
      if (before && was.summary.depart !== before.summary.arrive) {
        status(`${naming(k)}Planning…`);
        legs[k] = await routeLeg(context, before.summary.arrive, before, context.wind);
        if (request !== state.request) return;
      }
      if (legs[k] !== was) {
        const moment = state.hours;
        show(whole(legs));
        seek(moment);
      }
    }
  } catch (error) {
    if (error instanceof Stopped) return;
    if (!(error instanceof RouteError)) console.error(error);
    return plan();
  }
  state.planned = { legs: planned.legs.map((context, k) => ({ ...context, route: legs[k] })) };
  fitEnsemble();
  sayPlan();
}

// Routes the finished plan again, leg by leg between the same points and
// through the same water, in its own forecast changed by as much as each
// forecast of the ensemble differs from the unperturbed one, and shows each
// route as it is found. A new plan, or the button again, stops it.
async function runEnsemble() {
  const planned = state.planned, shown = state.route;
  if (!planned || !shown) return;
  // The other departures' routes go: the map shows these or those (and the
  // two share the pool of routers, which is stopped for this)
  clearDepartures();
  const fan = state.fan = { routes: [], failed: 0, total: ENSEMBLE_SIZE, busy: true, error: null };
  fanLayer.clearLayers();
  showFan();
  const live = () => state.fan === fan && fan.busy;
  try {
    // One forecast for all the legs, a little wider than their regions, to
    // some time after the route arrives: a slower one sails on in its last wind
    const [west, south, east, north] = shown.bbox, slack = 0.15 * Math.max(east - west, north - south);
    const winds = await fetchEnsemble(
      [west - slack, south - slack, east + slack, north + slack],
      shown.summary.arrive + (shown.summary.hours / 2 + 3) * HOUR,
    );
    if (!live()) return;
    fan.total = winds.length;
    // Each is the forecast the route was planned with, changed by as much as
    // one forecast of the ensemble differs from its unperturbed one: all at
    // once, in the pool of routers, each shown as it is found
    await Promise.all(winds.map(async (difference) => {
      let legs = null;
      try {
        legs = await routeAgain(planned, shown.summary.depart, (wind) => perturbed(wind, difference));
      } catch (error) {
        if (!(error instanceof RouteError)) throw error;
        if (live()) fan.failed++; // no way through in this forecast
      }
      if (!live()) return;
      if (legs) {
        const member = whole(legs);
        fan.routes.push(member);
        drawMember(member);
        seek(state.hours);
      }
      showFan();
    }));
  } catch (error) {
    if (error instanceof Stopped || state.fan !== fan) return;
    if (!(error instanceof WeatherError)) console.error(error);
    fan.error = error instanceof WeatherError ? error.message : "The ensemble went wrong.";
  } finally {
    if (state.fan === fan) {
      fan.busy = false;
      stopPool(); // (done, or given up: the routers and their meshes go)
      showFan();
    }
  }
}

$("ensemble").onclick = () => {
  if (!state.fan?.busy) return runEnsemble();
  // Stopped: the routes found so far stay
  state.fan.busy = false;
  stopPool();
  showFan();
};
fitEnsemble();

// --------------------------------------------------------------- timeline

function seek(hours) {
  const route = state.route;
  if (!route) return;
  const p = route.points, total = timelineHours();
  state.hours = Math.min(Math.max(hours, 0), total);
  $("time").value = Math.round((state.hours / total) * 1000);
  // The share of the timeline the forecast covers; the rest is sailed in its
  // last wind, and hatched in grey
  state.forecastShare = Math.min(Math.max((forecastRange()[1] - route.summary.depart) / HOUR / total, 0), 1);
  // Colour the bar: played so far, still to come, and beyond the forecast.
  // The handle's centre stops half its width short of either end.
  const along = (share) => `calc(8px + (100% - 16px) * ${share})`;
  const played = state.hours / total;
  $("bar").style.setProperty("--played", along(played));
  $("bar").style.setProperty("--known", state.forecastShare < 1 ? along(Math.max(played, state.forecastShare)) : "100%");
  $("time").title = [
    ...(route.points.motoring.some(Boolean) ? ["Dashed: under motor"] : []),
    ...(state.forecastShare < 1 ? ["Hatched grey: beyond the forecast"] : []),
  ].join(" · ");

  // Where the boat is, on the `i`th leg
  const { lat, lon, i } = whereAt(route, state.hours);
  state.boatMarker.setLatLng([lat, lon]);
  state.boatShape.setAttribute("transform", `rotate(${p.heading[i]})`);
  for (const member of state.fan?.routes ?? []) {
    const at = whereAt(member, state.hours);
    member.boat.setLatLng([at.lat, at.lon]);
    member.boatShape.setAttribute("transform", `rotate(${at.heading})`);
  }

  const now = new Date(route.summary.depart + state.hours * HOUR);
  $("clock").innerHTML = `<span>${clockDay.format(now)}</span><span>${clockHour.format(now)}</span>`;
  readGauges(route, i);

  // The angle is positive with the wind over the port side, which is drawn left
  const [x, y] = state.polarPoint(-p.twa[i], p.speed[i]);
  // The no-go zone as wide as the boat can point in this wind
  const row = state.boat.polar.row(p.tws[i]), table = state.boat.polar.table;
  let beat = 0;
  while (beat < 180 && table[row + beat] === 0) beat++;
  state.showNoGo(beat);
  state.polarDot.setAttribute("cx", x);
  state.polarDot.setAttribute("cy", y);
  state.polarDot.setAttribute("visibility", "visible");
  // and the tack it is on; under motor the polar, which it does not sail by, is grey
  state.polarTacks.forEach((label, side) => label.classList.toggle("on", !p.motoring[i] && (p.twa[i] > 0) === (side === 0)));
  $("polar").classList.toggle("motoring", Boolean(p.motoring[i]));
  $("polar").setAttribute("aria-label", p.motoring[i] ? "Polar diagram of the boat, under motor" : "Polar diagram of the boat");

  followWind();
}

function stop() {
  state.playing = false;
  $("play").innerHTML = ICONS.play;
  $("play").setAttribute("aria-label", "Play");
}

$("play").onclick = () => {
  if (state.playing) return stop();
  const total = timelineHours();
  if (state.hours >= total) seek(0);
  state.playing = true;
  $("play").innerHTML = ICONS.pause;
  $("play").setAttribute("aria-label", "Pause");
  let last = performance.now();
  const tick = (now) => {
    if (!state.playing) return;
    seek(state.hours + ((now - last) / 1000 / PLAYBACK_SECONDS) * total);
    last = now;
    if (state.hours >= total) return stop();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

$("time").oninput = () => {
  stop();
  seek(($("time").value / 1000) * timelineHours());
};

// ------------------------------------------------------------------ start

(async function start() {
  fitDeparture();
  frame(L.latLngBounds(state.stops.map(({ at }) => at)));
  try {
    state.boats = await Boats.load();
  } catch {
    return status("Could not load the boats. Reload the page.", true);
  }
  // A first visit starts with a typical production cruiser picked at random;
  // it is remembered after. A model is picked first, then one of its boats,
  // so that the most raced models do not crowd out the rest.
  const { list, suggested } = state.boats, any = (items) => items[Math.floor(Math.random() * items.length)];
  const models = new Map();
  for (const id of suggested.length ? suggested : list.map((boat) => boat.id)) {
    const model = list[id].type.toUpperCase().replace(/\W+/g, " ").trim();
    models.set(model, [...(models.get(model) ?? []), id]);
  }
  // A shared plan's boat goes by its sail number and type, or by its type
  // alone if it is no longer listed
  const theirs = shared?.boat && (
    list.find((boat) => boat.sailnumber === shared.boat.sailnumber && boat.type === shared.boat.type) ??
    list.find((boat) => boat.type === shared.boat.type));
  chooseBoat(theirs?.id ?? list[saved.boat]?.id ?? any(any([...models.values()])));
  // (unless a depth or a speed under motor was kept from the last visit, or
  // came with a shared plan)
  if (left("depth") === undefined) draftOf(state.boat);
  if (left("motor")?.[1] === undefined) motorOf(state.boat);
  plan();
  // From here on a change is kept, the shared plan with it
  borrowed = false;
})();
