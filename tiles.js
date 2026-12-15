// Green areas and roadside land cover from OpenFreeMap vector tiles
// (OpenMapTiles schema). Replaces Overpass for route planning: tiles come
// from a CDN, are cached by the browser for years and have no rate limit,
// so planning doesn't depend on overloaded or blocking map-data servers.
//
// Output is shaped like Overpass JSON ({ elements: [...] } with tags,
// bounds and member geometry), so the planner and Roads.GreenIndex use it
// unchanged.
(function (root) {
  'use strict';

  const TILEJSON = 'https://tiles.openfreemap.org/planet';
  const LAYERS = new Set(['park', 'landcover', 'water', 'waterway']);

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
    const f = { tags: [], type: 0, geom: [] };
    while (r.p < end) {
      const k = r.varint(), field = k >> 3, w = k & 7;
      if (field === 2) f.tags = r.packed();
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
      if (/histor|cultur|heritage|sustainab|monument|archaeolog|military|marine|ocean|\bsea\b|indian|reservation|aborig|tribal/i.test(String(c || ''))) return null;
      const name = p['name:en'] || p.name || p['name:latin'];
      if (name && /\b(historic|heritage|cultural) district\b|\bhistoric site\b/i.test(name)) return null;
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
    return null;
  }

  // Features of one tile as Overpass-like elements (rings in lon/lat).
  function elementsOf(layers, z, tx, ty) {
    const out = [];
    for (const L of layers) {
      const ext = L.extent;
      L.features.forEach((f, i) => {
        const props = {};
        for (let k = 0; k + 1 < f.tags.length; k += 2) props[L.keys[f.tags[k]]] = L.values[f.tags[k + 1]];
        const tags = tagsFor(L.name, props);
        if (!tags) return;
        if (L.name === 'water' && f.type !== 3) return;
        const parts = geometry(f.geom);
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
        if (f.type === 3) out.push({ type: 'relation', id, tags, bounds, members: geoms.map(g => ({ type: 'way', geometry: g })), ...(shore.length || L.name === 'water' ? { shore } : {}) });
        else if (f.type === 2) geoms.forEach((g, j) => out.push({ type: 'way', id: `${id}-${j}`, tags, bounds, geometry: g }));
      });
    }
    return out;
  }

  async function elementsIn(bbox, z, signal) {
    const tiles = tilesIn(bbox, z);
    const results = await Promise.all(tiles.map(([tz, x, y]) => getTile(tz, x, y, signal).then(
      layers => elementsOf(layers, tz, x, y),
      e => { console.warn('Tile unavailable', e); return null; })));
    const ok = results.filter(Boolean);
    if (!ok.length && tiles.length) throw new Error('Map tiles for green areas are unavailable');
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
  function mergeAreas(elements) {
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
      const key = `${t.name}|${t.boundary || t.leisure}`;
      const list = groups.get(key) || [];
      const b = el.bounds, pad = 0.002;
      const hit = list.find(g => b.minlat <= g.bounds.maxlat + pad && b.maxlat >= g.bounds.minlat - pad &&
        b.minlon <= g.bounds.maxlon + pad && b.maxlon >= g.bounds.minlon - pad);
      if (hit) {
        hit.bounds = {
          minlat: Math.min(hit.bounds.minlat, b.minlat), minlon: Math.min(hit.bounds.minlon, b.minlon),
          maxlat: Math.max(hit.bounds.maxlat, b.maxlat), maxlon: Math.max(hit.bounds.maxlon, b.maxlon),
        };
      } else list.push({ type: 'relation', id: el.id, tags: t, bounds: { ...b } });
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

  root.GreenTiles = { greenAreas, corridor, decodeTile, elementsOf, tilesIn };
})(window);
