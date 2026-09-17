# Simple sail routing optimization
The optimal route planning for sailboats is a challenging task - the boat speed depends on wind and course, which change while sailing the route. This repository collects simple tools to explore optimal navigation on a grid, using real weather data from GRIB files and real polar charts of boats. Land and the boat's no-go zone are hard constraints, so the route returned is one that can actually be sailed - tacks and all. 

![](animation.gif)

## Requirements
The environment is managed with [uv](https://docs.astral.sh/uv/) and is created
automatically on the first run:

```sh
uv run jupyter lab
```

The first run of a notebook also downloads the GSHHS shoreline data (~120 MB)
into `~/.local/share/cartopy`.

## References
**Polar charts:** \
The polars of boats (´boats.json´) are sourced from https://github.com/jieter/orc-data.

**GRIB files**
https://marine.meteoconsult.co.uk/marine-services/grib-files

**Article on optimization in Matlab:** \
https://www.linkedin.com/pulse/sailboat-route-optimisation-algorithm-pedro-mendes-costa/


