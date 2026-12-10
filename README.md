# <img src="site/logo.svg" alt="" width="32" align="top"> Tacktician

Optimal route planning for sailboats is a challenging task: the boat's speed
depends on the wind and on the course, and both change along the way.
Tacktician finds the quickest passage between two points from a wind forecast
and the boat's polar chart. Land and the boat's no-go zone are hard
constraints, so the route returned is one that can actually be sailed - tacks
and all.

**Try it: <https://tacktician.app>**

![](screenshot.png)

> [!WARNING]
> This is experimental software. Do not use it for navigation.

## Use it

- **Set the passage** by clicking the map, dragging the pins A and B, or
  searching for a marina, bay or island by name.
- **Add waypoints**, up to five, with the + beside B: the route passes through
  each, leg after leg.
- **Pick a boat** from about 7,400 ORC certificates by type, name or sail number.
- **Pick a departure** within the next seven days; the wind and the currents,
  tides included, come from the live [Open-Meteo](https://open-meteo.com)
  forecasts.
- **Play the passage back** on the timeline, with the wind as it shifts and the
  boat's point of sail on its polar diagram.
- **Download it as GPX**: a route with a waypoint at each tack and gybe for a
  chartplotter, and a track of the whole passage with the time due at each
  point.

The route is planned again whenever something changes. Two options shape it:

- **Tack:** the seconds lost in each tack or gybe, which keeps the route from
  zigzagging for no gain.
- **Depth:** the least depth of water to sail in; left empty, any.

Routes can be planned anywhere between 85° S and 85° N. The depth comes from a
coarser grid that covers the world and a finer one of the European seas.

A route is on show within a second or two and then made better in steps, which
the line under the options names as they run: the depth limit is applied, the
tacks are polished, the stretches near the coast are checked up close, and in
the European seas the route is last held against the finer depths.

The animation on the map shows the wind, or with the switch at the top right
the currents. A second switch adds a depth chart; sea marks from OpenSeaMap
are always shown.

## How it works

Everything runs in the browser; the site in [site/](site/) is plain HTML, CSS
and JavaScript modules with no build step.

| Module | |
| --- | --- |
| [site/polar.js](site/polar.js) | Boat speed for any wind speed and angle, from the ORC velocity prediction |
| [site/wind.js](site/wind.js) | Wind and current forecasts from Open-Meteo |
| [site/land.js](site/land.js) | Land mask from the water polygons of [OpenFreeMap](https://openfreemap.org) vector tiles |
| [site/depth.js](site/depth.js) | Water depth from the [EMODnet](https://emodnet.ec.europa.eu/en/bathymetry) grid in the European seas and [NOAA's](https://www.ncei.noaa.gov/products/etopo-global-relief-model) global mosaic elsewhere |
| [site/router.js](site/router.js) | The search for the quickest route |
| [site/coast.js](site/coast.js) | A close look at the stretches near the coast, to keep the route off land the grid missed |
| [site/app.js](site/app.js) | The map and the controls |

The router lays a grid of about 100,000 cells over the region around the direct
line and runs A* over it. From each cell the boat can take one of 80 headings;
a leg that crosses land, or that points closer to the wind than the boat can
sail, is not an edge of the graph, nor is one that the wind shifts into the
no-go zone before it ends. The time a leg takes comes from the polar and the
wind at the moment the boat sets out on it, and the current as it is halfway
along, so the route follows the weather and the tide as they develop. A current
along the course adds to the boat's speed or takes from it; across it, the boat
points up into the current to hold its course, and its speed comes from the
polar where it points. So a cross tide can make a beat impossible on one tack,
and a current on the lee bow can lift the boat closer to the wind than it can
point.

The grid's headings only come close to the boat's best angle to the wind, so
once the route is on show it is polished. Legs that run on in one direction are
joined into straight stretches, and the tacks are moved, each a little at a
time, while that brings the boat in sooner. Each stretch is timed in pieces of
a cell, with the wind and current where and when each piece starts and ends.
The polished route replaces the first if it is quicker. Then the stretches near
the coast are looked at up close, on a fine grid of their own with the detailed
coastline, since a cell of a long passage's grid can hide a cape or a spit. A
stretch that runs aground there is planned again on that grid, with more room
round it if the way round lies further off.

The limits are real: the grid is coarse on a long passage (the cell size grows
with the distance) and narrow channels may close up on it. The depth grid of
the European seas has a point about every 115 m, so it shows shoals and
shelving coasts but not single rocks. Elsewhere the grid is ETOPO 2022, with a
point about every 450 m (finer along the coasts of the United States), so a
reef or a bank narrower than that can be missed. Neither knows the tide. A
route cannot cross the 180th meridian. The current forecast comes from an ocean
model with cells several kilometres wide, so it misses the strongest streams
in narrow races and around headlands. Waves and traffic are not considered at
all.

## Develop

Serve the site with any static file server and open <http://127.0.0.1:8000>:

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory site
```

The tests run in the browser, at <http://127.0.0.1:8000/tests/>. A benchmark
at <http://127.0.0.1:8000/tests/bench.html> checks the quality of the routes:
it plans about a hundred passages, on open water, round land and up to 300 nm
long, and compares them with the quickest possible, then sails each route again
through the same wind and current to check that it can be sailed in the time
the router gives.

`boats.json` is the full ORC database. The site loads a compact extract of it,
which this rebuilds:

```sh
python3 scripts/build_boats.py
```

Every push to `main` publishes [site/](site/) to GitHub Pages through the
workflow in [.github/workflows/pages.yml](.github/workflows/pages.yml).

## References

**Polar charts:** `boats.json` holds ORC certificates as collected by
https://github.com/jieter/orc-data (MIT license, © Jan Pieter Waagmeester); the
extract the site loads keeps that notice in `site/data/LICENSE-orc-data.txt`.

**Wind and current forecasts:** weather data by https://open-meteo.com (CC BY
4.0; the free API is for non-commercial use)

**Sea marks:** © OpenSeaMap contributors, https://www.openseamap.org

**Depth:** EMODnet Digital Bathymetry, EMODnet Bathymetry Consortium,
https://emodnet.ec.europa.eu/en/bathymetry (CC BY 4.0); outside its grid, NOAA
National Centers for Environmental Information, ETOPO 2022 and the DEM global
mosaic, https://www.ncei.noaa.gov/products/etopo-global-relief-model (public
domain)

**Coastline:** OpenFreeMap © OpenMapTiles, data from © OpenStreetMap
contributors (ODbL), https://openfreemap.org

**Base map:** © OpenStreetMap contributors (ODbL), standard tiles under the
OSM Foundation's tile usage policy

**Article on optimization in Matlab:**
https://www.linkedin.com/pulse/sailboat-route-optimisation-algorithm-pedro-mendes-costa/

## License

The code is under the MIT license, see [LICENSE](LICENSE). The data it uses
comes from the sources above, each under its own terms.
