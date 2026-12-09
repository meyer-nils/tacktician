# <img src="site/logo.svg" alt="" width="32" align="top"> Tacktician

Optimal route planning for sailboats is a challenging task: the boat's speed
depends on the wind and on the course, and both change along the way.
Tacktician finds the quickest passage between two points from a wind forecast
and the boat's polar chart. Land and the boat's no-go zone are hard
constraints, so the route returned is one that can actually be sailed - tacks
and all.

**Try it: <https://meyer-nils.github.io/tacktician/>**

![](screenshot.png)

> [!WARNING]
> This is experimental software. Do not use it for navigation.

## Use it

- **Set the passage** by clicking the map or dragging the pins A and B.
- **Pick a boat** from about 7,400 ORC certificates by type, name or sail number.
- **Pick a departure** within the next seven days; the wind comes from the
  live [Open-Meteo](https://open-meteo.com) forecast.
- **Play the passage back** on the timeline, with the wind as it shifts and the
  boat's point of sail on its polar diagram.

The route is planned again whenever something changes. Two options shape it:

- **Tack:** the seconds lost in each tack or gybe, which keeps the route from
  zigzagging for no gain.
- **Depth:** the least depth of water to sail in; left empty, any.

The map is limited to the European seas, where depth data is available.

The switches at the top right of the map add sea marks from OpenSeaMap and a
depth chart of the European seas.

## How it works

Everything runs in the browser; the site in [site/](site/) is plain HTML, CSS
and JavaScript modules with no build step.

| Module | |
| --- | --- |
| [site/polar.js](site/polar.js) | Boat speed for any wind speed and angle, from the ORC velocity prediction |
| [site/wind.js](site/wind.js) | Wind forecast from Open-Meteo |
| [site/land.js](site/land.js) | Land mask from the water polygons of [OpenFreeMap](https://openfreemap.org) vector tiles |
| [site/depth.js](site/depth.js) | Water depth of the European seas from the [EMODnet](https://emodnet.ec.europa.eu/en/bathymetry) grid |
| [site/router.js](site/router.js) | The search for the quickest route |
| [site/app.js](site/app.js) | The map and the controls |

The router lays a grid of about 100,000 cells over the region around the direct
line and runs A* over it. From each cell the boat can take one of 32 headings;
a leg that crosses land, or that points closer to the wind than the boat can
sail, is not an edge of the graph. The time a leg takes comes from the polar and
from the forecast at the moment the boat sets out on it, so the route follows
the weather as it develops.

The limits are real: the grid is coarse on a long passage (the cell size grows
with the distance) and narrow channels may close up on it. The depth grid has a
point about every 115 m, so it shows shoals and shelving coasts but not single
rocks, and it does not know the tide. Currents, waves and traffic are not
considered at all.

## Develop

Serve the site with any static file server and open <http://127.0.0.1:8000>:

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory site
```

The tests run in the browser, at <http://127.0.0.1:8000/tests/>.

`boats.json` is the full ORC database. The site loads a compact extract of it,
which this rebuilds:

```sh
python3 scripts/build_boats.py
```

Every push to `main` publishes [site/](site/) to GitHub Pages through the
workflow in [.github/workflows/pages.yml](.github/workflows/pages.yml).

## References

**Polar charts:** `boats.json` is sourced from https://github.com/jieter/orc-data.

**Wind forecast:** https://open-meteo.com

**Sea marks:** https://www.openseamap.org

**Depth:** https://emodnet.ec.europa.eu/en/bathymetry

**Coastline:** https://openfreemap.org, from © OpenStreetMap contributors via OpenMapTiles

**Article on optimization in Matlab:**
https://www.linkedin.com/pulse/sailboat-route-optimisation-algorithm-pedro-mendes-costa/
