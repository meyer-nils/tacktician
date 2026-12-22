# <img src="site/logo.svg" alt="" width="32" align="top"> Tacktician

**Free weather routing for sailboats, in the browser.** Tacktician works out
the quickest passage for your boat, combining the latest forecasts of wind and
current with the boat's own polar. Land, shallow water and the no-go zone are
hard limits, so the route it finds is one you can actually sail, every tack
included. It is free, with no account to create or software to install.

**Try it: <https://tacktician.app>**

> [!WARNING]
> **Experimental software.** Tacktician is a planning aid, so do not rely on
> it alone for navigation: check its routes against a chart, a pilot book and
> your own judgement.

## Planning a passage

Set your start and destination on the map, or search for a marina, bay or
island by name. You can add up to five waypoints along the way. Then choose
your boat from some 7,400 ORC certificates and pick a time to leave.
Tacktician chooses a suitable wind model for the area, or you can pick one
yourself.

<p align="center"><img src="site/about-panel.png" width="372" alt="The planning panel: ACI Marina Rovinj as the start and ACI Marina Pula as the end, the wind model, the departure on Sunday at 10 AM over a chart of the wind in the days ahead, and the boat, a First 40.7"></p>

In the settings, you can tell Tacktician more about how you sail: how long a
tack takes you, how much water the boat needs, when you would rather motor,
and how much wind and sea you are prepared to meet. The route avoids heavy
weather where it can, and keeps clear of the areas you choose, such as wind
farms and restricted zones.

<p align="center"><img src="site/about-settings.png" width="372" alt="The route settings: time lost per tack, minimum depth, when to motor and how fast, the most wind and highest waves, the areas to keep out of, and the boat's performance as a share of its polar"></p>

## Reading the route

Once the route is planned, play the passage on the timeline to see where the
boat will be and what it will meet: the map can show the wind, the waves, the
current and more along the way. On a larger screen, instruments show what the
boat's own would read at each moment.

Among the passage's figures is its comfort, as a range from its worst moment
to its best. It rates the wind you feel on board and the waves, by how high
they are for a boat of your length, how steep they are and where they come
from. At 100 % the wind is light and the sea flat. Choose Comfort on the
timeline to see where along the passage it is easy and where it is hard, on
the route and in a chart, with the waves' crests on the map under it. The
route is still the quickest one, and the comfort tells you how it will feel.

<p align="center"><img src="site/about-timeline.png" width="816" alt="The timeline: the passage played to mid-way, with what the map shows, the buttons for best departure, ensemble, GPX and share, and the passage's duration, arrival, distance, wind, waves and tacks"></p>

<p align="center"><img src="site/about-instruments.png" width="372" alt="The instruments mid-passage: speed, heading, true and apparent wind, current, waves and depth, with the boat's point of sail marked on its polar"></p>

Not sure when to leave? **Best departure** plans the same passage leaving
every three hours, up to twelve hours earlier or later, and highlights the
quickest and the most comfortable. Point at any of the routes to see when it
leaves and arrives and how comfortable it is, and click it to make that your
departure.

<p align="center"><img src="site/about-best-departure.jpg" width="845" alt="Best departure on the map: the routes of the other departures in grey, and the quickest in blue, its tooltip saying it leaves on Sunday at 7 AM and takes 3 hours 16 minutes"></p>

**Ensemble** plans the route with ten slightly different versions of the
forecast, so you can see how much it depends on the weather turning out as
predicted. A boat sails each of them along the timeline, and pointing at a
route tells you when it arrives.

<p align="center"><img src="site/about-ensemble.jpg" width="546" alt="The ensemble on the map: ten routes in grey around the planned one, a small boat on each, and a tooltip on one saying it arrives on Sunday at 1:22 PM"></p>

When you are happy with the route, download it for your chart plotter, or
share a link that plans the same passage with the latest forecast.

## Where it works

Tacktician covers the seas of Europe, from the Mediterranean and the Atlantic
coasts to the North Sea and the Baltic, using its own map of the coast and the
depth of the water. Longer offshore passages work too.

## How it works

Everything runs in the browser: [site/](site/) is plain HTML, CSS and
JavaScript modules with no build step. The routing runs in a web worker
([worker.js](site/worker.js)), so the map stays responsive while it searches.

The router plans on a precomputed mesh of land and depth
([mesh.js](site/mesh.js)). [build_mesh.py](scripts/build_mesh.py) builds it
from OpenStreetMap's land polygons, breakwaters and groynes and EMODnet's
bathymetry as a quadtree on the Web Mercator map, one file per map tile in
[site/data/mesh/](site/data/mesh/). Along OpenStreetMap's fairways, and the
rivers and canals it maps for ships, the mesh keeps the depths fine, so that a
marked channel through shoals stays open.
Its cells are some 40 metres across along the coast and over changing depths,
half that round rocks, breakwaters and narrow entrances, and grow to about 20
miles at sea. Each cell also records the areas at sea it
lies in, such as wind farms or restricted zones, so the route can keep out of
them.

The search ([meshroute.js](site/meshroute.js)) is A* over the cells of water
deep enough for the boat. From each cell, legs run in 80 directions to cells up
to five of its sides away, each checked to be clear all the way. Every leg is
timed with the forecast wind and current from Open-Meteo
([wind.js](site/wind.js)) and the boat's ORC polar ([polar.js](site/polar.js)),
while the helm in [router.js](site/router.js) points the boat up to hold its
course against the current. The no-go zone is never sailed, and every tack
costs the time set for it. Finally, [router.js](site/router.js) polishes the
route, straightening its corners wherever that makes it quicker.

Passages of more than 200 miles also use a coarse level of the mesh,
`site/data/mesh/links.bin`, which [build_links.py](scripts/build_links.py)
builds to record which waters join. The router first finds the shortest way by
water on it, then plans in full detail around both ends and along a corridor
that follows that way.

![The quadtree mesh around a coast and an island, the search beating up past the island with a fan of legs from one cell, and the polished route](site/router.svg)

## Limits

Tacktician only sails where it knows the depth, so it may not reach a harbour
behind a narrow channel, and it does not go up rivers or onto lakes. Its depth
data can miss single rocks and leaves out the tide, and the current forecast
misses the strongest streams around headlands. Routes can also pass close to
the coast, so check them against a chart.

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

The site credits these on its [Data sources](https://tacktician.app/data.html)
page (`site/data.html`), which the map's credit line links to. Keep the two in
step.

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
- **Coastline:** for the router's mesh, OpenStreetMap's
  [land polygons](https://osmdata.openstreetmap.de/data/land-polygons.html)
  and its breakwaters, groynes, fairways and waterways for ships,
  © OpenStreetMap contributors (ODbL), with
  EMODnet's depths; for the wind's animation,
  [OpenFreeMap](https://openfreemap.org) © OpenMapTiles, data © OpenStreetMap
  contributors (ODbL)
- **Map, sea marks and place search:** © OpenStreetMap contributors (ODbL),
  [OpenSeaMap](https://www.openseamap.org), [Photon](https://photon.komoot.io)
  by komoot
- **Map:** [Leaflet](https://leafletjs.com) 1.9.4 (BSD 2-Clause), kept in
  [site/vendor/leaflet/](site/vendor/leaflet/) with its licence
- **Inspiration:** [Sailboat route optimisation in Matlab](https://www.linkedin.com/pulse/sailboat-route-optimisation-algorithm-pedro-mendes-costa/)

## License

MIT, see [LICENSE](LICENSE). The data comes from the sources above, each under
its own terms.
