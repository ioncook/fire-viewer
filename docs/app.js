// CALIFORNIA FIRE HISTORY VISUALIZER — app.js
maplibregl.prewarm();
maplibregl.workerCount = Math.max(2, navigator.hardwareConcurrency || 2);

// ---- Global State ----
let allFeatures = [];       // lightweight metadata index from fires_index.json (for stats & search)
let currentPopup = null;
let currentBasemap = 'satellite';
let colorMode = 'decade';
let opacityVal = 0.65;
let currentUnits = 'imperial'; // 'imperial' | 'metric'
let activeFilters = { yearMin: 1870, yearMax: 2026, size: 0 };
let filteredCount = 0;
let filteredAcres = 0;
let filteredLargest = '';
let dataLoaded = false;
let terrainMode = 'off';
let terrainExaggeration = 1.5;
let currentProjection = 'mercator'; // 'mercator' | 'globe'
let currentBorders = 'state';

// ---- Settings Persistence ----
function saveSettings() {
  const settings = {
    units: currentUnits,
    basemap: currentBasemap,
    opacity: opacityVal,
    colorMode: colorMode,
    terrain: terrainMode,
    exaggeration: terrainExaggeration,
    projection: currentProjection,
    borders: currentBorders,
    theme: document.body.classList.contains('light-mode') ? 'light' : 'dark'
  };
  localStorage.setItem('fire_visualizer_settings', JSON.stringify(settings));
}

function loadSettings() {
  const saved = localStorage.getItem('fire_visualizer_settings');
  if (saved) {
    try {
      const s = JSON.parse(saved);
      if (s.units) currentUnits = s.units;
      if (s.basemap) currentBasemap = s.basemap;
      if (s.opacity !== undefined) opacityVal = s.opacity;
      if (s.colorMode) colorMode = s.colorMode === 'cause' ? 'decade' : s.colorMode;
      if (s.projection) currentProjection = s.projection;
      if (s.borders) currentBorders = s.borders;
      if (s.terrain !== undefined) {
        if (typeof s.terrain === 'boolean') {
          terrainMode = s.terrain ? '3d' : 'off';
        } else {
          terrainMode = s.terrain;
        }
      }
      if (s.exaggeration !== undefined) terrainExaggeration = s.exaggeration;
      if (s.theme) document.body.classList.toggle('light-mode', s.theme === 'light');
    } catch (e) { console.warn('Failed to load settings', e); }
  }
}
loadSettings();

// popup stack navigation
let clickFeatures = [];
let clickIndex = 0;
let currentPopupLngLat = null;
let currentCounty = ''; // fetched on click

// ---- Agency labels ----
const AGENCY_LABELS = {
  'CDF': 'CAL FIRE', 'USF': 'US Forest Service', 'NPS': 'Natl Park Service',
  'BLM': 'Bureau of Land Mgmt', 'FWS': 'Fish & Wildlife Svc', 'OTH': 'Other Agency',
  'CCO': 'Cal Conservancy', 'BIA': 'Bureau of Indian Affairs'
};

// ---- Season helper ----
function getSeason(dateStr) {
  if (!dateStr) return 'Unknown';
  const m = parseInt(dateStr.slice(5, 7));
  if (m >= 3 && m <= 5) return 'Spring';
  if (m >= 6 && m <= 8) return 'Summer';
  if (m >= 9 && m <= 11) return 'Fall';
  return 'Winter';
}

// ---- Color palettes ----
const DECADE_COLORS = {
  1870: '#9c27b0', 1890: '#673ab7', 1900: '#3f51b5',
  1910: '#2196f3', 1920: '#03a9f4', 1930: '#00bcd4',
  1940: '#009688', 1950: '#4caf50', 1960: '#8bc34a',
  1970: '#cddc39', 1980: '#ffeb3b', 1990: '#ffc107',
  2000: '#ff9800', 2010: '#ff5722', 2020: '#f44336'
};

const SEASON_COLORS = {
  'Winter': '#42a5f5', 'Spring': '#81c784', 'Summer': '#ff8f00', 'Fall': '#e53935', 'Unknown': '#888'
};

function getDecadeKey(year) {
  return Math.floor(year / 10) * 10;
}

// ---- Continuous gradient color stops ----
const YEAR_PALETTE = Object.entries(DECADE_COLORS)
  .sort((a, b) => a[0] - b[0])
  .map(([, c]) => c);

let activeYearMin = 1870;
let activeYearMax = 2026;

function getYearColorStops() {
  const minY = activeYearMin;
  const maxY = Math.max(activeYearMax, minY + 1);
  const n = YEAR_PALETTE.length - 1;
  return YEAR_PALETTE.map((c, i) => [minY + ((maxY - minY) * i) / n, c]);
}

const SIZE_COLOR_STOPS = [
  [0, '#00b4d8'], [100, '#00f5d4'], [1000, '#4caf50'],
  [10000, '#ffeb3b'], [50000, '#ff9800'], [100000, '#f44336'], [500000, '#9c27b0']
];

function lerpHex(c1, c2, t) {
  const r1 = parseInt(c1.slice(1, 3), 16), g1 = parseInt(c1.slice(3, 5), 16), b1 = parseInt(c1.slice(5, 7), 16);
  const r2 = parseInt(c2.slice(1, 3), 16), g2 = parseInt(c2.slice(3, 5), 16), b2 = parseInt(c2.slice(5, 7), 16);
  const r = Math.round(r1 + (r2 - r1) * t).toString(16).padStart(2, '0');
  const g = Math.round(g1 + (g2 - g1) * t).toString(16).padStart(2, '0');
  const b = Math.round(b1 + (b2 - b1) * t).toString(16).padStart(2, '0');
  return `#${r}${g}${b}`;
}

function interpolateColor(stops, value) {
  if (value <= stops[0][0]) return stops[0][1];
  if (value >= stops[stops.length - 1][0]) return stops[stops.length - 1][1];
  for (let i = 0; i < stops.length - 1; i++) {
    if (value >= stops[i][0] && value <= stops[i + 1][0]) {
      const t = (value - stops[i][0]) / (stops[i + 1][0] - stops[i][0]);
      return lerpHex(stops[i][1], stops[i + 1][1], t);
    }
  }
  return stops[stops.length - 1][1];
}

function getFeatureColor(props) {
  const year = props.y || 0;
  const acres = props.ac || 0;
  const SEASON_NAMES = { 1: 'Spring', 2: 'Summer', 3: 'Fall', 4: 'Winter' };
  const season = SEASON_NAMES[props.se] || 'Unknown';

  if (colorMode === 'decade') return interpolateColor(getYearColorStops(), year);
  if (colorMode === 'size') return interpolateColor(SIZE_COLOR_STOPS, acres);
  if (colorMode === 'season') return SEASON_COLORS[season] || '#888';
  return '#ff5c1a';
}

// ---- PMTiles Protocol (with transparent 90MB chunked file support for GitHub Pages) ----
const pmtilesProtocol = new pmtiles.Protocol();
maplibregl.addProtocol('pmtiles', pmtilesProtocol.tile);

class ChunkedFetchSource {
  constructor(key, meta, baseHref) {
    this.key = key;
    this.totalSize = meta.totalSize;
    this.chunkSize = meta.chunkSize;
    this.chunkUrls = meta.chunks.map(c => new URL(c, baseHref).href);
  }
  getKey() {
    return this.key;
  }
  async getBytes(offset, length, signal) {
    const end = Math.min(offset + length, this.totalSize);
    const actualLen = Math.max(0, end - offset);
    if (actualLen === 0) return { data: new ArrayBuffer(0) };

    const startChunk = Math.floor(offset / this.chunkSize);
    const endChunk = Math.floor((end - 1) / this.chunkSize);

    if (startChunk === endChunk) {
      const localStart = offset - startChunk * this.chunkSize;
      const localEnd = localStart + actualLen - 1;
      const resp = await fetch(this.chunkUrls[startChunk], {
        headers: { Range: `bytes=${localStart}-${localEnd}` },
        signal
      });
      if (!resp.ok && resp.status !== 206) throw new Error(`Chunk HTTP ${resp.status}`);
      return { data: await resp.arrayBuffer() };
    }

    const out = new Uint8Array(actualLen);
    let writePos = 0;
    for (let ci = startChunk; ci <= endChunk; ci++) {
      const chunkStartByte = ci * this.chunkSize;
      const sliceStart = Math.max(offset, chunkStartByte);
      const sliceEnd = Math.min(end, chunkStartByte + this.chunkSize);
      const localStart = sliceStart - chunkStartByte;
      const localEnd = sliceEnd - chunkStartByte - 1;
      const resp = await fetch(this.chunkUrls[ci], {
        headers: { Range: `bytes=${localStart}-${localEnd}` },
        signal
      });
      if (!resp.ok && resp.status !== 206) throw new Error(`Chunk HTTP ${resp.status}`);
      const part = new Uint8Array(await resp.arrayBuffer());
      out.set(part, writePos);
      writePos += part.length;
    }
    return { data: out.buffer };
  }
}

const chunksReadyPromise = fetch('./pmtiles_chunks.json')
  .then(r => (r.ok ? r.json() : {}))
  .then(manifest => {
    const baseHref = window.location.href;
    for (const [filename, meta] of Object.entries(manifest)) {
      const virtualUrl = new URL('./' + filename, baseHref).href;
      pmtilesProtocol.add(new pmtiles.PMTiles(new ChunkedFetchSource(virtualUrl, meta, baseHref)));
    }
  })
  .catch(err => console.warn('No chunked PMTiles manifest loaded:', err));

// ---- MapLibre Setup ----
const BASEMAP_STYLES = {
  dark: 'https://tiles.openfreemap.org/styles/dark',
  light: 'https://tiles.openfreemap.org/styles/positron',
  satellite: {
    version: 8,
    sources: {
      'basemap-source': {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        attribution: '&copy; Esri, Earthstar Geographics'
      }
    },
    layers: [{ id: 'basemap-layer', type: 'raster', source: 'basemap-source', paint: { 'raster-fade-duration': 0 } }]
  },
  topo: {
    version: 8,
    sources: {
      'basemap-source': {
        type: 'raster',
        tiles: ['https://a.tile.opentopomap.org/{z}/{x}/{y}.png'],
        tileSize: 256,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM | &copy; opentopomap.org'
      }
    },
    layers: [{ id: 'basemap-layer', type: 'raster', source: 'basemap-source', paint: { 'raster-fade-duration': 0 } }]
  }
};

function getBasemapStyle(id) {
  return BASEMAP_STYLES[id] || BASEMAP_STYLES.dark;
}

const map = new maplibregl.Map({
  container: 'map',
  style: getBasemapStyle(currentBasemap),
  center: [-116.0, 44.0],
  zoom: 4.0,
  maxZoom: 16,
  maxPitch: 75,
  antialias: true,
  trackResize: true,
  attributionControl: true,
});

// ---- Hash sync ----
function updateHash() {
  const center = map.getCenter();
  const zoom = map.getZoom().toFixed(2);
  const { yearMin, yearMax, size } = activeFilters;
  const hash = `#${zoom}/${center.lat.toFixed(5)}/${center.lng.toFixed(5)}/${yearMin}/${yearMax}/${Math.round(size)}`;
  history.replaceState(null, '', hash);
}
function loadHash() {
  const hash = window.location.hash.substring(1);
  if (!hash) return;
  const parts = hash.split('/');
  if (parts.length >= 3) {
    map.jumpTo({
      zoom: parseFloat(parts[0]),
      center: [parseFloat(parts[2]), parseFloat(parts[1])]
    });
  }
  if (parts.length >= 7) {
    activeFilters.yearMin = parseInt(parts[3]) || 1870;
    activeFilters.yearMax = parseInt(parts[4]) || 2026;
    activeFilters.size = parseFloat(parts[6]) || 0;
  } else if (parts.length >= 6) {
    activeFilters.yearMin = parseInt(parts[3]) || 1870;
    activeFilters.yearMax = parseInt(parts[4]) || 2026;
    activeFilters.size = parseFloat(parts[5]) || 0;
  }
}
loadHash();

map.on('moveend', () => {
  updateHash();
});

// ---- Covered Countries (non-GWIS high-res datasets, highlighted green when zoomed out far) ----
const COVERED_COUNTRIES = [
  'United States of America', 'Canada', 'Australia',
  'Albania', 'Algeria', 'Austria', 'Belarus', 'Belgium', 'Bosnia and Herzegovina',
  'Bulgaria', 'Croatia', 'Cyprus', 'Czech Republic', 'Denmark', 'Estonia', 'Finland',
  'France', 'Germany', 'Greece', 'Hungary', 'Ireland', 'Italy', 'Latvia', 'Lithuania',
  'Luxembourg', 'Macedonia', 'Montenegro', 'Morocco', 'Netherlands', 'Northern Cyprus',
  'Norway', 'Poland', 'Portugal', 'Republic of Serbia', 'Romania', 'Slovakia',
  'Slovenia', 'Spain', 'Sweden', 'Switzerland', 'Tunisia', 'Turkey', 'Ukraine',
  'United Kingdom', 'Lebanon', 'Syria', 'Israel', 'West Bank', 'Jordan', 'Libya',
  'Egypt', 'Kosovo', 'Moldova', 'Georgia', 'Armenia', 'Azerbaijan'
];

// ---- Fire PMTiles Sources (with bounds & maxzoom so MapLibre only fetches relevant tiles) ----
const FIRE_SOURCES = [
  { id: 'fires-source', fillId: 'fires-fill', outlineId: 'fires-outline', file: './fires.pmtiles', bounds: [-179.5, 17.5, -65.0, 72.0], maxzoom: 12 },
  { id: 'fires-canada-source', fillId: 'fires-canada-fill', outlineId: 'fires-canada-outline', file: './fires_canada.pmtiles', bounds: [-141.5, 41.5, -52.0, 72.0], maxzoom: 11 },
  { id: 'fires-au-west-source', fillId: 'fires-au-west-fill', outlineId: 'fires-au-west-outline', file: './fires_australia_west.pmtiles', bounds: [112.0, -44.0, 138.5, -10.0], maxzoom: 11 },
  { id: 'fires-au-east-source', fillId: 'fires-au-east-fill', outlineId: 'fires-au-east-outline', file: './fires_australia_east.pmtiles', bounds: [137.5, -44.0, 154.5, -10.0], maxzoom: 11 },
  { id: 'fires-europe-source', fillId: 'fires-europe-fill', outlineId: 'fires-europe-outline', file: './fires_europe.pmtiles', bounds: [-25.0, 27.0, 46.0, 72.0], maxzoom: 11 },
  { id: 'fires-gwis-0207-source', fillId: 'fires-gwis-0207-fill', outlineId: 'fires-gwis-0207-outline', file: './fires_gwis_2002_2007.pmtiles', maxzoom: 9 },
  { id: 'fires-gwis-0813-source', fillId: 'fires-gwis-0813-fill', outlineId: 'fires-gwis-0813-outline', file: './fires_gwis_2008_2013.pmtiles', maxzoom: 9 },
  { id: 'fires-gwis-1419-source', fillId: 'fires-gwis-1419-fill', outlineId: 'fires-gwis-1419-outline', file: './fires_gwis_2014_2019.pmtiles', maxzoom: 9 },
  { id: 'fires-gwis-2025-source', fillId: 'fires-gwis-2025-fill', outlineId: 'fires-gwis-2025-outline', file: './fires_gwis_2020_2025.pmtiles', maxzoom: 9 }
];

// Stable region-based year ranges (prevents color jitter when panning within a region)
function getRegionYearRange(lng, lat, zoom) {
  if (zoom < 3.5) return [1870, 2026];
  // Australia
  if (lng >= 110 && lng <= 156 && lat >= -45 && lat <= -9) return [1900, 2024];
  // Canada (north of ~49°N, excluding Alaska west of -141°)
  if (lng >= -141 && lng <= -52 && lat >= 49.0 && lat <= 72) return [1972, 2024];
  // United States (CONUS + Alaska + Hawaii)
  if ((lng >= -126 && lng <= -66 && lat >= 24 && lat < 49.0) ||
      (lng >= -179.5 && lng < -141 && lat >= 51 && lat <= 72) ||
      (lng >= -161 && lng <= -154 && lat >= 18 && lat <= 23)) {
    return [1870, 2025];
  }
  // Europe / Mediterranean & Rest of World (EFFIS + GWIS 2002-2026)
  return [2002, 2026];
}

function updateViewportYearRange() {
  if (colorMode !== 'decade') return;
  const c = map.getCenter();
  const [newMin, newMax] = getRegionYearRange(c.lng, c.lat, map.getZoom());

  if (newMin !== activeYearMin || newMax !== activeYearMax) {
    activeYearMin = newMin;
    activeYearMax = newMax;
    const colorExpr = buildColorExpression();
    for (const src of FIRE_SOURCES) {
      if (map.getLayer(src.fillId)) map.setPaintProperty(src.fillId, 'fill-color', colorExpr);
      if (map.getLayer(src.outlineId)) map.setPaintProperty(src.outlineId, 'line-color', colorExpr);
    }
    updateLegend();
    if (currentPopup && currentPopup.isOpen() && clickFeatures.length > 0) {
      renderFirePopup();
    }
  }
}

map.on('moveend', updateViewportYearRange);

// Re-apply highlight state whenever vector tiles load
map.on('sourcedata', (e) => {
  if (e.isSourceLoaded && popupActiveId !== null && FIRE_SOURCES.some(s => s.id === e.sourceId)) {
    try {
      map.setFeatureState({ source: e.sourceId, sourceLayer: 'fires', id: popupActiveId }, { popup: true });
    } catch (err) {}
  }
});

map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');

window.addEventListener('resize', () => map.resize());

// ---- Basemap setup ----
function setupBasemap(id) {
  currentBasemap = id;
  map.setStyle(getBasemapStyle(id));
}

// ---- Projection setup (auto globe <= z4.8, flat >= z5.2 with hysteresis; runs on next animation frame while moving) ----
let projectionSwitchPending = false;
function updateAutoProjection() {
  const z = map.getZoom();
  const target = currentProjection === 'globe'
    ? (z >= 5.2 ? 'mercator' : 'globe')
    : (z <= 4.8 ? 'globe' : 'mercator');
  if (target === currentProjection || projectionSwitchPending) return;
  projectionSwitchPending = true;
  requestAnimationFrame(() => {
    projectionSwitchPending = false;
    const zNow = map.getZoom();
    const latestTarget = currentProjection === 'globe'
      ? (zNow >= 5.2 ? 'mercator' : 'globe')
      : (zNow <= 4.8 ? 'globe' : 'mercator');
    if (latestTarget === currentProjection) return;
    currentProjection = latestTarget;
    if (latestTarget === 'globe' && terrainMode === '3d') {
      map.setTerrain(null);
    }
    map.setProjection({ type: latestTarget });
    if (latestTarget === 'mercator' && terrainMode === '3d' && map.getSource('terrain-source')) {
      map.setTerrain({ source: 'terrain-source', exaggeration: terrainExaggeration });
    }
  });
}

function setupProjection(type) {
  currentProjection = type;
  if (type === 'globe' && terrainMode === '3d') {
    map.setTerrain(null);
  }
  map.setProjection({ type: type });
}

map.on('zoom', updateAutoProjection);

// ---- 3D Terrain & Hillshade ----
function setupTerrain(mode, exaggeration = terrainExaggeration) {
  terrainMode = mode;
  terrainExaggeration = parseFloat(exaggeration);
  const viz = (mode === 'hillshade' || mode === '3d') ? 'visible' : 'none';

  if (mode === '3d') {
    if (!map.getSource('terrain-source')) {
      map.addSource('terrain-source', {
        type: 'raster-dem',
        tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
        encoding: 'terrarium',
        tileSize: 256,
        maxzoom: 15
      });
    }
    if (currentProjection !== 'globe') {
      map.setTerrain({ source: 'terrain-source', exaggeration: terrainExaggeration });
    }
  } else {
    map.setTerrain(null);
    try {
      if (map.painter && map.painter.terrain) map.painter.terrain = null;
      if (map.transform && map.transform._elevation !== undefined) map.transform._elevation = 0;
      if (map.transform && map.transform.elevation !== undefined) map.transform.elevation = 0;
    } catch (e) { }
    map.triggerRepaint();
  }

  if (viz === 'visible') {
    if (!map.getSource('terrain-source')) {
      map.addSource('terrain-source', {
        type: 'raster-dem',
        tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
        encoding: 'terrarium',
        tileSize: 256,
        maxzoom: 15
      });
    }

    if (!map.getLayer('hillshade-layer')) {
      map.addLayer({
        id: 'hillshade-layer',
        type: 'hillshade',
        source: 'terrain-source',
        paint: {
          'hillshade-exaggeration': 0.4,
          'hillshade-shadow-color': 'rgba(0,0,0,0.5)',
          'hillshade-highlight-color': 'rgba(255,255,255,0.1)'
        }
      });
    } else {
      map.setLayoutProperty('hillshade-layer', 'visibility', 'visible');
    }
    // Make sure hillshade layer is ALWAYS on top of the fires
    map.moveLayer('hillshade-layer');
  } else {
    if (map.getLayer('hillshade-layer')) {
      map.setLayoutProperty('hillshade-layer', 'visibility', 'none');
    }
  }
}

// ---- Filter logic ----
function matchesFilters(props) {
  const y = props.y || 0;
  if (y < activeFilters.yearMin || y > activeFilters.yearMax) return false;
  if (activeFilters.size > 0) {
    if ((props.ac || 0) < activeFilters.size) return false;
  }
  return true;
}

// ---- Calculate Stats & Update Sidebar ----
// ---- Calculate Stats & Update Sidebar ----
function updateStats() {
  let count = 0, acres = 0, largestAc = 0, largestName = '';

  for (const f of allFeatures) {
    if (matchesFilters(f.properties)) {
      count++;
      const ac = f.properties.ac || 0;
      acres += ac;
      if (ac > largestAc) {
        largestAc = ac;
        largestName = f.properties.n || 'Unnamed';
      }
    }
  }

  filteredCount = count;
  filteredAcres = acres;
  filteredLargest = largestAc > 0 ? `${largestName} (${formatAcres(largestAc)})` : '—';

  const statusEl = document.getElementById('status');
  if (statusEl && dataLoaded) {
    const isFiltered = activeFilters.yearMin > 1870 || activeFilters.yearMax < 2026
      || activeFilters.size > 0;
    const label = isFiltered ? 'Filtered' : 'All fires';
    statusEl.textContent = `${label} · ${formatCount(filteredCount)} shown`;
  }
}

// ---- Build MapLibre filter expression ----
function buildMapFilter() {
  return [
    'all',
    ['>=', ['get', 'y'], activeFilters.yearMin],
    ['<=', ['get', 'y'], activeFilters.yearMax],
    ['>=', ['get', 'ac'], activeFilters.size]
  ];
}

// ---- Build MapLibre fill-color expression ----
function buildColorExpression() {
  let base;
  if (colorMode === 'decade') {
    const flat = getYearColorStops().flatMap(([y, c]) => [y, c]);
    base = ['interpolate', ['linear'], ['get', 'y'], ...flat];
  } else if (colorMode === 'size') {
    const flat = SIZE_COLOR_STOPS.flatMap(([s, c]) => [s, c]);
    base = ['interpolate', ['linear'], ['get', 'ac'], ...flat];
  } else if (colorMode === 'season') {
    base = ['match', ['get', 'se'],
      1, '#81c784', // Spring
      2, '#ff8f00', // Summer
      3, '#e53935', // Fall
      4, '#42a5f5', // Winter
      '#888'        // Unknown
    ];
  } else {
    base = '#ff5c1a';
  }

  return base;
}

function buildFillOpacityExpression() {
  const base = opacityVal * 0.75;
  const hoverBump = Math.min(base + 0.12, 1.0);
  if (popupActiveId !== null && popupStackIds.length > 0) {
    return ['case',
      ['==', ['id'], popupActiveId],
      ['case', ['boolean', ['feature-state', 'hover'], false], hoverBump, base],
      0.0
    ];
  }
  return ['case',
    ['boolean', ['feature-state', 'hover'], false],
    hoverBump,
    base
  ];
}

function buildLineOpacityExpression() {
  if (popupActiveId !== null && popupStackIds.length > 0) {
    return ['case',
      ['in', ['id'], ['literal', popupStackIds]],
      1.0,
      0.0
    ];
  }
  return 1.0;
}

// ---- Apply layers ----
function applyFireLayers() {
  if (dataLoaded) updateStats();
  const colorExpr = buildColorExpression();
  const filterExpr = buildMapFilter();
  const opacityExpr = buildFillOpacityExpression();
  const lineOpacityExpr = buildLineOpacityExpression();

  for (const src of FIRE_SOURCES) {
    if (map.getSource(src.id)) {
      if (map.getLayer(src.fillId)) {
        map.setFilter(src.fillId, filterExpr);
        map.setPaintProperty(src.fillId, 'fill-color', colorExpr);
        map.setPaintProperty(src.fillId, 'fill-opacity', opacityExpr);
      }
      if (map.getLayer(src.outlineId)) {
        map.setFilter(src.outlineId, filterExpr);
        map.setPaintProperty(src.outlineId, 'line-color', colorExpr);
        map.setPaintProperty(src.outlineId, 'line-opacity', lineOpacityExpr);
      }
      if (popupActiveId !== null) {
        try {
          map.setFeatureState({ source: src.id, sourceLayer: 'fires', id: popupActiveId }, { popup: true });
        } catch (err) {}
      }
    }
  }

  if (map.getLayer('hillshade-layer') && map.getLayoutProperty('hillshade-layer', 'visibility') !== 'none') {
    map.moveLayer('hillshade-layer');
  }
  updateLegend();
}

// ---- Cursor: grab default, grabbing (fist) on drag/tilt/rotate ----
map.on('dragstart', () => { map.getCanvas().style.cursor = 'grabbing'; });
map.on('dragend', () => { map.getCanvas().style.cursor = 'grab'; });
map.on('pitchstart', () => { map.getCanvas().style.cursor = 'grabbing'; });
map.on('pitchend', () => { map.getCanvas().style.cursor = 'grab'; });
map.on('rotatestart', () => { map.getCanvas().style.cursor = 'grabbing'; });
map.on('rotateend', () => { map.getCanvas().style.cursor = 'grab'; });

// ---- Hover & Popup state ----
let hoveredId = null;
let hoveredSource = null;
let popupActiveId = null;
let popupActiveSource = null;
let popupStackIds = [];
let mobilePinMarker = null;

function setMobilePin(lng, lat) {
  clearMobilePin();
  if (window.innerWidth > 600) return;
  const el = document.createElement('div');
  el.className = 'mobile-pin-crosshair';
  mobilePinMarker = new maplibregl.Marker({ element: el, anchor: 'center' })
    .setLngLat([lng, lat])
    .addTo(map);
}

function clearMobilePin() {
  if (mobilePinMarker) {
    mobilePinMarker.remove();
    mobilePinMarker = null;
  }
}

function clearHover() {
  if (hoveredId !== null && hoveredSource !== null) {
    try {
      map.setFeatureState({ source: hoveredSource, sourceLayer: 'fires', id: hoveredId }, { hover: false });
    } catch (err) {}
    hoveredId = null;
    hoveredSource = null;
  }
}

map.getCanvas().addEventListener('mouseleave', clearHover);
map.on('dragstart', clearHover);

function setupFireLayerEvents(layerId, sourceId) {
  map.on('mousemove', layerId, (e) => {
    if (isNavActive) return;
    if (e.features && e.features.length > 0) {
      // When a popup is open, only hover the focused fire (not unfocused stack outlines)
      const visibleFeats = (popupActiveId !== null)
        ? e.features.filter(f => f.id === popupActiveId)
        : e.features;
      if (visibleFeats.length === 0) {
        clearHover();
        if (!map.isMoving()) map.getCanvas().style.cursor = 'grab';
        return;
      }
      map.getCanvas().style.cursor = 'pointer';
      const sorted = visibleFeats.slice().sort((a, b) => (a.properties.ac || 0) - (b.properties.ac || 0));
      const topFeature = sorted[0];

      if (hoveredId !== null && (hoveredId !== topFeature.id || hoveredSource !== sourceId)) {
        clearHover();
      }
      if (topFeature.id !== undefined) {
        hoveredId = topFeature.id;
        hoveredSource = sourceId;
        map.setFeatureState({ source: hoveredSource, sourceLayer: 'fires', id: hoveredId }, { hover: true });
      }
    }
  });

  map.on('mouseleave', layerId, () => {
    if (!isNavActive && !map.isMoving()) map.getCanvas().style.cursor = 'grab';
    clearHover();
  });

  map.on('click', layerId, (e) => {
    if (!e.features || e.features.length === 0) return;

    // Query ALL fire sources at the click point
    const activeFillLayers = FIRE_SOURCES.map(s => s.fillId).filter(id => map.getLayer(id));
    const allAtPoint = map.queryRenderedFeatures(e.point, { layers: activeFillLayers });
    if (allAtPoint.length === 0) return;

    // If a fire popup is already open and the user clicked OFF the selected fire
    // (even if an invisible non-stack fire is underneath), just close the popup.
    if (popupActiveId !== null && currentPopup && currentPopup.isOpen()) {
      const clickedInsideSelected = allAtPoint.some(f => f.id === popupActiveId);
      if (!clickedInsideSelected) {
        currentPopup.remove();
        return;
      }
    }

    // Deduplicate by feature id and near-identical (year, rounded acres) duplicates
    const seenIds = new Set();
    const seenSig = new Set();
    const uniqueFeats = [];
    for (const f of allAtPoint) {
      if (f.id !== undefined && seenIds.has(f.id)) continue;
      const sig = `${f.properties.y || 0}_${Math.round((f.properties.ac || 0) / 10)}`;
      if (seenSig.has(sig)) continue;
      if (f.id !== undefined) seenIds.add(f.id);
      seenSig.add(sig);
      uniqueFeats.push(f);
    }

    clickFeatures = uniqueFeats.sort((a, b) =>
      (a.properties.ac || 0) - (b.properties.ac || 0) ||
      (b.properties.y || 0) - (a.properties.y || 0)
    );
    const prevIdx = popupActiveId !== null ? clickFeatures.findIndex(f => f.id === popupActiveId) : -1;
    clickIndex = prevIdx >= 0 ? prevIdx : 0;
    currentPopupLngLat = e.lngLat;
    currentCounty = '';

    fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${e.lngLat.lat}&lon=${e.lngLat.lng}&zoom=10`)
      .then(r => r.json())
      .then(data => {
        if (data && data.address && data.address.county) {
          currentCounty = data.address.county;
          if (currentPopup && currentPopup.isOpen()) renderFirePopup();
        }
      })
      .catch(() => { });

    renderFirePopup();
  });
}

// ---- Popup builder ----
function buildFirePopupHTML() {
  const props = clickFeatures[clickIndex].properties;
  const total = clickFeatures.length;
  const idx = clickIndex;

  const name = props.n || 'Unnamed';
  const year = props.y || '?';
  const agency = AGENCY_LABELS[props.ag] || props.ag || 'Unknown';
  const acres = props.ac ? formatAcres(props.ac) : '—';
  const SEASON_NAMES = { 1: 'Spring', 2: 'Summer', 3: 'Fall', 4: 'Winter' };
  const season = SEASON_NAMES[props.se] || 'Unknown';
  const dur = calcDuration(props.ad, props.cd);

  const decadeColor = interpolateColor(getYearColorStops(), year);
  const seasonColor = SEASON_COLORS[season] || '#aaa';
  const featureColor = getFeatureColor(props);
  const sizeColor = interpolateColor(SIZE_COLOR_STOPS, props.ac || 0);

  const latVal = currentPopupLngLat ? currentPopupLngLat.lat : 0;
  const lngVal = currentPopupLngLat ? currentPopupLngLat.lng : 0;
  const latDisp = Math.abs(latVal).toFixed(3);
  const lngDisp = Math.abs(lngVal).toFixed(3);
  const latHem = latVal >= 0 ? 'N' : 'S';
  const lngHem = lngVal < 0 ? 'W' : 'E';
  const googleMapsUrl = `https://www.google.com/maps?q=${latVal.toFixed(6)},${lngVal.toFixed(6)}`;

  const locHtml = `<a href="${googleMapsUrl}" target="_blank" style="color:inherit; text-decoration:underline; text-underline-offset:2px;">${latDisp}°${latHem}, ${lngDisp}°${lngHem}</a>${currentCounty ? ', ' + currentCounty : ''}`;

  let dateRange = '—';
  if (props.ad) {
    dateRange = formatDate(props.ad);
    if (props.cd && props.cd !== props.ad) {
      dateRange += ` – ${formatDate(props.cd)}`;
      if (dur) dateRange += ` (${dur})`;
    }
  }

  const prevDisabled = idx === 0;
  const nextDisabled = idx === total - 1;
  const navHtml = total > 1 ? `
    <div style="display:flex; align-items:center; flex-shrink:0; gap:3px; user-select:none; transform:translateY(-1.5px);">
      <button onclick="window.firePopupNav(-1)"
        style="background:none; border:none; padding:0 4px; font-size:13px; line-height:1; cursor:${prevDisabled ? 'default' : 'pointer'}; color:${prevDisabled ? 'var(--border)' : 'var(--text-dim)'};"
        ${prevDisabled ? 'disabled' : ''}>&#9664;</button>
      <span style="font-size:11px; color:var(--text-dim); font-variant-numeric:tabular-nums; white-space:nowrap; padding-top:2px;">${idx + 1}&thinsp;/&thinsp;${total}</span>
      <button onclick="window.firePopupNav(1)"
        style="background:none; border:none; padding:0 4px; font-size:13px; line-height:1; cursor:${nextDisabled ? 'default' : 'pointer'}; color:${nextDisabled ? 'var(--border)' : 'var(--text-dim)'};"
        ${nextDisabled ? 'disabled' : ''}>&#9654;</button>
    </div>` : '';

  return `
    <div class="popup-inner" style="border-left: 3px solid ${featureColor};">
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:3px;">
        <div class="popup-title" style="margin-bottom:0;">${escHtml(name)} Fire</div>
        ${navHtml}
      </div>
      <div class="popup-meta">
        <span class="popup-mode-link" style="color:${decadeColor};" onclick="window.setColorMode('decade')">${year}</span>
        <span class="popup-dot">·</span>
        <span class="popup-mode-link" style="color:${seasonColor};" onclick="window.setColorMode('season')">${season}</span>
        <span class="popup-dot">·</span>
        <span>${escHtml(agency)}</span>
      </div>
      <hr style="border:0; border-top:1px solid var(--border); margin:6px 0 8px 0;">
      <div class="popup-grid">
        <div class="popup-row">
          <div class="popup-val popup-mode-link" style="color:${sizeColor};" onclick="window.setColorMode('size')">${acres}</div>
        </div>
        <div class="popup-row">
          <div class="popup-val">${dateRange}</div>
        </div>
      </div>
      <div style="margin-top:5px; font-size:10px; color:var(--text-dim); font-weight:500;">
        ${locHtml}
      </div>
    </div>`;
}

function setPopupHighlight(id, active) {
  if (id === null || id === undefined) return;
  for (const src of FIRE_SOURCES) {
    if (map.getSource(src.id)) {
      try {
        map.setFeatureState({ source: src.id, sourceLayer: 'fires', id }, { popup: active });
      } catch (err) {}
    }
  }
}

function enablePopupWheelPassthrough(popupEl) {
  if (!popupEl || popupEl._wheelBound) return;
  popupEl._wheelBound = true;
  popupEl.addEventListener('wheel', (e) => {
    e.preventDefault();
    map.getCanvas().dispatchEvent(new WheelEvent('wheel', {
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      deltaZ: e.deltaZ,
      deltaMode: e.deltaMode,
      clientX: e.clientX,
      clientY: e.clientY,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      bubbles: true,
      cancelable: true
    }));
  }, { passive: false });
}

function setupMobilePullDown(popup, popupEl) {
  if (!popupEl) return;
  let startY = 0;
  let currentY = 0;
  let isDragging = false;

  const onTouchStart = (e) => {
    if (e.touches.length !== 1) return;
    startY = e.touches[0].clientY;
    currentY = startY;
    isDragging = false;
    popupEl.style.transition = 'none';
  };

  const onTouchMove = (e) => {
    if (e.touches.length !== 1) return;
    currentY = e.touches[0].clientY;
    const deltaY = currentY - startY;

    if (deltaY > 0) {
      const content = popupEl.querySelector('.maplibregl-popup-content');
      const scrollTop = content ? content.scrollTop : 0;
      if (scrollTop <= 0) {
        isDragging = true;
        if (e.cancelable) e.preventDefault();
        popupEl.style.setProperty('--sheet-y', `${deltaY}px`);
      }
    } else if (isDragging) {
      popupEl.style.setProperty('--sheet-y', '0px');
    }
  };

  const onTouchEnd = () => {
    if (!isDragging) return;
    isDragging = false;
    const deltaY = currentY - startY;
    popupEl.style.transition = 'transform 0.2s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease';

    if (deltaY > 60) {
      popupEl.style.setProperty('--sheet-y', '100%');
      popupEl.style.opacity = '0';
      clearAllFireHighlights();
      setTimeout(() => {
        popup.remove();
      }, 200);
    } else {
      popupEl.style.setProperty('--sheet-y', '0px');
    }
  };

  const onTouchCancel = () => {
    if (isDragging) {
      isDragging = false;
      popupEl.style.transition = 'transform 0.2s cubic-bezier(0.16, 1, 0.3, 1)';
      popupEl.style.setProperty('--sheet-y', '0px');
    }
  };

  popupEl.addEventListener('touchstart', onTouchStart, { passive: true });
  popupEl.addEventListener('touchmove', onTouchMove, { passive: false });
  popupEl.addEventListener('touchend', onTouchEnd, { passive: true });
  popupEl.addEventListener('touchcancel', onTouchCancel, { passive: true });
}

function clearAllFireHighlights() {
  const hadSelection = popupActiveId !== null || popupStackIds.length > 0;
  if (popupActiveId !== null) {
    setPopupHighlight(popupActiveId, false);
    popupActiveId = null;
    popupActiveSource = null;
  }
  popupStackIds = [];
  clearMobilePin();
  if (hoveredId !== null && hoveredSource !== null) {
    try {
      map.setFeatureState({ source: hoveredSource, sourceLayer: 'fires', id: hoveredId }, { hover: false });
    } catch (err) {}
    hoveredId = null;
    hoveredSource = null;
  }
  if (hadSelection) {
    applyFireLayers();
  }
}

function renderFirePopup() {
  const html = buildFirePopupHTML();

  const feat = clickFeatures[clickIndex];
  popupStackIds = clickFeatures
    .map(f => f && f.id)
    .filter(id => id !== undefined && id !== null);
  if (feat && feat.id !== undefined) {
    popupActiveId = feat.id;
  }
  applyFireLayers();

  if (currentPopupLngLat) {
    setMobilePin(currentPopupLngLat.lng, currentPopupLngLat.lat);
  }

  if (currentPopup && currentPopup.isOpen()) {
    currentPopup.setLngLat(currentPopupLngLat).setHTML(html);
  } else {
    if (currentPopup) currentPopup.remove();
    currentPopup = new maplibregl.Popup({
      maxWidth: '420px',
      closeButton: true,
      anchor: 'bottom',
      closeOnClick: false
    })
      .setLngLat(currentPopupLngLat)
      .setHTML(html);

    currentPopup.on('close', () => {
      clearAllFireHighlights();
    });

    currentPopup.addTo(map);
    enablePopupWheelPassthrough(currentPopup.getElement());
    if (window.innerWidth <= 600) {
      setupMobilePullDown(currentPopup, currentPopup.getElement());
    }
  }
}

// Global Esc & Arrow key listener (arrow keys step through fire stack when open)
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && currentPopup) {
    currentPopup.remove();
    return;
  }
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
      currentPopup && currentPopup.isOpen() && clickFeatures.length > 1) {
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    e.preventDefault();
    e.stopPropagation();
    window.firePopupNav(e.key === 'ArrowLeft' ? -1 : 1);
  }
}, true);

// Global color mode switcher (called from popup links)
window.setColorMode = function (mode) {
  colorMode = mode;
  saveSettings();
  if (dataLoaded) {
    applyFireLayers();
    // Re-render popup in-place so left border + colors update immediately
    if (currentPopup && currentPopup.isOpen() && clickFeatures.length > 0) {
      renderFirePopup();
    }
  }
};

// Global nav handler called by inline button onclick
window.firePopupNav = function (dir) {
  const next = clickIndex + dir;
  if (next < 0 || next >= clickFeatures.length) return;
  clickIndex = next;
  renderFirePopup();
};

// Compass needle & double-right-click to reset pitch/bearing
function resetCompass() {
  if (map) {
    map.easeTo({ pitch: 0, bearing: 0, duration: 800 });
  }
}
window.resetCompass = resetCompass;

const compassNeedleEl = document.getElementById('compass-needle-svg');
let lastCompassBearing = null;
function updateCompassRotation() {
  if (!compassNeedleEl || !map) return;
  const bearing = map.getBearing();
  if (bearing === lastCompassBearing) return;
  lastCompassBearing = bearing;
  compassNeedleEl.style.transform = `rotate(${-bearing}deg)`;
}
map.on('rotate', updateCompassRotation);
map.on('move', updateCompassRotation);

let lastRightClick = 0;
let rightClickTimer = null;
let rightDownPos = null;

map.getCanvas().addEventListener('mousedown', (e) => {
  if (e.button === 2) {
    rightDownPos = { x: e.clientX, y: e.clientY };
  }
});

function openReverseGeocodedLocationPopup(lng, lat) {
  showLocationPopup(lng, lat, 'Loading location…');

  fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=12`)
    .then(r => r.json())
    .then(data => {
      if (!currentPopup || !currentPopup.isOpen() || clickFeatures.length > 0) return;
      const addr = data && data.address ? data.address : {};
      const parts = [
        addr.city || addr.town || addr.village || addr.hamlet || addr.suburb || addr.county || addr.natural || addr.tourism,
        addr.state || addr.country
      ].filter(Boolean);
      const label = parts.length > 0 ? parts.join(', ') : (data && data.display_name ? data.display_name.split(',').slice(0, 2).join(',') : 'Selected Location');
      currentPopup.setHTML(buildLocationPopupHTML(label, lng, lat));
    })
    .catch(() => {
      if (currentPopup && currentPopup.isOpen() && clickFeatures.length === 0) {
        currentPopup.setHTML(buildLocationPopupHTML('Selected Location', lng, lat));
      }
    });
}

map.on('contextmenu', (e) => {
  if (e.originalEvent) e.originalEvent.preventDefault();
  // Ignore contextmenu if the user was right-click dragging (rotating/pitching)
  if (rightDownPos && e.originalEvent) {
    const moved = Math.hypot(e.originalEvent.clientX - rightDownPos.x, e.originalEvent.clientY - rightDownPos.y);
    if (moved > 5) {
      rightDownPos = null;
      return;
    }
  }
  rightDownPos = null;

  const now = Date.now();
  if (now - lastRightClick < 400) {
    if (rightClickTimer) {
      clearTimeout(rightClickTimer);
      rightClickTimer = null;
    }
    resetCompass();
  } else {
    const { lng, lat } = e.lngLat;
    if (rightClickTimer) clearTimeout(rightClickTimer);
    rightClickTimer = setTimeout(() => {
      rightClickTimer = null;
      openReverseGeocodedLocationPopup(lng, lat);
    }, 320);
  }
  lastRightClick = now;
});

// ---- Middle-click pivot zoom/rotate navigation (from climate-visualizer) ----
let isNavActive = false, wasNavActiveOnDown = false, middleStartPos = { x: 0, y: 0 }, middleCurrentPos = { x: 0, y: 0 }, middleStartLlngLat = null, isDraggingNav = false, smoothedProj = null, navSmoothX = 0, navSmoothY = 0, middleStartTime = 0, navCanvasRect = null;
const crosshair = document.getElementById('nav-crosshair');
const terrainSelectEl = document.getElementById('terrain-select');
window.addEventListener('resize', () => { navCanvasRect = null; }, { passive: true });

map.getCanvas().addEventListener('mousedown', (e) => {
  if (e.button === 1) e.preventDefault();
});

map.getCanvas().addEventListener('pointerdown', (e) => {
  if (window.innerWidth < 600) return;
  document.body.classList.add('grabbing');
  if (e.button === 1 && e.pointerType !== 'touch') {
    e.preventDefault();
    wasNavActiveOnDown = isNavActive;
    if (isNavActive) return;
    middleStartTime = Date.now();
    middleStartPos = { x: e.clientX, y: e.clientY };
    middleCurrentPos = { x: e.clientX, y: e.clientY };
    navSmoothX = 0; navSmoothY = 0; isDraggingNav = false; isNavActive = true;
    map.getCanvas().style.cursor = '';
    navCanvasRect = map.getCanvas().getBoundingClientRect();
    const pivot = map.unproject([e.clientX - navCanvasRect.left, e.clientY - navCanvasRect.top]);
    middleStartLlngLat = (!isNaN(pivot.lng) && !isNaN(pivot.lat)) ? pivot : null;
    smoothedProj = null;
    if (crosshair) {
      crosshair.style.left = e.clientX + 'px';
      crosshair.style.top = e.clientY + 'px';
      crosshair.style.display = 'block';
    }
    map.triggerRepaint();
  }
});

window.addEventListener('pointermove', (e) => {
  if (isNavActive) {
    middleCurrentPos = { x: e.clientX, y: e.clientY };
    if (!isDraggingNav && Math.hypot(e.clientX - middleStartPos.x, e.clientY - middleStartPos.y) > 10) {
      isDraggingNav = true;
    }
  }
}, { passive: true });

window.addEventListener('pointerup', (e) => {
  document.body.classList.remove('grabbing');
  ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'].forEach(d => document.body.classList.remove('nav-' + d));
  if (e.button === 1 && isNavActive) {
    if (isDraggingNav || Date.now() - middleStartTime > 300 || wasNavActiveOnDown) {
      isNavActive = false;
      if (crosshair) crosshair.style.display = 'none';
    }
  } else if (e.button === 0 && isNavActive) {
    isNavActive = false;
    if (crosshair) crosshair.style.display = 'none';
  }
  if (!isNavActive) {
    ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'].forEach(d => document.body.classList.remove('nav-' + d));
    currentNavDir = '';
    navSmoothX = 0;
    navSmoothY = 0;
  }
});

let currentNavDir = '';
map.on('render', () => {
  if (!isNavActive) return;
  let dx = middleCurrentPos.x - middleStartPos.x, dy = middleCurrentPos.y - middleStartPos.y;
  if (Math.abs(dx) < 5 && Math.abs(dy) < 5) { dx = 0; dy = 0; }
  else {
    if (Math.abs(dy) > Math.abs(dx) * 10.0) dx = 0;
    else if (Math.abs(dx) > Math.abs(dy) * 10.0) dy = 0;
  }

  let nextDir = '';
  if (dx !== 0 || dy !== 0) {
    if (Math.abs(dy) >= Math.abs(dx)) nextDir = dy > 0 ? 's' : 'n';
    else nextDir = dx > 0 ? 'e' : 'w';
  }
  if (nextDir !== currentNavDir) {
    ['n', 'e', 's', 'w'].forEach(d => document.body.classList.remove('nav-' + d));
    if (nextDir) document.body.classList.add('nav-' + nextDir);
    currentNavDir = nextDir;
  }

  const is3D = terrainSelectEl && terrainSelectEl.value === '3d';
  if (is3D) {
    navSmoothX = navSmoothX * 0.8 + dx * 0.2;
    navSmoothY = navSmoothY * 0.8 + dy * 0.2;
  } else {
    navSmoothX = dx;
    navSmoothY = dy;
  }
  if (navSmoothX !== 0 || navSmoothY !== 0) {
    const currentZoom = map.getZoom();
    const minZoom = 1.5, maxZoom = is3D ? 11 : 14, softMargin = 1.5;
    let zoomDelta = -navSmoothY * 0.0005;
    if (zoomDelta > 0) {
      const dist = maxZoom - currentZoom;
      if (dist <= 0) zoomDelta = 0;
      else if (dist < softMargin) zoomDelta = Math.min(zoomDelta * (dist / softMargin), dist * 0.5);
    } else if (zoomDelta < 0) {
      const dist = currentZoom - minZoom;
      if (dist <= 0) zoomDelta = 0;
      else if (dist < softMargin) zoomDelta = Math.max(zoomDelta * (dist / softMargin), -dist * 0.5);
    }
    map.jumpTo({ zoom: currentZoom + zoomDelta, bearing: map.getBearing() + (navSmoothX * 0.012) });
    if (middleStartLlngLat) {
      const rect = navCanvasRect || (navCanvasRect = map.getCanvas().getBoundingClientRect());
      const rawProj = map.project(middleStartLlngLat);
      if (!smoothedProj || !is3D) smoothedProj = { x: rawProj.x, y: rawProj.y };
      else {
        const rotStr = Math.min(0.3, Math.abs(navSmoothX) * 0.01);
        const k = 0.5 + rotStr;
        smoothedProj.x = smoothedProj.x * k + rawProj.x * (1 - k);
        smoothedProj.y = smoothedProj.y * k + rawProj.y * (1 - k);
      }
      const panFactor = is3D ? 0.8 : 1.0;
      const offX = (smoothedProj.x - (middleStartPos.x - rect.left)) * panFactor;
      const offY = (smoothedProj.y - (middleStartPos.y - rect.top)) * panFactor;
      if (!isNaN(offX) && (Math.abs(offX) > 0.05 || Math.abs(offY) > 0.05)) {
        if (Math.abs(offX) < 150 && Math.abs(offY) < 150) map.panBy([offX, offY], { duration: 0 });
      }
    }
  }
  map.triggerRepaint();
});

function buildLocationPopupHTML(title, lng, lat) {
  const latStr = lat.toFixed(3);
  const lngDisp = Math.abs(lng).toFixed(3);
  const lngHem = lng < 0 ? 'W' : 'E';
  const latHem = lat >= 0 ? 'N' : 'S';
  const googleMapsUrl = `https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
  return `
    <div class="popup-inner" style="border-left: 3px solid var(--text-dim);">
      <div class="popup-title" style="margin-bottom:4px;">${escHtml(title)}</div>
      <div style="font-size:10px; color:var(--text-dim); font-weight:500;">
        <a href="${googleMapsUrl}" target="_blank" style="color:inherit; text-decoration:underline; text-underline-offset:2px;">${Math.abs(lat).toFixed(3)}°${latHem}, ${lngDisp}°${lngHem}</a>
      </div>
    </div>`;
}

function showLocationPopup(lng, lat, title) {
  clearAllFireHighlights();
  clickFeatures = [];
  currentPopupLngLat = new maplibregl.LngLat(lng, lat);
  setMobilePin(lng, lat);
  const html = buildLocationPopupHTML(title, lng, lat);
  if (currentPopup && currentPopup.isOpen()) {
    currentPopup.setLngLat(currentPopupLngLat).setHTML(html);
  } else {
    if (currentPopup) currentPopup.remove();
    currentPopup = new maplibregl.Popup({
      maxWidth: '420px',
      closeButton: true,
      anchor: 'bottom',
      closeOnClick: false
    })
      .setLngLat(currentPopupLngLat)
      .setHTML(html)
      .addTo(map);
    currentPopup.on('close', () => {
      clearAllFireHighlights();
    });
    if (window.innerWidth <= 600) {
      setupMobilePullDown(currentPopup, currentPopup.getElement());
    }
  }
}

// Left-click on empty map area: just close any open popup
map.on('click', (e) => {
  const activeFillLayers = FIRE_SOURCES.map(s => s.fillId).filter(id => map.getLayer(id));
  const features = activeFillLayers.length > 0
    ? map.queryRenderedFeatures(e.point, { layers: activeFillLayers })
    : [];
  if (features.length > 0) return;

  if (currentPopup && currentPopup.isOpen()) {
    currentPopup.remove();
  }
});

// ---- Utility functions ----
function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function acToDisplay(ac) {
  if (currentUnits === 'metric') return ac * 0.404686;
  if (currentUnits === 'sqmi') return ac / 640;
  if (currentUnits === 'sqkm') return ac * 0.00404686;
  return ac; // imperial = acres
}

const UNIT_LABEL = {
  imperial: 'acres',
  metric: 'ha',
  sqmi: 'mi²',
  sqkm: 'km²',
};

function formatAcresValue(ac) {
  const v = acToDisplay(ac);
  if (v === 0) return '0';
  let suffix = '';
  let value = v;
  if (v >= 1000000) {
    value = v / 1000000;
    suffix = 'M';
  } else if (v >= 1000) {
    value = v / 1000;
    suffix = 'K';
  }
  
  let formatted = '';
  if (value >= 100) {
    formatted = value.toFixed(0);
  } else if (value >= 10) {
    formatted = value.toFixed(1);
  } else {
    formatted = value.toFixed(2);
  }
  return formatted + suffix;
}

function formatAcres(ac) {
  const unit = UNIT_LABEL[currentUnits] || 'acres';
  return formatAcresValue(ac) + ' ' + unit;
}

function formatAcresShort(ac) {
  return formatAcres(ac);
}

function formatCount(n) {
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return n.toLocaleString();
}

function formatDate(s) {
  if (!s) return '—';
  const d = new Date(s + 'T12:00:00Z'); // noon UTC avoids timezone shift
  if (isNaN(d)) return s;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function calcDuration(start, end) {
  if (!start || !end) return null;
  const s = new Date(start), e = new Date(end);
  if (isNaN(s) || isNaN(e)) return null;
  const days = Math.round((e - s) / 86400000);
  if (days < 0 || days > 500) return null;
  if (days === 0) return '< 1 day';
  if (days === 1) return '1 day';
  return `${days} days`;
}



// ---- Legend ----
function updateLegend() {
  const titleEl = document.getElementById('layer-title');
  const itemsEl = document.getElementById('legend-content');
  itemsEl.innerHTML = '';

  if (colorMode === 'decade') {
    titleEl.textContent = 'Year';
    const stops = getYearColorStops();
    const gradColors = stops.map(([, c]) => c).join(', ');
    const minY = Math.round(stops[0][0]);
    const maxY = Math.round(stops[stops.length - 1][0]);
    itemsEl.innerHTML = `
      <div style="width:100%; height:10px; border-radius:3px; background:linear-gradient(to right, ${gradColors}); margin-bottom:4px;"></div>
      <div style="display:flex; justify-content:space-between; font-size:9px; color:var(--text-dim);">
        <span>${minY}</span><span>${maxY}</span>
      </div>`;
  } else if (colorMode === 'size') {
    titleEl.textContent = 'Size';
    const gradColors = SIZE_COLOR_STOPS.map(([, c]) => c).join(', ');
    itemsEl.innerHTML = `
      <div style="width:100%; height:10px; border-radius:3px; background:linear-gradient(to right, ${gradColors}); margin-bottom:4px;"></div>
      <div style="display:flex; justify-content:space-between; font-size:9px; color:var(--text-dim);">
        <span>0</span><span>500K+ acres</span>
      </div>`;
  } else if (colorMode === 'season') {
    titleEl.textContent = 'Season';
    for (const [season, color] of Object.entries(SEASON_COLORS)) {
      itemsEl.innerHTML += `<div class="legend-row"><span class="legend-swatch" style="background:${color}"></span>${season}</div>`;
    }
  }
}


const STATE_BOUNDS = {
  CA: [[-124.48, 32.53], [-114.13, 42.01]],
  AK: [[-179.15, 51.21], [-129.98, 71.39]],
  AZ: [[-114.82, 31.33], [-109.04, 37.0]],
  CO: [[-109.06, 36.99], [-102.04, 41.0]],
  ID: [[-117.24, 41.99], [-111.04, 49.0]],
  MT: [[-116.05, 44.36], [-104.04, 49.0]],
  NV: [[-120.01, 35.0], [-114.04, 42.0]],
  NM: [[-109.05, 31.33], [-103.0, 37.0]],
  OR: [[-124.65, 41.99], [-116.46, 46.29]],
  UT: [[-114.05, 37.0], [-109.04, 42.0]],
  WA: [[-124.85, 45.54], [-116.92, 49.0]],
  WY: [[-111.05, 41.0], [-104.05, 45.0]]
};



function updateBorders() {
  const mode = document.getElementById('borders-select').value;
  currentBorders = mode;
  saveSettings();

  if (!map.getSource('borders-source')) {
    map.addSource('borders-source', {
      type: 'geojson',
      data: './borders.json'
    });
  }
  if (!map.getSource('state-borders-source')) {
    map.addSource('state-borders-source', {
      type: 'geojson',
      data: './borders_state.json'
    });
  }

  if (!map.getSource('county-borders-source')) {
    map.addSource('county-borders-source', {
      type: 'geojson',
      data: './borders_county.json'
    });
  }

  const borderColor = '#000000';
  const borderOpacity = 1.0;
  const stateBorderColor = '#000000';
  const stateBorderOpacity = 0.5;
  const countyBorderColor = '#000000';
  const countyBorderOpacity = 0.3;

  // Handle National Borders
  if (mode === 'national' || mode === 'state' || mode === 'county') {
    if (!map.getLayer('borders-layer')) {
      map.addLayer({
        id: 'borders-layer',
        type: 'line',
        source: 'borders-source',
        paint: {
          'line-color': borderColor,
          'line-width': 1.0,
          'line-opacity': borderOpacity
        }
      });
    } else {
      map.setLayoutProperty('borders-layer', 'visibility', 'visible');
      map.setPaintProperty('borders-layer', 'line-color', borderColor);
      map.setPaintProperty('borders-layer', 'line-opacity', borderOpacity);
    }
    map.moveLayer('borders-layer'); // Enforce top layering
  } else {
    if (map.getLayer('borders-layer')) map.setLayoutProperty('borders-layer', 'visibility', 'none');
  }

  // Handle State Borders
  if (mode === 'state' || mode === 'county') {
    if (!map.getLayer('state-borders-layer')) {
      map.addLayer({
        id: 'state-borders-layer',
        type: 'line',
        source: 'state-borders-source',
        paint: {
          'line-color': stateBorderColor,
          'line-width': 0.75,
          'line-opacity': stateBorderOpacity
        }
      });
    } else {
      map.setLayoutProperty('state-borders-layer', 'visibility', 'visible');
      map.setPaintProperty('state-borders-layer', 'line-color', stateBorderColor);
      map.setPaintProperty('state-borders-layer', 'line-opacity', stateBorderOpacity);
    }
    if (map.getLayer('borders-layer')) {
      map.moveLayer('state-borders-layer', 'borders-layer');
    } else {
      map.moveLayer('state-borders-layer');
    }
  } else {
    if (map.getLayer('state-borders-layer')) map.setLayoutProperty('state-borders-layer', 'visibility', 'none');
  }

  // Handle County Borders
  if (mode === 'county') {
    if (!map.getLayer('county-borders-layer')) {
      map.addLayer({
        id: 'county-borders-layer',
        type: 'line',
        source: 'county-borders-source',
        paint: {
          'line-color': countyBorderColor,
          'line-width': 0.5,
          'line-opacity': countyBorderOpacity
        }
      });
    } else {
      map.setLayoutProperty('county-borders-layer', 'visibility', 'visible');
      map.setPaintProperty('county-borders-layer', 'line-color', countyBorderColor);
      map.setPaintProperty('county-borders-layer', 'line-opacity', countyBorderOpacity);
    }
    if (map.getLayer('state-borders-layer')) {
      map.moveLayer('county-borders-layer', 'state-borders-layer');
    } else if (map.getLayer('borders-layer')) {
      map.moveLayer('county-borders-layer', 'borders-layer');
    } else {
      map.moveLayer('county-borders-layer');
    }
  } else {
    if (map.getLayer('county-borders-layer')) map.setLayoutProperty('county-borders-layer', 'visibility', 'none');
  }
}

let fireEventsBound = false;

async function addFireLayers() {
  await chunksReadyPromise;
  if (!map.getStyle()) return;

  // Insert fires below the first symbol (label) layer so place/road labels remain readable
  let firstSymbolId = undefined;
  const styleLayers = map.getStyle().layers || [];
  for (const layer of styleLayers) {
    if (layer.type === 'symbol') {
      firstSymbolId = layer.id;
      break;
    }
  }

  // Highlight countries with fire data in green when zoomed out very far
  if (!map.getSource('covered-countries-source')) {
    map.addSource('covered-countries-source', {
      type: 'geojson',
      data: './countries.geojson'
    });
  }
  const countryFilter = ['in', ['get', 'name'], ['literal', COVERED_COUNTRIES]];
  if (!map.getLayer('covered-countries-fill')) {
    map.addLayer({
      id: 'covered-countries-fill',
      type: 'fill',
      source: 'covered-countries-source',
      filter: countryFilter,
      paint: {
        'fill-color': '#2ecc71',
        'fill-opacity': ['interpolate', ['linear'], ['zoom'],
          2.0, 0.35,
          3.2, 0.18,
          4.0, 0.0
        ]
      }
    }, firstSymbolId);
  }
  if (!map.getLayer('covered-countries-outline')) {
    map.addLayer({
      id: 'covered-countries-outline',
      type: 'line',
      source: 'covered-countries-source',
      filter: countryFilter,
      paint: {
        'line-color': '#2ecc71',
        'line-width': 1.2,
        'line-opacity': ['interpolate', ['linear'], ['zoom'],
          2.0, 0.8,
          3.5, 0.3,
          4.0, 0.0
        ]
      }
    }, firstSymbolId);
  }

  const colorExpr = buildColorExpression();
  const filterExpr = buildMapFilter();

  for (const src of FIRE_SOURCES) {
    const pmtilesUrl = new URL(src.file, window.location.href).href;

    if (!map.getSource(src.id)) {
      const srcDef = {
        type: 'vector',
        url: `pmtiles://${pmtilesUrl}`,
        minzoom: 2,
        maxzoom: src.maxzoom || 12
      };
      if (src.bounds) srcDef.bounds = src.bounds;
      map.addSource(src.id, srcDef);
    }

    if (!map.getLayer(src.fillId)) {
      map.addLayer({
        id: src.fillId,
        type: 'fill',
        source: src.id,
        'source-layer': 'fires',
        filter: filterExpr,
        paint: {
          'fill-color': colorExpr,
          'fill-opacity': ['case',
            ['any', ['boolean', ['feature-state', 'hover'], false], ['boolean', ['feature-state', 'popup'], false]],
            Math.min(opacityVal + 0.35, 1.0),
            opacityVal * 0.75
          ],
          'fill-antialias': true
        }
      }, firstSymbolId);
    }

    if (!map.getLayer(src.outlineId)) {
      map.addLayer({
        id: src.outlineId,
        type: 'line',
        source: src.id,
        'source-layer': 'fires',
        filter: filterExpr,
        paint: {
          'line-color': colorExpr,
          'line-width': ['interpolate', ['linear'], ['zoom'],
            3, 0.3,
            7, 0.5,
            10, 0.8,
            14, 1.3
          ],
          'line-opacity': 1.0
        }
      }, firstSymbolId);
    }

    if (!fireEventsBound) {
      setupFireLayerEvents(src.fillId, src.id);
    }
  }

  fireEventsBound = true;
  applyFireLayers();
}

function loadFireIndex() {
  fetch('./fires_index.json')
    .then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(data => {
      const rows = data.rows || [];
      allFeatures = rows.map(r => ({
        id: r[0],
        bbox: [r[9], r[10], r[11], r[12]],
        properties: {
          y: r[1],
          n: r[2],
          ag: r[3],
          ac: r[4],
          c: r[5],
          ad: r[6],
          cd: '',
          se: r[7],
          st: r[8]
        }
      }));
      dataLoaded = true;
      updateStats();
    })
    .catch(err => {
      console.error('Error loading fire index:', err);
      const statusEl = document.getElementById('status');
      if (statusEl && !dataLoaded) statusEl.textContent = 'Ready';
    });
}

// ---- Re-add custom layers whenever style loads (initial load + basemap switch) ----
map.on('style.load', () => {
  currentProjection = map.getZoom() < 5.0 ? 'globe' : 'mercator';
  setupProjection(currentProjection);
  addFireLayers();
  updateBorders();
  setupTerrain(terrainMode, terrainExaggeration);
});

// ---- Initial UI sync & background metadata index load ----
map.on('load', () => {
  document.getElementById('year-min').value = activeFilters.yearMin;
  document.getElementById('year-max').value = activeFilters.yearMax;
  document.getElementById('size-filter').value = activeFilters.size > 0 ? (activeFilters.size / (currentUnits === 'metric' ? 1 / 0.404686 : 1)).toFixed(0) : '';
  document.getElementById('basemap').value = currentBasemap;
  document.getElementById('borders-select').value = currentBorders;
  document.getElementById('units-select').value = currentUnits;
  document.getElementById('opacity-slider').value = opacityVal * 100;
  document.getElementById('theme-select').value = document.body.classList.contains('light-mode') ? 'light' : 'dark';
  document.getElementById('terrain-select').value = terrainMode;
  document.getElementById('terrain-exaggeration').value = terrainExaggeration;

  loadFireIndex();
});

document.getElementById('borders-select').addEventListener('change', () => {
  updateBorders();
});

// ---- Filter event listeners ----
function applyYearFilter() {
  const minEl = document.getElementById('year-min');
  const maxEl = document.getElementById('year-max');
  const minY = parseInt(minEl.value) || 1870;
  const maxY = parseInt(maxEl.value) || 2025;
  activeFilters.yearMin = Math.min(minY, maxY);
  activeFilters.yearMax = Math.max(minY, maxY);
  updateHash();
  applyFireLayers();
}

document.getElementById('year-min').addEventListener('change', applyYearFilter);
document.getElementById('year-max').addEventListener('change', applyYearFilter);

document.getElementById('size-filter').addEventListener('input', e => {
  // value is always in acres; when metric, user types ha and we convert
  const raw = parseFloat(e.target.value);
  if (isNaN(raw) || e.target.value === '') {
    activeFilters.size = 0;
  } else {
    // Convert displayed unit back to acres for internal comparison
    const toAcres = { imperial: 1, metric: 1 / 0.404686, sqmi: 640, sqkm: 1 / 0.00404686 };
    activeFilters.size = raw * (toAcres[currentUnits] || 1);
  }
  updateHash();
  applyFireLayers();
});

document.getElementById('basemap').addEventListener('change', e => {
  setupBasemap(e.target.value);
  saveSettings();
});



document.getElementById('opacity-slider').addEventListener('input', e => {
  opacityVal = parseInt(e.target.value) / 100;
  const opacityExpr = buildFillOpacityExpression();

  for (const src of FIRE_SOURCES) {
    if (map.getLayer(src.fillId)) {
      map.setPaintProperty(src.fillId, 'fill-opacity', opacityExpr);
    }
  }
});

document.getElementById('opacity-slider').addEventListener('change', () => {
  saveSettings();
});

document.getElementById('opacity-row').addEventListener('wheel', e => {
  e.preventDefault();
  const delta = e.deltaY > 0 ? -5 : 5;
  const slider = document.getElementById('opacity-slider');
  slider.value = Math.min(100, Math.max(0, parseInt(slider.value) + delta));
  slider.dispatchEvent(new Event('input'));
});

// ---- Scrollable controls (wheel to adjust numbers & cycle dropdowns) ----
function makeNumberScrollable(el, getStep, min, max, eventName = 'change') {
  if (!el) return;
  el.addEventListener('wheel', e => {
    e.preventDefault();
    const cur = parseFloat(el.value) || 0;
    const step = typeof getStep === 'function' ? getStep(cur) : getStep;
    const next = Math.min(max, Math.max(min, +(cur + (e.deltaY > 0 ? -step : step)).toFixed(2)));
    el.value = next;
    el.dispatchEvent(new Event(eventName));
  }, { passive: false });
}

makeNumberScrollable(document.getElementById('year-min'), 1, 1870, 2026, 'change');
makeNumberScrollable(document.getElementById('year-max'), 1, 1870, 2026, 'change');
makeNumberScrollable(
  document.getElementById('size-filter'),
  v => (v >= 10000 ? 1000 : v >= 1000 ? 100 : v >= 100 ? 50 : 10),
  0,
  10000000,
  'input'
);
makeNumberScrollable(document.getElementById('terrain-exaggeration'), 0.2, 0, 20, 'input');

document.querySelectorAll('#settings-menu select').forEach(sel => {
  sel.addEventListener('wheel', e => {
    e.preventDefault();
    const dir = e.deltaY > 0 ? 1 : -1;
    const nextIdx = Math.min(sel.options.length - 1, Math.max(0, sel.selectedIndex + dir));
    if (nextIdx !== sel.selectedIndex) {
      sel.selectedIndex = nextIdx;
      sel.dispatchEvent(new Event('change'));
    }
  }, { passive: false });
});

document.getElementById('units-select').addEventListener('change', e => {
  currentUnits = e.target.value;
  saveSettings();
  // Update size-filter placeholder
  document.getElementById('size-filter').placeholder =
    currentUnits === 'metric' ? 'min size (ha)' : 'min size';
  applyFireLayers();
});

document.getElementById('theme-select').addEventListener('change', e => {
  document.body.classList.toggle('light-mode', e.target.value === 'light');
  saveSettings();
});

document.getElementById('terrain-select').addEventListener('change', e => {
  setupTerrain(e.target.value, terrainExaggeration);
  saveSettings();
});

document.getElementById('terrain-exaggeration').addEventListener('input', e => {
  const val = parseFloat(e.target.value);
  if (!isNaN(val)) {
    setupTerrain(terrainMode, val);
    saveSettings();
  }
});

// ---- Settings and Search dropdowns ----
document.addEventListener('click', e => {
  const searchResults = document.getElementById('search-results');
  const searchInput = document.getElementById('location-search');
  if (searchResults && searchInput && !searchInput.contains(e.target) && !searchResults.contains(e.target)) {
    searchResults.style.display = 'none';
  }
});

window.toggleSettings = (e) => {
  e.stopPropagation();
  document.getElementById('settings-menu').classList.toggle('show');
};

window.addEventListener('click', () => {
  const menu = document.getElementById('settings-menu');
  if (menu) menu.classList.remove('show');
});

document.getElementById('settings-menu').addEventListener('click', (e) => e.stopPropagation());

// ---- Search Feature ----
function getFeatureCenter(feat) {
  if (feat && Array.isArray(feat.bbox) && feat.bbox.length === 4) {
    const [minLng, minLat, maxLng, maxLat] = feat.bbox;
    return {
      lng: (minLng + maxLng) / 2,
      lat: (minLat + maxLat) / 2,
      bounds: [[minLng, minLat], [maxLng, maxLat]]
    };
  }
  return null;
}

function searchFires(query) {
  const matches = [];
  const lowerQuery = query.toLowerCase();
  for (const f of allFeatures) {
    if (f.properties && f.properties.n) {
      if (f.properties.n.toLowerCase().includes(lowerQuery)) {
        matches.push(f);
      }
    }
  }
  // Sort by acres descending
  matches.sort((a, b) => (b.properties.ac || 0) - (a.properties.ac || 0));
  return matches.slice(0, 5);
}

function searchPlaces(query, callback) {
  fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&limit=5`)
    .then(r => r.json())
    .then(data => callback(data))
    .catch(err => {
      console.error('Place search failed:', err);
      callback([]);
    });
}

function renderSearchResults(fires, places) {
  const searchResults = document.getElementById('search-results');
  const searchInput = document.getElementById('location-search');
  let html = '';

  if (fires.length > 0) {
    html += `<div class="search-results-section-header">Fires</div>`;
    fires.forEach((f, idx) => {
      const name = f.properties.n || 'Unnamed';
      const year = f.properties.y || '';
      const acresVal = f.properties.ac || 0;
      
      const valueText = formatAcresValue(acresVal);
      const unit = UNIT_LABEL[currentUnits] || 'acres';

      const yearColor = interpolateColor(getYearColorStops(), year);
      const sizeColor = interpolateColor(SIZE_COLOR_STOPS, acresVal);

      const stateCode = f.properties.st || '';
      const yearSpan = year ? `<span style="color:${yearColor}; font-weight:600;">${year}</span>` : '';
      const sizeSpan = acresVal ? `<span style="color:${sizeColor}; font-weight:600;">${valueText}</span> <span style="color:var(--text-dim);">${unit}</span>` : '';
      const stateSpan = stateCode ? `<span style="color:var(--text-dim); font-weight:600;">${escHtml(stateCode)}</span>` : '';
      const desc = [stateSpan, yearSpan, sizeSpan].filter(Boolean).join(` <span style="color:var(--text-dim);">·</span> `);

      html += `
        <div class="search-result-item" data-type="fire" data-index="${idx}">
          <strong>${escHtml(name)} Fire</strong>
          <span style="font-size:10px;">${desc}</span>
        </div>
      `;
    });
  }

  if (places.length > 0) {
    html += `<div class="search-results-section-header">Places</div>`;
    places.forEach((p, idx) => {
      html += `
        <div class="search-result-item" data-type="place" data-lat="${p.lat}" data-lon="${p.lon}" data-name="${escHtml(p.display_name)}">
          <span>${escHtml(p.display_name)}</span>
        </div>
      `;
    });
  }

  if (fires.length === 0 && places.length === 0) {
    html = `<div style="padding: 10px 12px; font-size:12px; color:var(--text-dim);">No results found</div>`;
  }

  searchResults.innerHTML = html;
  searchResults.style.display = 'flex';

  const items = searchResults.querySelectorAll('.search-result-item');
  items.forEach(item => {
    item.addEventListener('click', () => {
      const type = item.getAttribute('data-type');
      if (type === 'fire') {
        const idx = parseInt(item.getAttribute('data-index'));
        const feat = fires[idx];
        const center = getFeatureCenter(feat);
        if (center) {
          if (center.bounds) {
            map.fitBounds(center.bounds, { padding: 40, maxZoom: 14 });
          } else {
            map.flyTo({ center: [center.lng, center.lat], zoom: 12 });
          }

          clickFeatures = [feat];
          clickIndex = 0;
          currentPopupLngLat = new maplibregl.LngLat(center.lng, center.lat);
          currentCounty = '';
          renderFirePopup();

          fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${center.lat}&lon=${center.lng}&zoom=10`)
            .then(r => r.json())
            .then(data => {
              if (data && data.address && data.address.county) {
                currentCounty = data.address.county;
                if (currentPopup && currentPopup.isOpen()) renderFirePopup();
              }
            })
            .catch(() => { });
        }
      } else if (type === 'place') {
        const lat = parseFloat(item.getAttribute('data-lat'));
        const lon = parseFloat(item.getAttribute('data-lon'));
        const placeName = item.getAttribute('data-name') || 'Selected Location';
        map.flyTo({ center: [lon, lat], zoom: 10 });
        showLocationPopup(lon, lat, placeName.split(',').slice(0, 2).join(','));
      }

      searchResults.style.display = 'none';
      searchInput.value = '';
    });
  });
}

let searchTimeout = null;
const searchInput = document.getElementById('location-search');
const searchResults = document.getElementById('search-results');

if (searchInput) {
  searchInput.addEventListener('input', e => {
    clearTimeout(searchTimeout);
    const q = e.target.value.trim();
    if (q.length < 2) {
      searchResults.innerHTML = '';
      searchResults.style.display = 'none';
      return;
    }

    searchTimeout = setTimeout(() => {
      const matchedFires = searchFires(q);
      searchPlaces(q, (matchedPlaces) => {
        renderSearchResults(matchedFires, matchedPlaces);
      });
    }, 350);
  });

  searchInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const firstResult = searchResults.querySelector('.search-result-item');
      if (firstResult) {
        firstResult.click();
      }
    }
  });
}

// Mobile Search Logic
window.openMobileSearch = () => {
  const modal = document.getElementById('mobile-search-modal');
  if (modal) {
    modal.style.display = 'flex';
    const input = document.getElementById('mobile-search-input');
    if (input) input.focus();
  }
};

window.closeMobileSearch = () => {
  const modal = document.getElementById('mobile-search-modal');
  if (modal) {
    modal.style.display = 'none';
    const input = document.getElementById('mobile-search-input');
    if (input) input.value = '';
    const results = document.getElementById('mobile-search-results');
    if (results) results.innerHTML = '';
  }
};

const mobileSearchInput = document.getElementById('mobile-search-input');
const mobileSearchResults = document.getElementById('mobile-search-results');
let mobileSearchTimeout = null;

if (mobileSearchInput) {
  mobileSearchInput.addEventListener('input', (e) => {
    clearTimeout(mobileSearchTimeout);
    const q = e.target.value.trim();
    if (q.length < 2) {
      if (mobileSearchResults) mobileSearchResults.innerHTML = '';
      return;
    }
    mobileSearchTimeout = setTimeout(() => {
      const matchedFires = searchFires(q);
      searchPlaces(q, (matchedPlaces) => {
        renderMobileSearchResults(matchedFires, matchedPlaces);
      });
    }, 350);
  });

  mobileSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (mobileSearchResults) {
        const firstResult = mobileSearchResults.querySelector('.mobile-result-item');
        if (firstResult) {
          firstResult.click();
        }
      }
    }
  });
}

function renderMobileSearchResults(fires, places) {
  if (!mobileSearchResults) return;
  let html = '';

  if (fires.length > 0) {
    html += `<div class="search-results-section-header">Fires</div>`;
    fires.forEach((f, idx) => {
      const name = f.properties.n || 'Unnamed';
      const year = f.properties.y || '';
      const acresVal = f.properties.ac || 0;
      const valueText = formatAcresValue(acresVal);
      const unit = UNIT_LABEL[currentUnits] || 'acres';

      const yearColor = interpolateColor(getYearColorStops(), year);
      const sizeColor = interpolateColor(SIZE_COLOR_STOPS, acresVal);
      const stateCode = f.properties.st || '';
      const yearSpan = year ? `<span style="color:${yearColor}; font-weight:600;">${year}</span>` : '';
      const sizeSpan = acresVal ? `<span style="color:${sizeColor}; font-weight:600;">${valueText}</span> <span style="color:var(--text-dim);">${unit}</span>` : '';
      const stateSpan = stateCode ? `<span style="color:var(--text-dim); font-weight:600;">${escHtml(stateCode)}</span>` : '';
      const mobileDesc = [stateSpan, yearSpan, sizeSpan].filter(Boolean).join(` <span style="color:var(--text-dim);">·</span> `);

      html += `
        <div class="mobile-result-item" data-type="fire" data-index="${idx}">
          <strong>${escHtml(name)} Fire</strong>
          <span style="font-size:11px;">${mobileDesc}</span>
        </div>
      `;
    });
  }

  if (places.length > 0) {
    html += `<div class="search-results-section-header">Places</div>`;
    places.forEach((p) => {
      html += `
        <div class="mobile-result-item" data-type="place" data-lat="${p.lat}" data-lon="${p.lon}" data-name="${escHtml(p.display_name)}">
          <span>${escHtml(p.display_name)}</span>
        </div>
      `;
    });
  }

  if (fires.length === 0 && places.length === 0) {
    html = `<div style="padding: 15px 20px; font-size: 14px; color: var(--text-dim);">No results found</div>`;
  }

  mobileSearchResults.innerHTML = html;

  const items = mobileSearchResults.querySelectorAll('.mobile-result-item');
  items.forEach(item => {
    item.addEventListener('click', () => {
      const type = item.getAttribute('data-type');
      if (type === 'fire') {
        const idx = parseInt(item.getAttribute('data-index'));
        const feat = fires[idx];
        const center = getFeatureCenter(feat);
        if (center) {
          if (center.bounds) {
            map.fitBounds(center.bounds, { padding: 40, maxZoom: 14 });
          } else {
            map.flyTo({ center: [center.lng, center.lat], zoom: 12 });
          }

          clickFeatures = [feat];
          clickIndex = 0;
          currentPopupLngLat = new maplibregl.LngLat(center.lng, center.lat);
          currentCounty = '';
          renderFirePopup();

          fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${center.lat}&lon=${center.lng}&zoom=10`)
            .then(r => r.json())
            .then(data => {
              if (data && data.address && data.address.county) {
                currentCounty = data.address.county;
                if (currentPopup && currentPopup.isOpen()) renderFirePopup();
              }
            })
            .catch(() => { });
        }
      } else if (type === 'place') {
        const lat = parseFloat(item.getAttribute('data-lat'));
        const lon = parseFloat(item.getAttribute('data-lon'));
        const placeName = item.getAttribute('data-name') || 'Selected Location';
        map.flyTo({ center: [lon, lat], zoom: 10 });
        showLocationPopup(lon, lat, placeName.split(',').slice(0, 2).join(','));
      }

      closeMobileSearch();
    });
  });
}


