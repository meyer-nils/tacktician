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
- **Set the options:** the seconds a tack or gybe costs, the least depth to
  sail in, and how hard the boat is sailed, as a share of its polar's speeds.
  In a wind lighter than you choose, the boat motors, at a speed of your
  choosing, and sails again once the wind is back to hold for an hour;
  the map shows those stretches dashed.
- **Play the passage back** on the timeline, or **download it as GPX**. A switch
  there sets what the map and the chart over the timeline show: the wind, the
  current, or the depth with the sea bed under the route.
- **Ask for the ensemble** to see how sure the route is: ten forecasts of the
  model's ensemble are routed between the same points, and their routes and
  arrivals shown with the route's own.

The route is on show within a second or two, then refined in steps the status
line names: depth, polish, a close look at the coast, and in European waters
finer depth data. Routes can be planned anywhere between 85° S and 85° N.

## How it works

Everything runs in the browser: [site/](site/) is plain HTML, CSS and
JavaScript modules with no build step. The router ([router.js](site/router.js))
runs A* over a grid of about 100,000 cells with 80 headings from each, timing
every leg with the wind when the boat sets out and the current halfway along. A
current across the course makes the boat point up to hold it, so a cross tide
can rule out one tack. The route found is then polished off the grid's
headings, and its stretches near the coast are checked on a fine grid with the
detailed coastline ([coast.js](site/coast.js)).

An ensemble is run on a coarser grid than the forecast, so its forecasts are
not routed as they are: each changes the forecast the route was planned with by
as much as it differs from the ensemble's unperturbed one
([wind.js](site/wind.js)).

**Limits:** on a long passage the grid is coarse and narrow channels may close.
The depth grids (about 115 m in Europe, 450 m elsewhere) miss single rocks and
know nothing of the tide; the current forecast misses the strongest streams
round headlands. A route cannot cross the 180th meridian. Waves and traffic are
not considered.

## Develop

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory site
```

Open <http://127.0.0.1:8000>. The tests run at `/tests/`; the benchmark at
`/tests/bench.html` plans some thirty passages and compares them with the
quickest possible. `python3 scripts/build_boats.py` rebuilds the boat data from
`boats.json`. Every push to `main` publishes the site to GitHub Pages.

## Data

- **Polars:** ORC certificates collected by
  [jieter/orc-data](https://github.com/jieter/orc-data) (MIT, © Jan Pieter
  Waagmeester; notice kept in `site/data/LICENSE-orc-data.txt`)
- **Wind and current:** [Open-Meteo](https://open-meteo.com) (CC BY 4.0; the
  free API is for non-commercial use), with the models and ensembles of ECMWF,
  NOAA, DWD, the UK Met Office, Météo-France, KNMI and MET Norway
- **Depth:** [EMODnet Bathymetry](https://emodnet.ec.europa.eu/en/bathymetry)
  (CC BY 4.0) and [NOAA NCEI](https://www.ncei.noaa.gov/products/etopo-global-relief-model)
  ETOPO 2022 and DEM global mosaic (public domain)
- **Coastline:** [OpenFreeMap](https://openfreemap.org) © OpenMapTiles, data ©
  OpenStreetMap contributors (ODbL)
- **Map, sea marks and place search:** © OpenStreetMap contributors (ODbL),
  [OpenSeaMap](https://www.openseamap.org), [Photon](https://photon.komoot.io)
  by komoot
- **Inspiration:** [Sailboat route optimisation in Matlab](https://www.linkedin.com/pulse/sailboat-route-optimisation-algorithm-pedro-mendes-costa/)

## License

MIT, see [LICENSE](LICENSE). The data comes from the sources above, each under
its own terms.
