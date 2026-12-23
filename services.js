// Network access: search and routing (map data comes from tiles.js).
(function (root) {
  const PHOTON = 'https://photon.komoot.io';
  const NOMINATIM = 'https://nominatim.openstreetmap.org';
  const OSRM = {
    driving: 'https://routing.openstreetmap.de/routed-car',
    cycling: 'https://routing.openstreetmap.de/routed-bike',
    walking: 'https://routing.openstreetmap.de/routed-foot',
  };

  class ServiceError extends Error {
    constructor(message, service) { super(message); this.service = service; }
  }

  // fetch + JSON with a timeout that also honours an outer AbortSignal.
  async function fetchJson(url, { timeout = 20000, signal, ...init } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new DOMException('Timed out', 'TimeoutError')), timeout);
    const onAbort = () => ctrl.abort(signal.reason);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      let res = await fetch(url, { ...init, signal: ctrl.signal });
      if (res.status === 429 && !init.noRetry) {
        // Rate-limited: wait as asked (capped) and try once more.
        const after = Math.min(8, parseFloat(res.headers.get('retry-after')) || 2);
        await new Promise(r => setTimeout(r, after * 1000));
        res = await fetch(url, { ...init, signal: ctrl.signal });
      }
      if (res.status === 429) {
        throw new ServiceError(`${new URL(url).host} is limiting requests right now. Wait a minute and try again.`);
      }
      if (!res.ok) throw new ServiceError(`${new URL(url).host} responded ${res.status}`);
      const type = res.headers.get('content-type') || '';
      if (!type.includes('json')) throw new ServiceError(`${new URL(url).host} sent an error page`);
      return await res.json();
    } catch (e) {
      if (signal && signal.aborted) throw e; // user cancelled: pass through untouched
      if (e.name === 'AbortError' || e.name === 'TimeoutError') {
        throw new ServiceError(`${new URL(url).host} took too long`);
      }
      if (e instanceof TypeError) throw new ServiceError(`Couldn't reach ${new URL(url).host}`);
      throw e;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  // ---------- Search ----------
  function photonLabel(p) {
    const parts = [];
    const main = p.name || [p.housenumber, p.street].filter(Boolean).join(' ') || p.city || p.state;
    const secondaryBits = [];
    if (p.name && p.street) secondaryBits.push([p.housenumber, p.street].filter(Boolean).join(' '));
    for (const k of ['city', 'state', 'country']) {
      if (p[k] && p[k] !== main && !secondaryBits.includes(p[k])) secondaryBits.push(p[k]);
    }
    parts.push(main);
    return { main: main || 'Unnamed place', secondary: secondaryBits.join(', ') };
  }

  function placeKind(p) {
    const v = (p.osm_value || '').replace(/_/g, ' ');
    if (['city', 'town', 'village', 'hamlet', 'suburb', 'neighbourhood'].includes(p.osm_value)) return 'place';
    if (p.osm_key === 'highway') return 'road';
    if (['park', 'nature_reserve', 'peak', 'beach', 'viewpoint', 'water', 'wood'].includes(p.osm_value)) return 'nature';
    return v ? 'poi' : 'place';
  }

  // Street-type abbreviations, so "6007 sherwood ct" isn't read as Connecticut.
  const ABBR = {
    st: 'street', ave: 'avenue', av: 'avenue', rd: 'road', dr: 'drive', ln: 'lane', ct: 'court', cir: 'circle',
    blvd: 'boulevard', pl: 'place', pkwy: 'parkway', hwy: 'highway', trl: 'trail', ter: 'terrace', terr: 'terrace',
    cv: 'cove', pt: 'point', sq: 'square', xing: 'crossing', expy: 'expressway', fwy: 'freeway', tpke: 'turnpike',
    n: 'north', s: 'south', e: 'east', w: 'west', ne: 'northeast', nw: 'northwest', se: 'southeast', sw: 'southwest',
  };
  const SUFFIX = new Set(Object.values(ABBR).concat(Object.keys(ABBR)));

  // "742 Moraga Ave, Piedmont" → { number: '742', street: 'moraga', streetText: '742 Moraga Avenue',
  //   rest: 'Piedmont', expanded: '742 Moraga Avenue, Piedmont' }; null if not an address.
  function parseAddress(q) {
    const m = q.trim().match(/^(\d+[a-z]?(?:-\d+)?)\s+([^,]+)(?:,(.*))?$/i);
    if (!m) return null;
    const words = m[2].trim().split(/\s+/).map(w => w.replace(/\.$/, ''));
    const expandedWords = words.map((w, i) => {
      const x = ABBR[w.toLowerCase()];
      // only expand directions at the start/end (N Main St), types anywhere after the first word
      return x && (i > 0 || /^(n|s|e|w|ne|nw|se|sw)$/i.test(w)) ? x[0].toUpperCase() + x.slice(1) : w;
    });
    const core = words.filter(w => !SUFFIX.has(w.toLowerCase()));
    if (!core.length) return null;
    const streetName = expandedWords.join(' ');
    const rest = (m[3] || '').trim();
    return {
      number: m[1], street: core[0].toLowerCase(), streetName,
      streetText: `${m[1]} ${streetName}`, rest,
      expanded: `${m[1]} ${streetName}${rest ? ', ' + rest : ''}`,
    };
  }
  const kmBetween = (a, b) => {
    const r = Math.PI / 180;
    const x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r), y = (b.lat - a.lat) * r;
    return Math.sqrt(x * x + y * y) * 6371;
  };

  // Live suggestions (Photon). Results are biased towards `near`, re-ranked so
  // closer places come first among comparable matches, and carry `km` from `near`.
  async function suggest(query, { near, signal, limit = 8 } = {}) {
    const addr = parseAddress(query);
    const photon = (q, extra = {}) => {
      const params = new URLSearchParams({ q, limit: '15', ...extra });
      const lang = (navigator.language || 'en').slice(0, 2);
      if (['en', 'de', 'fr', 'it'].includes(lang)) params.set('lang', lang);
      if (near) { params.set('lat', near.lat.toFixed(4)); params.set('lon', near.lon.toFixed(4)); }
      const url = `${PHOTON}/api/?${params}`;
      // Phones on slow connections: allow longer, and retry once on a hiccup.
      return fetchJson(url, { timeout: 10000, signal }).catch(async e => {
        if (signal && signal.aborted) throw e;
        await new Promise(r => setTimeout(r, 700));
        return fetchJson(url, { timeout: 12000, signal });
      });
    };
    // Addresses: Photon knows few US house numbers, so also find the street
    // itself and offer "<number> <street>" there (resolved exactly on pick).
    const [data, streets] = await Promise.all([
      photon(addr ? addr.expanded : query),
      addr ? photon(addr.streetName + (addr.rest ? ', ' + addr.rest : ''), { layer: 'street', limit: '10' }).catch(() => null) : null,
    ]);
    const seen = new Set();
    const rows = (data.features || []).map((f, rank) => {
      const p = f.properties;
      const [lon, lat] = f.geometry.coordinates;
      let { main, secondary } = photonLabel(p);
      let kind = placeKind(p);
      if (addr && p.housenumber && p.street) {
        // Searching an address: show the address first, any business there second.
        main = `${p.housenumber} ${p.street}`;
        secondary = [p.name, p.city || p.county, p.state].filter(Boolean).join(', ');
        kind = 'address';
      }
      const r = { lat, lon, name: main, secondary, kind, rank, p };
      if (near) r.km = kmBetween(near, r);
      return r;
    });
    if (addr && streets) {
      const have = new Set(rows.filter(r => r.kind === 'address').map(r => `${(r.p.street || '').toLowerCase()}|${r.p.city || ''}`));
      (streets.features || []).forEach((f, i) => {
        const p = f.properties;
        const name = p.name || p.street;
        if (!name || !name.toLowerCase().includes(addr.street)) return;
        const town = p.city || p.district || p.county;
        if (have.has(`${name.toLowerCase()}|${p.city || ''}`)) return;
        have.add(`${name.toLowerCase()}|${p.city || ''}`);
        const [lon, lat] = f.geometry.coordinates;
        const r = {
          lat, lon, kind: 'address', rank: i + 2, p: { housenumber: addr.number, street: name },
          name: `${addr.number} ${name}`, secondary: [town, p.state].filter(Boolean).join(', '),
          // exact spot found when picked (Nominatim); this point is on the street
          resolve: { street: `${addr.number} ${name}`, city: town || '', state: p.state || '', postalcode: p.postcode || '', country: p.country || '' },
        };
        if (near) r.km = kmBetween(near, r);
        rows.push(r);
      });
    }
    const typedType = (() => {
      if (!addr) return null;
      const w = addr.streetName.split(' ').pop().toLowerCase();
      return SUFFIX.has(w) ? (ABBR[w] || w) : null;
    })();
    const otherType = street => {
      if (!typedType || !street) return false;
      const w = street.toLowerCase().split(/\s+/).pop();
      const t = ABBR[w] || w;
      return SUFFIX.has(w) && t !== typedType;
    };
    const kept = rows.filter(r => {
      if (addr && r.kind === 'road') return false; // shown as "<number> <street>" instead
      if (addr && r.kind === 'address' && otherType(r.p.street)) return false; // asked "ct", this is a Drive
      if (addr && r.p.housenumber) {
        // "1520 Noe St" must not offer 1520 Dolores St.
        const street = (r.p.street || '').toLowerCase();
        if (!street.includes(addr.street)) return false;
      }
      const key = `${r.name}|${r.secondary}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // Towns, regions and roads keep Photon's order (it weighs importance);
    // shops and other places are ordered mainly by distance.
    // Names that match what was typed ("lowes" = "Lowe's") come before
    // near-misses ("Lowes Electric", "Lowest Tide…").
    const exactNo = r => (r.kind === 'address' && !r.resolve ? 1 : 0); // Photon had that exact house
    const norm = t => (t || '').toLowerCase().replace(/[’'`.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const nq = norm(query);
    const match = r => {
      const n = norm(r.name);
      if (addr) return r.kind === 'address' ? 1 : 0;
      return n === nq ? 3 : n.startsWith(nq + ' ') || n.endsWith(' ' + nq) ? 1 : 0;
    };
    // "sherwood ct" asked: Sherwood Court before Sherwood Drive
    const lastWord = addr && addr.streetName.split(' ').pop().toLowerCase();
    const wantType = addr && SUFFIX.has(lastWord) ? lastWord : null;
    const typeMiss = r => (wantType && r.kind === 'address' && !r.name.toLowerCase().includes(wantType) ? 4 : 0);
    const score = r => (r.km == null ? r.rank
      : r.kind === 'place' ? r.rank * 0.6 + Math.log2(1 + r.km / 20)
      : r.rank * 0.35 + Math.log2(1 + r.km)) - match(r) * 2 + typeMiss(r);
    kept.sort((a, b) => score(a) - score(b) - (addr ? (exactNo(a) - exactNo(b)) * 3 : 0));
    return kept.slice(0, limit).map(({ p, rank, ...r }) => r);
  }

  // Exact address lookup (Nominatim). Knows far more US house numbers than
  // Photon (it interpolates along streets). Only on an explicit search, never
  // while typing: Nominatim's usage policy forbids autocomplete.
  async function lookupAddress(query, { near, signal } = {}) {
    const params = new URLSearchParams({ q: query, format: 'jsonv2', limit: '6', addressdetails: '1' });
    if (near) {
      const d = 0.6; // prefer results within ~60 km, but don't exclude others
      params.set('viewbox', `${near.lon - d},${near.lat + d},${near.lon + d},${near.lat - d}`);
    }
    const data = await fetchJson(`${NOMINATIM}/search?${params}`, { timeout: 10000, signal });
    return (data || []).map(r => {
      const a = r.address || {};
      const line = [a.house_number, a.road].filter(Boolean).join(' ');
      const town = a.city || a.town || a.village || a.hamlet || a.suburb || a.county;
      const name = line || r.name || r.display_name.split(',')[0];
      const secondary = [line && r.name && r.name !== a.house_number ? r.name : '', town, a.state].filter(Boolean).join(', ');
      const out = { lat: +r.lat, lon: +r.lon, name, secondary, kind: a.house_number ? 'address' : 'place' };
      if (near) out.km = kmBetween(near, out);
      return out;
    });
  }

  // Exact position of "<number> <street>" in a town (one Nominatim lookup when
  // the user picks it). Falls back to the street's own point.
  async function resolveAddress(r, { signal } = {}) {
    const params = new URLSearchParams({ format: 'jsonv2', limit: '1', addressdetails: '1' });
    for (const [k, v] of Object.entries(r.resolve)) if (v) params.set(k, v);
    try {
      const data = await fetchJson(`${NOMINATIM}/search?${params}`, { timeout: 10000, signal });
      if (data && data[0]) return { lat: +data[0].lat, lon: +data[0].lon, exact: true };
    } catch (e) {
      if (signal && signal.aborted) throw e;
    }
    return { lat: r.lat, lon: r.lon, exact: false };
  }

  // Name of the park / reserve / forest at a point (the map tiles don't carry
  // names for city parks and woods). null if none found.
  async function areaName(a, { signal } = {}) {
    const km = Math.min(3, Math.max(0.4, Math.sqrt(a.areaKm2 || 1) / 2));
    const tags = ['leisure:park', 'leisure:nature_reserve', 'boundary:national_park', 'boundary:protected_area', 'landuse:forest', 'natural:wood']
      .map(t => `&osm_tag=${encodeURIComponent(t)}`).join('');
    const data = await fetchJson(`${PHOTON}/reverse?lat=${a.lat.toFixed(5)}&lon=${a.lon.toFixed(5)}&limit=3&radius=${km.toFixed(1)}${tags}`, { timeout: 6000, signal });
    const named = (data.features || []).filter(f => f.properties.name);
    if (!named.length) return null;
    // prefer one that lies inside the area's box
    const inBox = a.bb && named.find(f => {
      const [lon, lat] = f.geometry.coordinates;
      return lon >= a.bb[0] && lon <= a.bb[2] && lat >= a.bb[1] && lat <= a.bb[3];
    });
    return (inBox || named[0]).properties.name;
  }

  // Resolve free text to one place (used when the user presses Enter without picking).
  async function geocode(text, { near, signal } = {}) {
    const m = text.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (m) return { lat: +m[1], lon: +m[2], name: `${(+m[1]).toFixed(5)}, ${(+m[2]).toFixed(5)}` };
    const addr = parseAddress(text);
    try {
      const r = await suggest(text, { near, signal });
      // For an address, only trust Photon if it found that exact house number.
      // suggest() already ranks by distance and match; take its best address.
      const hit = addr ? r.find(x => x.kind === 'address') : r[0];
      if (hit && hit.resolve) { const { resolve, ...rest } = hit; return { ...rest, ...(await resolveAddress(hit, { signal })) }; }
      if (hit) return hit;
    } catch (e) {
      if (signal && signal.aborted) throw e;
    }
    const r = await lookupAddress(addr ? addr.expanded : text, { near, signal });
    if (!r.length) throw new ServiceError(`Couldn't find “${text}”. Try adding a city or region.`);
    return r[0];
  }

  async function reverse(lat, lon, { signal } = {}) {
    try {
      const data = await fetchJson(`${PHOTON}/reverse?lat=${lat}&lon=${lon}&limit=1`, { timeout: 8000, signal });
      const f = data.features && data.features[0];
      if (f) {
        const { main, secondary } = photonLabel(f.properties);
        return { lat, lon, name: main, secondary };
      }
    } catch (e) {
      if (signal && signal.aborted) throw e;
    }
    return { lat, lon, name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, secondary: 'Dropped pin' };
  }

  function myLocation() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new ServiceError('This browser can’t share your location. Type a start instead.'));
      navigator.geolocation.getCurrentPosition(
        p => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, name: 'Your location', accuracy: p.coords.accuracy }),
        err => reject(new ServiceError(err.code === 1
          ? 'Location access is blocked. Allow it in your browser, or type a start.'
          : 'Couldn’t get your location. Type a start instead.')),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
    });
  }

  // ---------- Routing ----------
  const coordStr = pts => pts.map(p => `${(+p.lon).toFixed(6)},${(+p.lat).toFixed(6)}`).join(';');

  // Planning asks for many similar routes: reuse identical ones, and space
  // requests out so the free server doesn't rate-limit us.
  const routeCache = new Map();
  let osrmChain = Promise.resolve();
  function osrmThrottled(fn) {
    const run = osrmChain.then(fn, fn);
    osrmChain = run.catch(() => {}).then(() => new Promise(r => setTimeout(r, 250)));
    return run;
  }

  async function route(mode, pts, { signal, steps = true, timeout = 25000 } = {}) {
    const url = `${OSRM[mode]}/route/v1/driving/${coordStr(pts)}?overview=full&geometries=geojson&steps=${steps}`;
    if (routeCache.has(url)) return routeCache.get(url);
    const data = await osrmThrottled(() => {
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      return fetchJson(url, { timeout, signal });
    });
    if (data.code !== 'Ok' || !data.routes || !data.routes.length) {
      throw new ServiceError(data.code === 'NoRoute'
        ? 'There’s no route between these places for this travel mode.'
        : 'The routing service couldn’t build this route.');
    }
    routeCache.set(url, data.routes[0]);
    if (routeCache.size > 40) routeCache.delete(routeCache.keys().next().value);
    return data.routes[0];
  }

  // withDistance: returns { durations, distances } instead of just durations.
  async function table(mode, pts, { signal, withDistance = false } = {}) {
    const url = `${OSRM[mode]}/table/v1/driving/${coordStr(pts)}?annotations=${withDistance ? 'duration,distance' : 'duration'}`;
    const data = await fetchJson(url, { timeout: 30000, signal });
    if (data.code !== 'Ok') throw new ServiceError('The routing service couldn’t compare spots.');
    return withDistance ? { durations: data.durations, distances: data.distances } : data.durations;
  }

  // ---------- Valhalla (quiet-road routing) ----------
  const VALHALLA = 'https://valhalla1.openstreetmap.de';
  const VALHALLA_COSTING = { driving: 'auto', cycling: 'bicycle', walking: 'pedestrian' };
  // Valhalla maneuver type -> icon key used by the directions list.
  const V_ICON = {
    1: 'depart', 2: 'depart', 3: 'depart', 4: 'arrive', 5: 'arrive', 6: 'arrive',
    9: 'slight-right', 10: 'right', 11: 'right', 12: 'uturn', 13: 'uturn', 14: 'left', 15: 'left', 16: 'slight-left',
    18: 'slight-right', 19: 'slight-left', 20: 'slight-right', 21: 'slight-left', 23: 'slight-right', 24: 'slight-left',
    26: 'roundabout', 27: 'roundabout', 37: 'slight-right', 38: 'slight-left',
  };

  // The public Valhalla server asks for gentle use: one request at a time, ~1/s.
  let valhallaQueue = Promise.resolve();
  let lastValhalla = 0;
  function valhallaThrottled(fn) {
    const run = valhallaQueue.then(async () => {
      const wait = lastValhalla + 1100 - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      lastValhalla = Date.now();
      return fn();
    });
    valhallaQueue = run.catch(() => {});
    return run;
  }

  function costingOptions(mode, useHighways) {
    if (mode === 'driving') return { auto: { use_highways: useHighways, use_tolls: 0.5, use_tracks: 0 } };
    if (mode === 'cycling') return { bicycle: { bicycle_type: 'Hybrid', use_roads: Math.min(0.5, useHighways + 0.1), avoid_bad_surfaces: 0.4 } };
    return {};
  }

  function valhallaLegToOption(leg) {
    const coords = Roads.decodePolyline6(leg.shape);
    const steps = (leg.maneuvers || []).map(m => ({
      text: m.instruction,
      icon: V_ICON[m.type] || 'straight',
      distance: (m.length || 0) * 1000,
      duration: m.time || 0,
      maneuver: { type: [4, 5, 6].includes(m.type) ? 'arrive' : 'turn', location: coords[m.begin_shape_index] || coords[0] },
    }));
    const duration = leg.summary.time;
    const distance = leg.summary.length * 1000;
    // km on motorways, from the maneuver flags (a free first guess before road classes arrive)
    const hwKm = (leg.maneuvers || []).reduce((s, m) => s + (m.highway ? m.length || 0 : 0), 0);
    // The roads it mostly uses, for naming the route ("via CA 1").
    const byName = {};
    for (const m of leg.maneuvers || []) {
      const n = (m.street_names || [])[0];
      if (n) byName[n] = (byName[n] || 0) + (m.length || 0);
    }
    const via = Object.entries(byName).sort((a, b) => b[1] - a[1]).slice(0, 2).map(e => e[0]);
    return { source: 'valhalla', coords, shape: leg.shape, hwKm, via, duration, distance, leg: { duration, distance, steps } };
  }

  // Route through `pts` preferring quiet roads. Returns an array of trips;
  // each trip is an array of leg options. Alternates only work with 2 points.
  // continuous: no U-turns at intermediate points ("break_through"), so the
  // route carries on through a stop instead of doubling back.
  async function quietRoute(mode, pts, { useHighways = 0.2, alternates = 0, continuous = false, signal } = {}) {
    const body = {
      locations: pts.map((p, i) => ({
        lat: +p.lat, lon: +p.lon,
        // 'through': pass this point without a stop or a new leg
        type: i > 0 && i < pts.length - 1
          ? (p.through ? 'through' : continuous || p.via ? 'break_through' : 'break')
          : 'break',
      })),
      costing: VALHALLA_COSTING[mode],
      costing_options: costingOptions(mode, useHighways),
      units: 'kilometers',
      language: (navigator.language || 'en-US'),
      directions_type: 'maneuvers',
    };
    if (alternates && pts.length === 2) body.alternates = alternates;
    const data = await valhallaThrottled(() => fetchJson(`${VALHALLA}/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeout: 25000,
      signal,
    }));
    const trips = [data.trip, ...((data.alternates || []).map(a => a.trip))].filter(Boolean);
    return trips.map(t => t.legs.map(valhallaLegToOption));
  }

  // km of each road class along a Valhalla shape (motorway, trunk, primary,
  // secondary, tertiary, unclassified, residential, service_other).
  async function roadClasses(mode, coords, { signal } = {}) {
    // Long routes: thin the shape (edge_walk follows the roads between points).
    // map_snap matches a thinned shape to the roads (edge_walk needs every vertex).
    const step = Math.max(1, Math.ceil(coords.length / 1500));
    const thin = coords.filter((_, i) => i % step === 0 || i === coords.length - 1);
    const shape = Roads.encodePolyline6(thin);
    const data = await valhallaThrottled(() => fetchJson(`${VALHALLA}/trace_attributes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        encoded_polyline: shape, shape_match: 'map_snap', costing: VALHALLA_COSTING[mode],
        filters: { attributes: ['edge.road_class', 'edge.length'], action: 'include' },
      }),
      timeout: 20000,
      signal,
    }));
    const km = {};
    for (const e of data.edges || []) km[e.road_class || 'other'] = (km[e.road_class || 'other'] || 0) + (e.length || 0);
    return km;
  }

  // Turn an OSRM route into per-leg options (each step carries its geometry).
  function osrmLegOptions(route) {
    return (route.legs || []).map(leg => {
      const coords = [];
      for (const st of leg.steps || []) {
        const g = (st.geometry && st.geometry.coordinates) || [];
        for (let i = coords.length ? 1 : 0; i < g.length; i++) coords.push(g[i]);
      }
      return { source: 'osrm', coords, duration: leg.duration, distance: leg.distance, leg };
    });
  }

  // ---------- Wikipedia ("notable" places) ----------
  // Map tiles don't say which places have a Wikipedia article. Look the names
  // up 50 at a time; a match counts only if the article's coordinates are
  // near the place (so "Black Rock" the disambiguation page, or a same-named
  // park in another state, doesn't count).
  const WIKI = 'https://en.wikipedia.org/w/api.php';
  const wikiCache = new Map(); // name -> [{ title, lat, lon }] (empty: no article)
  async function wikiTitles(names, { signal } = {}) {
    const need = [...new Set(names)].filter(n => n && !wikiCache.has(n));
    const batches = [];
    for (let i = 0; i < need.length; i += 50) batches.push(need.slice(i, i + 50));
    await Promise.all(batches.map(async batch => {
      const url = `${WIKI}?action=query&format=json&formatversion=2&origin=*&redirects=1&prop=coordinates&colimit=max&titles=${encodeURIComponent(batch.join('|'))}`;
      const data = await fetchJson(url, { timeout: 8000, signal });
      const q = data.query || {};
      const step = new Map();
      for (const r of [...(q.normalized || []), ...(q.redirects || [])]) step.set(r.from, r.to);
      const pages = new Map((q.pages || []).filter(p => !p.missing && !p.invalid && p.coordinates)
        .map(p => [p.title, p.coordinates.map(c => ({ title: p.title, lat: c.lat, lon: c.lon }))]));
      for (const n of batch) {
        let t = n;
        for (let k = 0; k < 3 && step.has(t); k++) t = step.get(t);
        wikiCache.set(n, pages.get(t) || []);
      }
    }));
  }

  // places: [{ name, lat, lon, near (m) }] -> Map(place -> 'en:Title')
  async function wikiNotable(places, { signal } = {}) {
    await wikiTitles(places.map(p => p.name), { signal });
    const rad = x => (x * Math.PI) / 180;
    const dist = (a, b) => {
      const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
      return 12742000 * Math.asin(Math.sqrt(h));
    };
    const out = new Map();
    for (const p of places) {
      const hit = (wikiCache.get(p.name) || []).find(c => dist(p, c) <= p.near);
      if (hit) out.set(p, 'en:' + hit.title);
    }
    return out;
  }

  // ---------- Waterfalls (Wikidata) ----------
  // Map tiles have no waterfall points, so ask Wikidata for every waterfall
  // in the box: one quick query with exact positions and Wikipedia links.
  // Returns OSM-like elements for Planner.parseCandidates; [] if it fails.
  async function waterfalls(bbox, { signal } = {}) {
    const query = `SELECT ?item ?itemLabel ?coord ?article WHERE {
  SERVICE wikibase:box { ?item wdt:P625 ?coord.
    bd:serviceParam wikibase:cornerWest "Point(${bbox.west} ${bbox.south})"^^geo:wktLiteral;
                    wikibase:cornerEast "Point(${bbox.east} ${bbox.north})"^^geo:wktLiteral. }
  ?item wdt:P31/wdt:P279* wd:Q34038.
  OPTIONAL { ?article schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>. }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} LIMIT 400`;
    try {
      const data = await fetchJson('https://query.wikidata.org/sparql', {
        method: 'POST', timeout: 10000, signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/sparql-results+json' },
        body: 'query=' + encodeURIComponent(query),
      });
      const out = [];
      for (const b of (data.results && data.results.bindings) || []) {
        const m = /Point\(([-\d.]+) ([-\d.]+)\)/.exec(b.coord.value);
        const name = b.itemLabel && b.itemLabel.value;
        if (!m || !name || /^Q\d+$/.test(name)) continue; // no English name
        const tags = { waterway: 'waterfall', name };
        if (b.article) tags.wikipedia = 'en:' + decodeURIComponent(b.article.value.split('/wiki/')[1]).replace(/_/g, ' ');
        out.push({ type: 'node', id: 'wd-' + b.item.value.split('/').pop(), lat: +m[2], lon: +m[1], tags });
      }
      return out;
    } catch (e) {
      if (signal && signal.aborted) throw e;
      console.warn('Waterfall lookup skipped', e);
      return [];
    }
  }

  const api = { suggest, lookupAddress, resolveAddress, areaName, parseAddress, geocode, reverse, myLocation, route, table, wikiNotable, waterfalls, quietRoute, roadClasses, osrmLegOptions, ServiceError, OSRM };
  root.Services = api;
})(window);
