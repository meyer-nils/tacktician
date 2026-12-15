// A drawing of one benchmark scenario: the router's route, the quickest way
// where it is known, the land, and the wind and current at the moment chosen
// on a slider, with the boat where the route has it then.

import { sampler } from "./bench.js";

const WIDTH = 720, HEIGHT = 460;
const INK = "#16202b", MUTED = "#6b7785", ROUTE = "#0b5fa5", BOAT = "#e8590c", DANGER = "#b42318";
const WIND = "#9aa5b1", CURRENT = "#0f8b8d", WATER = "#eef4f9", LAND = "#e6dcc3", COAST = "#c2b28a";
const radians = (degrees) => (degrees * Math.PI) / 180;
let drawn = 0; // tells apart the arrowheads of figures on the same page

const three = (degrees) => String(Math.round(degrees) % 360).padStart(3, "0");
const points = (list) => list.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");

// The length of a scale bar near `pixels` long, at `scale` pixels to the mile
function scaleBar(scale, pixels = 110) {
  const steps = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100];
  return steps.reduce((best, nm) => (Math.abs(nm * scale - pixels) < Math.abs(best * scale - pixels) ? nm : best));
}

// The figure for scenario `sc` and its benchmark result `r`
export function plot(sc, r) {
  const id = `plot${drawn++}`;
  const p = r.points, route = p.lat.map((lat, i) => [lat, p.lon[i]]);

  // Flat, in nautical miles east and north of the start
  const [lat0, lon0] = sc.start, shrink = Math.cos(radians(lat0));
  const flat = ([lat, lon]) => [(lon - lon0) * 60 * shrink, (lat - lat0) * 60];
  const all = [...route, ...(r.best ?? []), sc.start, sc.end].map(flat);
  const xs = all.map(([x]) => x), ys = all.map(([, y]) => y);
  const pad = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), 2) * 0.08;
  const [west, east] = [Math.min(...xs) - pad, Math.max(...xs) + pad];
  const [south, north] = [Math.min(...ys) - pad, Math.max(...ys) + pad];
  const scale = Math.min(WIDTH / (east - west), HEIGHT / (north - south));
  const [cx, cy] = [(west + east) / 2, (south + north) / 2];
  const screen = (point) => {
    const [x, y] = flat(point);
    return [WIDTH / 2 + (x - cx) * scale, HEIGHT / 2 - (y - cy) * scale];
  };
  const place = (X, Y) => [lat0 + ((HEIGHT / 2 - Y) / scale + cy) / 60, lon0 + ((X - WIDTH / 2) / scale + cx) / (60 * shrink)];

  const at = route.map(screen), bar = scaleBar(scale);
  // A tack as a dot and a gybe as a diamond, as the map has them
  const turn = (kind, x, y) => kind === "tack"
    ? `<circle cx="${x}" cy="${y}" r="4" fill="#fff" stroke="${ROUTE}" stroke-width="2"/>`
    : `<rect x="${x - 4}" y="${y - 4}" width="8" height="8" transform="rotate(45 ${x} ${y})" fill="#fff" stroke="${ROUTE}" stroke-width="2"/>`;
  const arrowhead = (name, color) =>
    `<marker id="${id}-${name}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto">` +
    `<path d="M0,0 L8,4 L0,8 z" fill="${color}"/></marker>`;
  const svg = `
    <svg viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="${sc.desc}">
      <defs>${arrowhead("wind", WIND)}${arrowhead("current", CURRENT)}</defs>
      <rect width="${WIDTH}" height="${HEIGHT}" fill="${WATER}"/>
      ${sc.land.map((polygon) => `<polygon points="${points(polygon.map(screen))}" fill="${LAND}" stroke="${COAST}"/>`).join("")}
      <g class="flow"></g>
      ${r.best ? `<polyline points="${points(r.best.map(screen))}" fill="none" stroke="${MUTED}" stroke-width="2" stroke-dasharray="6 4"/>` : ""}
      <polyline points="${points(at)}" fill="none" stroke="${ROUTE}" stroke-width="2" stroke-linejoin="round"/>
      ${r.trouble.map(([i]) => `<line x1="${at[i][0]}" y1="${at[i][1]}" x2="${at[i + 1][0]}" y2="${at[i + 1][1]}" stroke="${DANGER}" stroke-width="4" stroke-linecap="round"/>`).join("")}
      ${r.turns.map(({ at: i, kind }) => turn(kind, ...at[i])).join("")}
      ${[["A", sc.start], ["B", sc.end]].map(([label, point]) => {
        const [x, y] = screen(point);
        return `<circle cx="${x}" cy="${y}" r="9" fill="${INK}" stroke="#fff" stroke-width="2"/>` +
          `<text x="${x}" y="${y + 4}" text-anchor="middle" font-size="11" font-weight="600" fill="#fff">${label}</text>`;
      }).join("")}
      <circle class="boat" r="6" fill="${BOAT}" stroke="#fff" stroke-width="2"/>
      <g transform="translate(16 ${HEIGHT - 16})" font-size="12" fill="${INK}">
        <rect x="-6" y="-24" width="${bar * scale + 190}" height="32" rx="4" fill="#fff" fill-opacity="0.85"/>
        <line x2="${bar * scale}" stroke="${INK}" stroke-width="2"/>
        <line y1="-5" y2="5" stroke="${INK}" stroke-width="2"/>
        <line x1="${bar * scale}" x2="${bar * scale}" y1="-5" y2="5" stroke="${INK}" stroke-width="2"/>
        <text x="${bar * scale + 8}" y="4">${bar} nm · finest cell ${r.cell.toFixed(2)} nm</text>
      </g>
    </svg>`;

  const figure = document.createElement("figure");
  figure.className = "plot";
  const swatch = (inner) => `<svg width="28" height="12" aria-hidden="true">${inner}</svg>`;
  const legend = [
    [swatch(`<line x1="2" x2="26" y1="6" y2="6" stroke="${ROUTE}" stroke-width="2"/>`), "Route"],
    r.best && [swatch(`<line x1="2" x2="26" y1="6" y2="6" stroke="${MUTED}" stroke-width="2" stroke-dasharray="6 4"/>`), "Quickest possible, with one tack where many would do as well"],
    r.turns.some(({ kind }) => kind === "tack") && [swatch(turn("tack", 14, 6)), "Tack"],
    r.turns.some(({ kind }) => kind === "gybe") && [swatch(turn("gybe", 14, 6)), "Gybe"],
    r.trouble.length && [swatch(`<line x1="3" x2="25" y1="6" y2="6" stroke="${DANGER}" stroke-width="4" stroke-linecap="round"/>`), "Pinched or aground when sailed again"],
    [swatch(`<line x1="2" x2="24" y1="6" y2="6" stroke="${WIND}" stroke-width="1.5" marker-end="url(#${id}-wind)"/>`), "Wind, where it blows"],
    sc.current && [swatch(`<line x1="2" x2="24" y1="6" y2="6" stroke="${CURRENT}" stroke-width="1.5" marker-end="url(#${id}-current)"/>`), "Current"],
    [swatch(`<circle cx="14" cy="6" r="5" fill="${BOAT}"/>`), "Boat at the time chosen"],
  ].filter(Boolean);
  figure.innerHTML = `
    <figcaption>
      <strong>${sc.desc}</strong>: ${r.hours.toFixed(2)} h, the quickest possible ${r.reference.toFixed(2)} h
      (${r.gap >= 0 ? "+" : ""}${r.gap.toFixed(1)}%), ${r.manoeuvres} tacks and gybes
    </figcaption>
    ${svg}
    <label class="time">Time <input type="range" min="0" max="${r.hours}" step="${r.hours / 500}" value="0"></label>
    <p class="now"></p>
    <ul class="legend">${legend.map(([mark, text]) => `<li>${mark} ${text}</li>`).join("")}</ul>`;

  // The wind and current on a grid of arrows, and the boat, at `hours`
  const air = sampler(sc.wind), sea = sc.current && sampler(sc.current);
  const flow = figure.querySelector(".flow"), boat = figure.querySelector(".boat");
  const slider = figure.querySelector("input"), now = figure.querySelector(".now");
  const arrows = (field, name, color, pixels, shift) => {
    let out = "";
    for (let row = 0; row < 6; row++) {
      for (let column = 0; column < 9; column++) {
        const X = ((column + 0.5 + shift) / 9) * WIDTH, Y = ((row + 0.5 + shift) / 6) * HEIGHT;
        const [u, v] = field(Number(slider.value), ...place(X, Y)), knots = Math.hypot(u, v);
        if (knots < 0.05) continue;
        const length = Math.min(pixels * knots, 40), dx = (u / knots) * length, dy = (-v / knots) * length;
        out += `<line x1="${X - dx / 2}" y1="${Y - dy / 2}" x2="${X + dx / 2}" y2="${Y + dy / 2}" stroke="${color}" stroke-width="1.5" marker-end="url(#${id}-${name})"/>`;
      }
    }
    return out;
  };
  const show = () => {
    const hours = Number(slider.value);
    let i = 0;
    while (i < p.hours.length - 2 && p.hours[i + 1] <= hours) i++;
    const f = Math.min(Math.max((hours - p.hours[i]) / (p.hours[i + 1] - p.hours[i] || 1), 0), 1);
    boat.setAttribute("cx", at[i][0] + (at[i + 1][0] - at[i][0]) * f);
    boat.setAttribute("cy", at[i][1] + (at[i + 1][1] - at[i][1]) * f);
    flow.innerHTML = arrows(air, "wind", WIND, 2.5, 0) + (sea ? arrows(sea, "current", CURRENT, 14, 0.5) : "");
    const off = Math.abs(p.twa[i]);
    now.textContent = `${hours.toFixed(2)} h · heading ${three(p.heading[i])}° · ${off.toFixed(0)}° off the wind on ` +
      `${p.twa[i] > 0 ? "port" : "starboard"} · ${p.speed[i].toFixed(1)} kn through the water, ${p.sog[i].toFixed(1)} over the ground · ` +
      `wind ${p.tws[i].toFixed(0)} kn from ${three(p.twd[i])}°`;
  };
  slider.oninput = show;
  // Pointing at the route moves the boat to the nearest point of it
  figure.querySelector("svg").onpointermove = (event) => {
    const box = event.currentTarget.getBoundingClientRect();
    const X = ((event.clientX - box.left) / box.width) * WIDTH, Y = ((event.clientY - box.top) / box.height) * HEIGHT;
    let nearest = 0;
    at.forEach(([x, y], k) => {
      if (Math.hypot(x - X, y - Y) < Math.hypot(at[nearest][0] - X, at[nearest][1] - Y)) nearest = k;
    });
    if (Math.hypot(at[nearest][0] - X, at[nearest][1] - Y) > 24) return;
    slider.value = p.hours[nearest];
    show();
  };
  show();
  return figure;
}
