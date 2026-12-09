// Water depth of the European seas, from the EMODnet Bathymetry grid.
//
// The grid has a point about every 115 m. Its map service draws it in whatever
// colours a request asks for, so the page never handles the depths themselves:
// to find shallow water it asks for a picture with the shallows painted red.

const SERVICE = "https://ows.emodnet-bathymetry.eu/wms";
export const COVERAGE = [-70.5, 11, 43, 90]; // west, south, east, north of the grid
const LAYER = "emodnet:mean";
const MAX_PIXELS = 1024; // the most asked of the service along one side
const TIMEOUT_MS = 20000;
const GRID_METRES = 115; // spacing of the depth grid
const RETRIES = 2;

export class DepthError extends Error {}

// The grid gives elevations: depths at sea as negative numbers, and the land
// and the surface of lakes and rivers as heights above sea level. Up to this
// height a cell may still be sea, drying at low tide; above it, it is inland
// water or land, and its depth is unknown.
const DRYING = 5; // metres

// A style for the map service that paints water deeper than `minimum` blue,
// anything shallower up to the drying height red, and inland heights green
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

// Reads a picture painted in `maskStyle` into two masks over a grid `nx`
// cells wide and `ny` high, row by row from the south: `shallow` marks cells
// with any red pixel, `inland` cells mostly green, where the depth is unknown
// (a cell on the coast is partly green from the land beside it). The picture starts in the north and has `fine` pixels to a cell
// each way; clear pixels have no data. Returns nothing if the picture holds no
// data at all.
export function readMask(pixels, nx, ny, fine) {
  const width = nx * fine, shallow = new Uint8Array(nx * ny), green = new Uint16Array(nx * ny);
  let known = false;
  for (let y = 0; y < ny * fine; y++) {
    const row = ny - 1 - Math.floor(y / fine);
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      if (pixels[at + 3] < 128) continue;
      known = true;
      const cell = row * nx + Math.floor(x / fine);
      if (pixels[at + 1] > pixels[at] && pixels[at + 1] > pixels[at + 2]) green[cell]++;
      else if (pixels[at] > pixels[at + 2]) shallow[cell] = 1;
    }
  }
  const inland = green.map((count) => (count * 2 > fine * fine ? 1 : 0));
  return known ? { shallow, inland: Uint8Array.from(inland) } : null;
}

// Which cells of the grid `lats` x `lons` are shallower than `minimum` metres
// anywhere inside them, as `readMask` gives them: the land along the coast is
// marked too, inland water and land are not. Cells without data count as deep
// enough. Both axes are evenly spaced.
//
// The service paints the picture, several pixels to a cell, so that a shoal smaller than a cell still marks it.
export function shallowMask(lons, lats, minimum) {
  const key = [lons[0], lons.at(-1), lons.length, lats[0], lats.at(-1), lats.length, minimum].join();
  if (!masks.has(key)) {
    if (masks.size >= 8) masks.delete(masks.keys().next().value);
    masks.set(key, load(lons, lats, minimum));
    masks.get(key).catch(() => masks.delete(key)); // let a failure be retried
  }
  // A copy, since the caller may go on to change it
  return masks.get(key).then(({ shallow, inland }) => ({ shallow: shallow.slice(), inland }));
}

const masks = new Map(); // the last few masks asked for

async function load(lons, lats, minimum) {
  const nx = lons.length, ny = lats.length;
  const dLon = lons[1] - lons[0], dLat = lats[1] - lats[0];
  // Pixels to a cell: enough to see every point of the depth grid, no more,
  // since the service takes longer the larger the picture
  const fine = Math.max(1, Math.min(Math.ceil((dLat * 111320) / GRID_METRES), Math.floor(MAX_PIXELS / Math.max(nx, ny))));
  const query = new URLSearchParams({
    service: "WMS",
    version: "1.1.1",
    request: "GetMap",
    layers: LAYER,
    styles: "",
    srs: "EPSG:4326",
    bbox: [lons[0] - dLon / 2, lats[0] - dLat / 2, lons[nx - 1] + dLon / 2, lats[ny - 1] + dLat / 2].join(),
    width: nx * fine,
    height: ny * fine,
    format: "image/png",
    transparent: true,
    sld_body: maskStyle(minimum),
  });
  // The service now and then refuses a request when busy, so ask again
  let picture;
  for (let attempt = 0; !picture; attempt++) {
    try {
      const response = await fetch(`${SERVICE}?${query}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) throw new Error();
      picture = await createImageBitmap(await response.blob());
    } catch {
      if (attempt === RETRIES) throw new DepthError("Could not load the depth data.");
      await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = nx * fine;
  canvas.height = ny * fine;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(picture, 0, 0);
  const mask = readMask(context.getImageData(0, 0, canvas.width, canvas.height).data, nx, ny, fine);
  if (!mask) throw new DepthError("There is no depth data for this area.");
  return mask;
}
