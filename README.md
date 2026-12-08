# Danger Beer 🍺

A map of London showing every pub that's open right now, with a heat map of how close you are to the nearest open pub. It updates live as pubs open and close.

**Open it:** https://rlr273.github.io/danger_beer/

## Features

- Green dots for every pub open at this moment (London time, wherever your phone is)
- Heat map: red right next to an open pub, fading gradually over a couple of kilometres
- Updates every 30 seconds, so the map changes as pubs open and close
- Time slider to see what's open up to 24 hours ahead
- "Nearest pub" button finds the closest open pub to you
- Tap any pub to see whether it's open and when it opens or closes
- Dots coloured by how busy each pub is (estimated): white = empty, green = moderately busy, deep red = very busy

After an update, refresh the page to get the latest version.

## How the heat map works

For every spot on the map, the app finds the straight-line distance to the nearest open pub and turns it into a "heat" value:

```
heat = e^(-distance / 600 m)
```

So heat is 1 right at a pub, about 0.37 at 600 m, about 0.19 at 1 km, and fades to nothing by 3 km.

## How busyness is estimated

There's no free live data on how busy pubs are, so the app estimates it from:

- a typical pub's week (quiet weekday afternoons, after-work rush, busy Friday and Saturday nights, Sunday lunch)
- the area (City of London pubs are busy after work but empty at weekends; West End pubs are busy most evenings)
- a fixed "popularity" for each pub, so neighbouring pubs differ
- emptying out in the last half hour before closing

## Where the data comes from

Pub locations and opening hours come from [OpenStreetMap](https://www.openstreetmap.org), downloaded through the Overpass API the first time you open the app and saved on your phone for a week. Not every pub lists its hours on OpenStreetMap. The Options menu lets you include those pubs using typical pub hours (Mon-Thu 11:00-23:00, Fri-Sat 11:00-00:00, Sun 12:00-22:30).

## Project structure

```
index.html     The page: map, panels and buttons
css/style.css  The look
js/app.js      Everything else: loading pubs, opening hours, dots, heat map, live updates
lib/           Libraries: Leaflet (maps), opening_hours (reads OpenStreetMap hours), SunCalc
```

## Credits

- Map data © OpenStreetMap contributors (ODbL)
- [Leaflet](https://leafletjs.com) (BSD-2-Clause), [opening_hours](https://github.com/opening-hours/opening_hours.js) (LGPL-3.0), [SunCalc](https://github.com/mourner/suncalc) (BSD-2-Clause)
