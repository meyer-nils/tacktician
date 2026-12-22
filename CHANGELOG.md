# Changelog

## Unreleased

## Version 1.4.0 - December 22 2026

### Added
- An About page, behind the (i) by the title, tells what Tacktician does, where it plans, how it works, its limits and its data. A link to Tacktician shared in a chat or on a forum shows a picture of a route and what the page is.
- Comfort, among the route's figures: how easy the passage is on the crew, from the wind felt on board and the waves, by their height against the boat's length, their steepness and where they come from, the wind's sea and the swell each for itself where the forecast tells them apart; waves that run against the current count as higher and steeper, as a wind against the tide makes them. It is given as a range, from the passage's worst moment to its best. Comfort on the timeline's switch colours the route by it and charts it along the passage. The route is still the quickest: the rating only tells how it feels. Best departure tells each passage's comfort too, and highlights the most comfortable in green beside the quickest in blue.

### Changed
- A Data sources page credits everything Tacktician is built on and names its terms. The line at the foot of the map links to it, and now only credits the map itself.
- Comfort takes the place of Traffic on the timeline's switch: the map no longer shows the shipping.
- The Depth view, zoomed in, shows the depths the router plans on: its own mesh, in classes from 0 to 20 metres, with water of unknown depth marked. Zoomed out, it is EMODnet's chart as before.
- The areas at sea ticked under "Keep out of" are drawn on the map in every view, zoomed in, as patches in the colour shown by each tick, and named when zoomed in closer.
- Best departure always tells the comfort of the quickest passage against the one on show, and says so when no departure is more comfortable. Before, it told the comfort only when some departure was more comfortable.
- Under Speed, the chart over the timeline plots the boat's speed over the ground, where before there was none.
- Comfort and Waves are one view on the timeline's switch: under Comfort the waves' crests run on the map under the route coloured by its comfort, and the chart over the timeline plots the comfort. The map is no longer shaded by the waves' height.
- The waves' crests on the map run with the wind's sea or the swell, whichever is higher, where the forecast tells them apart, and no longer between the two.
- The engine is always allowed near A and B only where they lie within half a mile of land, as in and out of a harbour. Out at sea they are as a waypoint: the boat motors there only in a wind too light to sail.
- The route no longer keeps out of areas of restricted entry unless that is ticked under "Keep out of", where the kinds kept out of by default now come first. A choice made before stays as it was.

### Fixed
- Routes no longer cross breakwaters and groynes, which OpenStreetMap's coastline leaves out, as the one at Pula did. Where one would close a harbour's narrow entrance on the mesh, it is left out, so the harbour can still be reached.
- The areas at sea end within about a hundred metres of their edge, where before they could reach half a kilometre beyond it, as round Brijuni.
- Rocks and islets smaller than the mesh's cells, which could fall between them and be left out, as half of them were around Istria, are now always in it, and so are moles mapped as part of the coast, which a route could cross where they were narrower than a cell, as at Umag. Round them, along breakwaters and in entrances and channels narrower than about a hundred metres, the mesh's cells are half as large as along the rest of the coast, so such passages stay open, and lone specks of land in the water, as the ends of piers in Portorož marina, are left out unless a rock or breakwater is there.
- Marked channels through shoals stay open: along OpenStreetMap's fairways the mesh keeps the depths as fine as the depth data has them, where before a channel narrower than some 300 metres took the depth of the flats beside it, as on the way from Harlingen to Vlieland. The channels up estuaries that OpenStreetMap maps as rivers or canals for ships count as fairways too, as the Ems to Emden. A fairway through an area of restricted entry is not part of it, and through an area of no entry a strip 60 metres wide along it stays open.
- Areas at sea no longer spread over the water beside them: a cell is in an area if its middle is, where before every cell an area touched was, up to some 130 metres beyond its edge. Wind farms, platforms and fish farms still take every cell they touch.
- A narrow way between areas of no entry stays open, as the southern approach to Helgoland through its nature reserve, some 120 metres wide: where the water between areas is narrow, their edges are drawn twice as fine. Before, such a gap could close, and the route went round the island.
- A marked channel through a strait less than a kilometre wide for which the depth data has no soundings, as the Fehmarnsund, is no longer shut as water of unknown depth: along a fairway the mesh takes the depth the data estimates.

## Version 1.3.0 - December 18 2026

### Added
- The route keeps out of areas at sea, chosen under "Keep out of" in the route settings: by default those of no entry, of restricted entry (as Cabrera and Brijuni, which need a permit) and wind farms, platforms and fish farms; ships' anchorages and areas closed only at times, as bird sanctuaries in season and firing ranges, if ticked. Where A or B lies in one, the route may sail out of it.

## Version 1.2.0 - December 18 2026

### Added
- Traffic, a new choice on the timeline's switch, shades the map by where cargo ships, tankers, passenger ships and fast ferries go, from the vessel density of EMODnet Human Activities: hours spent in each square kilometre in an average month of its latest year, mapped from AIS.

## Version 1.1.2 - December 16 2026

### Fixed
- The engine runs within half a mile of the start and the end, in and out of harbour, but no longer near a waypoint at sea, where a route motored short stretches in a wind to sail in. Near a waypoint it runs only as the wind asks.

## Version 1.1.1 - December 16 2026

### Fixed
- Safari on a phone on its side no longer enlarges some text of its own accord, the credits most of all.
- The actions over the chart, as the best departure and the ensemble, have room for a finger on any touch screen, as an iPad, not only on a small one.

## Version 1.1.0 - December 16 2026

### Changed
- A phone on its side has a layout of its own: without the instruments, the panel folded to its summary in the corner, and the timeline and the credits across the width of the screen.
- The timeline is thinner on every screen: the play button beside the chart and the slider, and the moment on the slider under them. The switch over the chart slides sideways where the timeline is too narrow for it.
- The instruments lose their heading and the note under them; the polar keeps to the room the plan's settings leave it.
- The credits run along the foot of the page, on one line where there is room.

## Version 1.0.1 - December 16 2026

### Fixed
- The lists of places and boats found while typing in the Start, End, waypoint and boat fields were cut off by the panel in Safari. They now hang over the map, the panels and the timeline, under their field.

## Version 1.0.0 - December 16 2026

The first release: quickest sailing passages from a wind and current forecast and a boat's polar, planned in the browser.

### Planning
- Routes over a precomputed mesh of Europe's coasts and depths (OpenStreetMap and EMODnet), from 36° W to 43° E and 15° N to 85° N, with land, shallow water and the no-go zone as hard limits, tacks and gybes included.
- Up to five waypoints, a departure within the forecast's days, and about 7,400 boats from ORC certificates.
- Wind from Open-Meteo's models (Auto, ECMWF, GFS, ICON, UKMO, and AROME, HARMONIE and MET Nordic where they reach), currents and waves from its marine forecast.
- Heavy weather kept out: no more wind or waves than allowed, 35 kn and 5 m unless changed.
- Under motor in light wind, at a speed set from the boat's length, and in and out of harbour.
- Best departure, planned for departures every three hours either side, and the ensemble's routes, to see how sure a route is: both in parallel workers.

### Seeing it
- Speed, wind, current, waves, depth and daylight on the map and the chart over the timeline, with the wind's and the waves' animation.
- Instruments on a wide screen: STW, SOG, heading and course, true and apparent wind, current, waves and depth, and the point of sail on the polar.
- GPX export, and a link to share a plan, planned afresh with the forecast of whoever opens it.
- On a phone, a panel that folds to a summary line to leave the map free.
