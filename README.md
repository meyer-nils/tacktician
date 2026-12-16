# <img src="site/logo.svg" alt="" width="32" align="top"> Tacktician

Tacktician finds the quickest passage for a sailboat from a wind and current
forecast and the boat's polar chart. Land, shallow water and the no-go zone are
hard limits, so the route can actually be sailed, tacks and all.

**Try it: <https://tacktician.app>**

![](screenshot.png)

> [!WARNING]
> This is experimental software. Do not use it for navigation.

## Use it

- **Set the passage** by clicking the map, dragging the pins, or searching for a
  marina, bay or island beside A or B. The + adds up to five waypoints.
- **Pick a boat** from about 7,400 ORC certificates, and a departure within the
  next seven days. **Best departure** tries leaving every three hours, up to twelve
  earlier or later, and shows each passage on the map, the quickest highlighted:
  point at one to see when it leaves, click it to leave then.
- **Choose the wind model:** Open-Meteo's own choice, ECMWF, GFS, ICON or UKMO
  anywhere, and AROME, HARMONIE or MET Nordic where they reach the whole
  passage, for the two days they run.
- **Set the options** behind the gear beside the boat: the seconds a tack or
  gybe costs, the least depth to sail in, which starts at what the boat draws,
  and how hard the boat is sailed, as a share of its polar's speeds. In a wind
  lighter than you choose, the boat motors, at a speed that starts at three
  quarters of its hull speed, and sails again once the wind is back to hold
  for an hour; it may always motor within half a mile of A and B, in and out
  of harbour. The map shows those stretches dashed. To keep out of heavy
  weather, the route meets no more wind and waves than you allow, 35 knots and
  5 m unless you change it: it goes round them where it can, but does not wait
  for them to pass.
- **Play the passage back** on the timeline, or **download it as GPX**. A
  switch there sets what the map and the chart over the timeline show: the
  wind, the current, the waves (their height, and how they meet the boat), the
  depth with the sea bed under the route, or the daylight. On a wide screen
  (not on a phone) the Instruments at the foot of the left column read as the
  boat's would at the moment played: its speeds, heading and course, the true
  and apparent wind, the current, the waves and the depth, and its point of
  sail on the polar.
- **Ask for the ensemble** to see how sure the route is: ten forecasts of the
  model's ensemble are routed between the same points, and their routes and
  arrivals shown with the route's own.

The route is on show within a few seconds, a bar under the status showing how
far the search has come, and is then polished. Routes can be planned in the
seas of Europe, from 36° W to 43° E and 15° N to 85° N: where Tacktician has
its own map of coast and depth.

## How it works

Everything runs in the browser: [site/](site/) is plain HTML, CSS and
JavaScript modules with no build step. The router plans on a mesh of land and
depth ([mesh.js](site/mesh.js)), built beforehand from OpenStreetMap's
coastline and EMODnet's depths: the cells of a quadtree, some 40 metres across
along the coast and up to 20 miles at sea. It runs A* over those cells
([meshroute.js](site/meshroute.js)) with 80 headings from each, timing every
leg with the wind when the boat sets out and the current halfway along. A
current across the course makes the boat point up to hold it, so a cross tide
can rule out one tack. The route found is then polished off the search's
headings ([router.js](site/router.js)). A passage of more than 200 miles is
planned with the mesh fine only round its ends and along the shortest way by
water between them, which a coarse level of the mesh tells.

An ensemble is run on a coarser grid than the forecast, so its forecasts are
not routed as they are: each changes the forecast the route was planned with by
as much as it differs from the ensemble's unperturbed one
([wind.js](site/wind.js)).

**Limits:** water whose depth is not known is not sailed, so a harbour behind
a channel the depth data does not show may be out of reach, and the route ends
at the nearest water it can. Rivers and lakes count as land. The depth grid
(about 115 m) misses single rocks and knows nothing of the tide; the current
forecast misses the strongest streams round headlands. A route may pass
within a cell, some 40 metres, of the charted coast. Waves and traffic are not
considered.

## Develop

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory site
```

Open <http://127.0.0.1:8000>. The tests run at `/tests/`, or in headless
Chrome with `python3 scripts/run_tests.py`; the benchmark at
`/tests/bench.html` plans some thirty passages and compares them with the
quickest possible. `python3 scripts/build_boats.py` rebuilds the boat data from
`boats.json`; `uv run scripts/build_mesh.py` and then
`uv run scripts/build_links.py` rebuild the mesh (see their docstrings for the
data they need). Every push to `main` runs the tests and, if they pass,
publishes the site to GitHub Pages.

## Data

- **Polars:** ORC certificates collected by
  [jieter/orc-data](https://github.com/jieter/orc-data) (MIT, © Jan Pieter
  Waagmeester; notice kept in `site/data/LICENSE-orc-data.txt`)
- **Wind, current and waves:** [Open-Meteo](https://open-meteo.com) (CC BY 4.0; the
  free API is for non-commercial use), with the models and ensembles of ECMWF,
  NOAA, DWD, the UK Met Office, Météo-France, KNMI and MET Norway
- **Depth:** [EMODnet Bathymetry](https://emodnet.ec.europa.eu/en/bathymetry)
  (CC BY 4.0) and [NOAA NCEI](https://www.ncei.noaa.gov/products/etopo-global-relief-model)
  ETOPO 2022 and DEM global mosaic (public domain)
- **Coastline:** for the router's mesh, OpenStreetMap's
  [land polygons](https://osmdata.openstreetmap.de/data/land-polygons.html),
  © OpenStreetMap contributors (ODbL), with EMODnet's depths; for the wind's
  animation, [OpenFreeMap](https://openfreemap.org) © OpenMapTiles, data ©
  OpenStreetMap contributors (ODbL)
- **Map, sea marks and place search:** © OpenStreetMap contributors (ODbL),
  [OpenSeaMap](https://www.openseamap.org), [Photon](https://photon.komoot.io)
  by komoot
- **Map:** [Leaflet](https://leafletjs.com) 1.9.4 (BSD 2-Clause), kept in
  [site/vendor/leaflet/](site/vendor/leaflet/) with its licence
- **Inspiration:** [Sailboat route optimisation in Matlab](https://www.linkedin.com/pulse/sailboat-route-optimisation-algorithm-pedro-mendes-costa/)

## License

MIT, see [LICENSE](LICENSE). The data comes from the sources above, each under
its own terms.
