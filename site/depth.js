// Water depth for the map: a chart of the depths, and the depth at points
// along a route, from NOAA's global mosaic of depth models. Its grid is ETOPO
// 2022, a point about every 450 m, with finer surveys along some coasts, those
// of the United States above all. (The router has its own depths, in the mesh.)

const NOAA = "https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_global_mosaic/ImageServer/exportImage";
const TIMEOUT_MS = 20000;

export class DepthError extends Error {}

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
