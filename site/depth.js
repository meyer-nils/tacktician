// Water depth: from the EMODnet Bathymetry grid in the European seas, and from
// NOAA's global mosaic of depth models wherever EMODnet has no data.
//
// EMODnet's grid has a point about every 115 m. NOAA's mosaic is the ETOPO 2022
// grid, a point about every 450 m, with finer surveys along some coasts, those
// of the United States above all. Both services draw the depths in whatever
// colours a request asks for, so the page never handles the depths themselves:
// to find shallow water it asks for a picture with the shallows painted apart.

const EMODNET = "https://ows.emodnet-bathymetry.eu/wms";
const EMODNET_BOX = [-70.5, 11, 43, 90]; // west, south, east, north of its grid
const LAYER = "emodnet:mean";
const NOAA = "https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_global_mosaic/ImageServer/exportImage";
const MAX_PIXELS = 1024; // the most asked of a service along one side
const TIMEOUT_MS = 20000;
const EMODNET_TIMEOUT_MS = 8000; // NOAA stands in when EMODnet is slower
const GRID_METRES = 115; // spacing of the finer depth grid
const RETRIES = 2;

export class DepthError extends Error {}

// The grids give elevations: depths at sea as negative numbers, and the land
// and the surface of lakes and rivers as heights above sea level. Up to this
// height a cell may still be sea, drying at low tide; above it, it is inland
// water or land, and its depth is unknown.
const DRYING = 5; // metres

// What a pixel shows
const NONE = 0, DEEP = 1, SHALLOW = 2, INLAND = 3;

// A style for EMODnet's map service that paints water deeper than `minimum`
// blue, anything shallower up to the drying height red, and inland heights
// green; where it has no data, the picture is clear
function maskStyle(minimum) {
  const entry = (color, elevation) => `<ColorMapEntry color="${color}" quantity="${elevation}"/>`;
  return (
    '<StyledLayerDescriptor version="1.0.0" xmlns="http://www.opengis.net/sld"><NamedLayer>' +
    `<Name>${LAYER}</Name><UserStyle><FeatureTypeStyle><Rule><RasterSymbolizer>` +
    '<ColorMap type="intervals">' +
    entry("#0000ff", -minimum) + entry("#ff0000", DRYING) + entry("#00ff00", 100000) +
    "</ColorMap></RasterSymbolizer></Rule></FeatureTypeStyle></UserStyle></NamedLayer></StyledLayerDescriptor>"
  );
}

function emodnetPixel(pixels, at) {
  if (pixels[at + 3] < 128) return NONE;
  if (pixels[at + 1] > pixels[at] && pixels[at + 1] > pixels[at + 2]) return INLAND;
  return pixels[at] > pixels[at + 2] ? SHALLOW : DEEP;
}

// NOAA's service paints in shades of grey instead: dark where deep enough,
// mid grey where shallower, light inland
const GREYS = [64, 128, 255];
function noaaRule(minimum) {
  return JSON.stringify({
    rasterFunction: "Remap",
    rasterFunctionArguments: { InputRanges: [-20000, -minimum, -minimum, DRYING, DRYING, 100000], OutputValues: GREYS },
    outputPixelType: "U8",
  });
}

function noaaPixel(pixels, at) {
  if (pixels[at + 3] < 128) return NONE;
  return pixels[at] < 96 ? DEEP : pixels[at] < 192 ? SHALLOW : INLAND;
}

// Reads a picture into three masks over a grid `nx` cells wide and `ny` high,
// row by row from the south: `shallow` marks cells with any shallow pixel,
// `inland` cells mostly inland, where the depth is unknown (a cell on the
// coast is partly inland from the land beside it), and `known` cells with any
// data. The picture starts in the north and has `fine` pixels to a cell each
// way; `pixel` tells what each shows, as `emodnetPixel` for a picture in
// `maskStyle`. Returns nothing if the picture holds no data at all.
export function readMask(pixels, nx, ny, fine, pixel = emodnetPixel) {
  const width = nx * fine, shallow = new Uint8Array(nx * ny), green = new Uint16Array(nx * ny);
  const known = new Uint8Array(nx * ny);
  let any = false;
  for (let y = 0; y < ny * fine; y++) {
    const row = ny - 1 - Math.floor(y / fine);
    for (let x = 0; x < width; x++) {
      const shows = pixel(pixels, (y * width + x) * 4);
      if (shows === NONE) continue;
      any = true;
      const cell = row * nx + Math.floor(x / fine);
      known[cell] = 1;
      if (shows === INLAND) green[cell]++;
      else if (shows === SHALLOW) shallow[cell] = 1;
    }
  }
  const inland = green.map((count) => (count * 2 > fine * fine ? 1 : 0));
  return any ? { shallow, inland: Uint8Array.from(inland), known } : null;
}

// The address of a tile of a depth chart from NOAA's mosaic, for a map in
// web Mercator: 256 pixels square, the depths in `colors` that run evenly
// between the depths in `steps`, from the shallowest, and the land left clear
export function chartTile({ x, y, z }, colors, steps) {
  const half = 20037508.342789244, size = (2 * half) / 2 ** z; // metres
  const bbox = [-half + x * size, half - (y + 1) * size, -half + (x + 1) * size, half - y * size];
  chartRule ??= paintRule(colors, steps);
  const query = new URLSearchParams({
    bbox: bbox.join(),
    bboxSR: 3857,
    imageSR: 3857,
    size: "256,256",
    format: "png32",
    transparent: true,
    renderingRule: chartRule,
    f: "image",
  });
  return `${NOAA}?${query}`;
}

let chartRule = null;

// Paints depths in bands, four between each two steps, in colours blended
// between theirs, and below the last step in its colour
function paintRule(colors, steps) {
  const rgb = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const ranges = [], colormap = [];
  steps.slice(1).forEach((deeper, i) => {
    for (let part = 0; part < 4; part++) {
      const from = steps[i] + ((deeper - steps[i]) * part) / 4, to = steps[i] + ((deeper - steps[i]) * (part + 1)) / 4;
      const blend = (part + 0.5) / 4, [a, b] = [rgb(colors[i]), rgb(colors[i + 1])];
      ranges.push(-to, -from);
      colormap.push([colormap.length + 1, ...a.map((value, k) => Math.round(value + (b[k] - value) * blend))]);
    }
  });
  ranges.push(-12000, -steps.at(-1));
  colormap.push([colormap.length + 1, ...rgb(colors.at(-1))]);
  return JSON.stringify({
    rasterFunction: "Colormap",
    rasterFunctionArguments: {
      Colormap: colormap,
      Raster: {
        rasterFunction: "Remap",
        rasterFunctionArguments: {
          InputRanges: ranges,
          OutputValues: colormap.map(([value]) => value),
          NoDataRanges: [0, 10000],
        },
        outputPixelType: "U8",
      },
    },
  });
}

// The depth of the water in metres at each of some `[lat, lon]` points, from
// NOAA's mosaic: nil on land, and null where it has no data
export async function depthsAt(points) {
  const query = new URLSearchParams({
    geometry: JSON.stringify({
      points: points.map(([lat, lon]) => [Number(lon.toFixed(5)), Number(lat.toFixed(5))]),
      spatialReference: { wkid: 4326 },
    }),
    geometryType: "esriGeometryMultipoint",
    returnFirstValueOnly: true,
    f: "json",
  });
  let samples;
  try {
    const response = await fetch(`${NOAA.replace(/exportImage$/, "getSamples")}?${query}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    ({ samples } = await response.json());
  } catch {
    // (told below)
  }
  if (!Array.isArray(samples)) throw new DepthError("Could not load the depth data.");
  const depths = new Array(points.length).fill(null);
  for (const { locationId, value } of samples) {
    const elevation = Number(value);
    if (value !== "NoData" && Number.isFinite(elevation)) depths[locationId] = Math.max(-elevation, 0);
  }
  return depths;
}

// Which cells of the grid `lats` x `lons` are shallower than `minimum` metres
// anywhere inside them, as `readMask` gives them: the land along the coast is
// marked too, inland water and land are not. Both axes are evenly spaced.
//
// The `source` is "noaa", quick and everywhere; "emodnet", finer but slower,
// with `known` marking the cells it has data for, or nothing at all where it
// has none; or "best", EMODnet where it has data and NOAA for the rest.
//
// The services paint the picture, several pixels to a cell, so that a shoal
// smaller than a cell still marks it.
export function shallowMask(lons, lats, minimum, source = "best") {
  const key = [lons[0], lons.at(-1), lons.length, lats[0], lats.at(-1), lats.length, minimum, source].join();
  if (!masks.has(key)) {
    if (masks.size >= 40) masks.delete(masks.keys().next().value);
    masks.set(key, load(lons, lats, minimum, source));
    masks.get(key).catch(() => masks.delete(key)); // let a failure be retried
  }
  // A copy, since the caller may go on to change it
  return masks.get(key).then((mask) => mask && { ...mask, shallow: mask.shallow.slice() });
}

const masks = new Map(); // the last few masks asked for
let emodnetQueue = Promise.resolve(); // settles when EMODnet is free to be asked again

async function load(lons, lats, minimum, source) {
  const nx = lons.length, ny = lats.length;
  const dLon = lons[1] - lons[0], dLat = lats[1] - lats[0];
  const box = [lons[0] - dLon / 2, lats[0] - dLat / 2, lons[nx - 1] + dLon / 2, lats[ny - 1] + dLat / 2];
  // Pixels to a cell: enough to see every point of the finer grid, no more,
  // since the services take longer the larger the picture
  const fine = Math.max(1, Math.min(Math.ceil((dLat * 111320) / GRID_METRES), Math.floor(MAX_PIXELS / Math.max(nx, ny))));
  const width = nx * fine, height = ny * fine;

  let mask = null;
  const [west, south, east, north] = EMODNET_BOX;
  if (source !== "noaa" && box[0] < east && box[2] > west && box[1] < north && box[3] > south) {
    const query = new URLSearchParams({
      service: "WMS",
      version: "1.1.1",
      request: "GetMap",
      layers: LAYER,
      styles: "",
      srs: "EPSG:4326",
      bbox: box.join(),
      width,
      height,
      format: "image/png",
      transparent: true,
      sld_body: maskStyle(minimum),
    });
    // One picture at a time, since EMODnet turns away several asked for at
    // once, and asked only once: NOAA's depths are there to fall back on
    const turn = emodnetQueue.then(() => picture(`${EMODNET}?${query}`, width, height, 0, EMODNET_TIMEOUT_MS));
    emodnetQueue = turn.catch(() => {});
    const read = turn.then((pixels) => readMask(pixels, nx, ny, fine));
    mask = await (source === "emodnet" ? read : read.catch(() => null));
  }
  if (source === "emodnet" || (mask && mask.known.every(Boolean))) return mask;
  const query = new URLSearchParams({
    bbox: box.join(),
    bboxSR: 4326,
    imageSR: 4326,
    size: [width, height].join(),
    format: "png",
    pixelType: "U8",
    interpolation: "RSP_NearestNeighbor",
    renderingRule: noaaRule(minimum),
    f: "image",
  });
  const world = await picture(`${NOAA}?${query}`, width, height, RETRIES)
    .then((pixels) => readMask(pixels, nx, ny, fine, noaaPixel), () => null);
  if (!world) {
    if (mask) return mask; // the rest counts as deep enough
    throw new DepthError("Could not load the depth data.");
  }
  if (!mask) return world;
  mask.known.forEach((known, cell) => {
    if (known) return;
    mask.shallow[cell] = world.shallow[cell];
    mask.inland[cell] = world.inland[cell];
  });
  return mask;
}

// The pixels of a picture `width` by `height` from a map service, asked for
// again up to `retries` times when the service is busy
async function picture(address, width, height, retries, timeout = TIMEOUT_MS) {
  let bitmap;
  for (let attempt = 0; !bitmap; attempt++) {
    try {
      const response = await fetch(address, { signal: AbortSignal.timeout(timeout) });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) throw new Error();
      bitmap = await createImageBitmap(await response.blob(), { colorSpaceConversion: "none" });
    } catch {
      if (attempt === retries) throw new DepthError("Could not load the depth data.");
      await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0);
  return context.getImageData(0, 0, width, height).data;
}
