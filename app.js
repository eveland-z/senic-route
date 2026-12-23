/* global L, Planner, Services */
(function () {
  'use strict';
  const P = Planner;
  const S = Services;

  // ---------- constants & helpers ----------
  const MAX_CANDIDATES = 40;        // spots sent to the routing table
  const MAX_SEARCH_RADIUS = 60000;  // metres around the trip to search
  const MIN_EXTRA = 120;            // seconds of slack needed before we look for detours
  const IMPERIAL = /^en-(US|LR|MM)$/i.test(navigator.language || '');
  const CAT = Object.fromEntries(P.CATEGORIES.map(c => [c.key, c]));
  // How hard to lean towards quiet, green roads (see roads.js chooseLegs).
  // hwWeight: points lost per km of motorway/trunk (green km and small-road km earn points).
  const ROAD_STYLE = {
    scenic: { useHighways: 0, timeWeight: 0.1, quietWeight: 0.35, hwWeight: 2.5, reserve: 0.12 },
    balanced: { useHighways: 0.35, timeWeight: 0.35, quietWeight: 0.12, hwWeight: 0.6, reserve: 0.06 },
    fastest: null,
  };
  // A stop whose way out re-drives more than this much of the way in is an out-and-back.
  const SPUR_KM = 0.3; // a short drive in and out of a car park doesn't count
  // Points lost per km of road driven twice. With continuous routes on, this
  // outweighs any greenery, so a non-retracing road wins whenever it fits.
  const overlapWeight = p => (p.allowSpurs ? 2.5 : 8);
  const spurWeight = p => (p.allowSpurs ? 2.5 : 60);
  const MODE_SPEED = { driving: 12, cycling: 4.5, walking: 1.3 }; // m/s, rough averages
  const GMAPS_MODE = { driving: 'driving', cycling: 'bicycling', walking: 'walking' };

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,
    ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const svg = inner => `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
  const fmtDist = m => P.formatDistance(m, IMPERIAL);
  const fmtDur = P.formatDuration;
  const fmtClock = d => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const isMobile = () => window.matchMedia('(max-width: 760px)').matches;
  // Running as a home-screen app, or on an iPhone/iPad (where downloads are awkward).
  const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const useShareSheet = () => (isStandalone() || isIOS()) && !!navigator.share;
  const store = {
    get(k, fallback) { try { const v = localStorage.getItem('sr:' + k); return v == null ? fallback : JSON.parse(v); } catch { return fallback; } },
    // false when the browser won't store it (private browsing, storage full)
    set(k, v) { try { localStorage.setItem('sr:' + k, JSON.stringify(v)); return true; } catch { return false; } },
  };

  const ICONS = {
    home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h5v-6h4v6h5V10"/>',
    work: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2M3 13h18"/>',
    school: '<path d="M2 9l10-5 10 5-10 5z"/><path d="M6 11v5c0 1.5 3 3 6 3s6-1.5 6-3v-5M22 9v6"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
    pin: '<path d="M12 21s-7-6.5-7-12a7 7 0 0114 0c0 5.5-7 12-7 12z"/><circle cx="12" cy="9" r="2.5"/>',
    road: '<path d="M8 3L5 21M16 3l3 18M12 5v3M12 11v3M12 17v3"/>',
    poi: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2.5"/>',
    locate: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
    recent: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    depart: '<circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" class="solid"/>',
    arrive: '<path d="M12 21s-7-6.5-7-12a7 7 0 0114 0c0 5.5-7 12-7 12z"/><circle cx="12" cy="9" r="2.5"/>',
    straight: '<path d="M12 20V4M6 10l6-6 6 6"/>',
    left: '<path d="M18 20v-7a4 4 0 00-4-4H5M9 5L5 9l4 4"/>',
    right: '<path d="M6 20v-7a4 4 0 014-4h9M15 5l4 4-4 4"/>',
    'slight-left': '<path d="M15 20v-5L8 8M8 14V8h6"/>',
    'slight-right': '<path d="M9 20v-5l7-7M16 14V8h-6"/>',
    uturn: '<path d="M16 20V9a4 4 0 00-8 0v6M4 11l4 4 4-4"/>',
    roundabout: '<circle cx="12" cy="9" r="4"/><path d="M12 13v8M15.5 6.5L19 3M15 3h4v4"/>',
    flag: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    driving: '<path d="M5 16V11l2-5h10l2 5v5M3 16h18v3H3z"/><circle cx="7" cy="13.5" r="1"/><circle cx="17" cy="13.5" r="1"/>',
    cycling: '<circle cx="5.5" cy="16.5" r="3.5"/><circle cx="18.5" cy="16.5" r="3.5"/><path d="M5.5 16.5L9 9h6l3.5 7.5M9 9l3 7.5L15 9M13 6h3"/>',
    walking: '<circle cx="13" cy="4" r="2"/><path d="M10 21l2-7 3 3v4M9 12l2-5 4 2 2 3M11 7l-3 2-1 3"/>',
    grip: '<circle cx="9" cy="6" r="1.2" class="solid"/><circle cx="15" cy="6" r="1.2" class="solid"/><circle cx="9" cy="12" r="1.2" class="solid"/><circle cx="15" cy="12" r="1.2" class="solid"/><circle cx="9" cy="18" r="1.2" class="solid"/><circle cx="15" cy="18" r="1.2" class="solid"/>',
    star: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>',
  };
  const KIND_ICON = { place: ICONS.pin, road: ICONS.road, nature: CAT.park.svg, poi: ICONS.poi, current: ICONS.locate, recent: ICONS.recent, address: ICONS.pin, lookup: ICONS.search, home: ICONS.home, work: ICONS.work, school: ICONS.school, set: ICONS.edit };

  // ---------- state ----------
  const state = {
    start: null,     // { lat, lon, name, secondary }
    end: null,
    plan: null,      // last computed plan, see runPlan()
    hasPlanned: false,
    round: false,    // round trip: finish back at the start
  };
  const tripEnd = () => (state.round ? state.start : state.end);
  const ready = () => !!(state.start && tripEnd());

  // ---------- map ----------
  const savedView = store.get('view', null);
  const map = L.map('map', { zoomControl: false, attributionControl: false, worldCopyJump: true })
    .setView(savedView ? [savedView.lat, savedView.lon] : [39.5, -98.35], savedView ? savedView.z : 4);
  L.control.attribution({ position: isMobile() ? 'topleft' : 'bottomright', prefix: '<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>' }).addTo(map);
  L.control.scale({ position: 'bottomright', imperial: IMPERIAL, metric: !IMPERIAL }).addTo(map);
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  map.on('moveend', () => {
    const c = map.getCenter();
    store.set('view', { lat: +c.lat.toFixed(5), lon: +c.lng.toFixed(5), z: map.getZoom() });
  });

  const OSM_ATTR = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';
  const ESRI_STREETS = () => Object.assign(L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, attribution: 'Map © Esri, HERE, Garmin, © OpenStreetMap contributors',
  }), { _esri: true });
  const BASE = {
    // OpenStreetMap's tile policy needs the page's address in the Referer
    // header. A file opened from disk (file://) has none and gets "403 Access
    // blocked", so there (or whenever its tiles keep failing) use Esri's street map.
    streets: [location.protocol === 'file:' ? ESRI_STREETS() : L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: OSM_ATTR, referrerPolicy: 'strict-origin-when-cross-origin',
    })],
    satellite: [
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
      }),
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19, opacity: 0.9,
      }),
    ],
    terrain: [L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
      maxZoom: 17, subdomains: 'abc', referrerPolicy: 'strict-origin-when-cross-origin', attribution: `${OSM_ATTR}, SRTM · Style © <a href="https://opentopomap.org" target="_blank" rel="noopener">OpenTopoMap</a> (CC-BY-SA)`,
    })],
  };
  let currentBase = null;
  function setBase(key) {
    if (!BASE[key]) key = 'streets';
    if (currentBase) BASE[currentBase].forEach(l => map.removeLayer(l));
    BASE[key].forEach(l => l.addTo(map));
    currentBase = key;
    document.querySelectorAll('.layer-switch button').forEach(b => b.classList.toggle('active', b.dataset.layer === key));
    store.set('base', key);
  }
  // OSM tiles failing over and over (blocked, or the server is down):
  // switch the street map to Esri for this session.
  let osmFails = 0, osmLoads = 0;
  BASE.streets[0].on('tileload', () => { osmLoads++; });
  BASE.streets[0].on('tileerror', () => {
    if (++osmFails < 4 || osmLoads > osmFails || BASE.streets[0]._esri) return;
    const esri = ESRI_STREETS();
    const wasShown = currentBase === 'streets';
    if (wasShown) map.removeLayer(BASE.streets[0]);
    BASE.streets = [esri];
    if (wasShown) esri.addTo(map);
  });
  setBase(store.get('base', 'streets'));
  if (location.protocol === 'file:') {
    setTimeout(() => toast('Opened as a file, so “Your location” and some map features won’t work. Double-click “Start Scenic Route.bat” instead.'), 800);
  }
  document.querySelectorAll('.layer-switch button').forEach(b => b.addEventListener('click', () => setBase(b.dataset.layer)));

  const layers = {
    spots: L.layerGroup().addTo(map),
    route: L.layerGroup().addTo(map),
    stops: L.layerGroup().addTo(map),
    ends: L.layerGroup().addTo(map),
    me: L.layerGroup().addTo(map),
    search: L.layerGroup().addTo(map),
  };

  function fitTo(bounds) {
    if (!bounds || !bounds.isValid()) return;
    const panel = $('panel');
    const mobile = isMobile();
    map.fitBounds(bounds, {
      paddingTopLeft: [mobile ? 24 : panel.offsetWidth + 48, mobile ? 70 : 70],
      paddingBottomRight: [mobile ? 24 : 70, mobile ? panel.offsetHeight + 24 : 40],
      maxZoom: 16,
    });
  }

  // ---------- pins ----------
  const endpointIcon = role => L.divIcon({ className: '', html: `<div class="endpoint-pin ${role}"></div>`, iconSize: [22, 22], iconAnchor: [11, 11], popupAnchor: [0, -12] });
  const stopIcon = (c, n) => L.divIcon({
    className: '',
    html: `<div class="mpin-wrap"><div class="mpin" style="background:${c.color}">${svg(c.svg)}</div><span class="num-badge">${n}</span></div>`,
    iconSize: [34, 34], iconAnchor: [17, 40], popupAnchor: [0, -38],
  });
  // Sticky tooltips sit to the right of the cursor, unless that would run off
  // the screen; never on a side covered by the panel.
  function placeTooltipBeside(e) {
    const tip = e.target.getTooltip && e.target.getTooltip();
    if (!tip || !e.originalEvent) return;
    const x = e.originalEvent.clientX;
    const el = tip.getElement();
    const w = (el && el.offsetWidth) || 180;
    const gap = 24;
    const fitsRight = x + gap + w <= window.innerWidth - 8;
    const panel = $('panel').getBoundingClientRect();
    const panelCovers = !isMobile() && !$('panel').classList.contains('collapsed') && panel.width > 0;
    const fitsLeft = x - gap - w >= (panelCovers ? panel.right + 8 : 8);
    tip.options.direction = fitsRight || !fitsLeft ? 'right' : 'left';
  }

  const viaIcon = c => L.divIcon({
    className: '',
    html: `<div class="via-pin" style="color:${c.color}">${svg(c.svg)}</div>`,
    iconSize: [26, 26], iconAnchor: [13, 13], popupAnchor: [0, -14],
  });
  const spotIcon = c => L.divIcon({ className: '', html: `<div class="spot-dot" style="background:${c.color}"></div>`, iconSize: [14, 14], iconAnchor: [7, 7] });

  function drawEndpoints() {
    layers.ends.clearLayers();
    for (const role of ['start', 'end']) {
      if (role === 'end' && state.round) continue;
      const p = state[role];
      if (!p) continue;
      const m = L.marker([p.lat, p.lon], { icon: endpointIcon(role), draggable: true, zIndexOffset: 1000, title: role === 'start' ? 'Start (drag to move)' : 'Destination (drag to move)' })
        .bindPopup(`<div class="popup"><h3>${esc(p.name)}</h3><div class="p-cat">${role === 'start' ? 'Start' : 'Destination'}${p.secondary ? ' · ' + esc(p.secondary) : ''}</div></div>`)
        .addTo(layers.ends);
      m.on('dragend', async () => {
        const ll = m.getLatLng();
        const place = await S.reverse(+ll.lat.toFixed(6), +ll.lng.toFixed(6));
        setPlace(role, place);
      });
    }
  }

  // ---------- UI helpers ----------
  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  function showAlert(msg, kind = 'error', action) {
    const a = $('alert');
    a.className = `alert ${kind === 'error' ? '' : kind}`;
    a.innerHTML = `<span>${esc(msg)}</span>`;
    if (action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = action.label;
      b.onclick = action.run;
      a.appendChild(b);
    }
  }
  const hideAlert = () => $('alert').classList.add('hidden');

  let creepTimer = null;
  function progress(pct, text, creepTo) {
    $('progress').classList.remove('hidden');
    const bar = $('progress').querySelector('.bar span');
    bar.style.width = pct + '%';
    if (text) $('progress-text').textContent = text;
    clearInterval(creepTimer);
    if (creepTo) {
      let cur = pct;
      creepTimer = setInterval(() => {
        cur += (creepTo - cur) * 0.06;
        bar.style.width = cur.toFixed(1) + '%';
      }, 400);
    }
  }
  function progressDone() {
    clearInterval(creepTimer);
    $('progress').classList.add('hidden');
    $('progress').querySelector('.bar span').style.width = '0';
  }

  function setLoading(on) {
    const b = $('go');
    b.classList.toggle('loading', on);
    b.querySelector('.label').textContent = on ? 'Planning… (click to cancel)' : 'Find scenic route';
  }

  // ---------- form: categories, presets, prefs ----------
  const savedPrefs = store.get('prefs', {});
  const enabledCats = new Set(savedPrefs.cats || P.CATEGORIES.filter(c => !['attraction', 'garden'].includes(c.key) && !c.driveOnly).map(c => c.key));
  for (const c of P.CATEGORIES) {
    if (c.driveOnly) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (enabledCats.has(c.key) ? ' on' : '');
    b.dataset.key = c.key;
    b.setAttribute('aria-pressed', enabledCats.has(c.key));
    b.innerHTML = `${svg(c.svg)}${c.label}`;
    b.style.setProperty('--chip', c.color);
    b.onclick = () => {
      if (enabledCats.has(c.key)) enabledCats.delete(c.key); else enabledCats.add(c.key);
      b.classList.toggle('on', enabledCats.has(c.key));
      b.setAttribute('aria-pressed', enabledCats.has(c.key));
      savePrefs();
    };
    $('categories').appendChild(b);
  }
  if (savedPrefs.mode) {
    const r = document.querySelector(`input[name=mode][value="${savedPrefs.mode}"]`);
    if (r) r.checked = true;
  }
  if (savedPrefs.dwell != null) $('dwell').value = savedPrefs.dwell;
  if (savedPrefs.maxStops != null) $('maxStops').value = savedPrefs.maxStops;
  if (savedPrefs.budget != null) $('budget').value = savedPrefs.budget;
  if (savedPrefs.roads) setRoads(savedPrefs.roads);
  $('allowSpurs').checked = !!savedPrefs.allowSpurs;
  $('wantStops').checked = !!savedPrefs.wantStops;
  const syncStopsUi = () => $('prefs-body').classList.toggle('with-stops', $('wantStops').checked);
  syncStopsUi();
  $('wantStops').addEventListener('change', () => {
    syncStopsUi();
    savePrefs();
    if (state.hasPlanned && ready()) runPlan();
  });
  $('allowSpurs').addEventListener('change', () => {
    savePrefs();
    if (state.hasPlanned && ready()) runPlan();
  });

  function savePrefs() {
    store.set('prefs', {
      cats: [...enabledCats], mode: getMode(), dwell: +$('dwell').value,
      maxStops: +$('maxStops').value, budget: +$('budget').value, roads: getRoads(), allowSpurs: $('allowSpurs').checked,
      wantStops: $('wantStops').checked,
    });
    updatePrefsHint();
  }
  function updatePrefsHint() {
    const roadsLabel = { scenic: 'scenic back roads', balanced: 'balanced', fastest: 'fastest' }[getRoads()];
    $('prefs-hint').textContent = $('wantStops').checked
      ? `· ${roadsLabel} · up to ${$('maxStops').value} stops`
      : `· ${roadsLabel} · no stops`;
  }
  updatePrefsHint();
  ['dwell', 'maxStops', 'budget'].forEach(id => $(id).addEventListener('change', savePrefs));

  const getMode = () => document.querySelector('input[name=mode]:checked').value;
  function getRoads() { return document.querySelector('input[name=roads]:checked').value; }
  function setRoads(v) {
    const r = document.querySelector(`input[name=roads][value="${v}"]`);
    if (r) r.checked = true;
  }
  document.querySelectorAll('input[name=roads]').forEach(r => r.addEventListener('change', () => {
    savePrefs();
    updatePrefsHint();
    if (state.hasPlanned && ready()) runPlan();
  }));
  const getTimeType = () => document.querySelector('input[name=timeType]:checked').value;

  document.querySelectorAll('input[name=mode]').forEach(r => r.addEventListener('change', () => {
    savePrefs();
    if (state.hasPlanned && ready()) runPlan();
  }));
  document.querySelectorAll('input[name=timeType]').forEach(r => r.addEventListener('change', () => {
    const arrive = getTimeType() === 'arrive';
    $('budget-field').classList.toggle('hidden', arrive);
    $('arrive-field').classList.toggle('hidden', !arrive);
    syncPresets();
  }));

  function syncPresets() {
    const v = +$('budget').value;
    document.querySelectorAll('.presets button').forEach(b =>
      b.classList.toggle('active', getTimeType() === 'budget' && +b.dataset.min === v));
  }
  document.querySelectorAll('.presets button').forEach(b => b.addEventListener('click', () => {
    document.querySelector('input[name=timeType][value=budget]').checked = true;
    document.querySelector('input[name=timeType][value=budget]').dispatchEvent(new Event('change'));
    $('budget').value = b.dataset.min;
    syncPresets();
    savePrefs();
  }));
  $('budget').addEventListener('input', syncPresets);

  // Default times: leave now (rounded up to 5 min), arrive 90 min later.
  const toHHMM = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  function roundTo5(d) {
    const r = new Date(d);
    r.setMinutes(Math.round(r.getMinutes() / 5) * 5, 0, 0);
    return r;
  }
  function roundedNow(addMin = 0) {
    const d = new Date(Date.now() + addMin * 60000);
    d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5, 0, 0);
    return d;
  }
  $('depart').value = toHHMM(roundedNow());
  $('arrive').value = toHHMM(roundedNow(+$('budget').value || 90));
  syncPresets();

  // A "HH:MM" today; if that's well in the past, assume tomorrow.
  function timeToDate(hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    const d = new Date();
    d.setHours(h, m, 0, 0);
    if (d.getTime() < Date.now() - 60 * 60000) d.setDate(d.getDate() + 1);
    return d;
  }

  function readOptions() {
    const depart = $('depart').value ? timeToDate($('depart').value) : new Date();
    let budget;
    if (getTimeType() === 'arrive') {
      if (!$('arrive').value) { flagInvalid('arrive', 'Choose an arrival time.'); return null; }
      const [h, m] = $('arrive').value.split(':').map(Number);
      const arrive = new Date(depart);
      arrive.setHours(h, m, 0, 0);
      if (arrive <= depart) arrive.setDate(arrive.getDate() + 1);
      budget = (arrive - depart) / 1000;
    } else {
      const min = +$('budget').value;
      if (!(min >= 5)) { flagInvalid('budget', 'Enter at least 5 minutes.'); return null; }
      budget = min * 60;
    }
    return {
      mode: getMode(), depart, budget,
      dwell: Math.max(0, +$('dwell').value || 0) * 60,
      maxStops: Math.min(20, Math.max(1, +$('maxStops').value || 1)),
      cats: [...enabledCats],
      roads: getRoads(),
      allowSpurs: $('allowSpurs').checked,
      wantStops: $('wantStops').checked,
    };
  }

  function flagInvalid(id, msg) {
    const f = $(id).closest('.field');
    f.classList.add('invalid');
    $(id).focus();
    showAlert(msg);
    $(id).addEventListener('input', () => f.classList.remove('invalid'), { once: true });
  }

  // ---------- search boxes ----------
  const inputFor = role => (role === 'start' ? $('start') : $('dest'));

  // ---------- saved places (Home, Work, School) ----------
  const SAVED = [['home', 'Home'], ['work', 'Work'], ['school', 'School']];
  const savedLabel = k => (SAVED.find(x => x[0] === k) || [k, k])[1];
  // Saved places live only in this browser's storage on this device: each
  // person (and each device) has their own, and nothing is sent anywhere.
  const okPlace = v => v && typeof v === 'object' && isFinite(v.lat) && isFinite(v.lon) && Math.abs(v.lat) <= 90 && Math.abs(v.lon) <= 180;
  function getSaved() {
    const raw = store.get('saved', {});
    const out = {};
    if (raw && typeof raw === 'object') {
      for (const [k] of SAVED) if (okPlace(raw[k])) out[k] = { lat: +raw[k].lat, lon: +raw[k].lon, address: String(raw[k].address || '') };
    }
    return out;
  }
  // Returns true only if it really was stored (read back to check).
  function savePlace(key, place) {
    const all = getSaved();
    const address = place.saved ? place.secondary : [place.name, place.secondary].filter(Boolean).join(', ');
    all[key] = { lat: +place.lat, lon: +place.lon, address };
    const ok = store.set('saved', all) && okPlace(getSaved()[key]);
    renderSavedChips();
    if (ok && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    return ok;
  }
  const savedToast = (key, ok) => toast(ok
    ? `${savedLabel(key)} saved on this device.`
    : `Couldn’t save ${savedLabel(key).toLowerCase()}: this browser isn’t allowing storage (private browsing?). It’s used for this trip only.`);
  // Another tab changed them: keep the chips in step.
  window.addEventListener('storage', e => { if (e.key === 'sr:saved') renderSavedChips(); });
  function forgetPlace(key) {
    const all = getSaved();
    delete all[key];
    store.set('saved', all);
    renderSavedChips();
  }
  // A saved place as a trip endpoint: shown as "Home", address underneath.
  const savedAsPlace = key => {
    const s = getSaved()[key];
    return s && { lat: s.lat, lon: s.lon, name: savedLabel(key), secondary: s.address, saved: key };
  };
  // Quick chips under the search boxes: tap to go there (or set it up).
  function renderSavedChips() {
    const el = $('saved-chips');
    if (!el) return;
    const all = getSaved();
    const editing = el.classList.contains('editing');
    const any = SAVED.some(([k]) => all[k]);
    if (!any) el.classList.remove('editing');
    el.innerHTML = SAVED.map(([k, label]) => `<span class="chip-wrap"><button type="button" class="chip-place${all[k] ? '' : ' unset'}" data-key="${k}"
        title="${all[k] ? esc(all[k].address) : `Set your ${label.toLowerCase()} address`}">${svg(editing && all[k] ? ICONS.edit : ICONS[k])}<span>${label}</span></button>${
        editing && all[k] ? `<button type="button" class="chip-x" data-forget="${k}" aria-label="Remove ${label}" title="Remove ${label}">${svg(ICONS.x)}</button>` : ''}</span>`).join('')
      + (any ? `<button type="button" class="chip-edit" aria-pressed="${editing && any}">${editing && any ? 'Done' : 'Edit'}</button>` : '');
  }

  function addRecent(place) {
    if (!place || place.name === 'Your location' || place.saved) return;
    const list = store.get('recent', []).filter(r => !(r.name === place.name && Math.abs(r.lat - place.lat) < 1e-4));
    list.unshift({ lat: place.lat, lon: place.lon, name: place.name, secondary: place.secondary || '' });
    store.set('recent', list.slice(0, 5));
  }

  function setPlace(role, place, { silent = false, pan = true } = {}) {
    state[role] = place;
    const input = inputFor(role);
    input.value = place ? place.name : '';
    input.closest('.field').classList.remove('invalid');
    drawEndpoints();
    if (!place) return;
    addRecent(place);
    if (silent) return;
    if (state.hasPlanned && ready()) runPlan();
    else if (pan) {
      if (ready() && !state.round) fitTo(L.latLngBounds([[state.start.lat, state.start.lon], [state.end.lat, state.end.lon]]));
      else map.setView([place.lat, place.lon], Math.max(map.getZoom(), 13));
    }
  }

  // Where to centre search results: the other end of the trip if set (so a
  // destination search finds the Lowe's near your start), else your location,
  // else the middle of the map.
  function searchBias(role) {
    const other = role === 'start' ? state.end : state.start;
    if (other) return { lat: other.lat, lon: other.lon };
    if (state.me) return state.me;
    const c = map.getCenter();
    return { lat: c.lat, lon: c.lng };
  }

  const searchIcon = r => L.divIcon({
    className: '',
    html: `<div class="search-pin"><span>${svg(KIND_ICON[r.kind] || ICONS.pin)}</span></div>`,
    iconSize: [30, 38], iconAnchor: [15, 36], popupAnchor: [0, -32],
  });
  let searchOwner = null; // which box's results are on the map
  function clearSearchPins(owner) {
    if (owner && searchOwner !== owner) return;
    layers.search.clearLayers();
    searchOwner = null;
  }

  // If this site may already use your location, quietly learn roughly where
  // you are so search results start near you (never prompts).
  if (navigator.permissions && navigator.geolocation) {
    navigator.permissions.query({ name: 'geolocation' }).then(st => {
      if (st.state !== 'granted') return;
      navigator.geolocation.getCurrentPosition(
        p => { if (!state.me) state.me = { lat: p.coords.latitude, lon: p.coords.longitude }; },
        () => {}, { enableHighAccuracy: false, timeout: 10000, maximumAge: 10 * 60000 });
    }).catch(() => {});
  }

  const searchApi = {};
  const lastSearchRole = { role: null, at: 0 };
  ['start', 'dest'].forEach(id => $(id).addEventListener('blur', () => {
    lastSearchRole.role = id === 'start' ? 'start' : 'end'; lastSearchRole.at = Date.now();
  }));
  function setupSearch(fieldEl) {
    const role = fieldEl.dataset.role;
    const input = fieldEl.querySelector('input');
    const list = fieldEl.querySelector('.suggestions');
    let items = [], active = -1, ctrl = null, timer = null, markers = [];
    let settingKey = null; // choosing an address to save as Home/Work/School
    const basePlaceholder = input.placeholder;
    function beginSet(key) {
      settingKey = key;
      input.value = '';
      input.placeholder = `Search for your ${savedLabel(key).toLowerCase()} address`;
      fieldEl.classList.add('setting');
      input.focus();
      defaults();
    }
    function endSet() {
      settingKey = null;
      input.placeholder = basePlaceholder;
      fieldEl.classList.remove('setting');
    }
    searchApi[role] = { beginSet, input };
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');

    const close = () => { list.classList.remove('open'); active = -1; input.setAttribute('aria-expanded', 'false'); };
    const isResult = r => r && r.lat != null && !['current', 'recent', 'lookup', 'home', 'work', 'school', 'set', 'forget'].includes(r.kind);

    // Results also appear as pins on the map; click one to choose it.
    function drawPins({ fit = false } = {}) {
      layers.search.clearLayers();
      markers = [];
      const shown = items.map((r, i) => ({ r, i })).filter(x => isResult(x.r));
      if (!shown.length) { searchOwner = null; return; }
      searchOwner = role;
      for (const { r, i } of shown) {
        markers[i] = L.marker([r.lat, r.lon], { icon: searchIcon(r), title: r.secondary ? `${r.name}, ${r.secondary}` : r.name, zIndexOffset: 900, riseOnHover: true })
          .on('click', () => choose(i))
          .on('mouseover', () => { active = i; highlight(); })
          .addTo(layers.search);
      }
      if (fit) {
        if (shown.length === 1) map.setView([shown[0].r.lat, shown[0].r.lon], Math.max(map.getZoom(), 14));
        else fitTo(L.latLngBounds(shown.map(x => [x.r.lat, x.r.lon])));
      }
    }

    function show(rows, emptyMsg, { fit = false } = {}) {
      items = rows;
      active = -1;
      if (!rows.length && !emptyMsg) { close(); clearSearchPins(role); return; }
      list.innerHTML = rows.length
        ? rows.map((r, i) => `<li role="option" data-i="${i}" aria-selected="false"${r.kind === 'lookup' ? ' class="s-lookup"' : ''}>
            <span class="s-icon">${svg(KIND_ICON[r.kind] || ICONS.pin)}</span>
            <span class="s-text"><div class="s-main">${esc(r.name)}</div>${r.secondary || r.km != null
              ? `<div class="s-sub">${r.km != null && r.kind !== 'lookup' ? `<b>${esc(fmtDist(r.km * 1000))}</b>${r.secondary ? ' · ' : ''}` : ''}${esc(r.secondary || '')}</div>` : ''}</span>${
              r.savedKey ? `<span class="s-edit" data-edit="${r.savedKey}" title="Change ${esc(r.name)}" aria-label="Change ${esc(r.name)}">${svg(ICONS.edit)}</span>` : ''}</li>`).join('')
        : `<li class="s-empty">${esc(emptyMsg)}</li>`;
      list.classList.add('open');
      input.setAttribute('aria-expanded', 'true');
      drawPins({ fit });
    }
    function highlight() {
      list.querySelectorAll('li[data-i]').forEach((li, i) => li.setAttribute('aria-selected', i === active));
      markers.forEach((m, i) => {
        const el = m && m.getElement();
        if (el) el.classList.toggle('hl', i === active);
        if (m) m.setZIndexOffset(i === active ? 1200 : 900);
      });
    }
    const savedRows = (filter = null) => {
      const all = getSaved();
      return SAVED.filter(([k, label]) => !filter || label.toLowerCase().startsWith(filter))
        .map(([k, label]) => (all[k]
          ? { kind: k, savedKey: k, ...savedAsPlace(k) }
          : { kind: 'set', setKey: k, name: `Set ${label.toLowerCase()}`, secondary: 'Tap to save an address' }));
    };
    function defaults() {
      delete list.dataset.q;
      const rows = [];
      if (settingKey) {
        rows.push({ kind: 'current', name: 'Your location', secondary: `Save where you are now as ${savedLabel(settingKey)}` });
        if (getSaved()[settingKey]) rows.push({ kind: 'forget', name: `Remove saved ${savedLabel(settingKey).toLowerCase()}`, secondary: getSaved()[settingKey].address });
        show(rows, `Type the address for ${savedLabel(settingKey)}`);
        return;
      }
      if (role === 'start') rows.push({ kind: 'current', name: 'Your location', secondary: 'Use your device’s location' });
      rows.push(...savedRows());
      for (const r of store.get('recent', [])) rows.push({ ...r, kind: 'recent' });
      show(rows);
    }
    async function choose(i) {
      const it = items[i];
      if (!it) return;
      if (it.kind === 'lookup') { lookup(it.query); return; }
      if (it.kind === 'set') { beginSet(it.setKey); return; }
      if (it.kind === 'forget') {
        const k = settingKey;
        forgetPlace(k); endSet(); close(); input.value = state[role] ? state[role].name : '';
        toast(`${savedLabel(k)} removed.`);
        return;
      }
      close();
      clearSearchPins(role);
      const saving = settingKey;
      if (it.kind === 'current') {
        if (saving) {
          endSet();
          try {
            const loc = await S.myLocation();
            const here = await S.reverse(loc.lat, loc.lon).catch(() => loc);
            const ok = savePlace(saving, here);
            savedToast(saving, ok);
            setPlace(role, ok ? savedAsPlace(saving) : here);
          } catch (e) { toast(e.message); }
          return;
        }
        useMyLocation(role); return;
      }
      let { kind, km, resolve, savedKey, ...place } = it;
      if (resolve) {
        // "<number> <street>" offered from the street: find the exact house.
        input.value = `${place.name}…`;
        const spot = await S.resolveAddress(it).catch(() => ({ lat: it.lat, lon: it.lon, exact: false }));
        place = { ...place, lat: spot.lat, lon: spot.lon };
        if (!spot.exact) toast('That house number isn’t mapped, so this points to the street.');
      }
      if (saving) {
        endSet();
        const ok = savePlace(saving, place);
        savedToast(saving, ok);
        if (ok) place = savedAsPlace(saving);
      }
      setPlace(role, place);
      if (role === 'start' && !state.end && !state.round) $('dest').focus();
    }

    // Exact address lookup (explicit: Enter or the "Find this address" row).
    async function lookup(q) {
      if (ctrl) ctrl.abort();
      ctrl = new AbortController();
      const my = ctrl;
      show([], `Looking up “${q}”…`);
      try {
        const rows = await S.lookupAddress(q, { near: searchBias(role), signal: my.signal });
        if (my.signal.aborted) return;
        if (rows.length === 1) { items = rows; choose(0); return; }
        show(rows, 'Couldn’t find that address. Check the spelling, or add the city.', { fit: true });
      } catch (e) {
        if (!my.signal.aborted) show([], 'Address lookup is unavailable right now. Try again in a moment.');
      }
    }

    async function fetchSuggestions(q, { fit = false } = {}) {
      if (ctrl) ctrl.abort();
      ctrl = new AbortController();
      const my = ctrl;
      try {
        const rows = await S.suggest(q, { near: searchBias(role), signal: my.signal });
        if (my.signal.aborted || input.value.trim() !== q || document.activeElement !== input) return;
        const addr = S.parseAddress(q);
        if (addr) {
          // Many house numbers aren't in Photon: offer the exact lookup, first
          // if nothing matched the number.
          const exact = rows.some(r => r.kind === 'address' && r.name.startsWith(addr.number + ' '));
          const row = { kind: 'lookup', query: q, name: `Find “${q}”`, secondary: exact ? 'Search for this exact address' : 'Exact address · press Enter' };
          if (exact) rows.push(row); else rows.unshift(row);
        }
        if (!settingKey) rows.unshift(...savedRows(q.toLowerCase()).filter(r => q.length >= 2 && r.kind !== 'set'));
        list.dataset.q = q;
        show(rows, 'No matches. Try adding a city or region.', { fit });
      } catch (e) {
        if (my.signal.aborted) return;
        console.warn('Search failed', e);
        const why = /took too long/.test(e.message) ? 'is slow right now' : /limiting/.test(e.message) ? 'is limiting requests' : 'can’t be reached';
        if (S.parseAddress(q)) {
          // Addresses can still be found with the exact lookup (another server).
          list.dataset.q = '';
          show([{ kind: 'lookup', query: q, name: `Find “${q}”`, secondary: `Exact address lookup (live search ${why})` }]);
        } else {
          show([], `Live search ${why}. Press Enter to search anyway.`);
        }
      }
    }

    // Several branches of the same store (e.g. "lowes"): show them all on the
    // map and let the user pick, like a map app's search.
    const isChain = rows => {
      const pois = rows.filter(r => isResult(r) && r.kind === 'poi');
      return pois.length >= 2 && pois.filter(r => r.name.toLowerCase() === pois[0].name.toLowerCase()).length >= 2;
    };

    input.addEventListener('input', () => {
      state[role] = null;
      fieldEl.classList.remove('invalid');
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) { defaults(); return; }
      if (!settingKey) {
        const hit = savedRows(q.toLowerCase()).filter(r => r.kind !== 'set');
        if (hit.length) show([...hit, ...items.filter(isResult)]); // instant, before the search returns
      }
      timer = setTimeout(() => fetchSuggestions(q), 220);
    });
    input.addEventListener('focus', () => { if (!input.value.trim()) defaults(); else input.select(); });
    // Keep the pins on blur: they're clickable on the map.
    input.addEventListener('blur', () => setTimeout(() => {
      close();
      if (settingKey && document.activeElement !== input) { endSet(); if (state[role]) input.value = state[role].name; }
    }, 120));
    input.addEventListener('keydown', e => {
      const open = list.classList.contains('open') && items.length;
      const q = input.value.trim();
      if (e.key === 'ArrowDown' && open) { active = (active + 1) % items.length; highlight(); e.preventDefault(); }
      else if (e.key === 'ArrowUp' && open) { active = (active - 1 + items.length) % items.length; highlight(); e.preventDefault(); }
      else if (e.key === 'Enter' && open && active >= 0) { e.preventDefault(); choose(active); }
      else if (e.key === 'Enter' && q && !state[role]) {
        e.preventDefault();
        const addr = S.parseAddress(q);
        if (addr) {
          // The list is ranked (nearest, right street type first): take its top
          // address. Only if there's none, or the list is stale, look it up.
          clearTimeout(timer); // don't let a pending search cancel this
          (async () => {
            if (!(open && list.dataset.q === q)) await fetchSuggestions(q);
            if (input.value.trim() !== q) return;
            const best = list.dataset.q === q ? items.findIndex(r => r.kind === 'address') : -1;
            if (best >= 0) choose(best); else lookup(q);
          })();
          return;
        }
        if (open && isChain(items)) {
          // Show every branch on the map; Enter again takes the nearest.
          drawPins({ fit: true });
          active = items.findIndex(isResult);
          highlight();
          return;
        }
        const first = items.findIndex(isResult);
        if (open && first >= 0) choose(first);
        else if (open && !items.length) {
          // Live search failed: one-off search (falls back to another server).
          show([], `Searching for “${q}”…`);
          S.geocode(q, { near: searchBias(role) }).then(place => {
            if (input.value.trim() !== q) return;
            items = [{ ...place, kind: 'place' }];
            choose(0);
          }).catch(err => show([], err.message));
        }
        else fetchSuggestions(q, { fit: true });
      }
      else if (e.key === 'Escape') { close(); clearSearchPins(role); if (settingKey) { endSet(); input.blur(); } }
    });
    list.addEventListener('mousedown', e => {
      const ed = e.target.closest('[data-edit]');
      if (ed) { e.preventDefault(); beginSet(ed.dataset.edit); return; }
      const li = e.target.closest('li[data-i]');
      if (li) { e.preventDefault(); choose(+li.dataset.i); }
    });
    list.addEventListener('mouseover', e => {
      const li = e.target.closest('li[data-i]');
      if (li && +li.dataset.i !== active) { active = +li.dataset.i; highlight(); }
    });
  }
  document.querySelectorAll('.field.search').forEach(setupSearch);
  renderSavedChips();
  const chipsEl = $('saved-chips');
  let longPressed = false, pressTimer = null;
  chipsEl.addEventListener('click', e => {
    if (e.target.closest('.chip-edit')) {
      chipsEl.classList.toggle('editing');
      renderSavedChips();
      return;
    }
    const x = e.target.closest('[data-forget]');
    if (x) {
      const k = x.dataset.forget;
      forgetPlace(k);
      toast(`${savedLabel(k)} removed.`);
      return;
    }
    const b = e.target.closest('.chip-place');
    if (!b) return;
    if (longPressed) { longPressed = false; return; }
    const key = b.dataset.key;
    if (chipsEl.classList.contains('editing') || !getSaved()[key]) {
      // Change it: search for the new address in the box below.
      chipsEl.classList.remove('editing');
      renderSavedChips();
      searchApi[state.round ? 'start' : 'end'].beginSet(key);
      return;
    }
    // Fill the box you're in; otherwise the destination (the start on a round trip).
    const role = state.round ? 'start' : lastSearchRole.role === 'start' && Date.now() - lastSearchRole.at < 1500 ? 'start' : 'end';
    const place = savedAsPlace(key);
    if (!place) { searchApi[role].beginSet(key); return; }
    setPlace(role, place);
    if (role === 'start' && !state.end && !state.round) $('dest').focus();
  });
  // Long-press (phones) or right-click a chip to change it.
  chipsEl.addEventListener('pointerdown', e => {
    const b = e.target.closest('.chip-place');
    if (!b) return;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      longPressed = true;
      if (navigator.vibrate) navigator.vibrate(10);
      searchApi[state.round ? 'start' : 'end'].beginSet(b.dataset.key);
    }, 550);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(t => chipsEl.addEventListener(t, () => clearTimeout(pressTimer)));
  $('saved-chips').addEventListener('contextmenu', e => {
    const b = e.target.closest('.chip-place');
    if (!b) return;
    e.preventDefault();
    searchApi[state.round ? 'start' : 'end'].beginSet(b.dataset.key);
  });

  $('swap').addEventListener('click', () => {
    const a = state.start, b = state.end;
    const ta = $('start').value, tb = $('dest').value;
    state.start = b; state.end = a;
    $('start').value = tb; $('dest').value = ta;
    drawEndpoints();
    if (state.hasPlanned && ready()) runPlan();
  });

  // ---------- round trip ----------
  function setRound(on, { replan = true } = {}) {
    state.round = on;
    $('round').checked = on;
    document.querySelector('.endpoints').classList.toggle('round', on);
    $('start').placeholder = on ? 'Start and finish, or use your location' : 'Choose start, or use your location';
    drawEndpoints();
    if (replan && state.hasPlanned && ready()) runPlan();
  }
  $('round').addEventListener('change', () => {
    setRound($('round').checked);
    if (state.round && !state.start) $('start').focus();
  });

  // ---------- my location ----------
  async function useMyLocation(role) {
    const fab = $('btn-locate');
    fab.classList.add('busy');
    try {
      const loc = await S.myLocation();
      showMe(loc);
      if (role) setPlace(role, loc);
      else map.setView([loc.lat, loc.lon], Math.max(map.getZoom(), 14));
    } catch (e) {
      showAlert(e.message, 'warn');
    } finally {
      fab.classList.remove('busy');
    }
  }
  function showMe(loc) {
    state.me = { lat: loc.lat, lon: loc.lon };
    layers.me.clearLayers();
    if (loc.accuracy && loc.accuracy < 2000) {
      L.circle([loc.lat, loc.lon], { radius: loc.accuracy, color: '#1a73e8', weight: 1, fillOpacity: 0.08, interactive: false }).addTo(layers.me);
    }
    L.marker([loc.lat, loc.lon], { icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }), interactive: false }).addTo(layers.me);
  }
  $('locate-start').addEventListener('click', () => useMyLocation('start'));
  $('btn-locate').addEventListener('click', () => useMyLocation(null));
  $('btn-fit').addEventListener('click', () => {
    if (state.plan) fitTo(L.geoJSON(state.plan.route.geometry).getBounds());
    else if (state.start || state.end) fitTo(L.latLngBounds([state.start, state.end].filter(Boolean).map(p => [p.lat, p.lon])));
  });

  // ---------- context menu (right-click / long-press) ----------
  let ctxLatLng = null;
  const ctx = $('ctx-menu');
  map.on('contextmenu', e => {
    ctxLatLng = e.latlng;
    const { clientX, clientY } = e.originalEvent;
    ctx.classList.remove('hidden');
    const w = ctx.offsetWidth, h = ctx.offsetHeight;
    ctx.style.left = Math.min(clientX, window.innerWidth - w - 8) + 'px';
    ctx.style.top = Math.min(clientY, window.innerHeight - h - 8) + 'px';
    $('ctx-coords').textContent = `${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`;
    $('ctx-coords').title = 'Click to copy coordinates';
  });
  const hideCtx = () => ctx.classList.add('hidden');
  map.on('click movestart zoomstart', hideCtx);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') hideCtx(); });
  ctx.addEventListener('click', async e => {
    if (e.target.closest('#ctx-coords')) {
      copyText($('ctx-coords').textContent).then(() => toast('Coordinates copied'));
      hideCtx();
      return;
    }
    const b = e.target.closest('button[data-act]');
    if (!b || !ctxLatLng) return;
    hideCtx();
    const lat = +ctxLatLng.lat.toFixed(6), lon = +ctxLatLng.lng.toFixed(6);
    const role = b.dataset.act === 'from' ? 'start' : 'end';
    // Show the pin straight away, fill in the name when the lookup returns.
    setPlace(role, { lat, lon, name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, secondary: 'Dropped pin' }, { silent: true });
    const place = await S.reverse(lat, lon);
    setPlace(role, place, { pan: false });
  });

  // ---------- planning ----------
  let runCtrl = null;

  // Round the search box outward to a 0.05° grid so nearby trips share cache entries.
  function snapBBox(b, step = 0.05) {
    const dn = v => +(Math.floor(v / step) * step).toFixed(4);
    const up = v => +(Math.ceil(v / step) * step).toFixed(4);
    return { south: dn(b.south), west: dn(b.west), north: up(b.north), east: up(b.east) };
  }

  // Places with a Wikipedia article are "notable": worth more, and linked.
  // Checks the best `WIKI_CHECK` reachable spots (a few quick lookups); never
  // blocks planning if Wikipedia is slow or down. Returns true if `all` changed.
  const WIKI_CHECK = 150;
  async function markNotable(picked, all, signal) {
    const byId = new Map(all.map(c => [c.id, c]));
    const todo = picked.map(c => byId.get(c.id)).filter(c => c && !c.wikiChecked && c.name !== c.label);
    if (!todo.length) return false;
    const places = todo.map(c => ({ c, name: c.name, lat: c.lat, lon: c.lon,
      // Big areas: the article's point can be anywhere inside.
      near: 3000 + (c.bb ? P.haversine({ lat: c.bb[1], lon: c.bb[0] }, { lat: c.bb[3], lon: c.bb[2] }) / 2 : 0) }));
    let found;
    try {
      found = await Promise.race([S.wikiNotable(places, { signal }), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 9000))]);
    } catch (e) {
      if (signal.aborted) throw e;
      console.warn('Wikipedia lookup skipped', e);
      return false;
    }
    for (const p of places) {
      p.c.wikiChecked = true;
      const title = found.get(p);
      if (title && !p.c.notable) { p.c.notable = true; p.c.wiki = title; p.c.score = +(p.c.score + 2).toFixed(2); }
    }
    return true;
  }

  // Scenic spots cached in localStorage for a week (reading map tiles is the slow part).
  const spotCache = {
    MAX: 4,
    TTL: 7 * 24 * 3600 * 1000,
    get(key) {
      const hit = store.get('spots', []).find(e => e.k === key && Date.now() - e.t < this.TTL);
      return hit ? hit.d : null;
    },
    set(key, data) {
      let list = store.get('spots', []).filter(e => e.k !== key && Date.now() - e.t < this.TTL);
      list.unshift({ k: key, t: Date.now(), d: data });
      list = list.slice(0, this.MAX);
      // If storage is full, drop the oldest entries until it fits.
      while (list.length) {
        try { localStorage.setItem('sr:spots', JSON.stringify(list)); return; } catch { list.pop(); }
      }
    },
  };

  $('route-form').addEventListener('submit', e => {
    e.preventDefault();
    if (runCtrl) { runCtrl.abort(); runCtrl = null; setLoading(false); progressDone(); toast('Planning cancelled'); return; }
    runPlan();
  });

  async function runPlan() {
    if (runCtrl) runCtrl.abort();
    const ctrl = new AbortController();
    runCtrl = ctrl;
    const signal = ctrl.signal;
    hideAlert();
    const opts = readOptions();
    if (!opts) { runCtrl = null; return; }
    if (!state.round && !state.end && !$('dest').value.trim()) { runCtrl = null; flagInvalid('dest', 'Where are you heading? Enter a destination.'); return; }

    setLoading(true);
    clearSearchPins();
    const warnings = [];
    try {
      progress(5, 'Finding your places…');
      if (!state.start) {
        if ($('start').value.trim()) setPlace('start', await S.geocode($('start').value, { near: searchBias('start'), signal }), { silent: true });
        else {
          progress(8, 'Getting your location…');
          const loc = await S.myLocation();
          showMe(loc);
          setPlace('start', loc, { silent: true });
        }
      }
      if (signal.aborted) return;
      if (!state.round && !state.end) setPlace('end', await S.geocode($('dest').value, { near: searchBias('end'), signal }), { silent: true });
      const start = state.start;
      const end = state.round ? { ...start } : state.end;
      const round = state.round;

      if (!opts.wantStops) {
        const plan = await planDrive({ ...opts, start, end, round }, signal, warnings);
        if (signal.aborted) return;
        state.plan = plan;
        refineDriveWhenGreenArrives(plan);
        state.hasPlanned = true;
        render({ fit: true });
        updateHash();
        const [kind, msg, action] = warnings[0] || [];
        if (msg) showAlert(msg, kind, action);
        return;
      }

      progress(18, 'Checking the fastest route…');
      const direct = await S.route(opts.mode, [start, end], { signal });
      const extra = opts.budget - direct.duration;

      let all = [], cands = [], matrix = null, stops = [];
      const spurIds = new Set(); // candidates found to be out-and-back
      if (extra < MIN_EXTRA) {
        warnings.push(['warn', extra < 0
          ? `The fastest route takes ${fmtDur(direct.duration)}, which is longer than the ${fmtDur(opts.budget)} you have. Here it is anyway.`
          : `The fastest route takes ${fmtDur(direct.duration)}, so there’s no spare time for a detour.`]);
      } else if (!opts.cats.length) {
        warnings.push(['warn', 'Turn on at least one kind of place under Preferences to get scenic stops.']);
      } else {
        // Typical road speed for this trip; a round trip has no direct route to measure.
        const speed = direct.duration > 120
          ? Math.max(direct.distance / direct.duration, 1)
          : MODE_SPEED[opts.mode];
        const radius = Math.min(Math.max((speed * extra) / 2, 1500), MAX_SEARCH_RADIUS);
        const bbox = snapBBox(P.searchBBox(start, end, radius));
        progress(30, 'Looking for viewpoints, parks and water nearby…', 68);
        try {
          // Detailed spots are read along the route, so the key includes its ends.
          const ends = [start, end].map(p => `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`).join('|');
          const cacheKey = `t2|${bbox.south},${bbox.west},${bbox.north},${bbox.east}|${ends}|${[...opts.cats].sort()}`;
          all = spotCache.get(cacheKey);
          if (!all) {
            // From vector map tiles (CDN, no rate limit), along the fastest route.
            const [osm, falls] = await Promise.all([
              GreenTiles.scenicSpots(bbox, direct.geometry && direct.geometry.coordinates, { signal }),
              opts.cats.includes('waterfall') ? S.waterfalls(bbox, { signal }) : [],
            ]);
            osm.elements.push(...falls);
            all = P.parseCandidates(osm, opts.cats);
            spotCache.set(cacheKey, all);
          }
          const pre = { speed, extraSeconds: extra, dwell: opts.dwell };
          if (await markNotable(P.preselect(all, start, end, { ...pre, limit: WIKI_CHECK }), all, signal)) spotCache.set(cacheKey, all);
          cands = P.preselect(all, start, end, { ...pre, limit: MAX_CANDIDATES });
        } catch (e) {
          if (signal.aborted) return;
          console.warn('Scenic places unavailable', e.details || e);
          all = [];
          warnings.push(['error', 'Couldn’t load map data for scenic places (the map-tile server didn’t answer). Check your connection and try again.', { label: 'Retry', run: () => runPlan() }]);
        }
        if (cands.length) {
          progress(74, `Comparing ${cands.length} scenic spots…`);
          matrix = await S.table(opts.mode, [start, end, ...cands], { signal });
          stops = P.planStops(matrix, cands, { budget: stopBudget(opts, extra), dwell: opts.dwell, maxStops: opts.maxStops }).stops;
          if (!opts.allowSpurs && stops.length) {
            progress(78, 'Keeping the route continuous (no out-and-backs)…');
            stops = await continuousStops(opts, start, end, stops, cands, matrix, extra, spurIds, signal);
          }
          if (!stops.length && spurIds.size) warnings.push(['info', 'The nearby spots that fit your time are all dead ends you’d drive in and back out of, so the route skips them. Turn on “Allow out-and-back stops” in Preferences to include them.']);
          else if (!stops.length) warnings.push(['info', `Found ${cands.length} spots nearby, but none fit into your spare ${fmtDur(extra)} with ${fmtDur(opts.dwell)} at each stop.`]);
        } else if (all.length && !warnings.length) {
          warnings.push(['info', `Found ${all.length} places in the area, but none are close enough to fit your spare ${fmtDur(extra)}.`]);
        } else if (!warnings.length) {
          warnings.push(['info', 'No scenic spots were found along this trip. Try turning on more kinds of place.']);
        }
      }

      const style = ROAD_STYLE[opts.roads];
      if (style && all && all.length) {
        progress(80, 'Routing through parks and forests…', 90);
        const speed = direct.duration > 120 ? Math.max(direct.distance / direct.duration, 1) : MODE_SPEED[opts.mode];
        try {
          stops = await addGreenVias(opts, start, end, stops, all, speed, signal);
        } catch (e) {
          if (signal.aborted) return;
          console.warn('Drive-through planning failed', e);
        }
      }
      const base = { ...opts, start, end, round, direct, cands, all, matrix };
      progress(82, style ? 'Finding quieter, greener roads…' : 'Building your route…', 96);
      let built = await buildRoute(base, stops, { signal });

      if (!opts.allowSpurs) {
        // The chosen roads can differ from the check above; drop any stop that
        // still needs an out-and-back on the final roads (no replacement, so no loop).
        for (let iter = 0; iter < 2 && stops.length; iter++) {
          const bad = new Set(built.roadStats.spurs.map((km, k) => (km > SPUR_KM ? k : -1)).filter(k => k >= 0));
          if (!bad.size) break;
          stops.forEach((c, k) => { if (bad.has(k)) spurIds.add(c.id); });
          stops = stops.filter((_, k) => !bad.has(k));
          built = await buildRoute(base, stops, { signal });
        }
        if (!stops.length && spurIds.size && !warnings.length) {
          warnings.push(['info', 'The nearby spots that fit your time are all dead ends you’d drive in and back out of, so the route skips them. Turn on “Allow out-and-back stops” in Preferences to include them.']);
        }
      } else if (style && matrix) {
        // Side trips allowed: still swap out long dead ends (over 1 km), worst
        // first, when a comparable plan avoids them.
        const value = list => list.reduce((sum, c) => sum + c.score, 0);
        const skip = new Set();
        for (let iter = 0; iter < 2; iter++) {
          const worst = built.roadStats.spurs.map((km, k) => ({ k, km })).filter(x => x.km > 1)
            .sort((a, b) => b.km - a.km)[0];
          if (!worst) break;
          progress(92, 'Avoiding long dead-end detours…', 98);
          skip.add(cands.indexOf(stops[worst.k]));
          const alt = P.planStops(matrix, cands, { budget: stopBudget(opts, extra), dwell: opts.dwell, maxStops: opts.maxStops, skip }).stops;
          if (!alt.length || value(alt) < 0.8 * value(stops)) break;
          const altBuilt = await buildRoute(base, alt, { signal });
          if (altBuilt.roadStats.retracedKm < built.roadStats.retracedKm - 0.5) {
            stops = alt;
            built = altBuilt;
          } else break;
        }
      }
      if (signal.aborted) return;

      state.plan = { ...base, route: built.route, roadStats: built.roadStats, stops, reordered: false, spurIds };
      refineWhenGreenArrives(state.plan, built);
      state.hasPlanned = true;
      render({ fit: true });
      updateHash();
      const [kind, msg, action] = warnings[0] || [];
      if (msg) showAlert(msg, kind, action);
      else if (stops.length) darkWarning();
    } catch (e) {
      if (signal.aborted) return;
      console.error(e);
      showAlert(e.message || 'Something went wrong.', 'error', { label: 'Retry', run: () => runPlan() });
    } finally {
      if (runCtrl === ctrl) {
        runCtrl = null;
        setLoading(false);
        progressDone();
      }
    }
  }

  // Re-route after the user adds or removes a stop (no re-optimising).
  // Re-pick stops until none needs driving in and back out the same road.
  // Uses the fast router's roads for the check (one quick request per round).
  async function continuousStops(opts, start, end, stops, cands, matrix, extra, spurIds, signal) {
    const skip = new Set();
    // A few rounds of re-picking, then just drop offenders. Every new set is
    // re-checked: removing a stop changes its neighbours' approach roads.
    for (let round = 0; round < 8 && stops.length; round++) {
      const r = await S.route(opts.mode, [start, ...stops, end], { signal, steps: true });
      const spurs = Roads.spurKms(S.osrmLegOptions(r).map(o => o.coords));
      const bad = stops.filter((_, k) => spurs[k] > SPUR_KM);
      if (!bad.length) return stops;
      bad.forEach(c => { skip.add(cands.indexOf(c)); spurIds.add(c.id); });
      stops = round < 3
        ? P.planStops(matrix, cands, { budget: stopBudget(opts, extra), dwell: opts.dwell, maxStops: opts.maxStops, skip }).stops
        : stops.filter(c => !bad.includes(c));
    }
    return stops;
  }

  // Spend spare time driving *through* big green areas (parks, reserves, named
  // forests) on through-roads, rather than detouring to dead ends. Each area is
  // tried on the real road network and kept only if it fits the time, adds
  // real kilometres inside the area, and creates no out-and-back.
  async function addGreenVias(opts, start, end, stops, all, speed, signal) {
    const MAX_VIAS = 3, MAX_TRIES = 4;
    const used = new Set(stops.map(s => s.id));
    // Very large boxes (sprawling multi-part parks) say little about where the green actually is.
    const areas = (all || []).filter(c => c.bb && c.areaKm2 >= 1 && c.areaKm2 <= 80 && !used.has(c.id));
    if (!areas.length) return stops;
    let list = stops.slice();
    let route = await S.route(opts.mode, [start, ...list, end], { signal });
    let slack = opts.budget - route.duration - dwellTotal(opts, list);
    slack *= 0.8; // keep a little time for the quieter-road choice afterwards
    if (slack < 300) return stops;

    // Cheapest straight-line insertion of an area's centre into the current sequence.
    const insertAt = (seq, c) => {
      let best = null;
      for (let k = 0; k < seq.length - 1; k++) {
        const added = P.haversine(seq[k], c) + P.haversine(c, seq[k + 1]) - P.haversine(seq[k], seq[k + 1]);
        if (!best || added < best.added) best = { k, added };
      }
      return best;
    };
    const seq0 = [start, ...list, end];
    const ranked = areas.map(a => {
      const ins = insertAt(seq0, a);
      const est = (ins.added * 1.3) / speed;
      const worth = Math.sqrt(Math.min(a.areaKm2, 60)) * (a.category === 'forest' || a.category === 'national_park' ? 1.3 : 1);
      return { a, est, rank: worth / (est + 240) };
    }).filter(x => x.est < slack).sort((x, y) => y.rank - x.rank).slice(0, MAX_TRIES);

    let added = 0;
    for (const { a } of ranked) {
      if (added >= MAX_VIAS || slack < 240) break;
      const seq = [start, ...list, end];
      const ins = insertAt(seq, a);
      const tryVia = async via => {
        const trial = list.slice();
        trial.splice(ins.k, 0, via);
        const r = await S.route(opts.mode, [start, ...trial, end], { signal });
        return { trial, r, legs: S.osrmLegOptions(r).map(o => o.coords) };
      };
      let t;
      try {
        t = await tryVia({ ...a, via: true });
        const spurs = Roads.spurKms(t.legs);
        if (spurs[ins.k] > SPUR_KM) {
          // The centre is down a dead end: pass where that dead end leaves the through road.
          const j = Roads.spurJunction(t.legs[ins.k], t.legs[ins.k + 1]);
          t = j ? await tryVia({ ...a, lat: j[1], lon: j[0], via: true }) : null;
        }
      } catch (e) { if (signal.aborted) throw e; continue; }
      if (!t) continue;
      const { trial, r, legs } = t;
      const extra = r.duration - route.duration;
      if (extra > slack) continue;
      if (Roads.spurKms(legs).some(km => km > SPUR_KM)) continue; // would double back
      // km actually driven inside the area's outline: must be a real drive-through
      const [w, s, e, n] = a.bb;
      const isIn = ([x, y]) => x >= w && x <= e && y >= s && y <= n;
      const cs = r.geometry.coordinates;
      let insideKm = 0;
      for (let i = 1; i < cs.length; i++) {
        if (isIn(cs[i]) && isIn(cs[i - 1])) insideKm += P.haversine({ lat: cs[i][1], lon: cs[i][0] }, { lat: cs[i - 1][1], lon: cs[i - 1][0] }) / 1000;
      }
      const before = route.geometry.coordinates;
      let insideBefore = 0;
      for (let i = 1; i < before.length; i++) {
        if (isIn(before[i]) && isIn(before[i - 1])) insideBefore += P.haversine({ lat: before[i][1], lon: before[i][0] }, { lat: before[i - 1][1], lon: before[i - 1][0] }) / 1000;
      }
      if (insideKm - insideBefore < 1) continue; // adds under 1 km of green driving
      list = trial;
      route = r;
      slack -= extra;
      added++;
    }
    return list;
  }

  // Time held back from stop-picking so slower, nicer roads can still fit.
  function stopBudget(opts, extra) {
    const style = ROAD_STYLE[opts.roads];
    return opts.budget - (style ? style.reserve * Math.max(0, extra) : 0);
  }

  // Scenic land cover along routes, fetched by corridor and kept for the session.
  // Fetches run in the background: planning waits only GREEN_WAIT for them,
  // and the route is refined once they land (see refineWhenGreenArrives).
  const GREEN_WAIT = 8000;
  const greenIndex = new Roads.GreenIndex();
  const greenCovered = new Set();
  const greenJobs = new Set();

  function fetchGreen(lines) {
    const { pts, keys } = Roads.corridorPoints(lines, greenCovered);
    if (pts.length < 2) return;
    keys.forEach(k => greenCovered.add(k)); // claim now so parallel builds don't refetch
    // Vector map tiles (fast CDN, no rate limit) instead of Overpass.
    const job = GreenTiles.corridor([pts])
      .then(data => { greenIndex.addOverpass(data); })
      .catch(e => {
        keys.forEach(k => greenCovered.delete(k));
        console.warn('Roadside data unavailable', e.details || e);
      })
      .finally(() => greenJobs.delete(job));
    greenJobs.add(job);
  }

  function waitGreen(ms) {
    if (!greenJobs.size) return Promise.resolve(true);
    return Promise.race([
      Promise.all([...greenJobs]).then(() => true),
      new Promise(r => setTimeout(() => r(false), Math.max(0, ms))),
    ]);
  }

  function roadStatsOf(pick, style) {
    return { ...pick.stats, spurs: pick.spurs, hasGreen: !!style && greenIndex.hasData };
  }

  // Route through the stops, choosing for each leg between the fastest road
  // and quieter alternatives, scored for woods/water and for not backtracking.
  async function buildRoute(p, stops, { signal } = {}) {
    const t0 = Date.now();
    const pts = [p.start, ...stops, p.end];
    if (!stops.length && p.round) {
      return { route: p.direct, roadStats: { spurs: [], retracedKm: 0, greenPct: 0, km: 0 }, options: null };
    }
    const fast = stops.length ? await S.route(p.mode, pts, { signal }) : p.direct;
    const options = S.osrmLegOptions(fast).map(o => [o]);
    const style = ROAD_STYLE[p.roads];
    const slack = () => Math.max(0, p.budget - dwellTotal(p, stops) - options.reduce((s, o) => s + Math.min(...o.map(x => x.duration)), 0));
    const styleW = { ...(style || { timeWeight: 1e6, quietWeight: 0 }), overlapWeight: overlapWeight(p), spurWeight: spurWeight(p) };
    const choose = () => Roads.chooseLegs(options, { slack: slack(), style: styleW, index: style ? greenIndex : null });

    if (style) {
      try {
        const [quiet] = await S.quietRoute(p.mode, pts, { useHighways: style.useHighways, continuous: !p.allowSpurs, signal });
        if (quiet && quiet.length === options.length) quiet.forEach((o, i) => options[i].push(o));
      } catch (e) {
        if (signal && signal.aborted) throw e;
        console.warn('Quiet-road routing unavailable', e);
      }
      greenIndex.addBoxes((p.all || []).filter(c => c.bb).map(c => ({ id: c.id, bbox: c.bb })));
      fetchGreen(options.flat().map(o => o.coords));

      // Legs that re-drive road already used: ask for alternatives (at most 3).
      const bad = choose().chosen.map((c, i) => ({ i, ov: c.st.overlapKm })).filter(x => x.ov > 0.4)
        .sort((a, b) => b.ov - a.ov).slice(0, 3);
      for (const { i } of bad) {
        try {
          const trips = await S.quietRoute(p.mode, [pts[i], pts[i + 1]], { useHighways: style.useHighways, alternates: 2, signal });
          trips.forEach(t => { if (t[0]) options[i].push(t[0]); });
        } catch (e) {
          if (signal && signal.aborted) throw e;
        }
      }
      if (bad.length) fetchGreen(bad.flatMap(({ i }) => options[i].map(o => o.coords)));
      await waitGreen(GREEN_WAIT - (Date.now() - t0));
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
    }
    const pick = choose();
    return {
      route: Roads.combine(pick.chosen),
      roadStats: roadStatsOf(pick, style),
      options, chosen: pick.chosen, slack: slack(),
    };
  }

  // If roadside data was still loading when the route was shown, re-pick the
  // legs once it arrives (no new routing requests) and update the map.
  function refineWhenGreenArrives(p, built) {
    const style = ROAD_STYLE[p.roads];
    if (!style || !built.options || !greenJobs.size) return;
    const stopsAtBuild = p.stops.slice();
    Promise.all([...greenJobs]).then(() => {
      const same = state.plan === p && p.route === built.route &&
        p.stops.length === stopsAtBuild.length && p.stops.every((s, i) => s === stopsAtBuild[i]);
      if (!same) return;
      const pick = Roads.chooseLegs(built.options, { slack: built.slack, style: { ...style, overlapWeight: overlapWeight(p), spurWeight: spurWeight(p) }, index: greenIndex });
      p.roadStats = roadStatsOf(pick, style);
      if (pick.chosen.some((c, i) => c.o !== built.chosen[i].o)) {
        p.route = Roads.combine(pick.chosen);
        render({ fit: false });
        toast('Switched to greener roads');
      } else {
        renderSummary();
      }
    });
  }


  // ---------- route-first planning (the default) ----------
  // The trip is the drive itself: among several candidate routes, pick the one
  // with the most kilometres on small roads and through green areas, and the
  // fewest on highways, that fits the time. Candidates: the fastest route, a
  // no-highway route and its alternatives, and routes passing through nearby
  // parks, reserves and forests (loops through them for round trips).
  const GREEN_AREA_CATS = ['national_park', 'nature_reserve', 'park'];
  const CLASS_GROUP = {
    motorway: 'highway', trunk: 'highway', primary: 'main',
    secondary: 'small', tertiary: 'small', unclassified: 'small',
  }; // everything else (residential, service, …) is 'local'
  const MIX = [
    { key: 'small', label: 'Country & minor roads', color: '#1f6f43' },
    { key: 'main', label: 'State & main roads', color: '#e9a23b' },
    { key: 'local', label: 'Town streets', color: '#9aa8a0' },
    { key: 'highway', label: 'Highway', color: '#c9533f' },
  ];

  function toOption(route) {
    const legs = S.osrmLegOptions(route);
    const o = legs.length === 1 ? legs[0]
      : { source: 'osrm', coords: route.geometry.coordinates, duration: route.duration, distance: route.distance, leg: route.legs[0] };
    const byName = {};
    for (const st of (route.legs[0] && route.legs[0].steps) || []) {
      const n = st.ref || st.name;
      if (n) byName[n] = (byName[n] || 0) + st.distance;
    }
    o.via = Object.entries(byName).sort((a, b) => b[1] - a[1]).slice(0, 2).map(e => e[0]);
    return o;
  }

  // Fastest route as a single option; falls back to Valhalla if OSRM is down.
  async function fastestOption(mode, pts, signal) {
    try {
      return toOption(await S.route(mode, pts, { signal, timeout: 10000 }));
    } catch (e) {
      if (signal.aborted) throw e;
      console.warn('Fast router unavailable; using Valhalla', e);
      const [trip] = await S.quietRoute(mode, pts, { useHighways: 1, signal });
      if (!trip || !trip[0]) throw e;
      return trip[0];
    }
  }

  const ptOf = c => ({ lat: c.lat, lon: c.lon });
  function bearingDeg(a, b) {
    const r = Math.PI / 180;
    const y = Math.sin((b.lon - a.lon) * r) * Math.cos(b.lat * r);
    const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lon - a.lon) * r);
    return (Math.atan2(y, x) / r + 360) % 360;
  }
  function offsetPoint(p, distM, deg) {
    const r = Math.PI / 180, d = distM / 6371000;
    const lat1 = p.lat * r, lon1 = p.lon * r, b = deg * r;
    const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b));
    const lon2 = lon1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
    return { lat: lat2 / r, lon: lon2 / r };
  }
  function kmInBox(coords, bb) {
    const [w, s, e, n] = bb;
    const isIn = ([x, y]) => x >= w && x <= e && y >= s && y <= n;
    let m = 0;
    for (let i = 1; i < coords.length; i++) {
      if (isIn(coords[i]) && isIn(coords[i - 1])) m += Roads.distM(coords[i - 1], coords[i]);
    }
    return m / 1000;
  }
  const areaWorth = a => Math.sqrt(Math.min(a.areaKm2 || 1, 100)) * (a.category === 'forest' || a.category === 'national_park' ? 1.3 : 1);

  async function greenAreas(p, radius, signal) {
    const bbox = snapBBox(P.searchBBox(p.start, p.end, radius));
    const key = `g3|${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
    let all = spotCache.get(key);
    if (!all) {
      // Parks, reserves and woods from vector map tiles (no Overpass needed).
      const osm = await GreenTiles.greenAreas(bbox, { signal });
      all = P.parseCandidates(osm, GREEN_AREA_CATS);
      spotCache.set(key, all);
    }
    // Big boxes (sprawling multi-part parks) say little about where the green is.
    return all.filter(c => c.bb && c.areaKm2 >= 0.25 && c.areaKm2 <= 400);
  }

  async function planDrive(p, signal, warnings) {
    const style = ROAD_STYLE[p.roads];
    const t0 = Date.now();
    const { start, end, round, mode } = p;
    const cands = [];
    // Keep only the areas the route really drives inside (a via can snap to a road outside).
    const add = (o, through, label) => {
      if (o && o.coords && o.coords.length > 1) cands.push({ o, vias: through, through: through.filter(a => kmInBox(o.coords, a.bb) >= 0.3), label });
    };
    const tryRoute = async (pts, through, label, alternates = 0) => {
      try {
        const trips = await S.quietRoute(mode, pts, { useHighways: style ? style.useHighways : 1, alternates, signal });
        const before = cands.length;
        trips.forEach((t, i) => add(t[0], through, i ? `${label} (alt ${i})` : label));
        return cands[before] || null;
      } catch (e) {
        if (signal.aborted) throw e;
        console.warn('Route candidate failed', label, e);
        return null;
      }
    };

    // 1. Fastest route: the time baseline (none for a round trip).
    progress(15, 'Checking the fastest route…');
    let fastest = null;
    if (!round) {
      fastest = await fastestOption(mode, [start, end], signal);
      add(fastest, [], 'fastest');
    }
    const fastDur = fastest ? fastest.duration : 0;
    const slack = p.budget - fastDur;
    if (!round && slack < 0) {
      warnings.push(['warn', `The fastest route takes ${fmtDur(fastDur)}, longer than the ${fmtDur(p.budget)} you have. Here’s the best that comes close.`]);
    }
    const speed = fastest && fastest.duration > 120 ? Math.max(fastest.distance / fastest.duration, 1) : MODE_SPEED[mode];

    let areas = [];
    if (style) {
      // 2. Quiet routes: no highways, plus alternatives.
      if (!round) {
        progress(25, 'Finding small roads…');
        await tryRoute([start, end], [], 'quiet', 2);
      }

      // 3. Green areas worth driving through.
      const spare = round ? p.budget : Math.max(0, slack);
      if (spare > 4 * 60) {
        progress(32, 'Looking for parks and forests to drive through…', 60);
        // Round trips: about how far a loop of this length reaches from the start.
        const radius = Math.min(Math.max(round
          ? ((speed * 0.7 * p.budget * 0.85) / (1.4 * (2 + Math.SQRT2))) * 1.4
          : (speed * spare) / 2, 3000), MAX_SEARCH_RADIUS);
        try {
          try {
            areas = await greenAreas(p, radius, signal);
          } catch (e) {
            if (signal.aborted) throw e;
            progress(36, 'Map data is slow to load. Trying again…', 60);
            await new Promise(r => setTimeout(r, 2000));
            areas = await greenAreas(p, radius, signal);
          }
        } catch (e) {
          if (signal.aborted) throw e;
          console.warn('Green areas unavailable', e.details || e);
          warnings.push(['info', 'Couldn’t load park and forest data (check your connection), so the route uses small roads but may miss green areas.', { label: 'Retry', run: () => runPlan() }]);
        }
      }

      progress(45, 'Trying routes through green areas…', 80);
      const via = a => ({ lat: a.lat, lon: a.lon, through: true });
      if (!round) {
        const ranked = areas.map(a => {
          const added = P.haversine(start, a) + P.haversine(a, end) - P.haversine(start, end);
          const est = (added * 1.3) / speed;
          return { a, est, rank: areaWorth(a) / (est + 300) };
        }).filter(x => x.est <= slack * 0.9).sort((x, y) => y.rank - x.rank);
        for (const { a } of ranked.slice(0, 4)) await tryRoute([start, via(a), end], [a], `through ${a.name}`);
        // The two best areas together, in travel order, if both fit.
        if (ranked.length >= 2) {
          const [a, b] = [ranked[0].a, ranked[1].a].sort((x, y) => P.haversine(start, x) - P.haversine(start, y));
          const est = (P.haversine(start, a) + P.haversine(a, b) + P.haversine(b, end)) * 1.3 / speed;
          if (est <= p.budget) await tryRoute([start, via(a), via(b), end], [a, b], `through ${a.name} and ${b.name}`);
        }
      } else {
        // Plain loops first: they always work, and they tell us the real speed
        // here (city streets are far slower than open road). A loop that misses
        // the time is resized once.
        const target = p.budget * 0.85;
        let effSpeed = speed * 0.7;
        const loopPts = (r, b) => [start, { ...offsetPoint(start, r, b - 45), through: true }, { ...offsetPoint(start, r, b + 45), through: true }, start];
        const best = areas.slice().sort((x, y) => areaWorth(y) - areaWorth(x))[0];
        const base = best ? bearingDeg(start, best) : 0;
        for (const rot of areas.length ? [0, 180] : [0, 120, 240]) {
          let r = Math.min((effSpeed * target) / (1.25 * (2 + Math.SQRT2)), MAX_SEARCH_RADIUS);
          let c = await tryRoute(loopPts(r, base + rot), [], 'loop');
          if (c) {
            effSpeed = c.o.distance / Math.max(c.o.duration, 1);
            const ratio = c.o.duration / target;
            if (ratio > 1.08 || ratio < 0.6) {
              r = Math.min(r / ratio, MAX_SEARCH_RADIUS);
              await tryRoute(loopPts(r, base + rot), [], 'loop');
            }
          }
        }
        // Loops through two green areas in different directions, so the way
        // back differs from the way out. Sized with the measured speed.
        // Candidate parks within reach of a loop this long.
        const reach = (effSpeed * target) / (1.4 * (2 + Math.SQRT2)) * 1.4;
        const near = areas.filter(a => { const d = P.haversine(start, a); return d > 800 && d < reach; })
          .map(a => ({ a, d: P.haversine(start, a), brg: bearingDeg(start, a) }))
          .sort((x, y) => areaWorth(y.a) / (y.d + 1500) - areaWorth(x.a) / (x.d + 1500)).slice(0, 12);
        // Real drive times between the start and these parks (one table request):
        // straight lines can't see water, hills or dead-end summit roads.
        let T = null, D = null;
        try {
          ({ durations: T, distances: D } = await S.table(mode, [start, ...near.map(x => x.a)], { signal, withDistance: true }));
        } catch (e) {
          if (signal.aborted) throw e;
        }
        const t = (i, j) => {
          if (T) { const v = T[i] && T[i][j]; return v == null ? Infinity : v; }
          const P0 = i === 0 ? start : near[i - 1].a, P1 = j === 0 ? start : near[j - 1].a;
          return (P.haversine(P0, P1) * 1.4) / effSpeed;
        };
        // Visiting a park as a pass-through takes about as long as driving to it.
        const tourTime = idx => { let sum = t(0, idx[0]); for (let n = 1; n < idx.length; n++) sum += t(idx[n - 1], idx[n]); return sum + t(idx[idx.length - 1], 0); };
        // Skip parks the road reaches only the long way round (across a bridge,
        // around a bay): a loop through them comes back the same way.
        const roundabout = i => D && D[0] && D[0][i] != null && D[0][i] > 1.8 * P.haversine(start, near[i - 1].a) + 1000;
        const usable = near.map((x, i) => ({ ...x, i: i + 1 }))
          .filter(x => isFinite(t(0, x.i)) && t(0, x.i) < target * 0.45 && !roundabout(x.i));

        // Tours of two or three parks visited clockwise around the start, so the
        // loop strings parks together instead of crossing town between them.
        const clockwise = set => {
          const s2 = set.slice().sort((x, y) => x.brg - y.brg);
          let gapAt = 0, gapMax = -1;
          s2.forEach((x, n) => {
            const g = (s2[(n + 1) % s2.length].brg - x.brg + 360) % 360 || 360;
            if (g > gapMax) { gapMax = g; gapAt = n; }
          });
          return s2.map((_, n) => s2[(gapAt + 1 + n) % s2.length]);
        };
        const tours = [];
        const consider = set => {
          const seq = clockwise(set);
          const est = tourTime(seq.map(x => x.i));
          if (!isFinite(est) || est > p.budget * 0.95 || est < p.budget * 0.4) return;
          const worth = seq.reduce((s2, x) => s2 + areaWorth(x.a), 0);
          tours.push({ seq, est, rank: worth * (1 - Math.min(1, Math.abs(est / target - 0.9)) * 0.7) });
        };
        for (let i = 0; i < usable.length; i++) for (let j = i + 1; j < usable.length; j++) {
          consider([usable[i], usable[j]]);
          for (let k = j + 1; k < usable.length; k++) consider([usable[i], usable[j], usable[k]]);
        }
        tours.sort((x, y) => y.rank - x.rank);
        // A park behind a bottleneck (over a bridge, up a valley) makes the loop
        // come back the way it went: after routing, if the drive after a park
        // re-drives the drive before it, don't use that park again.
        const banned = new Set();
        const learn = c => {
          if (!c) return;
          const cs = c.o.coords;
          for (const a of c.vias) {
            let idx = 0, best = Infinity;
            cs.forEach((q, i) => { const d = Roads.distM(q, [a.lon, a.lat]); if (d < best) { best = d; idx = i; } });
            const before = Roads.addCells(Roads.sampleLine(cs.slice(0, idx + 1), 25), new Set());
            if (Roads.overlapKm(Roads.sampleLine(cs.slice(idx), 25), before) > 2) banned.add(a.id);
          }
        };
        // Several different tours: each park in at most two of them.
        const chosenTours = [], uses = new Map();
        let routed = 0;
        for (const tr of tours) {
          if (chosenTours.length >= 4 || routed >= 6) break;
          const ids = tr.seq.map(x => x.a.id);
          if (ids.some(id => banned.has(id))) continue;
          if (ids.some(id => (uses.get(id) || 0) >= 2)) continue;
          if (chosenTours.some(u => u.filter(id => ids.includes(id)).length >= Math.min(2, ids.length))) continue;
          chosenTours.push(ids);
          ids.forEach(id => uses.set(id, (uses.get(id) || 0) + 1));
          const parks = tr.seq.map(x => x.a);
          routed++;
          const c = await tryRoute([start, ...parks.map(via), start], parks, `loop through ${parks.map(a => a.name).join(', ')}`);
          learn(c);
          if (c && c.stats === undefined && Roads.selfOverlapKm(c.o.coords) > Math.max(2, (c.o.distance / 1000) * 0.1)) continue;
          if (chosenTours.length === 1) {
            // The same parks the other way round is often a quite different drive.
            const rev = parks.slice().reverse();
            await tryRoute([start, ...rev.map(via), start], rev, `loop through ${rev.map(a => a.name).join(', ')} (reverse)`);
          }
        }
      }
      // Park centres are often down dead ends (summit roads, car parks): for the
      // greenest candidates that double back, pass where the dead end leaves the
      // through road instead.
      const doublers = cands.filter(c => c.vias.length && Roads.selfOverlapKm(c.o.coords) > 1)
        .map(c => ({ c, g: c.vias.reduce((s, a) => s + areaWorth(a), 0) }))
        .sort((x, y) => y.g - x.g).slice(0, 2);
      for (const { c } of doublers) {
        const cs = c.o.coords;
        const pts = c.vias.map(a => {
          let idx = 0, best = Infinity;
          cs.forEach((q, i) => { const d = Roads.distM(q, [a.lon, a.lat]); if (d < best) { best = d; idx = i; } });
          const j = Roads.spurJunction(cs.slice(0, idx + 1), cs.slice(idx));
          return j && Roads.distM(j, [a.lon, a.lat]) > 200 ? { lat: j[1], lon: j[0], through: true } : via(a);
        });
        await tryRoute([start, ...pts, end], c.vias, `${c.label} (no dead ends)`);
      }

      if (!cands.length && round) throw new S.ServiceError('Couldn’t find a loop from here. Try a different start or more time.');

      // 4. Roadside green data + road classes for each candidate (in parallel).
      greenIndex.addBoxes(areas.map(c => ({ id: c.id, bbox: c.bb })));
      fetchGreen(cands.map(c => c.o.coords));
      progress(70, 'Comparing road types and greenery…', 95);
      const prelim = cands.map(c => ({ c, v: scoreDrive(c, { style, fastDur, budget: p.budget, round, areas }).value }))
        .sort((x, y) => y.v - x.v).slice(0, 5);
      await Promise.all([
        ...prelim.map(({ c }) => S.roadClasses(mode, c.o.coords, { signal })
          .then(k => { c.classes = k; })
          .catch(e => { if (signal.aborted) throw e; })),
        waitGreen(GREEN_WAIT - (Date.now() - t0)),
      ]);
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    } else if (fastest) {
      try { cands[0].classes = await S.roadClasses(mode, fastest.coords, { signal }); } catch (e) { if (signal.aborted) throw e; }
    }

    const ctx = { style, fastDur, budget: p.budget, round, areas };
    const pick = chooseDrive(cands, ctx);
    const options = driveOptions(cands, ctx, pick.c);
    if (style && !round && pick.c.label === 'fastest' && pick.c.stats.hwKm > 1 && slack > 0) {
      warnings.push(['info', 'The smaller-road routes didn’t fit your time, so this uses the highway. Allow more time for a quieter drive.']);
    }
    const direct = fastest ? Roads.combine([{ o: fastest }]) : { duration: 0, distance: 0, geometry: { type: 'LineString', coordinates: [[start.lon, start.lat]] }, legs: [] };
    progress(92, 'Naming the parks along the way…');
    await nameThrough([pick.c, ...options.map(o => o.c)], signal);
    return {
      ...p, drive: true, direct, cands: [], all: [], matrix: null, stops: [], spurIds: new Set(), reordered: false,
      driveCands: cands, driveCtx: ctx, chosen: pick.c, options, userPicked: false,
      route: Roads.combine([{ o: pick.c.o }]),
      through: pick.c.through,
      roadStats: pick.c.stats,
    };
  }

  // Score one candidate route. Green and small-road km earn points; highway km,
  // re-driven road and (for one-way trips) extra minutes cost points.
  function scoreDrive(c, { style, fastDur, round, areas }) {
    const o = c.o;
    const km = o.distance / 1000;
    const mix = { highway: 0, main: 0, small: 0, local: 0 };
    if (c.classes) {
      const total = Object.values(c.classes).reduce((s, v) => s + v, 0) || 1;
      for (const [k, v] of Object.entries(c.classes)) mix[CLASS_GROUP[k] || 'local'] += (v / total) * km;
    } else {
      // Before road classes arrive: motorway flags if we have them, else guess from speed.
      const avg = (o.distance / Math.max(o.duration, 1)) * 3.6;
      mix.highway = o.hwKm != null ? o.hwKm : km * Math.min(1, Math.max(0, (avg - 70) / 30));
      mix.main = km - mix.highway;
    }
    const st = Roads.legStats(o.coords, greenIndex.hasData ? greenIndex : null, null);
    const greenKm = greenIndex.hasData ? st.greenKm
      : Math.min(km, areas.reduce((s, a) => s + kmInBox(o.coords, a.bb), 0) * 0.8);
    const retracedKm = Roads.selfOverlapKm(o.coords);
    const extraMin = round ? 0 : Math.max(0, o.duration - fastDur) / 60;
    const w = style || { timeWeight: 1e6, quietWeight: 0, hwWeight: 0 };
    // A loop is driven for its own sake: greenery counts double, and busy
    // town arterials (which a loop from a city mostly is otherwise) count little.
    const gW = round ? 2 : 1, mainW = round ? 0.1 : 0.25, localW = round ? 0 : 0.1;
    const value = greenKm * gW + mix.small * 0.6 + mix.main * mainW + mix.local * localW + km * st.curvy * w.quietWeight
      - mix.highway * w.hwWeight - retracedKm * 3 - extraMin * w.timeWeight;
    c.stats = {
      km, mix, greenKm, greenPct: km ? greenKm / km : 0, hasGreen: greenIndex.hasData || areas.length > 0,
      hwKm: mix.highway, classesKnown: !!c.classes, retracedKm, curvy: st.curvy, spurs: [],
    };
    return { value };
  }

  function chooseDrive(cands, ctx) {
    const scored = cands.map(c => ({ c, v: scoreDrive(c, ctx).value }));
    const fits = scored.filter(x => x.c.o.duration <= ctx.budget * 1.02);
    const pool = fits.length ? fits : [scored.reduce((a, b) => (a.c.o.duration <= b.c.o.duration ? a : b))];
    return pool.reduce((a, b) => (b.v > a.v ? b : a));
  }

  // A few clearly different routes to choose from: the recommended one, the
  // greenest, the quickest, then the next best. Near-duplicates are skipped.
  function similarity(a, b) {
    if (!a.cells) a.cells = Roads.addCells(Roads.sampleLine(a.o.coords, 25), new Set());
    if (!b.cells) b.cells = Roads.addCells(Roads.sampleLine(b.o.coords, 25), new Set());
    const km = a.o.distance / 1000 || 1;
    return Roads.overlapKm(Roads.sampleLine(a.o.coords, 25), b.cells) / km;
  }
  function driveOptions(cands, ctx, best) {
    // Options must fit the time and mostly not double back.
    const scored = cands.map(c => ({ c, v: scoreDrive(c, ctx).value }))
      .filter(x => x.c === best || (x.c.o.duration <= ctx.budget * 1.02 && x.c.stats.retracedKm <= Math.max(1.5, x.c.stats.km * 0.08)));
    const out = [{ c: best, tag: 'Recommended' }];
    const add = (x, tag) => {
      if (!x || out.length >= 4 || out.some(o => o.c === x.c)) return;
      if (out.some(o => similarity(x.c, o.c) > 0.8 && similarity(o.c, x.c) > 0.8)) return;
      out.push({ c: x.c, tag });
    };
    const by = f => scored.slice().sort(f);
    add(by((a, b) => b.c.stats.greenPct - a.c.stats.greenPct)[0], 'Greenest');
    add(by((a, b) => a.c.o.duration - b.c.o.duration)[0], ctx.round ? 'Shortest' : 'Quickest');
    for (const x of by((a, b) => b.v - a.v)) add(x, 'Alternative');
    if (ctx.style) {
      const fewestHw = by((a, b) => a.c.stats.hwKm - b.c.stats.hwKm)[0];
      if (fewestHw && fewestHw.c.stats.hwKm < best.stats.hwKm - 1) add(fewestHw, 'Fewest highways');
    }
    return out;
  }

  // Map tiles don't name city parks and woods: look up names for the areas the
  // shown routes pass through (a few quick lookups), and list each park once.
  async function nameThrough(cs, signal) {
    const need = [...new Set(cs.flatMap(c => c.through || []))]
      .filter(a => !a.named && a.name === (CAT[a.category] || {}).label).slice(0, 10);
    await Promise.all(need.map(async a => {
      try {
        const n = await Promise.race([S.areaName(a, { signal }), new Promise(r => setTimeout(() => r(null), 5000))]);
        if (n) a.name = n;
      } catch (e) { if (signal && signal.aborted) throw e; }
      if (a.name === (CAT[a.category] || {}).label) a.name = a.category === 'forest' ? 'woods' : 'parkland';
      a.named = true;
    }));
    for (const c of cs) {
      if (!c.through) continue;
      const seen = new Set();
      c.through = c.through.filter(a => !seen.has(a.name) && seen.add(a.name));
    }
  }

  function pickDriveOption(i) {
    const p = state.plan;
    const opt = p && p.options && p.options[i];
    if (!opt || opt.c === p.chosen) return;
    p.chosen = opt.c;
    p.userPicked = true;
    p.route = Roads.combine([{ o: opt.c.o }]);
    p.roadStats = opt.c.stats;
    p.through = opt.c.through;
    render({ fit: false });
  }

  // Green data often lands after the route is shown: re-score and switch if better.
  function refineDriveWhenGreenArrives(p) {
    if (!p.driveCtx.style || !greenJobs.size) return;
    Promise.all([...greenJobs]).then(async () => {
      if (state.plan !== p) return;
      const pick = chooseDrive(p.driveCands, p.driveCtx);
      p.options = driveOptions(p.driveCands, p.driveCtx, pick.c);
      await nameThrough([pick.c, ...p.options.map(o => o.c)]).catch(() => {});
      if (state.plan !== p) return;
      if (p.userPicked) {
        // Keep the user's choice; scores were refreshed by chooseDrive.
        if (!p.options.some(o => o.c === p.chosen)) p.options.push({ c: p.chosen, tag: 'Your pick' });
        p.roadStats = p.chosen.stats;
        render({ fit: false });
        return;
      }
      const changed = pick.c !== p.chosen;
      p.chosen = pick.c;
      p.roadStats = pick.c.stats;
      p.through = pick.c.through;
      if (changed) {
        p.route = Roads.combine([{ o: pick.c.o }]);
        render({ fit: false });
        toast('Switched to a greener route');
      } else render({ fit: false });
    });
  }

  // Several quick edits can overlap; only the newest request is applied.
  let rerouteSeq = 0;
  async function reroute() {
    const p = state.plan;
    const seq = ++rerouteSeq;
    const stops = p.stops.slice();
    progress(60, 'Updating your route…');
    try {
      const built = await buildRoute(p, stops);
      if (seq !== rerouteSeq || state.plan !== p) return;
      p.route = built.route;
      p.roadStats = built.roadStats;
      refineWhenGreenArrives(p, built);
      render({ fit: false });
    } catch (e) {
      if (seq === rerouteSeq) showAlert(e.message, 'error');
    } finally {
      if (seq === rerouteSeq) progressDone();
    }
  }

  function matrixIndex(c) { return state.plan.cands.indexOf(c) + 2; }
  const realStops = list => list.filter(c => !c.via);
  const dwellTotal = (p, list) => realStops(list).length * p.dwell;
  function stopNumber(c) { return realStops(state.plan.stops).indexOf(c) + 1; }

  function addStop(id) {
    const p = state.plan;
    const c = p.cands.find(x => x.id === id);
    if (!c || p.stops.includes(c)) return;
    let pos = p.stops.length; // default: just before the destination
    if (p.stops.some(s => s.via)) {
      // Pass-throughs aren't in the travel-time table: use straight-line insertion.
      const seq = [p.start, ...p.stops, p.end];
      let best = null;
      for (let k = 0; k < seq.length - 1; k++) {
        const added = P.haversine(seq[k], c) + P.haversine(c, seq[k + 1]) - P.haversine(seq[k], seq[k + 1]);
        if (!best || added < best.added) best = { pos: k, added };
      }
      if (best) pos = best.pos;
    } else if (p.matrix) {
      const order = [0, ...p.stops.map(matrixIndex), 1];
      const d = (i, j) => (p.matrix[i] && p.matrix[i][j] != null ? p.matrix[i][j] : Infinity);
      const best = P.cheapestInsertion(order, matrixIndex(c), d);
      if (best) pos = best.pos - 1;
    }
    p.stops.splice(pos, 0, c);
    map.closePopup();
    toast(`Added ${c.name}`);
    reroute();
  }
  function removeStop(id) {
    const p = state.plan;
    const c = p.stops.find(x => x.id === id);
    if (!c) return;
    p.stops = p.stops.filter(x => x !== c);
    map.closePopup();
    toast(`Removed ${c.name}`);
    reroute();
  }
  function focusSpot(id) {
    const p = state.plan;
    const c = p && (p.cands.find(x => x.id === id) || p.stops.find(x => x.id === id));
    if (!c) return;
    map.setView([c.lat, c.lon], Math.max(map.getZoom(), 14));
    const m = markerById.get(id);
    if (m) setTimeout(() => m.openPopup(), 250);
    if (isMobile()) setSheet('peek');
  }

  // ---------- rendering ----------
  const markerById = new Map();

  function wikiUrl(tag) {
    const m = /^([a-z-]+):(.+)$/.exec(tag || '');
    return m ? `https://${m[1]}.wikipedia.org/wiki/${encodeURIComponent(m[2].replace(/ /g, '_'))}` : '';
  }

  function popupHtml(c) {
    const cat = CAT[c.category];
    const inRoute = state.plan.stops.includes(c);
    const n = stopNumber(c);
    const links = [];
    if (c.wiki) links.push(`<a href="${esc(wikiUrl(c.wiki))}" target="_blank" rel="noopener">Wikipedia</a>`);
    if (c.website && /^https?:\/\//.test(c.website)) links.push(`<a href="${esc(c.website)}" target="_blank" rel="noopener">Website</a>`);
    links.push(`<a href="${esc(c.osmUrl)}" target="_blank" rel="noopener">OpenStreetMap</a>`);
    return `<div class="popup">
      <h3>${c.via ? 'Through ' : inRoute ? `${n}. ` : ''}${esc(c.name)}</h3>
      <div class="p-cat"><span style="color:${cat.color}">${svg(cat.svg)}</span>${esc(cat.label)}${c.notable ? ' · <span class="star">★ Notable</span>' : ''}</div>
      ${c.description ? `<p>${esc(c.description)}</p>` : ''}
      <div class="p-actions">
        ${inRoute
          ? `<button type="button" class="danger" data-action="remove" data-id="${esc(c.id)}">${c.via ? 'Skip this area' : 'Remove stop'}</button>`
          : `<button type="button" class="main" data-action="add" data-id="${esc(c.id)}">Add to route</button>`}
        ${links.join('')}
      </div></div>`;
  }

  function render({ fit }) {
    const p = state.plan;
    layers.route.clearLayers();
    layers.stops.clearLayers();
    layers.spots.clearLayers();
    markerById.clear();

    if (p.stops.length) {
      L.geoJSON(p.direct.geometry, { interactive: false, style: { color: '#5f6b64', weight: 4, opacity: 0.55, dashArray: '2 9', lineCap: 'round' } }).addTo(layers.route);
    }
    (p.options || []).forEach((opt, i) => {
      if (opt.c === p.chosen) return;
      const g = { type: 'LineString', coordinates: opt.c.o.coords };
      L.geoJSON(g, { interactive: false, style: { color: '#ffffff', weight: 8, opacity: 0.8, lineJoin: 'round' } }).addTo(layers.route);
      L.geoJSON(g, { interactive: false, style: { color: '#7f8f86', weight: 5, opacity: 0.85, lineJoin: 'round' } }).addTo(layers.route);
      // Wide invisible line: easy to click.
      L.geoJSON(g, { style: { color: '#000', weight: 18, opacity: 0, lineJoin: 'round' } })
        .on('mousemove', placeTooltipBeside) // before bindTooltip, so it runs first
        .bindTooltip(`${opt.tag} · ${fmtDur(opt.c.o.duration)}`, { sticky: true, direction: 'right' })
        .on('click', () => pickDriveOption(i)).addTo(layers.route);
    });
    L.geoJSON(p.route.geometry, { interactive: false, style: { color: '#ffffff', weight: 10, opacity: 0.95, lineJoin: 'round' } }).addTo(layers.route);
    const line = L.geoJSON(p.route.geometry, { interactive: false, style: { color: '#1f6f43', weight: 6, opacity: 1, lineJoin: 'round' } }).addTo(layers.route);

    for (const c of p.cands) {
      if (p.stops.includes(c)) continue;
      const m = L.marker([c.lat, c.lon], { icon: spotIcon(CAT[c.category]), title: c.name, riseOnHover: true })
        .bindPopup(() => popupHtml(c)).addTo(layers.spots);
      markerById.set(c.id, m);
    }
    p.stops.forEach(c => {
      const icon = c.via ? viaIcon(CAT[c.category]) : stopIcon(CAT[c.category], stopNumber(c));
      const m = L.marker([c.lat, c.lon], { icon, title: c.via ? `Through ${c.name}` : c.name, zIndexOffset: c.via ? 300 : 500, riseOnHover: true })
        .bindPopup(() => popupHtml(c)).addTo(layers.stops);
      markerById.set(c.id, m);
    });

    for (const a of p.through || []) {
      L.marker([a.lat, a.lon], { icon: viaIcon(CAT[a.category] || CAT.park), title: `Through ${a.name}`, zIndexOffset: 300, keyboard: false })
        .bindTooltip(`Through ${esc(a.name)}`, { direction: 'top', offset: [0, -12] }).addTo(layers.stops);
    }

    if (fit) fitTo(line.getBounds());
    $('tab-btn-nearby').classList.toggle('hidden', !!p.drive);
    if (p.drive && $('tab-btn-nearby').classList.contains('active')) document.querySelector('.tab[data-tab="itinerary"]').click();
    renderSummary();
    renderRouteOptions();
    renderTimeline();
    renderDirections();
    renderNearby();
    $('results').classList.remove('hidden');
    $('empty').classList.add('hidden');
    $('panel').classList.remove('collapsed');
    $('route-form').classList.add('compact');
    document.body.classList.add('has-route');
    const timeText = getTimeType() === 'arrive' ? `arrive by ${fmtClock(timeToDate($('arrive').value))}` : `${fmtDur(p.budget)} available`;
    const extraText = p.drive ? { scenic: 'scenic back roads', balanced: 'balanced roads', fastest: 'fastest roads' }[p.roads] : `${Math.round(p.dwell / 60)} min stops`;
    $('trip-summary-text').innerHTML = `${svg(ICONS[p.mode])}<span>${esc(timeText)} · leave ${esc(fmtClock(p.depart))} · ${esc(extraText)}</span>`;
    if (fit) $('panel').scrollTop = 0;
  }

  // Arrival time at each stop, and the light there at that moment.
  function schedule() {
    const p = state.plan;
    const legs = p.route.legs || [];
    let t = p.depart.getTime();
    return p.stops.map((c, i) => {
      t += (legs[i] ? legs[i].duration : 0) * 1000;
      const arrive = new Date(t);
      if (!c.via) t += p.dwell * 1000;
      return { arrive, leave: new Date(t), light: P.lightAt(arrive, c.lat, c.lon), via: !!c.via };
    });
  }
  const GOLDEN_CATS = new Set(['viewpoint', 'beach', 'peak', 'lake']);

  function totals() {
    const p = state.plan;
    const total = p.route.duration + dwellTotal(p, p.stops);
    return { total, arrival: new Date(p.depart.getTime() + total * 1000) };
  }

  // If most stops would be in the dark, say so and suggest a better start time.
  function darkWarning() {
    const p = state.plan;
    const sched = schedule();
    const stopsSched = sched.filter(x => !x.via);
    const dark = stopsSched.filter(x => x.light === 'dark').length;
    if (!dark || dark < stopsSched.length / 2) return;
    const sun = P.sunTimes(sched[0].arrive, p.start.lat, p.start.lon);
    const hint = sun.sunrise ? ` Sunrise is ${fmtClock(sun.sunrise)}, sunset ${fmtClock(sun.sunset)}.` : '';
    showAlert(`${dark} of your ${stopsSched.length} stops would be in the dark, so you won’t see much.${hint}`, 'warn',
      { label: 'Leave at sunrise', run: () => {
        if (!sun.sunrise) return;
        $('depart').value = toHHMM(roundTo5(sun.sunrise));
        runPlan();
      } });
  }

  function renderSummary() {
    const p = state.plan;
    const { total, arrival } = totals();
    const pct = Math.round((total / p.budget) * 100);
    $('sum-time').textContent = fmtDur(total);
    $('sum-detail').textContent = `${fmtDist(p.route.distance)} · ${p.round ? 'back' : 'arrive'} ${fmtClock(arrival)}`;
    $('ring-fill').style.strokeDasharray = `${Math.min(pct, 100)} 100`;
    $('ring-text').textContent = `${pct}%`;
    $('budget-ring').classList.toggle('over', pct > 100);
    $('budget-ring').title = `${fmtDur(total)} of your ${fmtDur(p.budget)}`;

    if (p.drive) { renderDriveSummary(p, total, pct); return; }
    $('road-mix-wrap').innerHTML = '';
    const badges = [];
    const extra = total - p.direct.duration;
    const nStops = realStops(p.stops).length;
    const nVia = p.stops.length - nStops;
    if (nStops) badges.push(`<span class="badge good">${nStops} scenic stop${nStops > 1 ? 's' : ''}</span>`);
    if (nVia) badges.push(`<span class="badge good-soft" title="The route drives through these green areas">🌲 Through ${nVia} green area${nVia > 1 ? 's' : ''}</span>`);
    if (p.round) badges.push('<span class="badge">↻ Round trip</span>');
    const rs = p.roadStats;
    if (rs && rs.hasGreen && rs.greenPct >= 0.05) badges.push(`<span class="badge good-soft" title="Share of the drive through woods or parks, or along water">🌲 ${Math.round(rs.greenPct * 100)}% green or waterside</span>`);
    if (rs && rs.curvy >= 0.3) badges.push('<span class="badge" title="Mostly winding country roads rather than straight highway">〰 Winding roads</span>');
    else if (rs && rs.quietLegs && p.roads !== 'fastest') badges.push('<span class="badge" title="Uses quieter roads instead of highways where time allows">Quiet roads</span>');
    if (rs && p.stops.length) {
      if (rs.retracedKm < 0.3) badges.push('<span class="badge" title="You never drive the same road twice">No backtracking</span>');
      else if (rs.retracedKm >= 0.5) badges.push(`<span class="badge" title="Road driven twice, e.g. in and out of a dead end">↩ ${fmtDist(rs.retracedKm * 1000)} retraced</span>`);
    }
    else if (extra > 30) badges.push(`<span class="badge">+${fmtDur(extra)} vs fastest</span>`);
    const notable = p.stops.filter(s => s.notable).length;
    if (notable) badges.push(`<span class="badge">★ ${notable} notable</span>`);
    const sched = schedule();
    const dark = sched.filter(x => !x.via && x.light === 'dark').length;
    const golden = sched.filter((x, i) => !x.via && x.light === 'golden' && GOLDEN_CATS.has(p.stops[i].category)).length;
    if (dark) badges.push(`<span class="badge bad" title="Stops reached between sunset and sunrise">☾ ${dark} after dark</span>`);
    if (golden) badges.push(`<span class="badge gold" title="Within an hour of sunrise or sunset">☀ ${golden} at golden hour</span>`);
    if (pct > 100) badges.push(`<span class="badge bad">${fmtDur(total - p.budget)} over your time</span>`);
    else if (p.stops.length) badges.push(`<span class="badge">${fmtDur(p.budget - total)} to spare</span>`);
    $('sum-badges').innerHTML = badges.join('');

    $('act-gmaps').href = gmapsLink();
    $('act-gmaps').title = p.stops.length > 9 ? 'Google Maps links carry only the first 9 stops' : 'Open this route in Google Maps';
  }

  function renderDriveSummary(p, total, pct) {
    const rs = p.roadStats;
    const badges = [];
    if (p.round) badges.push('<span class="badge">↻ Round trip</span>');
    if (rs.hasGreen && rs.greenPct >= 0.05) badges.push(`<span class="badge good" title="Share of the drive through woods, parks or countryside, or along water">🌲 ${Math.round(rs.greenPct * 100)}% green</span>`);
    if (rs.classesKnown || p.roads !== 'fastest') {
      if (rs.hwKm < 0.3) badges.push('<span class="badge good-soft">No highways</span>');
      else badges.push(`<span class="badge" title="Motorway or expressway, used only where there was no other way in your time">${fmtDist(rs.hwKm * 1000)} of highway</span>`);
    }
    if (rs.curvy >= 0.3) badges.push('<span class="badge" title="Winding country roads">〰 Winding roads</span>');
    if (rs.retracedKm >= 0.5) badges.push(`<span class="badge" title="Road driven twice">↩ ${fmtDist(rs.retracedKm * 1000)} retraced</span>`);
    if (!p.round) {
      const extra = total - p.direct.duration;
      if (extra > 30) badges.push(`<span class="badge" title="Compared with the fastest route">+${fmtDur(extra)} vs fastest</span>`);
      else badges.push('<span class="badge">As fast as the fastest route</span>');
    }
    if (pct > 100) badges.push(`<span class="badge bad">${fmtDur(total - p.budget)} over your time</span>`);
    $('sum-badges').innerHTML = badges.join('');

    if (rs.classesKnown && rs.km > 0) {
      const parts = MIX.map(m => ({ ...m, pct: (rs.mix[m.key] / rs.km) * 100 })).filter(m => m.pct >= 0.5);
      $('road-mix-wrap').innerHTML = `<div class="road-mix" role="img" aria-label="Road types: ${parts.map(m => `${Math.round(m.pct)}% ${m.label}`).join(', ')}">
        ${parts.map(m => `<span style="width:${m.pct}%;background:${m.color}" title="${m.label}: ${Math.round(m.pct)}%"></span>`).join('')}</div>
        <div class="road-mix-legend">${parts.map(m => `<span><i style="background:${m.color}"></i>${Math.round(m.pct)}% ${m.label.toLowerCase()}</span>`).join('')}</div>`;
    } else $('road-mix-wrap').innerHTML = '';

    $('act-gmaps').href = gmapsLink();
    $('act-gmaps').title = 'Open in Google Maps (waypoints keep it on these roads)';
  }

  function routeName(c) {
    if (c.through && c.through.length) return `through ${c.through.map(a => a.name).join(', ')}`;
    if (c.o.via && c.o.via.length) return `via ${c.o.via.join(' and ')}`;
    return c.label === 'fastest' ? 'fastest roads' : 'smaller roads';
  }
  function renderRouteOptions() {
    const p = state.plan;
    const box = $('route-options');
    if (!p.drive || !p.options || p.options.length < 2) { box.innerHTML = ''; box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    const mixBar = st => st.classesKnown && st.km > 0
      ? `<div class="road-mix mini">${MIX.map(m => ({ ...m, pct: (st.mix[m.key] / st.km) * 100 })).filter(m => m.pct >= 0.5)
        .map(m => `<span style="width:${m.pct}%;background:${m.color}"></span>`).join('')}</div>` : '';
    box.innerHTML = `<div class="ropt-head">${p.options.length} route options</div>` + p.options.map((opt, i) => {
      const c = opt.c, st = c.stats, sel = c === p.chosen;
      const extra = !p.round && p.direct.duration ? c.o.duration - p.direct.duration : 0;
      const facts = [
        st.hasGreen ? `🌲 ${Math.round(st.greenPct * 100)}% green` : '',
        st.hwKm < 0.3 ? 'no highways' : `${fmtDist(st.hwKm * 1000)} highway`,
        extra > 60 ? `+${fmtDur(extra)}` : '',
      ].filter(Boolean).join(' · ');
      return `<button type="button" class="ropt${sel ? ' selected' : ''}" data-i="${i}" aria-pressed="${sel}">
        <div class="ropt-top"><span class="ropt-tag">${esc(opt.tag)}</span><span class="ropt-time">${fmtDur(c.o.duration)}</span></div>
        <div class="ropt-name">${esc(routeName(c))}</div>
        <div class="ropt-facts">${esc(fmtDist(c.o.distance))} · ${esc(facts)}</div>
        ${mixBar(st)}
      </button>`;
    }).join('');
  }
  $('route-options').addEventListener('click', e => {
    const b = e.target.closest('.ropt');
    if (b) pickDriveOption(+b.dataset.i);
  });

  // Route-first itinerary: start, the green areas it passes through (with
  // estimated times), and the destination.
  function renderDriveTimeline(p) {
    const cs = p.route.geometry.coordinates;
    const cum = [0];
    for (let i = 1; i < cs.length; i++) cum.push(cum[i - 1] + Roads.distM(cs[i - 1], cs[i]));
    const totalM = cum[cum.length - 1] || 1;
    const timeAt = m => new Date(p.depart.getTime() + (m / totalM) * p.route.duration * 1000);
    const passes = (p.through || []).map(a => {
      const [w, s, e, n] = a.bb;
      let idx = cs.findIndex(([x, y]) => x >= w && x <= e && y >= s && y <= n);
      if (idx < 0) {
        let best = Infinity;
        cs.forEach((c, i) => { const d = Roads.distM(c, [a.lon, a.lat]); if (d < best) { best = d; idx = i; } });
      }
      return { a, m: cum[idx] };
    }).sort((x, y) => x.m - y.m);
    const rs = p.roadStats;
    const rows = [];
    rows.push(`<li class="tl-item"><div class="tl-time">${fmtClock(p.depart)}</div>
      <div class="tl-node"><div class="pin-sm" style="background:var(--start)">${svg(ICONS.depart)}</div><div class="line"></div></div>
      <div class="tl-body"><div class="tl-title" data-action="fly" data-lat="${p.start.lat}" data-lon="${p.start.lon}"><span class="name">${esc(p.start.name)}</span></div>
      <div class="tl-sub">Leave</div>
      <div class="tl-leg">${svg(ICONS[p.mode])}${fmtDur(p.route.duration)} · ${fmtDist(p.route.distance)}${rs.classesKnown ? ` · ${Math.round(((rs.mix.small + rs.mix.local) / Math.max(rs.km, 0.1)) * 100)}% on smaller roads` : ''}</div></div></li>`);
    for (const { a, m } of passes) {
      const cat = CAT[a.category] || CAT.park;
      rows.push(`<li class="tl-item tl-via"><div class="tl-time">${fmtClock(timeAt(m))}</div>
        <div class="tl-node"><div class="pin-sm via" style="color:${cat.color}">${svg(cat.svg)}</div><div class="line"></div></div>
        <div class="tl-body"><div class="tl-title" data-action="fly" data-lat="${a.lat}" data-lon="${a.lon}" data-zoom="13"><span class="name">Through ${esc(a.name)}</span></div>
        <div class="tl-sub">${esc(cat.label)} · drive through</div></div></li>`);
    }
    rows.push(`<li class="tl-item"><div class="tl-time">${fmtClock(timeAt(totalM))}</div>
      <div class="tl-node"><div class="pin-sm" style="background:var(--end)">${svg(ICONS.flag)}</div><div class="line"></div></div>
      <div class="tl-body"><div class="tl-title" data-action="fly" data-lat="${p.end.lat}" data-lon="${p.end.lon}"><span class="name">${esc(p.end.name)}</span></div>
      <div class="tl-sub">${p.round ? 'Back where you started' : 'Arrive'}</div></div></li>`);
    $('timeline').innerHTML = rows.join('');
    $('tl-toolbar').innerHTML = '';
    $('tl-toolbar').classList.add('hidden');
  }

  function renderTimeline() {
    const p = state.plan;
    if (p.drive) { renderDriveTimeline(p); return; }
    const legs = p.route.legs || [];
    let t = p.depart.getTime();
    const sched = schedule();
    const rows = [];
    const legRow = i => {
      const leg = legs[i];
      if (!leg) return '';
      return `<div class="tl-leg">${svg(ICONS[p.mode])}${fmtDur(leg.duration)} · ${fmtDist(leg.distance)}</div>`;
    };
    rows.push(`<li class="tl-item"><div class="tl-time">${fmtClock(new Date(t))}</div>
      <div class="tl-node"><div class="pin-sm" style="background:var(--start)">${svg(ICONS.depart)}</div><div class="line"></div></div>
      <div class="tl-body"><div class="tl-title" data-action="fly" data-lat="${p.start.lat}" data-lon="${p.start.lon}"><span class="name">${esc(p.start.name)}</span></div>
      <div class="tl-sub">Leave</div>${legRow(0)}</div></li>`);
    p.stops.forEach((c, i) => {
      const { arrive, leave, light } = sched[i];
      t = leave.getTime();
      const cat = CAT[c.category];
      const spurKm = p.roadStats && p.roadStats.spurs ? p.roadStats.spurs[i] : 0;
      const spurTag = spurKm > SPUR_KM ? `<span class="light spur" title="You drive in and back out the same road">↩ Out-and-back · ${fmtDist(spurKm * 1000)}</span> ` : '';
      const lightTag = light === 'dark' ? '<span class="light dark" title="The sun will be down">☾ After dark</span>'
        : light === 'golden' && GOLDEN_CATS.has(c.category) ? '<span class="light golden" title="Within an hour of sunrise or sunset">☀ Golden hour</span>' : '';
      if (c.via) {
        rows.push(`<li class="tl-item tl-stop tl-via" data-index="${i}"><div class="tl-time">${fmtClock(arrive)}</div>
          <div class="tl-node"><div class="pin-sm via" style="color:${cat.color}">${svg(cat.svg)}</div><div class="line"></div></div>
          <div class="tl-body">
            <div class="tl-title" data-action="fly" data-lat="${c.lat}" data-lon="${c.lon}" data-zoom="13"><span class="name">Through ${esc(c.name)}</span>${p.stops.length > 1
              ? `<button type="button" class="tl-handle" data-action="drag" data-index="${i}" title="Drag to reorder (or focus and use ↑ ↓)" aria-label="Reorder ${esc(c.name)}: use up and down arrow keys">${svg(ICONS.grip)}</button>` : ''}</div>
            <div class="tl-sub">Scenic drive-through · ${esc(cat.label)}</div>
            <div class="tl-actions"><button type="button" data-action="remove" data-id="${esc(c.id)}">Skip</button></div>
            ${legRow(i + 1)}
          </div></li>`);
        return;
      }
      rows.push(`<li class="tl-item tl-stop" data-index="${i}"><div class="tl-time">${fmtClock(arrive)}</div>
        <div class="tl-node"><div class="pin-sm" style="background:${cat.color}">${svg(cat.svg)}</div><div class="line"></div></div>
        <div class="tl-body">
          <div class="tl-title" data-action="focus" data-id="${esc(c.id)}"><span class="name">${stopNumber(c)}. ${esc(c.name)}</span>${c.notable ? '<span class="star" title="Has a Wikipedia entry">★</span>' : ''}${p.stops.length > 1
            ? `<button type="button" class="tl-handle" data-action="drag" data-index="${i}" title="Drag to reorder (or focus and use ↑ ↓)" aria-label="Reorder ${esc(c.name)}: use up and down arrow keys">${svg(ICONS.grip)}</button>` : ''}</div>
          ${spurTag}${lightTag}
          <div class="tl-sub">${esc(cat.label)}${p.dwell ? ` · stay ${fmtDur(p.dwell)}, leave ${fmtClock(new Date(t))}` : ''}</div>
          <div class="tl-actions"><button type="button" data-action="remove" data-id="${esc(c.id)}">Remove</button></div>
          ${legRow(i + 1)}
        </div></li>`);
    });
    t += (legs[p.stops.length] ? legs[p.stops.length].duration : 0) * 1000;
    rows.push(`<li class="tl-item"><div class="tl-time">${fmtClock(new Date(t))}</div>
      <div class="tl-node"><div class="pin-sm" style="background:var(--end)">${svg(ICONS.flag)}</div><div class="line"></div></div>
      <div class="tl-body"><div class="tl-title" data-action="fly" data-lat="${p.end.lat}" data-lon="${p.end.lon}"><span class="name">${esc(p.end.name)}</span></div>
      <div class="tl-sub">${p.round ? 'Back where you started' : 'Arrive'}</div></div></li>`);
    $('timeline').innerHTML = rows.join('');
    renderTimelineToolbar();
    if (pendingFocus != null) {
      const h = $('timeline').querySelector(`.tl-handle[data-index="${pendingFocus}"]`);
      if (h) h.focus();
      pendingFocus = null;
    }
  }

  // ---------- reordering stops ----------
  let pendingFocus = null;

  // Best order for the current stops (null if we can't compute one).
  function bestOrder() {
    const p = state.plan;
    if (!p.matrix || p.stops.length < 2 || p.stops.some(s => s.via)) return null;
    const d = (i, j) => (p.matrix[i] && p.matrix[i][j] != null ? p.matrix[i][j] : Infinity);
    const current = [0, ...p.stops.map(matrixIndex), 1];
    const best = P.optimizeOrder(current, d);
    return { stops: best.order.slice(1, -1).map(i => p.cands[i - 2]), saves: P.routeCost(current, d) - best.cost };
  }

  function renderTimelineToolbar() {
    const p = state.plan;
    const bar = $('tl-toolbar');
    if (p.stops.length < 2) { bar.innerHTML = ''; bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    const best = p.reordered ? bestOrder() : null;
    bar.innerHTML = `${svg(ICONS.grip)}<span>Drag stops to change the order</span>${best && best.saves > 30
      ? `<button type="button" class="link-btn" data-action="optimize">Fastest order · saves ${fmtDur(best.saves)}</button>` : ''}`;
  }

  function moveStop(from, to) {
    const p = state.plan;
    if (to < 0 || to >= p.stops.length || from === to) return;
    const [c] = p.stops.splice(from, 1);
    p.stops.splice(to, 0, c);
    p.reordered = true;
    reroute();
  }

  function useBestOrder() {
    const best = bestOrder();
    if (!best) return;
    state.plan.stops = best.stops;
    state.plan.reordered = false;
    toast(`Reordered: ${fmtDur(best.saves)} faster`);
    reroute();
  }

  // Pointer-based drag (works for mouse, pen and touch).
  let drag = null;
  const timelineEl = $('timeline');
  timelineEl.addEventListener('pointerdown', e => {
    const handle = e.target.closest('.tl-handle');
    if (!handle || e.button > 0) return;
    const li = handle.closest('.tl-stop');
    const rows = [...timelineEl.querySelectorAll('.tl-stop')];
    if (rows.length < 2) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const from = rows.indexOf(li);
    drag = {
      li, rows, from, to: from, handle,
      pointerId: e.pointerId, startY: e.clientY,
      rects: rows.map(r => r.getBoundingClientRect()),
      scroll0: $('panel').scrollTop,
    };
    li.classList.add('dragging');
    document.body.classList.add('reordering');
  });
  timelineEl.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const panel = $('panel');
    const pr = panel.getBoundingClientRect();
    if (e.clientY < pr.top + 48) panel.scrollTop -= 12;          // auto-scroll near the edges
    else if (e.clientY > pr.bottom - 48) panel.scrollTop += 12;
    const dy = e.clientY - drag.startY + (panel.scrollTop - drag.scroll0);
    drag.li.style.transform = `translateY(${dy}px)`;
    const r0 = drag.rects[drag.from];
    const center = r0.top + r0.height / 2 + dy; // in the coordinates the rects were measured in
    let to = drag.from;
    drag.rects.forEach((r, i) => {
      const mid = r.top + r.height / 2;
      if (i < drag.from && center < mid) to = Math.min(to, i);
      if (i > drag.from && center > mid) to = Math.max(to, i);
    });
    drag.to = to;
    drag.rows.forEach((row, i) => {
      if (i === drag.from) return;
      let shift = 0;
      if (drag.from < to && i > drag.from && i <= to) shift = -r0.height;
      else if (to < drag.from && i >= to && i < drag.from) shift = r0.height;
      row.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  });
  function endDrag(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const { li, rows, from, to } = drag;
    drag = null;
    document.body.classList.remove('reordering');
    timelineEl.classList.add('no-anim');
    li.classList.remove('dragging');
    rows.forEach(r => { r.style.transform = ''; });
    if (e.type === 'pointerup' && to !== from) {
      // Move the row now so it doesn't jump back while the new route loads.
      timelineEl.insertBefore(li, to > from ? rows[to].nextSibling : rows[to]);
      syncRowIndices();
      moveStop(from, to);
    }
    requestAnimationFrame(() => timelineEl.classList.remove('no-anim'));
  }
  timelineEl.addEventListener('pointerup', endDrag);
  timelineEl.addEventListener('pointercancel', endDrag);

  // Keyboard: arrow keys on a focused handle move the stop.
  timelineEl.addEventListener('keydown', e => {
    const handle = e.target.closest('.tl-handle');
    if (!handle || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const i = +handle.dataset.index;
    const to = e.key === 'ArrowUp' ? i - 1 : i + 1;
    if (to < 0 || to >= state.plan.stops.length) return;
    // Move the row right away so repeated presses act on the new position.
    const rows = [...timelineEl.querySelectorAll('.tl-stop')];
    const li = rows[i];
    timelineEl.insertBefore(li, to > i ? rows[to].nextSibling : rows[to]);
    syncRowIndices();
    handle.focus();
    pendingFocus = to;
    moveStop(i, to);
  });

  // Keep data-index in step with the rows' on-screen order (before the re-render lands).
  function syncRowIndices() {
    timelineEl.querySelectorAll('.tl-stop').forEach((row, k) => {
      row.dataset.index = k;
      const h = row.querySelector('.tl-handle');
      if (h) h.dataset.index = k;
    });
  }

  function renderDirections() {
    const p = state.plan;
    const names = [...p.stops.map(s => s.name), p.round ? `${p.end.name} (start)` : p.end.name];
    const out = [];
    (p.route.legs || []).forEach((leg, li) => {
      out.push(`<li class="leg-head"><span class="d-icon">${svg(li === names.length - 1 ? ICONS.flag : CAT[p.stops[li].category].svg)}</span>
        <span>To ${esc(names[li])}</span><span class="d-dist">${fmtDur(leg.duration)}</span></li>`);
      for (const step of leg.steps || []) {
        const isArrive = step.maneuver && step.maneuver.type === 'arrive';
        const text = isArrive ? `Arrive at ${names[li]}` : (step.text || P.stepInstruction(step));
        const [lon, lat] = step.maneuver.location;
        out.push(`<li data-action="fly" data-lat="${lat}" data-lon="${lon}" data-zoom="17">
          <span class="d-icon">${svg(ICONS[step.icon || P.stepIcon(step)] || ICONS.straight)}</span>
          <span>${esc(text)}</span>
          <span class="d-dist">${step.distance > 0 && !isArrive ? fmtDist(step.distance) : ''}</span></li>`);
      }
    });
    $('directions').innerHTML = out.join('') || '<li>No directions available.</li>';
  }

  function renderNearby() {
    const p = state.plan;
    const unused = p.cands.filter(c => !p.stops.includes(c));
    let rows = unused.map(c => ({ c, added: null }));
    if (p.matrix) {
      const order = [0, ...realStops(p.stops).map(matrixIndex), 1];
      const d = (i, j) => (p.matrix[i] && p.matrix[i][j] != null ? p.matrix[i][j] : Infinity);
      rows = unused.map(c => {
        const ins = P.cheapestInsertion(order, matrixIndex(c), d);
        return { c, added: ins ? ins.added + p.dwell : null };
      });
    }
    rows.sort((a, b) => b.c.score - a.c.score || (a.added || 0) - (b.added || 0));
    $('nearby-count').textContent = unused.length || '';
    $('nearby').innerHTML = rows.length
      ? rows.map(({ c, added }) => {
        const cat = CAT[c.category];
        return `<li><span class="pin-sm" style="width:30px;height:30px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;background:${cat.color}">${svg(cat.svg)}</span>
          <div style="min-width:0"><div class="n-name" data-action="focus" data-id="${esc(c.id)}">${esc(c.name)}${c.notable ? ' <span class="star">★</span>' : ''}</div>
          <div class="n-sub">${esc(cat.label)}${added != null ? ` · adds about ${fmtDur(added)}` : ''}${p.spurIds && p.spurIds.has(c.id) ? ' · <span style="color:var(--danger)">out-and-back</span>' : ''}</div></div>
          <button type="button" class="add" data-action="add" data-id="${esc(c.id)}">Add</button></li>`;
      }).join('')
      : '<li class="muted">Nothing else nearby fits this trip.</li>';
  }

  // Tabs
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(x => {
      const on = x === t;
      x.classList.toggle('active', on);
      x.setAttribute('aria-selected', on);
      $('tab-' + x.dataset.tab).classList.toggle('hidden', !on);
    });
  }));

  // One click handler for every data-action (panel + popups).
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-action]');
    if (!el || !state.plan) return;
    const { action, id } = el.dataset;
    if (action === 'add') addStop(id);
    else if (action === 'remove') removeStop(id);
    else if (action === 'focus') focusSpot(id);
    else if (action === 'optimize') useBestOrder();
    else if (action === 'fly') {
      map.setView([+el.dataset.lat, +el.dataset.lon], +el.dataset.zoom || Math.max(map.getZoom(), 15));
      if (isMobile()) setSheet('peek');
    }
  });

  // ---------- export & share ----------
  function gmapsLink() {
    const p = state.plan;
    const ll = x => `${(+x.lat).toFixed(6)},${(+x.lon).toFixed(6)}`;
    const params = new URLSearchParams({ api: '1', origin: ll(p.start), destination: ll(p.end), travelmode: GMAPS_MODE[p.mode] });
    if (p.drive) {
      // Points spread along the route keep Google on these roads (max 9 waypoints).
      const cs = p.route.geometry.coordinates;
      const n = Math.min(8, Math.max(0, Math.floor(p.route.distance / 3000)));
      const wps = [];
      for (let k = 1; k <= n; k++) {
        const [lon, lat] = cs[Math.round((k / (n + 1)) * (cs.length - 1))];
        wps.push(ll({ lat, lon }));
      }
      if (wps.length) params.set('waypoints', wps.join('|'));
    } else if (p.stops.length) params.set('waypoints', p.stops.slice(0, 9).map(ll).join('|'));
    return `https://www.google.com/maps/dir/?${params}`;
  }

  function xmlEsc(s) { return String(s).replace(/[<>&"']/g, ch => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch])); }
  $('act-gpx').addEventListener('click', () => {
    const p = state.plan;
    if (!p) return;
    const wpt = (x, name, desc) => `  <wpt lat="${x.lat}" lon="${x.lon}"><name>${xmlEsc(name)}</name>${desc ? `<desc>${xmlEsc(desc)}</desc>` : ''}</wpt>`;
    const pts = p.route.geometry.coordinates.map(([lon, lat]) => `      <trkpt lat="${lat}" lon="${lon}"/>`).join('\n');
    const title = p.round ? `Scenic loop from ${p.start.name}` : `Scenic route to ${p.end.name}`;
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Scenic Route" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${xmlEsc(title)}</name><time>${new Date().toISOString()}</time></metadata>
${wpt(p.start, `Start: ${p.start.name}`, p.start.saved ? p.start.secondary : '')}
${p.stops.map((s, i) => wpt(s, `${i + 1}. ${s.name}`, CAT[s.category].label)).join('\n')}
${p.round ? '' : wpt(p.end, `Destination: ${p.end.name}`, p.end.saved ? p.end.secondary : '')}
  <trk><name>${xmlEsc(title)}</name><trkseg>
${pts}
  </trkseg></trk>
</gpx>`;
    const blob = new Blob([gpx], { type: 'application/gpx+xml' });
    const filename = `scenic-route-${p.end.name.replace(/[^\w-]+/g, '-').toLowerCase().slice(0, 40)}.gpx`;
    // iPhone home-screen apps open downloads in a viewer with no way back:
    // hand the file to the share sheet instead (Save to Files, Gaia, OsmAnd…).
    if (useShareSheet()) {
      const file = new File([blob], filename, { type: 'application/gpx+xml' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file], title }).catch(() => {});
        return;
      }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('GPX downloaded');
  });

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } finally { ta.remove(); }
    return Promise.resolve();
  }

  // A saved place goes into links by its address, not "Home": the link may be
  // shared, and "Home" means the sender's home.
  const placeParam = p => `${(+p.lat).toFixed(5)},${(+p.lon).toFixed(5)},${p.saved ? (p.secondary || 'Saved place') : p.name}`;
  // A place in a link that is one of *your* saved places shows as "Home" etc.
  function asMine(place) {
    if (!place) return place;
    const all = getSaved();
    for (const [k] of SAVED) {
      if (all[k] && Math.abs(all[k].lat - place.lat) < 2e-5 && Math.abs(all[k].lon - place.lon) < 2e-5) return savedAsPlace(k);
    }
    return place;
  }
  function parsePlace(v) {
    if (!v) return null;
    const [lat, lon, ...rest] = v.split(',');
    if (!isFinite(+lat) || !isFinite(+lon)) return null;
    return { lat: +lat, lon: +lon, name: rest.join(',') || `${lat}, ${lon}` };
  }
  function updateHash() {
    const p = state.plan;
    const q = new URLSearchParams();
    q.set('from', placeParam(p.start));
    if (p.round) q.set('round', '1');
    else q.set('to', placeParam(p.end));
    q.set('mode', p.mode);
    if (getTimeType() === 'arrive') q.set('arrive', $('arrive').value);
    else q.set('time', $('budget').value);
    q.set('stop', $('dwell').value);
    q.set('max', $('maxStops').value);
    q.set('look', [...enabledCats].join('.'));
    q.set('roads', p.roads);
    if (p.allowSpurs) q.set('spurs', '1');
    if (p.wantStops) q.set('stops', '1');
    history.replaceState(null, '', '#' + q.toString());
  }
  $('act-share').addEventListener('click', () => {
    const p = state.plan;
    if (useShareSheet() && p) {
      const title = p.round ? `Scenic loop from ${p.start.name}` : `Scenic route to ${p.end.name}`;
      navigator.share({ title, url: location.href }).catch(() => {});
      return;
    }
    copyText(location.href).then(() => toast('Link copied. Anyone with it sees this trip.'));
  });

  // Home-screen app support: works offline for the interface, opens fast.
  // Service workers need HTTPS (or localhost while developing).
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(e => console.warn('Offline support unavailable', e)));
  }

  function restoreFromHash() {
    if (location.hash.length < 2) return false;
    const q = new URLSearchParams(location.hash.slice(1));
    const from = asMine(parsePlace(q.get('from'))), to = asMine(parsePlace(q.get('to')));
    const round = q.get('round') === '1';
    if (!to && !(round && from)) return false;
    if (round) setRound(true, { replan: false });
    const mode = q.get('mode');
    const r = mode && document.querySelector(`input[name=mode][value="${mode}"]`);
    if (r) r.checked = true;
    if (q.get('arrive')) {
      document.querySelector('input[name=timeType][value=arrive]').checked = true;
      document.querySelector('input[name=timeType][value=arrive]').dispatchEvent(new Event('change'));
      $('arrive').value = q.get('arrive');
    } else if (q.get('time')) $('budget').value = q.get('time');
    if (q.get('stop')) $('dwell').value = q.get('stop');
    if (q.get('roads')) setRoads(q.get('roads'));
    $('allowSpurs').checked = q.get('spurs') === '1';
    $('wantStops').checked = q.get('stops') === '1';
    syncStopsUi();
    if (q.get('max')) $('maxStops').value = q.get('max');
    if (q.get('look')) {
      const keys = q.get('look').split('.').filter(k => CAT[k]);
      enabledCats.clear();
      keys.forEach(k => enabledCats.add(k));
      document.querySelectorAll('.chip').forEach(b => b.classList.toggle('on', enabledCats.has(b.dataset.key)));
    }
    syncPresets();
    updatePrefsHint();
    if (from) setPlace('start', from, { silent: true });
    if (to) setPlace('end', to, { silent: true });
    if (from) runPlan();
    else $('start').focus();
    return true;
  }

  $('edit-trip').addEventListener('click', () => {
    $('route-form').classList.remove('compact');
    $('go').focus();
  });

  // ---------- mobile sheet ----------
  // Phone bottom sheet: three heights (peek, half, full). Tap the handle to
  // open/close; drag it (or the sheet's top edge) to resize.
  const panelEl = $('panel');
  function setSheet(mode) {
    panelEl.classList.toggle('collapsed', mode === 'peek');
    panelEl.classList.toggle('full', mode === 'full');
  }
  const sheetMode = () => (panelEl.classList.contains('collapsed') ? 'peek' : panelEl.classList.contains('full') ? 'full' : 'half');
  let sheetDrag = null, sheetDragged = false;
  $('sheet-handle').addEventListener('click', () => {
    if (sheetDragged) { sheetDragged = false; return; }
    setSheet(sheetMode() === 'peek' ? 'half' : 'peek');
  });
  $('sheet-handle').addEventListener('pointerdown', e => {
    if (!isMobile()) return;
    sheetDrag = { y: e.clientY, h: panelEl.getBoundingClientRect().height, id: e.pointerId };
    $('sheet-handle').setPointerCapture(e.pointerId);
  });
  $('sheet-handle').addEventListener('pointermove', e => {
    if (!sheetDrag) return;
    const dy = sheetDrag.y - e.clientY;
    if (Math.abs(dy) > 6) sheetDragged = true;
    if (!sheetDragged) return;
    panelEl.classList.add('dragging');
    panelEl.style.maxHeight = `${Math.max(110, Math.min(window.innerHeight - 40, sheetDrag.h + dy))}px`;
  });
  const endSheetDrag = () => {
    if (!sheetDrag) return;
    sheetDrag = null;
    panelEl.classList.remove('dragging');
    if (!sheetDragged) return;
    const h = panelEl.getBoundingClientRect().height, vh = window.innerHeight;
    panelEl.style.maxHeight = '';
    setSheet(h < vh * 0.36 ? 'peek' : h < vh * 0.75 ? 'half' : 'full');
    setTimeout(() => { sheetDragged = false; }, 50);
  };
  $('sheet-handle').addEventListener('pointerup', endSheetDrag);
  $('sheet-handle').addEventListener('pointercancel', endSheetDrag);
  // Typing in a search box on a phone: open the sheet fully so the
  // suggestions sit above the keyboard; put it back afterwards.
  let sheetBeforeSearch = null;
  for (const id of ['start', 'dest']) {
    $(id).addEventListener('focus', () => {
      if (!isMobile()) return;
      if (sheetBeforeSearch == null) sheetBeforeSearch = sheetMode();
      setSheet('full');
    });
    $(id).addEventListener('blur', () => setTimeout(() => {
      if (sheetBeforeSearch == null || ['start', 'dest'].includes(document.activeElement && document.activeElement.id)) return;
      if (sheetMode() === 'full') setSheet(sheetBeforeSearch === 'full' ? 'half' : sheetBeforeSearch);
      sheetBeforeSearch = null;
    }, 200));
  }

  // ---------- keyboard shortcut ----------
  document.addEventListener('keydown', e => {
    if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
      e.preventDefault();
      $('dest').focus();
    }
  });

  // ---------- go ----------
  if (!restoreFromHash()) $('dest').focus({ preventScroll: true });
})();
