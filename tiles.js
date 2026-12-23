// Green areas, roadside land cover and scenic stops from OpenFreeMap vector
// tiles (OpenMapTiles schema). Replaces Overpass entirely: tiles come
// from a CDN, are cached by the browser for years and have no rate limit,
// so the app doesn't depend on overloaded or blocking map-data servers.
//
// Output is shaped like Overpass JSON ({ elements: [...] } with tags,
// bounds and member geometry), so the planner and Roads.GreenIndex use it
// unchanged.
(function (root) {
  'use strict';

  const TILEJSON = 'https://tiles.openfreemap.org/planet';
  const GREEN_LAYERS = new Set(['park', 'landcover', 'water', 'waterway']);
  // Scenic stops: named areas, plus points (viewpoints, attractions, peaks, lake labels).
  const SPOT_LAYERS = new Set(['park', 'poi', 'mountain_peak', 'water_name']);
  const LAYERS = new Set([...GREEN_LAYERS, ...SPOT_LAYERS]);

  // ---------- minimal protobuf / Mapbox Vector Tile decoder ----------
  function Reader(buf) { this.b = new Uint8Array(buf); this.p = 0; }
  Reader.prototype.varint = function () {
    let r = 0, m = 1, c;
    do { c = this.b[this.p++]; r += (c & 0x7f) * m; m *= 128; } while (c & 0x80);
    return r;
  };
  Reader.prototype.skip = function (wire) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.p += 8;
    else if (wire === 2) { const n = this.varint(); this.p += n; }
    else if (wire === 5) this.p += 4;
    else throw new Error('bad wire type ' + wire);
  };
  Reader.prototype.str = function () {
    const n = this.varint(), s = new TextDecoder().decode(this.b.subarray(this.p, this.p + n));
    this.p += n;
    return s;
  };
  Reader.prototype.packed = function () {
    const len = this.varint(), end = this.p + len, out = [];
    while (this.p < end) out.push(this.varint());
    return out;
  };

  function readValue(r, end) {
    let v = null;
    while (r.p < end) {
      const k = r.varint(), f = k >> 3, w = k & 7;
      if (f === 1) v = r.str();
      else if (f === 2) { v = new DataView(r.b.buffer, r.b.byteOffset + r.p, 4).getFloat32(0, true); r.p += 4; }
      else if (f === 3) { v = new DataView(r.b.buffer, r.b.byteOffset + r.p, 8).getFloat64(0, true); r.p += 8; }
      else if (f === 4 || f === 5) v = r.varint();
      else if (f === 6) { const n = r.varint(); v = n % 2 ? -(n + 1) / 2 : n / 2; }
      else if (f === 7) v = !!r.varint();
      else r.skip(w);
    }
    return v;
  }

  function readFeature(r, end) {
    const f = { id: null, tags: [], type: 0, geom: [] };
    while (r.p < end) {
      const k = r.varint(), field = k >> 3, w = k & 7;
      if (field === 1) f.id = r.varint();
      else if (field === 2) f.tags = r.packed();
      else if (field === 3) f.type = r.varint();
      else if (field === 4) f.geom = r.packed();
      else r.skip(w);
    }
    return f;
  }

  function readLayer(r, end) {
    const L = { name: '', extent: 4096, keys: [], values: [], features: [] };
    while (r.p < end) {
      const k = r.varint(), field = k >> 3, w = k & 7;
      if (field === 1) L.name = r.str();
      else if (field === 2) {
        const len = r.varint(), e = r.p + len;
        if (LAYERS.has(L.name) || !L.name) L.features.push(readFeature(r, e));
        r.p = e;
      } else if (field === 3) L.keys.push(r.str());
      else if (field === 4) { const len = r.varint(); L.values.push(readValue(r, r.p + len)); }
      else if (field === 5) L.extent = r.varint();
      else r.skip(w);
    }
    return L;
  }

  function decodeTile(buf) {
    const r = new Reader(buf), layers = [];
    while (r.p < r.b.length) {
      const k = r.varint(), field = k >> 3, w = k & 7;
      if (field === 3) {
        const len = r.varint(), end = r.p + len;
        const L = readLayer(r, end);
        r.p = end;
        if (LAYERS.has(L.name)) layers.push(L);
      } else r.skip(w);
    }
    return layers;
  }

  // Geometry commands → rings/lines in tile units.
  function geometry(cmds) {
    const parts = [];
    let x = 0, y = 0, cur = null;
    for (let i = 0; i < cmds.length;) {
      const c = cmds[i++], id = c & 7, n = c >> 3;
      if (id === 1 || id === 2) {
        for (let j = 0; j < n; j++) {
          const dx = cmds[i++], dy = cmds[i++];
          x += dx % 2 ? -(dx + 1) / 2 : dx / 2;
          y += dy % 2 ? -(dy + 1) / 2 : dy / 2;
          if (id === 1) { cur = [[x, y]]; parts.push(cur); } else cur.push([x, y]);
        }
      } else if (id === 7 && cur && cur.length) cur.push(cur[0]);
    }
    return parts;
  }

  // ---------- tiles ----------
  const lon2x = (lon, z) => ((lon + 180) / 360) * 2 ** z;
  const lat2y = (lat, z) => ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z;
  const x2lon = (x, z) => (x / 2 ** z) * 360 - 180;
  const y2lat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;

  let templateP = null;
  function template() {
    if (!templateP) {
      templateP = fetch(TILEJSON).then(r => {
        if (!r.ok) throw new Error('tiles.openfreemap.org responded ' + r.status);
        return r.json();
      }).then(j => j.tiles[0]).catch(e => { templateP = null; throw e; });
    }
    return templateP;
  }

  const tileCache = new Map(); // "z/x/y" → Promise<layers>
  let active = 0;
  const queue = [];
  function limited(fn) {
    return new Promise((resolve, reject) => {
      const run = () => {
        active++;
        fn().then(resolve, reject).finally(() => { active--; if (queue.length) queue.shift()(); });
      };
      if (active < 6) run(); else queue.push(run);
    });
  }

  function getTile(z, x, y, signal) {
    const key = `${z}/${x}/${y}`;
    if (tileCache.has(key)) return tileCache.get(key);
    const p = limited(async () => {
      const url = (await template()).replace('{z}', z).replace('{x}', x).replace('{y}', y);
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 20000);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        if (res.status === 404 || res.status === 204) return [];
        if (!res.ok) throw new Error(`tile ${key}: ${res.status}`);
        return decodeTile(await res.arrayBuffer());
      } finally { clearTimeout(t); }
    }).catch(e => { tileCache.delete(key); throw e; });
    tileCache.set(key, p);
    if (tileCache.size > 400) tileCache.delete(tileCache.keys().next().value);
    if (signal) signal.throwIfAborted && signal.throwIfAborted();
    return p;
  }

  function tilesIn(b, z) {
    const x0 = Math.floor(lon2x(b.west, z)), x1 = Math.floor(lon2x(b.east, z));
    const y0 = Math.floor(lat2y(b.north, z)), y1 = Math.floor(lat2y(b.south, z));
    const out = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push([z, x, y]);
    return out;
  }

  // OpenMapTiles classes → OSM-style tags the planner understands.
  function tagsFor(layer, p) {
    const c = p.class, sub = p.subclass;
    if (layer === 'park') {
      // Protected areas include historic districts, monuments and marine
      // zones: not green places to drive through.
      if (/histor|cultur|heritage|sustainab|monument|archaeolog|battle|military|marine|ocean|\bsea\b|indian|reservation|aborig|tribal/i.test(String(c || ''))) return null;
      const name = p['name:en'] || p.name || p['name:latin'];
      if (name && /\b(historic|heritage|cultural) district\b|\bhistoric site\b|\bbattlefield\b/i.test(name)) return null;
      const t = c === 'national_park' ? { boundary: 'national_park' }
        : c === 'nature_reserve' ? { leisure: 'nature_reserve' }
        : c === 'protected_area' ? { boundary: 'protected_area', leisure: 'nature_reserve' }
        : { leisure: 'park' };
      if (name) t.name = name;
      return t;
    }
    if (layer === 'landcover') {
      if (c === 'wood') return { natural: 'wood', landuse: 'forest' };
      if (c === 'grass' && sub === 'park') return { leisure: 'park' };
      if (c === 'grass' || c === 'wetland') return { natural: sub === 'scrub' || sub === 'heath' ? sub : 'grassland' };
      return null;
    }
    if (layer === 'water') return c === 'ocean' ? { natural: 'coastline' } : { natural: 'water' };
    if (layer === 'waterway') return c === 'river' ? { waterway: 'river' } : null;
    const name = p['name:en'] || p.name || p['name:latin'];
    if (layer === 'mountain_peak') {
      if ((c !== 'peak' && c !== 'volcano') || !name) return null;
      return p.ele != null ? { natural: 'peak', name, ele: String(p.ele) } : { natural: 'peak', name };
    }
    if (layer === 'water_name') return c === 'lake' && name ? { natural: 'water', water: 'lake', name } : null;
    if (layer === 'poi') {
      // Tiles have no waterfall points, but the places around one are named
      // for it: "Looking Glass Falls Parking", "Whitewater Falls Overlook".
      // On a drive that parking lot or overlook is where you'd stop anyway.
      if (name && (sub === 'parking' || sub === 'viewpoint' || sub === 'attraction')) {
        const m = WATERFALL_NEAR.exec(name.trim());
        if (m && !/garage|deck|structure/i.test(name)) return { waterway: 'waterfall', name: m[1].trim() };
      }
      // Unnamed viewpoints are still worth a stop; other kinds need a name.
      if (sub === 'viewpoint') return name ? { tourism: 'viewpoint', name } : { tourism: 'viewpoint' };
      if (!name) return null;
      if (sub === 'attraction') {
        // Tiles have no waterfall class: they come through as named attractions.
        if (/\b(water)?falls?$|\bcascades?$/i.test(name.trim())) return { waterway: 'waterfall', name };
        return { tourism: 'attraction', name };
      }
      if (c === 'garden' && sub === 'garden') return { leisure: 'garden', name };
      if (c === 'park' && sub === 'park') return /\bbeach\b/i.test(name) ? { natural: 'beach', name } : { leisure: 'park', name };
      if (c === 'beach' || sub === 'beach') return { natural: 'beach', name };
      return null;
    }
    return null;
  }

  const WATERFALL_NEAR = /^(.*\b(?:water)?falls?|.*\bcascades?)\s*(?:[-–—:,]\s*)?(?:parking(?: area| lot)?|overlook|viewing(?: area| platform)?|vista(?: point)?|view(?:point)?|lookout|observation(?: deck| point)?|platform|trail ?head|access(?: area)?)$/i;

  // Feature ids are OSM ids * 10 + 1 (node), 2 (way) or 3 (relation).
  function osmRef(fid) {
    if (fid == null) return null;
    const type = ['', 'node', 'way', 'relation'][fid % 10];
    return type ? { type, id: Math.floor(fid / 10) } : null;
  }

  // Features of one tile as Overpass-like elements (rings in lon/lat).
  function elementsOf(layers, z, tx, ty, only = GREEN_LAYERS) {
    const out = [];
    for (const L of layers) {
      if (!only.has(L.name)) continue;
      const ext = L.extent;
      L.features.forEach((f, i) => {
        const props = {};
        for (let k = 0; k + 1 < f.tags.length; k += 2) props[L.keys[f.tags[k]]] = L.values[f.tags[k + 1]];
        const tags = tagsFor(L.name, props);
        if (!tags) return;
        if (L.name === 'water' && f.type !== 3) return;
        if (L.name === 'park' && f.type === 1) return; // label points: the outline is there too
        const parts = geometry(f.geom);
        // Points; lake labels can also be lines along the lake (use their middle).
        if (f.type === 1 || (f.type === 2 && L.name === 'water_name')) {
          const pt = f.type === 1 ? parts[0] && parts[0][0] : parts[0] && parts[0][Math.floor(parts[0].length / 2)];
          if (!pt || pt[0] < 0 || pt[1] < 0 || pt[0] > ext || pt[1] > ext) return; // in the buffer: belongs to a neighbour
          const ref = osmRef(f.id);
          out.push({ type: ref ? ref.type : 'node', id: ref ? ref.id : `${z}-${tx}-${ty}-${L.name}-${i}`, osm: ref,
            lon: x2lon(tx + pt[0] / ext, z), lat: y2lat(ty + pt[1] / ext, z), tags });
          return;
        }
        let minlat = 90, minlon = 180, maxlat = -90, maxlon = -180;
        const cl = v => Math.max(0, Math.min(ext, v));
        const toLL = ([px, py]) => ({ lon: x2lon(tx + cl(px) / ext, z), lat: y2lat(ty + cl(py) / ext, z) });
        // Real shorelines only: a lake cut by the tile edge isn't a shore there.
        const shore = [];
        if (L.name === 'water' && f.type === 3) {
          const onEdge = (a, b) => (cl(a[0]) === cl(b[0]) && (cl(a[0]) === 0 || cl(a[0]) === ext)) ||
            (cl(a[1]) === cl(b[1]) && (cl(a[1]) === 0 || cl(a[1]) === ext));
          for (const ring of parts) {
            let run = [];
            for (let k = 1; k < ring.length; k++) {
              if (onEdge(ring[k - 1], ring[k])) { if (run.length > 1) shore.push(run); run = []; continue; }
              if (!run.length) run.push(toLL(ring[k - 1]));
              run.push(toLL(ring[k]));
            }
            if (run.length > 1) shore.push(run);
          }
        }
        const geoms = parts.map(ring => ring.map(([px, py]) => {
          // clamp the tile buffer so pieces from neighbouring tiles don't overlap
          const cx = Math.max(0, Math.min(ext, px)), cy = Math.max(0, Math.min(ext, py));
          const lon = x2lon(tx + cx / ext, z), lat = y2lat(ty + cy / ext, z);
          if (lat < minlat) minlat = lat; if (lat > maxlat) maxlat = lat;
          if (lon < minlon) minlon = lon; if (lon > maxlon) maxlon = lon;
          return { lat, lon };
        }));
        if (!geoms.length) return;
        const id = `${z}-${tx}-${ty}-${L.name}-${i}`;
        const bounds = { minlat, minlon, maxlat, maxlon };
        const osm = osmRef(f.id);
        if (f.type === 3) out.push({ type: 'relation', id, osm, tags, bounds, members: geoms.map(g => ({ type: 'way', geometry: g })), ...(shore.length || L.name === 'water' ? { shore } : {}) });
        else if (f.type === 2) geoms.forEach((g, j) => out.push({ type: 'way', id: `${id}-${j}`, tags, bounds, geometry: g }));
      });
    }
    return out;
  }

  async function elementsIn(bbox, z, signal, only = GREEN_LAYERS) {
    return elementsOfTiles(tilesIn(bbox, z), signal, only, 'Map tiles for green areas are unavailable');
  }

  async function elementsOfTiles(tiles, signal, only, failMsg) {
    const results = await Promise.all(tiles.map(([tz, x, y]) => getTile(tz, x, y, signal).then(
      layers => elementsOf(layers, tz, x, y, only),
      e => { console.warn('Tile unavailable', e); return null; })));
    if (signal && signal.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
    const ok = results.filter(Boolean);
    if (!ok.length && tiles.length) throw new Error(failMsg);
    return ok.flat();
  }

  // Zoom with at most ~maxTiles tiles over the box (coarser for big areas).
  function zoomFor(b, maxTiles, zMin = 9, zMax = 12) {
    for (let z = zMax; z > zMin; z--) if (tilesIn(b, z).length <= maxTiles) return z;
    return zMin;
  }

  const boxKm2 = b => ((b.maxlat - b.minlat) * 111.32) * ((b.maxlon - b.minlon) * 111.32 * Math.cos(((b.minlat + b.maxlat) / 2) * Math.PI / 180));

  // Places to drive through: named parks/reserves (pieces split by tile edges
  // joined back into one), plus unnamed woods and parkland pieces (named
  // later, only for the route that's chosen).
  function mergeAreas(elements, byOsmId = false) {
    const groups = new Map(), out = [];
    for (const el of elements) {
      if (el.type !== 'relation') continue;
      const t = el.tags;
      if (!t.name) {
        // unnamed woods / park land from land cover: keep sensible-size pieces
        if (t.landuse !== 'forest' && t.leisure !== 'park') continue;
        if (boxKm2(el.bounds) > 40) continue; // a whole tile of woods says little about where to go
        out.push({ type: 'relation', id: el.id, tags: t, bounds: el.bounds });
        continue;
      }
      // byOsmId: all pieces of one OSM area become one (one stop per park).
      const key = byOsmId && el.osm ? `${el.osm.type}/${el.osm.id}` : `${t.name}|${t.boundary || t.leisure}`;
      const list = groups.get(key) || [];
      const b = el.bounds, pad = 0.002;
      const hit = byOsmId && el.osm ? list[0] : list.find(g => b.minlat <= g.bounds.maxlat + pad && b.maxlat >= g.bounds.minlat - pad &&
        b.minlon <= g.bounds.maxlon + pad && b.maxlon >= g.bounds.minlon - pad);
      if (hit) {
        hit.bounds = {
          minlat: Math.min(hit.bounds.minlat, b.minlat), minlon: Math.min(hit.bounds.minlon, b.minlon),
          maxlat: Math.max(hit.bounds.maxlat, b.maxlat), maxlon: Math.max(hit.bounds.maxlon, b.maxlon),
        };
      } else list.push({ type: 'relation', id: el.id, osm: el.osm, tags: t, bounds: { ...b } });
      groups.set(key, list);
    }
    for (const list of groups.values()) out.push(...list);
    return out;
  }

  // Parks, reserves and woods in a box, for choosing where to drive through.
  async function greenAreas(bbox, { signal } = {}) {
    const z = zoomFor(bbox, 36, 9, 11);
    const els = await elementsIn(bbox, z, signal);
    return { elements: mergeAreas(els) };
  }

  // Land cover along route lines ([[lon, lat], ...]), for scoring roadsides.
  async function corridor(lines, { signal } = {}) {
    const z = 11;
    const want = new Set();
    for (const line of lines) {
      const step = Math.max(1, Math.floor(line.length / 400));
      for (let i = 0; i < line.length; i += step) {
        const [lon, lat] = line[i];
        want.add(`${Math.floor(lon2x(lon, z))}/${Math.floor(lat2y(lat, z))}`);
      }
    }
    const tiles = [...want].map(k => k.split('/').map(Number));
    const results = await Promise.all(tiles.map(([x, y]) => getTile(z, x, y, signal).then(
      layers => elementsOf(layers, z, x, y), e => { console.warn('Tile unavailable', e); return null; })));
    const ok = results.filter(Boolean);
    if (!ok.length && tiles.length) throw new Error('Map tiles for roadside land cover are unavailable');
    return { elements: ok.flat() };
  }

  // Scenic stops in a box. Peaks, lakes and named parks/reserves come from
  // coarse tiles over the whole box. Viewpoints, waterfalls, attractions,
  // gardens and city parks are only in the most detailed tiles (z14, about
  // 2 km across), so those are read in two passes:
  //  1. the `detailTiles` tiles nearest the route line;
  //  2. up to `hotspotTiles` more where scenery is likely (tiles with named
  //     peaks, or inside parks and reserves), nearest the route first.
  // Countryside tiles are small (a few KB), so pass 2 is cheap.
  const DETAIL_Z = 14;
  async function scenicSpots(bbox, line, { signal, detailTiles = 120, hotspotTiles = 150 } = {}) {
    const z = zoomFor(bbox, 36, 9, 12);
    const pts = (line && line.length ? line : [[(bbox.west + bbox.east) / 2, (bbox.south + bbox.north) / 2]]);
    const step = Math.max(1, Math.floor(pts.length / 300));
    const sample = pts.filter((_, i) => i % step === 0);
    const kx = Math.cos(((bbox.south + bbox.north) / 2) * Math.PI / 180);
    const dist2 = (lon, lat) => {
      let best = Infinity;
      for (const [x, y] of sample) {
        const dx = (lon - x) * kx, dy = lat - y, d = dx * dx + dy * dy;
        if (d < best) best = d;
      }
      return best;
    };
    const ranked = tilesIn(bbox, DETAIL_Z)
      .map(t => ({ t, lon: x2lon(t[1] + 0.5, DETAIL_Z), lat: y2lat(t[2] + 0.5, DETAIL_Z) }));
    ranked.forEach(o => { o.d = dist2(o.lon, o.lat); });
    ranked.sort((a, b) => a.d - b.d);
    const near = ranked.slice(0, detailTiles), rest = ranked.slice(detailTiles);
    const fetchDetail = tiles => elementsOfTiles(tiles.map(o => o.t), signal, SPOT_LAYERS, 'Map tiles for scenic places are unavailable').catch(e => {
      if (signal && signal.aborted) throw e;
      console.warn(e);
      return [];
    });
    const [coarse, fine] = await Promise.all([elementsIn(bbox, z, signal, SPOT_LAYERS), fetchDetail(near)]);

    // Pass 2: where are the peaks and parks the coarse tiles found?
    const peakTiles = new Set(coarse.filter(el => el.tags.natural === 'peak' && el.lat != null)
      .map(el => `${Math.floor(lon2x(el.lon, DETAIL_Z))}/${Math.floor(lat2y(el.lat, DETAIL_Z))}`));
    const parks = coarse.filter(el => el.bounds && el.tags.name &&
      (el.tags.boundary || el.tags.leisure === 'nature_reserve' || el.tags.leisure === 'park')).map(el => el.bounds);
    const hot = [];
    for (const o of rest) {
      o.peak = peakTiles.has(`${o.t[1]}/${o.t[2]}`);
      if (o.peak || parks.some(b => o.lat >= b.minlat && o.lat <= b.maxlat && o.lon >= b.minlon && o.lon <= b.maxlon)) hot.push(o);
      if (hot.length >= hotspotTiles * 4) break; // sorted by distance: plenty to choose from
    }
    // Peaks first, then parks; the stable sort keeps nearest-first within each.
    hot.sort((a, b) => b.peak - a.peak);
    const extra = hot.length ? await fetchDetail(hot.slice(0, hotspotTiles)) : [];

    const all = coarse.concat(fine, extra);
    const points = all.filter(el => el.lat != null && !el.bounds);
    // Named areas only (pieces split by tile edges joined back into one);
    // beaches are named parks such as "… State Beach".
    const areas = mergeAreas(all.filter(el => el.bounds && el.type === 'relation' && el.tags.name), true).map(a => (
      /\bbeach\b/i.test(a.tags.name) && a.tags.leisure === 'park' ? { ...a, tags: { natural: 'beach', name: a.tags.name } } : a));
    return { elements: areas.concat(points) };
  }

  root.GreenTiles = { greenAreas, corridor, scenicSpots, decodeTile, elementsOf, tilesIn };
})(window);
