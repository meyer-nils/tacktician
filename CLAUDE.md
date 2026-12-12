# Tacktician

A static site: plain HTML, CSS and JavaScript modules in `site/`, no build step
and no dependencies to install. Everything, routing included, runs in the
browser.

## Run it locally

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory site
```

Then open <http://127.0.0.1:8000>. After changing a file, reload with a hard
refresh (Cmd+Shift+R) so the browser does not keep the old module.

- Tests: <http://127.0.0.1:8000/tests/>. The page title turns to PASSED or
  FAILED.
- Benchmark: <http://127.0.0.1:8000/tests/bench.html> plans about a hundred
  passages and compares them with the quickest possible.

## Data and deployment

- `python3 scripts/build_boats.py` rebuilds `site/data/` from `boats.json`.
- Every push to `main` publishes `site/` to GitHub Pages at
  <https://tacktician.app>.

## Live services

The page fetches from Open-Meteo (wind, its ensembles, and currents),
OpenFreeMap (coastline), EMODnet and NOAA (depth: pictures of the shallows, the
chart, and the depths along a route), Photon (place search), and OpenStreetMap
and OpenSeaMap tiles. Open-Meteo's free quota is 600 points a minute, 5,000 an
hour and 10,000 a day per network, so repeated automated test runs can exhaust
it for hours; an ensemble counts every one of its thirty to fifty forecasts.
Prefer standing in for the forecast when testing many routes.

The areas of the regional wind models in `site/wind.js` were measured against
Open-Meteo in December 2026, by asking each model alone for single points: it
answers "No data is available for this location" outside its area.
