# <img src="site/logo.svg" alt="" width="32" align="top"> Tacktician

Tacktician finds the quickest passage for a sailboat from a wind and current
forecast and the boat's polar chart. Land, shallow water and the no-go zone are
hard limits, so the route can actually be sailed, tacks and all.

**Try it: <https://tacktician.app>**

![](screenshot.png)

> [!WARNING]
> This is experimental software. Do not use it for navigation.

## Use it

- **Set the passage:** click the map, drag the pins, or search for a marina,
  bay or island. The + adds up to five waypoints.
- **Pick a boat** from about 7,400 ORC certificates, a departure within the
  next seven days, and the wind model: ECMWF, GFS, ICON or UKMO anywhere,
  AROME, HARMONIE or MET Nordic where they reach, or Open-Meteo's own choice.
- **The gear beside the boat** holds the rest: the time a tack costs, the
  least depth and the motoring speed (both from the boat), when to motor, how
  hard the boat is sailed, and the most wind and highest waves to meet (35
  knots and 5 m). The route goes round heavy weather where it can, but does
  not wait for it to pass.
- **Play the passage** on the timeline and choose what the map shows: the
  boat's speed, the wind, the current, the waves, the depth or the daylight.
  On a wide screen the Instruments read as the boat's would at that moment,
  its point of sail on the polar.
- **Best departure** routes leaving every three hours, up to twelve earlier or
  later; **Ensemble** routes ten of the model's ensemble forecasts, to show how
  sure the route is. **GPX** downloads the route, and **Share** gives a link
  that plans the same passage afresh.

Routes can be planned in the seas of Europe, from 36° W to 43° E and 15° N to
85° N, where Tacktician has its own map of coast and depth.

## How it works

Everything runs in the browser: [site/](site/) is plain HTML, CSS and
JavaScript modules with no build step. The router plans on a mesh of land and
depth ([mesh.js](site/mesh.js)), built beforehand from OpenStreetMap's
coastline and EMODnet's depths: a quadtree whose cells are some 40 metres
across along the coast and up to 20 miles at sea. It runs A* over those cells
([meshroute.js](site/meshroute.js)) with 80 headings from each, timing every
leg with the wind and the current, which the boat points up to hold. The route
found is then polished ([router.js](site/router.js)). A passage of more than
200 miles is planned finely only round its ends and along the shortest way by
water between them.

![The quadtree mesh round a coast and an island; the search beating up past the island, a fan of legs from one cell; the route polished](router.svg)

**Limits:** water whose depth is not known is not sailed, so a harbour behind
a channel the depth data does not show may be out of reach. Rivers and lakes
count as land. The depth grid (about 115 m) misses single rocks and knows
nothing of the tide; the current forecast misses the strongest streams round
headlands. A route may pass within some 40 metres of the charted coast.

## Develop

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory site
```

Open <http://127.0.0.1:8000>. The tests run at `/tests/`, or headless with
`python3 scripts/run_tests.py`; `/tests/bench.html` compares some thirty
planned passages with the quickest possible. `scripts/build_boats.py`,
`build_mesh.py` and `build_links.py` rebuild the data (see their docstrings).
Every push to `main` runs the tests and, if they pass, publishes the site.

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
- **Areas at sea:** wind farms and offshore installations from
  [EMODnet Human Activities](https://emodnet.ec.europa.eu/en/human-activities);
  anchorages, restricted areas, fish farms and a few national parks from
  OpenStreetMap (ODbL)
- **Shipping:** the vessel density of
  [EMODnet Human Activities](https://emodnet.ec.europa.eu/en/human-activities),
  mapped by Cogea from AIS data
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
