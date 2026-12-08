// Danger Beer: a map of London showing which pubs are open right now,
// with a heat map of how close you are to the nearest open pub.
//
// How it works, in short:
//   1. Download every pub in Greater London from OpenStreetMap (or use a saved copy).
//   2. Work out which pubs are open at the chosen time, using each pub's opening hours.
//   3. Draw a dot for each open pub.
//   4. Colour every part of the map by its distance to the nearest open pub.
//   5. Every 30 seconds, check again, so the map changes as pubs open and close.

// ===================================================================
// Settings
// ===================================================================

const START_VIEW = { centre: [51.5115, -0.116], zoom: 13 }; // central London

// The heat map formula: heat = e^(-distance / HEAT_FADE_METRES).
// At 0 m the heat is 1 (hottest); it halves roughly every 420 m.
const HEAT_FADE_METRES = 600;
const MAX_HEAT_DISTANCE_METRES = 3000; // beyond this, no colour at all
const LEGEND_METRES = 2000;            // the distance shown at the right-hand end of the key

// Used for pubs with no listed hours, if the user ticks that option.
const TYPICAL_PUB_HOURS = "Mo-Th 11:00-23:00; Fr,Sa 11:00-24:00; Su 12:00-22:30";

const WALKING_METRES_PER_MINUTE = 80;
const LIVE_UPDATE_SECONDS = 30;

// The pub list is saved on the phone for a week, so it loads instantly next time.
const SAVED_PUBS_KEY = "danger-beer-pubs-v1";
const SAVED_PUBS_MAX_AGE_DAYS = 7;

// OpenStreetMap data is downloaded through the free "Overpass" service.
// If one server is busy, the next one is tried.
const OVERPASS_SERVERS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
];

const OVERPASS_QUERY = `
[out:json][timeout:120];
area["boundary"="administrative"]["name"="Greater London"]->.london;
nwr["amenity"="pub"](area.london);
out center;
`;

// Tells the opening hours library we're in England (for bank holidays, "PH").
const LOCATION_INFO = { lat: 51.5, lon: -0.12, address: { country_code: "gb", state: "England" } };

// ===================================================================
// App state
// ===================================================================

let pubs = [];              // every pub: { name, lat, lon, hoursText, schedule, open, marker }
let minutesAhead = 0;       // 0 = live ("now"); otherwise how far the slider looks ahead
let showClosed = false;
let assumeHours = false;
let typicalSchedule = null; // opening hours object for TYPICAL_PUB_HOURS
let youAreHere = null;      // map layers for the "nearest pub" feature

// ===================================================================
// Find things on the page
// ===================================================================

const summaryText = document.getElementById("summary");
const detailText = document.getElementById("detail");
const timeLabel = document.getElementById("time-label");
const timeSlider = document.getElementById("time-slider");
const nowButton = document.getElementById("now-button");
const showClosedBox = document.getElementById("show-closed");
const assumeHoursBox = document.getElementById("assume-hours");
const locateButton = document.getElementById("locate");
const loadingScreen = document.getElementById("loading");
const loadingText = document.getElementById("loading-text");
const spinner = document.getElementById("spinner");
const retryButton = document.getElementById("retry");

// ===================================================================
// The map
// ===================================================================

const map = L.map("map", {
  zoomControl: false,   // pinch to zoom on phones; scroll wheel on computers
  preferCanvas: true,   // draws thousands of dots quickly
  minZoom: 9,
}).setView(START_VIEW.centre, START_VIEW.zoom);

// The street map of London underneath everything, from OpenStreetMap.
// (It's free and needs no sign-up key.)
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);
map.attributionControl.setPrefix(false);

// Layers to hold the dots, so we can show/hide whole groups at once.
const openPubsLayer = L.layerGroup().addTo(map);
const closedPubsLayer = L.layerGroup();

// The heat map is drawn on its own canvas, between the map and the dots.
const heatPane = map.createPane("heat");
heatPane.style.zIndex = 350;
heatPane.style.pointerEvents = "none";
const heatCanvas = L.DomUtil.create("canvas", "heat-canvas", heatPane);

// ===================================================================
// Time: everything uses London time, wherever the phone is.
// ===================================================================

// Returns a Date whose hour/minute/day are London's wall-clock time.
// (The opening hours library reads the time this way.)
function londonClock(realTime) {
  const parts = {};
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(realTime).forEach((part) => (parts[part.type] = part.value));

  return new Date(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second)
  );
}

function chosenTime() {
  return londonClock(new Date(Date.now() + minutesAhead * 60 * 1000));
}

// "Sat 21:15"
function describeTime(londonTime) {
  const day = londonTime.toLocaleDateString("en-GB", { weekday: "short" });
  return `${day} ${twoDigits(londonTime.getHours())}:${twoDigits(londonTime.getMinutes())}`;
}

function twoDigits(n) {
  return String(n).padStart(2, "0");
}

// ===================================================================
// Loading the pubs
// ===================================================================

async function loadPubs() {
  showLoading("Finding London's pubs…");

  const saved = readSavedPubs();
  if (saved && !saved.isOld) {
    return saved.pubs;
  }

  try {
    showLoading("Downloading London's pubs from OpenStreetMap… (this can take up to a minute the first time)");
    const downloaded = await downloadPubs();
    savePubs(downloaded);
    return downloaded;
  } catch (error) {
    // If the download fails but we have an older saved copy, use that instead.
    if (saved) return saved.pubs;
    throw error;
  }
}

async function downloadPubs() {
  for (const server of OVERPASS_SERVERS) {
    try {
      const response = await fetch(server, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "data=" + encodeURIComponent(OVERPASS_QUERY),
      });
      if (!response.ok) continue; // server busy: try the next one
      const data = await response.json();
      const list = simplifyPubs(data.elements || []);
      if (list.length > 0) return list;
    } catch (error) {
      // network problem with this server: try the next one
    }
  }
  throw new Error("Couldn't reach any OpenStreetMap server.");
}

// Keep just the bits we need from OpenStreetMap's data.
function simplifyPubs(elements) {
  const list = [];
  for (const element of elements) {
    const lat = element.lat ?? element.center?.lat;
    const lon = element.lon ?? element.center?.lon;
    const tags = element.tags || {};
    if (lat == null || lon == null) continue;
    list.push({
      name: tags.name || "Unnamed pub",
      lat,
      lon,
      hours: tags.opening_hours || "",
    });
  }
  return list;
}

function readSavedPubs() {
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED_PUBS_KEY));
    if (!saved || !Array.isArray(saved.pubs)) return null;
    const ageDays = (Date.now() - saved.savedAt) / (1000 * 60 * 60 * 24);
    return { pubs: saved.pubs, isOld: ageDays > SAVED_PUBS_MAX_AGE_DAYS };
  } catch (error) {
    return null;
  }
}

function savePubs(list) {
  try {
    localStorage.setItem(SAVED_PUBS_KEY, JSON.stringify({ savedAt: Date.now(), pubs: list }));
  } catch (error) {
    // Phone storage full: not a problem, we'll just download again next time.
  }
}

// ===================================================================
// Opening hours
// ===================================================================

// Turns text like "Mo-Sa 11:00-23:00" into an object that can answer "open at 9pm Saturday?"
// Returns null if there are no hours or the text can't be understood.
function readOpeningHours(text) {
  if (!text) return null;
  try {
    return new opening_hours(text, LOCATION_INFO);
  } catch (error) {
    return null;
  }
}

// Which opening hours to use for this pub (its own, assumed typical ones, or none).
function scheduleFor(pub) {
  if (pub.schedule) return pub.schedule;
  if (assumeHours) return typicalSchedule;
  return null;
}

function isOpenAt(pub, time) {
  const schedule = scheduleFor(pub);
  if (!schedule) return false;
  try {
    return schedule.getState(time);
  } catch (error) {
    return false;
  }
}

// ===================================================================
// Busyness (an ESTIMATE - there's no free live data on how busy pubs are)
// ===================================================================
//
// The estimate is built from:
//   1. A typical pub's pattern through the week: quiet weekday afternoons,
//      after-work rush, Friday and Saturday nights busiest, Sunday lunch.
//   2. Location: City of London pubs fill up after work on weekdays but are
//      empty at weekends; West End pubs are busy most evenings.
//   3. Each pub gets its own fixed "popularity", so neighbours differ.
//   4. Pubs get quieter in their last half hour before closing.
// The result is a number from 0 (empty) to 1 (rammed).

// How busy a typical pub is at each hour of the day, 0:00 to 23:00.
const TYPICAL_BUSYNESS = {
  weekday:  [0.3, 0.2, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.12,
             0.3, 0.35, 0.22, 0.2, 0.25, 0.45, 0.55, 0.55, 0.5, 0.42, 0.35, 0.3],
  thursday: [0.3, 0.2, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.12,
             0.3, 0.35, 0.22, 0.2, 0.28, 0.55, 0.68, 0.68, 0.62, 0.52, 0.42, 0.35],
  friday:   [0.35, 0.25, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.15,
             0.35, 0.4, 0.3, 0.32, 0.45, 0.7, 0.85, 0.9, 0.88, 0.8, 0.7, 0.55],
  saturday: [0.55, 0.4, 0.2, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.2,
             0.4, 0.5, 0.55, 0.58, 0.62, 0.7, 0.8, 0.9, 0.92, 0.85, 0.75, 0.62],
  sunday:   [0.5, 0.3, 0.15, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.15,
             0.4, 0.6, 0.62, 0.55, 0.48, 0.42, 0.4, 0.36, 0.3, 0.25, 0.18, 0.15],
};

const CITY_OF_LONDON = { lat: 51.5133, lon: -0.089 }; // near Bank station
const WEST_END = { lat: 51.5126, lon: -0.1318 };      // Soho / Covent Garden

function dayPattern(time) {
  const day = time.getDay(); // 0 = Sunday ... 6 = Saturday
  if (day === 0) return TYPICAL_BUSYNESS.sunday;
  if (day === 6) return TYPICAL_BUSYNESS.saturday;
  if (day === 5) return TYPICAL_BUSYNESS.friday;
  if (day === 4) return TYPICAL_BUSYNESS.thursday;
  return TYPICAL_BUSYNESS.weekday;
}

// Typical busyness at this time, blending smoothly between the hourly values.
function typicalBusyness(time) {
  const pattern = dayPattern(time);
  const hour = time.getHours();
  const mix = time.getMinutes() / 60;
  const thisHour = pattern[hour];
  const nextHour = hour === 23 ? dayPattern(new Date(time.getTime() + 3600000))[0] : pattern[hour + 1];
  return thisHour + (nextHour - thisHour) * mix;
}

// A fixed number between 0.35 and 1.4 for each pub, worked out from its name
// and position, so the same pub always gets the same popularity.
function popularity(pub) {
  const text = `${pub.name}|${pub.lat.toFixed(5)}|${pub.lon.toFixed(5)}`;
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  }
  return 0.35 + ((hash >>> 0) % 1000) / 1000 * 1.05;
}

function locationEffect(pub, time) {
  const day = time.getDay();
  const weekend = day === 0 || day === 6;
  const hour = time.getHours();

  if (distanceInMetres(pub.lat, pub.lon, CITY_OF_LONDON.lat, CITY_OF_LONDON.lon) < 1200) {
    if (weekend) return 0.35;                           // the City empties at weekends
    if (hour >= 17 && hour < 21) return 1.3;            // after-work rush
    return 1;
  }
  if (distanceInMetres(pub.lat, pub.lon, WEST_END.lat, WEST_END.lon) < 1000) {
    return hour >= 17 ? 1.2 : 1.05;                     // busy most evenings
  }
  return 1;
}

function closingEffect(pub, time) {
  const schedule = scheduleFor(pub);
  if (!schedule) return 1;
  const change = nextChange(schedule, time);
  if (!change) return 1;
  const minutesLeft = (change - time) / 60000;
  if (minutesLeft >= 30) return 1;
  return 0.6 + 0.4 * (minutesLeft / 30); // empties out towards closing time
}

function estimateBusyness(pub, time) {
  const busyness = typicalBusyness(time) * pub.popularity * locationEffect(pub, time) * closingEffect(pub, time);
  return Math.max(0, Math.min(1, busyness));
}

function describeBusyness(busyness) {
  if (busyness < 0.15) return "Quiet";
  if (busyness < 0.35) return "Fairly quiet";
  if (busyness < 0.6) return "Moderately busy";
  if (busyness < 0.8) return "Busy";
  return "Very busy";
}

// Dot colours: white (empty) -> green (moderately busy) -> deep red (very busy).
// Between green and red it passes through yellow and orange, because mixing
// green and red directly gives a muddy brown.
// Each stop: [busyness, red, green, blue].
const BUSYNESS_COLOURS = [
  [0.0, 255, 255, 255],
  [0.25, 166, 219, 160],
  [0.5, 26, 152, 80],
  [0.65, 166, 199, 50],
  [0.75, 253, 174, 40],
  [0.87, 215, 48, 31],
  [1.0, 127, 0, 0],
];

function busynessColour(busyness) {
  for (let i = 1; i < BUSYNESS_COLOURS.length; i++) {
    const high = BUSYNESS_COLOURS[i];
    if (busyness <= high[0]) {
      const low = BUSYNESS_COLOURS[i - 1];
      const mix = (busyness - low[0]) / (high[0] - low[0]);
      const [r, g, b] = [1, 2, 3].map((k) => Math.round(low[k] + (high[k] - low[k]) * mix));
      return `rgb(${r}, ${g}, ${b})`;
    }
  }
  return "rgb(127, 0, 0)";
}

function drawBusynessLegend() {
  const stops = BUSYNESS_COLOURS.map(([at, r, g, b]) => `rgb(${r}, ${g}, ${b}) ${at * 100}%`);
  document.getElementById("busy-legend-bar").style.background = `linear-gradient(to right, ${stops.join(", ")})`;
}

// ===================================================================
// Pub dots
// ===================================================================

// Open pubs are coloured by how busy they are (see "Busyness" below).
// The thin dark outline keeps white (empty) dots visible on the map.
const OPEN_DOT = { radius: 2.5, color: "#333333", weight: 0.75, fillColor: "#1a9850", fillOpacity: 1 };
const CLOSED_DOT = { radius: 1.5, color: "#ffffff", weight: 0.5, fillColor: "#8c8c8c", fillOpacity: 0.8 };

// Keep pop-ups narrow enough for a phone, and clear of the top and bottom panels.
const POPUP_OPTIONS = {
  maxWidth: 250,
  autoPanPaddingTopLeft: [10, 140],
  autoPanPaddingBottomRight: [10, 230],
};

function createDots() {
  for (const pub of pubs) {
    pub.marker = L.circleMarker([pub.lat, pub.lon], CLOSED_DOT);
    pub.marker.bindPopup(() => popupFor(pub), POPUP_OPTIONS);
  }
}

// Builds the pop-up shown when you tap a pub. (Built with textContent, so odd
// characters in pub names from OpenStreetMap can't break the page.)
function popupFor(pub) {
  const time = chosenTime();
  const box = document.createElement("div");
  box.className = "pub-popup";

  const name = document.createElement("h2");
  name.textContent = pub.name;
  box.appendChild(name);

  const status = document.createElement("p");
  const schedule = scheduleFor(pub);
  if (!schedule) {
    status.textContent = "Opening hours unknown";
  } else {
    const open = isOpenAt(pub, time);
    status.className = open ? "open" : "closed";
    status.textContent = open ? "Open" : "Closed";
    const change = nextChange(schedule, time);
    if (change) {
      status.textContent += ` · ${open ? "closes" : "opens"} ${describeChange(change, time)}`;
    }
  }
  box.appendChild(status);

  if (schedule && isOpenAt(pub, time)) {
    const busy = document.createElement("p");
    busy.textContent = `${describeBusyness(estimateBusyness(pub, time))} (estimated)`;
    box.appendChild(busy);
  }

  const hours = document.createElement("p");
  hours.className = "hours";
  hours.textContent = pub.hoursText
    ? `Hours: ${pub.hoursText}`
    : "No hours listed on OpenStreetMap" + (assumeHours ? " (assuming typical pub hours)" : "");
  box.appendChild(hours);

  return box;
}

function nextChange(schedule, time) {
  try {
    return schedule.getNextChange(time) || null;
  } catch (error) {
    return null;
  }
}

// "23:00", "midnight", or "Sun 12:00" if it's on a different day.
function describeChange(change, from) {
  const clock = `${twoDigits(change.getHours())}:${twoDigits(change.getMinutes())}`;
  if (change.toDateString() === from.toDateString()) return clock;
  const hoursAway = (change - from) / (1000 * 60 * 60);
  if (clock === "00:00" && hoursAway <= 24) return "midnight";
  return `${change.toLocaleDateString("en-GB", { weekday: "short" })} ${clock}`;
}

// Moves each dot into the "open" or "closed" layer. Only touches dots that changed.
function updateDots() {
  for (const pub of pubs) {
    const layer = pub.open ? openPubsLayer : closedPubsLayer;
    const otherLayer = pub.open ? closedPubsLayer : openPubsLayer;
    if (!layer.hasLayer(pub.marker)) {
      otherLayer.removeLayer(pub.marker);
      pub.marker.setStyle(pub.open ? OPEN_DOT : CLOSED_DOT);
      layer.addLayer(pub.marker);
    }
    if (pub.open) {
      const colour = busynessColour(pub.busyness);
      if (pub.marker.options.fillColor !== colour) pub.marker.setStyle({ fillColor: colour });
    }
  }
  if (showClosed) {
    closedPubsLayer.addTo(map);
  } else {
    closedPubsLayer.remove();
  }
  openPubsLayer.eachLayer((marker) => marker.bringToFront());
}

// ===================================================================
// Heat map
// ===================================================================

// The colour scale. Each stop: [heat, red, green, blue, opacity].
// Kept see-through, so the streets underneath still show.
const HEAT_COLOURS = [
  [0.0, 69, 117, 180, 0],
  [0.05, 69, 117, 180, 0.12],
  [0.2, 254, 224, 144, 0.22],
  [0.45, 240, 90, 40, 0.34],
  [0.75, 170, 0, 20, 0.46],
  [1.0, 110, 0, 10, 0.56],
];

// heat = e^(-distance / 250 m): 1 right next to a pub, fading towards 0 further away.
function heatAtDistance(metres) {
  if (metres > MAX_HEAT_DISTANCE_METRES) return 0;
  return Math.exp(-metres / HEAT_FADE_METRES);
}

// Turns a heat value (0 to 1) into a colour by blending between the stops above.
function heatColour(heat) {
  for (let i = 1; i < HEAT_COLOURS.length; i++) {
    const high = HEAT_COLOURS[i];
    if (heat <= high[0]) {
      const low = HEAT_COLOURS[i - 1];
      const mix = (heat - low[0]) / (high[0] - low[0]);
      return [1, 2, 3, 4].map((k) => low[k] + (high[k] - low[k]) * mix);
    }
  }
  return HEAT_COLOURS[HEAT_COLOURS.length - 1].slice(1);
}

function drawLegend() {
  const stops = [];
  for (let metres = 0; metres <= LEGEND_METRES; metres += 100) {
    const [r, g, b, a] = heatColour(heatAtDistance(metres));
    // Shown a bit stronger than on the map, so the key is easy to read.
    const keyOpacity = Math.min(1, a * 2);
    stops.push(`rgba(${r | 0}, ${g | 0}, ${b | 0}, ${keyOpacity.toFixed(2)}) ${(100 * metres) / LEGEND_METRES}%`);
  }
  document.getElementById("legend-bar").style.background = `linear-gradient(to right, ${stops.join(", ")})`;
}

function metresPerPixel() {
  const latitude = (map.getCenter().lat * Math.PI) / 180;
  return (40075016.686 * Math.cos(latitude)) / (256 * Math.pow(2, map.getZoom()));
}

// Draws the heat map for the part of London currently on screen.
//
// To keep it fast, it works out the heat every 6 pixels, then stretches that
// small picture smoothly over the screen.
function drawHeat() {
  const size = map.getSize();
  const pixelRatio = window.devicePixelRatio || 1;
  const step = 8;
  const columns = Math.ceil(size.x / step) + 2;
  const rows = Math.ceil(size.y / step) + 2;
  const metresEachPixel = metresPerPixel();
  const maxPixels = MAX_HEAT_DISTANCE_METRES / metresEachPixel;

  // Line the canvas up with the top-left corner of the screen.
  L.DomUtil.setPosition(heatCanvas, map.containerPointToLayerPoint([0, 0]));
  heatCanvas.width = size.x * pixelRatio;
  heatCanvas.height = size.y * pixelRatio;
  heatCanvas.style.width = `${size.x}px`;
  heatCanvas.style.height = `${size.y}px`;

  // Sort open pubs into a grid of buckets, so we only check pubs that are nearby.
  const bucketSize = Math.max(24, maxPixels / 2);
  const buckets = new Map();
  for (const pub of pubs) {
    if (!pub.open) continue;
    const point = map.latLngToContainerPoint([pub.lat, pub.lon]);
    if (point.x < -maxPixels || point.y < -maxPixels ||
        point.x > size.x + maxPixels || point.y > size.y + maxPixels) continue;
    const key = `${Math.floor(point.x / bucketSize)},${Math.floor(point.y / bucketSize)}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(point);
  }
  const reach = Math.ceil(maxPixels / bucketSize);

  // Work out the heat at each sample point.
  const small = document.createElement("canvas");
  small.width = columns;
  small.height = rows;
  const smallContext = small.getContext("2d");
  const image = smallContext.createImageData(columns, rows);

  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const x = column * step;
      const y = row * step;
      const bucketX = Math.floor(x / bucketSize);
      const bucketY = Math.floor(y / bucketSize);

      // Find the nearest open pub (squared distance, in screen pixels).
      let nearest = Infinity;
      for (let dx = -reach; dx <= reach; dx++) {
        for (let dy = -reach; dy <= reach; dy++) {
          const bucket = buckets.get(`${bucketX + dx},${bucketY + dy}`);
          if (!bucket) continue;
          for (const point of bucket) {
            const distance = (point.x - x) ** 2 + (point.y - y) ** 2;
            if (distance < nearest) nearest = distance;
          }
        }
      }

      const metres = Math.sqrt(nearest) * metresEachPixel;
      const [r, g, b, a] = heatColour(heatAtDistance(metres));
      const i = (row * columns + column) * 4;
      image.data[i] = r;
      image.data[i + 1] = g;
      image.data[i + 2] = b;
      image.data[i + 3] = a * 255;
    }
  }
  smallContext.putImageData(image, 0, 0);

  // Stretch the small picture over the whole screen, smoothly.
  const context = heatCanvas.getContext("2d");
  context.imageSmoothingEnabled = true;
  context.filter = `blur(${6 * pixelRatio}px)`; // soften the edges
  context.drawImage(
    small,
    (-step / 2) * pixelRatio, (-step / 2) * pixelRatio,
    columns * step * pixelRatio, rows * step * pixelRatio
  );
  heatCanvas.style.opacity = 1;
}

// Hide the heat map while zooming, then redraw it for the new view.
map.on("zoomstart", () => (heatCanvas.style.opacity = 0));
map.on("moveend zoomend resize", () => {
  if (pubs.length) drawHeat();
});

// ===================================================================
// Updating everything for the chosen time
// ===================================================================

function refresh() {
  const time = chosenTime();
  let openCount = 0;
  let withHours = 0;

  for (const pub of pubs) {
    pub.open = isOpenAt(pub, time);
    pub.busyness = pub.open ? estimateBusyness(pub, time) : 0;
    if (pub.open) openCount++;
    if (pub.schedule) withHours++;
  }

  updateDots();
  drawHeat();

  const when = minutesAhead === 0 ? "now" : `at ${describeTime(time)}`;
  summaryText.textContent = `${openCount.toLocaleString()} pub${openCount === 1 ? "" : "s"} open ${when}`;
  const noHours = pubs.length - withHours;
  detailText.textContent = assumeHours
    ? `${pubs.length.toLocaleString()} pubs · ${noHours.toLocaleString()} using typical hours`
    : `${withHours.toLocaleString()} of ${pubs.length.toLocaleString()} pubs list their hours`;

  timeLabel.textContent = minutesAhead === 0 ? `Now · ${describeTime(time)}` : describeTime(time);
  nowButton.hidden = minutesAhead === 0;
}

// Only redraw once per screen frame, however fast the slider is dragged.
let refreshQueued = false;
function queueRefresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => {
    refreshQueued = false;
    refresh();
  });
}

// ===================================================================
// "Nearest pub" button
// ===================================================================

function distanceInMetres(lat1, lon1, lat2, lon2) {
  const toRadians = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRadians;
  const dLon = (lon2 - lon1) * toRadians;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRadians) * Math.cos(lat2 * toRadians) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function findNearestPub() {
  if (!navigator.geolocation) {
    alert("Sorry, your browser can't share your location.");
    return;
  }
  locateButton.textContent = "📍 Finding you…";

  navigator.geolocation.getCurrentPosition(
    (position) => {
      locateButton.textContent = "📍 Nearest pub";
      const { latitude, longitude } = position.coords;

      let nearest = null;
      let nearestMetres = Infinity;
      for (const pub of pubs) {
        if (!pub.open) continue;
        const metres = distanceInMetres(latitude, longitude, pub.lat, pub.lon);
        if (metres < nearestMetres) {
          nearest = pub;
          nearestMetres = metres;
        }
      }

      if (youAreHere) youAreHere.remove();
      youAreHere = L.layerGroup().addTo(map);
      L.circleMarker([latitude, longitude], {
        radius: 8, color: "#ffffff", weight: 3, fillColor: "#1d4ed8", fillOpacity: 1,
      }).addTo(youAreHere).bindTooltip("You are here");

      if (!nearest) {
        map.setView([latitude, longitude], 15);
        alert("No pubs are open at this time. Try moving the time slider.");
        return;
      }

      L.polyline([[latitude, longitude], [nearest.lat, nearest.lon]], {
        color: "#1d4ed8", weight: 3, dashArray: "6 8",
      }).addTo(youAreHere);
      map.fitBounds([[latitude, longitude], [nearest.lat, nearest.lon]], { padding: [80, 80], maxZoom: 17, animate: false });

      const minutes = Math.max(1, Math.round(nearestMetres / WALKING_METRES_PER_MINUTE));
      const distance = nearestMetres < 1000
        ? `${Math.round(nearestMetres)} m`
        : `${(nearestMetres / 1000).toFixed(1)} km`;
      const popup = popupFor(nearest);
      const walk = document.createElement("p");
      walk.textContent = `🚶 ${distance} away · about ${minutes} min walk (in a straight line)`;
      popup.insertBefore(walk, popup.children[1]);
      L.popup(POPUP_OPTIONS).setLatLng([nearest.lat, nearest.lon]).setContent(popup).openOn(map);
    },
    () => {
      locateButton.textContent = "📍 Nearest pub";
      alert("Couldn't get your location. Check that location access is allowed for this site.");
    },
    { enableHighAccuracy: true, timeout: 15000 }
  );
}

// ===================================================================
// Loading screen
// ===================================================================

function showLoading(message) {
  loadingScreen.hidden = false;
  spinner.hidden = false;
  retryButton.hidden = true;
  loadingText.textContent = message;
}

function showLoadingError(message) {
  loadingScreen.hidden = false;
  spinner.hidden = true;
  retryButton.hidden = false;
  loadingText.textContent = message;
}

// ===================================================================
// Buttons and controls
// ===================================================================

timeSlider.addEventListener("input", () => {
  minutesAhead = Number(timeSlider.value) * 15;
  queueRefresh();
});

nowButton.addEventListener("click", () => {
  timeSlider.value = 0;
  minutesAhead = 0;
  refresh();
});

showClosedBox.addEventListener("change", () => {
  showClosed = showClosedBox.checked;
  updateDots();
});

assumeHoursBox.addEventListener("change", () => {
  assumeHours = assumeHoursBox.checked;
  refresh();
});

locateButton.addEventListener("click", findNearestPub);
retryButton.addEventListener("click", start);

// ===================================================================
// Start the app
// ===================================================================

async function start() {
  drawLegend();
  drawBusynessLegend();
  try {
    const list = await loadPubs();
    typicalSchedule = readOpeningHours(TYPICAL_PUB_HOURS);
    pubs = list.map((pub) => ({
      name: pub.name,
      lat: pub.lat,
      lon: pub.lon,
      hoursText: pub.hours,
      schedule: readOpeningHours(pub.hours),
      open: false,
      busyness: 0,
      marker: null,
    }));
    pubs.forEach((pub) => (pub.popularity = popularity(pub)));
    createDots();
    loadingScreen.hidden = true;
    refresh();
  } catch (error) {
    showLoadingError("Couldn't download the pub list. Check your internet connection and try again.");
  }
}

// Keep the map up to date as pubs open and close.
setInterval(() => {
  if (pubs.length && minutesAhead === 0) refresh();
}, LIVE_UPDATE_SECONDS * 1000);

// When you come back to the app after it's been in the background, update straight away.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && pubs.length && minutesAhead === 0) refresh();
});

start();
