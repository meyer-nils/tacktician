# Tacktician

A static site: plain HTML, CSS and JavaScript modules in `site/`, no build step
and no dependencies to install. Everything, routing included, runs in the
browser. Leaflet, its one library, is kept in `site/vendor/leaflet/` (1.9.4,
as published, with its licence): no page loads code from another server.

## Run it locally

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory site
```

Then open <http://127.0.0.1:8000>. After changing a file, reload with a hard
refresh (Cmd+Shift+R) so the browser does not keep the old module.

- Tests: <http://127.0.0.1:8000/tests/>. The page title turns to PASSED or
  FAILED. `python3 scripts/run_tests.py` runs them in headless Chrome and
  exits 1 unless all pass, as the deploy does first; it needs Chrome, which
  this Mac does not have.
- Benchmark: <http://127.0.0.1:8000/tests/bench.html> plans some thirty
  passages and compares them with the quickest possible.

## Data and deployment

- `python3 scripts/build_boats.py` rebuilds `site/data/` from `boats.json`.
- `uv run scripts/build_mesh.py` builds the mesh the router plans on into
  `site/data/mesh/`: land from OpenStreetMap's land polygons, breakwaters and
  groynes and, for the channels, fairways and the rivers and canals for ships
  (through Overpass), and depths from EMODnet, downloaded to
  `~/.cache/tacktician` (see the script's docstring), and the areas at sea its
  cells are in: wind farms and offshore installations from EMODnet Human
  Activities, anchorages, restricted areas and fish farms from OpenStreetMap's
  sea marks, and a few national parks (through Overpass, which is often busy).
  `uv sync` sets up its environment in `.venv`. `site/tests/mesh.html` draws
  the mesh over the map; a click there tells what a cell is.
- `uv run scripts/build_links.py` builds the mesh's coarse level from the mesh,
  into `site/data/mesh/links.bin`: which waters join, for planning passages of
  more than 200 miles. Run it after `build_mesh.py`; it takes two minutes.
- Every push to `main` runs the tests in headless Chrome and, if they pass,
  publishes `site/` to GitHub Pages at <https://tacktician.app>.

## Releases

- A change a user would notice: an entry under "Unreleased" in
  `CHANGELOG.md`, under Added, Changed or Fixed, one or two sentences.
- To release: rename "Unreleased" to `Version X.Y.Z - Month D YYYY` and start
  a new empty "Unreleased" over it, show `vX.Y.Z` in `site/index.html` (the
  link and its text), commit, and push a tag `vX.Y.Z`.
  `.github/workflows/release.yml` then creates the GitHub release from that
  section; it fails if the section is missing or the page shows another
  version.

## Live services

The page fetches from Open-Meteo (wind, its ensembles, and currents with the
waves, the wind's sea and the swell apart, in the same request), OpenFreeMap (coastline, for the wind's animation),
EMODnet and NOAA (the depth chart on the map when zoomed out: zoomed in it is
the mesh, as are the depths along a route), Photon (place search), and OpenStreetMap and OpenSeaMap tiles. The
router itself needs none of them but the forecast: it plans on the mesh in
`site/data/mesh/`, and only where the mesh reaches. Open-Meteo's free quota is
600 points a minute, 5,000 an hour and 10,000 a day per network, so repeated
automated test runs can exhaust it for hours; an ensemble counts every one of
its thirty to fifty forecasts. Prefer standing in for the forecast when
testing many routes.

The areas of the regional wind models in `site/wind.js` were measured against
Open-Meteo in December 2026, by asking each model alone for single points: it
answers "No data is available for this location" outside its area.
