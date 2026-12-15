// Road-level scoring: how green / wooded / waterside a route is, and how much
// of it backtracks over road already driven. Pure logic, no network or DOM.
(function (root) {
  const R = 6371000;
  const rad = Math.PI / 180;

  // ---------- geometry helpers (points are [lon, lat]) ----------
  function distM(a, b) {
    const x = (b[0] - a[0]) * rad * Math.cos(((a[1] + b[1]) / 2) * rad);
    const y = (b[1] - a[1]) * rad;
    return Math.sqrt(x * x + y * y) * R;
  }

  function lineLengthM(coords) {
    let s = 0;
    for (let i = 1; i < coords.length; i++) s += distM(coords[i - 1], coords[i]);
    return s;
  }

  // Points every `step` metres along a line.
  function sampleLine(coords, step) {
    const out = [];
    if (!coords.length) return out;
    out.push(coords[0]);
    let carry = 0; // metres travelled since the last sample
    for (let i = 1; i < coords.length; i++) {
      const a = coords[i - 1], b = coords[i];
      const d = distM(a, b);
      if (!d) continue;
      let t = step - carry;
      while (t <= d) {
        const f = t / d;
        out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
        t += step;
      }
      carry = d - (t - step);
    }
    return out;
  }

  // Valhalla shapes are Google-style polylines with 6 decimal places.
  function decodePolyline6(str) {
    const coords = [];
    let index = 0, lat = 0, lon = 0;
    while (index < str.length) {
      for (const which of [0, 1]) {
        let result = 0, shift = 0, b;
        do {
          b = str.charCodeAt(index++) - 63;
          result |= (b & 0x1f) << shift;
          shift += 5;
        } while (b >= 0x20);
        const delta = result & 1 ? ~(result >> 1) : result >> 1;
        if (which === 0) lat += delta; else lon += delta;
      }
      coords.push([lon / 1e6, lat / 1e6]);
    }
    return coords;
  }

  // ---------- backtracking ("out and back") ----------
  // Routes are sampled every 25 m and dropped into ~28 m grid cells.
  // Driving through a cell (or a neighbour) already used counts as retracing.
  const SAMPLE = 25;
  const CELL = 0.00025;
  function cellOf(p) {
    return [Math.round((p[0] * Math.cos(p[1] * rad)) / CELL), Math.round(p[1] / CELL)];
  }
  function addCells(samples, set) {
    for (const p of samples) {
      const [x, y] = cellOf(p);
      set.add(x + ':' + y);
    }
    return set;
  }
  function overlapKm(samples, used) {
    if (!used || !used.size) return 0;
    let n = 0;
    for (const p of samples) {
      const [x, y] = cellOf(p);
      let hit = false;
      for (let dx = -1; dx <= 1 && !hit; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          if (used.has((x + dx) + ':' + (y + dy))) { hit = true; break; }
        }
      }
      if (hit) n++;
    }
    return (n * SAMPLE) / 1000;
  }

  // ---------- green / water index ----------
  // kind, value when the road is inside the area, value when it's merely close
  function tagKind(t) {
    if (t.landuse === 'forest' || t.natural === 'wood') return { kind: 'wood', inside: 1.0 };
    if (t.leisure === 'park' || t.leisure === 'nature_reserve' ||
        t.boundary === 'national_park' || t.boundary === 'protected_area') return { kind: 'park', inside: 0.8 };
    if (['scrub', 'heath', 'grassland'].includes(t.natural) || t.landuse === 'meadow') return { kind: 'open', inside: 0.5 };
    if (t.natural === 'water') return { kind: 'water', inside: 0.9, near: 0.7, nearM: 150 };
    if (t.natural === 'coastline') return { kind: 'coast', near: 0.8, nearM: 250 };
    if (t.waterway === 'river') return { kind: 'river', near: 0.6, nearM: 120 };
    return null;
  }

  const BAND = 0.004; // ~450 m bands/cells for indexing polygon edges

  class GreenIndex {
    constructor() {
      this.features = new Map();
      this.list = null;
      this.hasData = false;
    }

    addOverpass(json) {
      for (const el of (json && json.elements) || []) {
        const id = `${el.type}/${el.id}`;
        if (this.features.has(id)) continue;
        const k = tagKind(el.tags || {});
        if (!k) continue;
        const lines = [];
        if (el.type === 'way' && el.geometry) lines.push(el.geometry);
        else if (el.members) for (const m of el.members) if (m.type === 'way' && m.geometry) lines.push(m.geometry);
        const edges = [];
        let minx = 180, miny = 90, maxx = -180, maxy = -90;
        for (const g of lines) {
          for (let i = 1; i < g.length; i++) {
            const a = g[i - 1], b = g[i];
            if (!a || !b) continue;
            edges.push(a.lon, a.lat, b.lon, b.lat);
            minx = Math.min(minx, a.lon, b.lon); maxx = Math.max(maxx, a.lon, b.lon);
            miny = Math.min(miny, a.lat, b.lat); maxy = Math.max(maxy, a.lat, b.lat);
          }
        }
        if (!edges.length) continue;
        let area = false;
        if (k.inside) {
          if (el.type === 'relation') area = true;
          else {
            const g = lines[0];
            const f = g[0], l = g[g.length - 1];
            area = g.length > 3 && f && l && f.lat === l.lat && f.lon === l.lon;
          }
        }
        if (!area && !k.near) continue; // an unclosed fragment of some polygon
        // Vector-tile water: "near" uses only real shoreline (not tile edges).
        let nearEdges = null;
        if (el.shore) {
          const ne = [];
          for (const g of el.shore) for (let i = 1; i < g.length; i++) ne.push(g[i - 1].lon, g[i - 1].lat, g[i].lon, g[i].lat);
          nearEdges = Float64Array.from(ne);
        }
        this.features.set(id, { ...k, area, edges: Float64Array.from(edges), nearEdges, bbox: [minx, miny, maxx, maxy] });
      }
      this.list = null;
      this.hasData = true;
    }

    // Big parks/reserves known only by bounding box (catches roads deep inside them).
    addBoxes(boxes) {
      for (const b of boxes) {
        const id = 'box/' + b.id;
        if (!this.features.has(id)) this.features.set(id, { kind: 'park', inside: 0.6, box: true, bbox: b.bbox });
      }
      this.list = null;
    }

    _bands(f) {
      if (f.bands) return f.bands;
      const bands = new Map();
      const e = f.edges;
      for (let i = 0; i < e.length; i += 4) {
        const y0 = Math.floor(Math.min(e[i + 1], e[i + 3]) / BAND);
        const y1 = Math.floor(Math.max(e[i + 1], e[i + 3]) / BAND);
        for (let y = y0; y <= y1; y++) {
          if (!bands.has(y)) bands.set(y, []);
          bands.get(y).push(i);
        }
      }
      f.bands = bands;
      return bands;
    }

    _cells(f) {
      if (f.cells) return f.cells;
      const cells = new Map();
      const e = f.nearEdges || f.edges;
      for (let i = 0; i < e.length; i += 4) {
        const x0 = Math.floor(Math.min(e[i], e[i + 2]) / BAND), x1 = Math.floor(Math.max(e[i], e[i + 2]) / BAND);
        const y0 = Math.floor(Math.min(e[i + 1], e[i + 3]) / BAND), y1 = Math.floor(Math.max(e[i + 1], e[i + 3]) / BAND);
        for (let x = x0; x <= x1; x++) {
          for (let y = y0; y <= y1; y++) {
            const key = x + ':' + y;
            if (!cells.has(key)) cells.set(key, []);
            cells.get(key).push(i);
          }
        }
      }
      f.cells = cells;
      return cells;
    }

    // Even-odd ray casting; works on unordered edge sets (multipolygons, holes).
    _inside(f, x, y) {
      const list = this._bands(f).get(Math.floor(y / BAND));
      if (!list) return false;
      const e = f.edges;
      let inside = false;
      for (const i of list) {
        const x1 = e[i], y1 = e[i + 1], x2 = e[i + 2], y2 = e[i + 3];
        if ((y1 > y) !== (y2 > y) && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) inside = !inside;
      }
      return inside;
    }

    _nearM(f, x, y) {
      const cells = this._cells(f);
      const cx = Math.floor(x / BAND), cy = Math.floor(y / BAND);
      const k = Math.cos(y * rad);
      let best = Infinity;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const list = cells.get((cx + dx) + ':' + (cy + dy));
          if (!list) continue;
          const e = f.nearEdges || f.edges;
          for (const i of list) {
            // point-to-segment distance in a local flat projection
            const ax = e[i] * k, ay = e[i + 1], bx = e[i + 2] * k, by = e[i + 3];
            const px = x * k, py = y;
            const vx = bx - ax, vy = by - ay;
            const len2 = vx * vx + vy * vy;
            let t = len2 ? ((px - ax) * vx + (py - ay) * vy) / len2 : 0;
            t = Math.max(0, Math.min(1, t));
            const dxm = px - (ax + t * vx), dym = py - (ay + t * vy);
            best = Math.min(best, Math.sqrt(dxm * dxm + dym * dym) * rad * R);
          }
        }
      }
      return best;
    }

    // 0..1: how scenic the roadside is at this point.
    scorePoint(p) {
      if (!this.list) this.list = [...this.features.values()];
      const [x, y] = p;
      const pad = 0.003; // ~300 m, enough for the "near water" checks
      let best = 0;
      for (const f of this.list) {
        const b = f.bbox;
        if (x < b[0] - pad || x > b[2] + pad || y < b[1] - pad || y > b[3] + pad) continue;
        const inBox = x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];
        if (f.box) { if (inBox && f.inside > best) best = f.inside; continue; }
        if (f.area && inBox && f.inside > best && this._inside(f, x, y)) { best = f.inside; continue; }
        if (f.near && f.near > best && this._nearM(f, x, y) < f.nearM) best = f.near;
      }
      return best;
    }
  }

  // Overpass query for scenic land cover within `radius` m of a polyline.
  function buildCorridorQuery(points, radius = 120) {
    const line = points.map(p => `${p[1].toFixed(5)},${p[0].toFixed(5)}`).join(',');
    return `[out:json][timeout:45];
way(around:${radius},${line})->.w;
rel(around:${radius},${line})->.r;
(
  way.w["landuse"~"^(forest|meadow)$"];
  way.w["natural"~"^(wood|scrub|heath|grassland|water|coastline)$"];
  way.w["leisure"~"^(park|nature_reserve)$"];
  way.w["waterway"="river"];
  rel.r["landuse"="forest"];
  rel.r["natural"~"^(wood|water|scrub|heath)$"];
  rel.r["leisure"~"^(park|nature_reserve)$"];
  rel.r["boundary"~"^(national_park|protected_area)$"];
);
out geom;`;
  }

  // ---------- winding roads ----------
  // Degrees of turning per km, measured on 50 m samples (ignoring tiny wiggles).
  // Motorways sit around 5-20 deg/km; country roads through hills 100-400+.
  function bearing(a, b) {
    const y = Math.sin((b[0] - a[0]) * rad) * Math.cos(b[1] * rad);
    const x = Math.cos(a[1] * rad) * Math.sin(b[1] * rad) -
      Math.sin(a[1] * rad) * Math.cos(b[1] * rad) * Math.cos((b[0] - a[0]) * rad);
    return Math.atan2(y, x) / rad;
  }
  function turnDegPerKm(coords) {
    const s = sampleLine(coords, 50);
    if (s.length < 3) return 0;
    let total = 0;
    let prev = bearing(s[0], s[1]);
    for (let i = 2; i < s.length; i++) {
      const b = bearing(s[i - 1], s[i]);
      let d = Math.abs(b - prev);
      if (d > 180) d = 360 - d;
      if (d > 3 && d < 150) total += d; // skip noise and U-turn artefacts
      prev = b;
    }
    return total / ((s.length - 1) * 0.05);
  }
  // 0..1: share of "country-road character" (0 = straight highway, 1 = winding).
  function curviness(coords) {
    return Math.min(1, Math.max(0, (turnDegPerKm(coords) - 30) / 270));
  }

  // ---------- choosing the nicest legs ----------
  function legStats(coords, index, used) {
    const km = lineLengthM(coords) / 1000;
    let greenFrac = 0;
    if (index && index.features.size) {
      const g = sampleLine(coords, 100);
      let sum = 0;
      for (const p of g) sum += index.scorePoint(p);
      greenFrac = g.length ? sum / g.length : 0;
    }
    const samples = sampleLine(coords, SAMPLE);
    const curvy = curviness(coords);
    return { km, greenFrac, greenKm: greenFrac * km, curvy, overlapKm: overlapKm(samples, used), samples };
  }

  // options[i] = candidate ways to drive leg i: { coords, duration, distance, leg }
  // style: { timeWeight (points per extra minute), quietWeight (points per quiet km) }
  // Pick one option per leg, scoring the whole route together:
  //   + green/waterside km, + winding km (quietWeight), - extra minutes (timeWeight)
  //   - km re-driving any earlier road (overlapWeight)
  //   - km of each stop's way out re-driving its way in (spurWeight)
  // Total extra time must fit `slack`. Starts from a greedy pick, then improves
  // one leg at a time until nothing changes (options are few, so this is cheap).
  function chooseLegs(options, { slack, style, index }) {
    const overlapWeight = style.overlapWeight != null ? style.overlapWeight : 2.5;
    const spurWeight = style.spurWeight != null ? style.spurWeight : overlapWeight;
    const fastest = options.map(opts => Math.min(...opts.map(o => o.duration)));
    // Router-independent facts about each option, computed once.
    const info = options.map((opts, i) => opts.map(o => {
      const st = legStats(o.coords, index, null);
      return { o, st, cells: addCells(st.samples, new Set()), extra: Math.max(0, o.duration - fastest[i]) };
    }));
    const unary = x => x.st.greenKm + x.st.km * x.st.curvy * style.quietWeight - (x.extra / 60) * style.timeWeight;

    function evaluate(assign) {
      const used = new Set();
      let value = 0, extra = 0;
      const legs = [], spurs = [];
      assign.forEach((j, i) => {
        const x = info[i][j];
        const ov = overlapKm(x.st.samples, used);
        if (i > 0) spurs.push(overlapKm(x.st.samples, info[i - 1][assign[i - 1]].cells));
        value += unary(x) - ov * overlapWeight - (i > 0 ? spurs[i - 1] * spurWeight : 0);
        extra += x.extra;
        legs.push({ o: x.o, st: { ...x.st, overlapKm: ov }, extra: x.extra });
        for (const c of x.cells) used.add(c);
      });
      return { value, extra, legs, spurs };
    }
    const fits = r => r.extra <= slack + 1;

    // Greedy start (same as picking leg by leg).
    let assign = options.map((opts, i) => {
      let best = -1, bestV = -Infinity;
      info[i].forEach((x, j) => {
        const v = unary(x);
        if ((x.extra <= 1 || x.extra <= slack) && v > bestV) { best = j; bestV = v; }
      });
      return best >= 0 ? best : info[i].findIndex(x => x.extra === 0);
    });
    let cur = evaluate(assign);
    if (!fits(cur)) { assign = assign.map((_, i) => info[i].findIndex(x => x.extra === 0)); cur = evaluate(assign); }

    for (let sweep = 0; sweep < 4; sweep++) {
      let changed = false;
      for (let i = 0; i < assign.length; i++) {
        for (let j = 0; j < info[i].length; j++) {
          if (j === assign[i]) continue;
          const trial = assign.slice();
          trial[i] = j;
          const r = evaluate(trial);
          if (fits(r) && r.value > cur.value + 1e-6) { assign = trial; cur = r; changed = true; }
        }
      }
      if (!changed) break;
    }

    const chosen = cur.legs;
    const km = chosen.reduce((s, c) => s + c.st.km, 0);
    return {
      chosen,
      spurs: cur.spurs, // spurs[k] belongs to stop k
      stats: {
        km,
        greenPct: km ? chosen.reduce((s, c) => s + c.st.greenKm, 0) / km : 0,
        retracedKm: chosen.reduce((s, c) => s + c.st.overlapKm, 0),
        quietLegs: chosen.filter(c => c.o.source === 'valhalla').length,
        curvy: km ? chosen.reduce((s, c) => s + c.st.curvy * c.st.km, 0) / km : 0,
      },
    };
  }

  // Out-and-back at each stop: km of the way out that re-drives the way in.
  // legCoords[i] is the geometry of leg i; result[k] belongs to stop k (between leg k and k+1).
  function spurKms(legCoords) {
    const out = [];
    for (let i = 1; i < legCoords.length; i++) {
      const cells = addCells(sampleLine(legCoords[i - 1], SAMPLE), new Set());
      out.push(overlapKm(sampleLine(legCoords[i], SAMPLE), cells));
    }
    return out;
  }

  // Where a dead-end detour leaves the through road: walk back along the way in
  // until it stops coinciding with the way out. Returns [lon, lat] or null.
  function spurJunction(inCoords, outCoords) {
    const outCells = addCells(sampleLine(outCoords, SAMPLE), new Set());
    const s = sampleLine(inCoords, SAMPLE);
    const near = p => {
      const [cx, cy] = cellOf(p);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (outCells.has(`${cx + dx}:${cy + dy}`)) return true;
      return false;
    };
    for (let i = s.length - 1; i >= 0; i--) if (!near(s[i])) return s[Math.min(i + 1, s.length - 1)];
    return null;
  }

  function encodePolyline6(coords) {
    let out = '', pLat = 0, pLon = 0;
    const enc = v => {
      v = v < 0 ? ~(v << 1) : v << 1;
      let s = '';
      while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
      return s + String.fromCharCode(v + 63);
    };
    for (const [lon, lat] of coords) {
      const la = Math.round(lat * 1e6), lo = Math.round(lon * 1e6);
      out += enc(la - pLat) + enc(lo - pLon);
      pLat = la; pLon = lo;
    }
    return out;
  }

  // km of a single route that re-drives road it already used at least `gapM`
  // earlier (out-and-backs, or coming home the way you went).
  function selfOverlapKm(coords, gapM = 600) {
    const s = sampleLine(coords, SAMPLE);
    const first = new Map();
    const gap = Math.round(gapM / SAMPLE);
    let n = 0;
    s.forEach((p, i) => {
      const [x, y] = cellOf(p);
      let hit = false;
      for (let dx = -1; dx <= 1 && !hit; dx++) for (let dy = -1; dy <= 1 && !hit; dy++) {
        const j = first.get((x + dx) + ':' + (y + dy));
        if (j != null && j <= i - gap) hit = true;
      }
      if (hit) n++;
      const k = x + ':' + y;
      if (!first.has(k)) first.set(k, i);
    });
    return (n * SAMPLE) / 1000;
  }

  // Stitch chosen legs into one route object (OSRM-like shape the UI understands).
  function combine(chosen) {
    const coords = [];
    chosen.forEach((c, i) => {
      const pts = c.o.coords;
      for (let j = i === 0 ? 0 : 1; j < pts.length; j++) coords.push(pts[j]);
    });
    return {
      geometry: { type: 'LineString', coordinates: coords },
      legs: chosen.map(c => c.o.leg),
      duration: chosen.reduce((s, c) => s + c.o.duration, 0),
      distance: chosen.reduce((s, c) => s + c.o.distance, 0),
    };
  }

  // Corridor sample points for a set of lines, skipping areas already fetched.
  // Returns { pts, keys }: mark `keys` as covered only once the query succeeds.
  function corridorPoints(lines, covered, maxPoints = 450) {
    let pts = [];
    const keys = new Set();
    for (const coords of lines) {
      for (const p of sampleLine(coords, 200)) {
        const key = Math.round(p[0] / 0.002) + ':' + Math.round(p[1] / 0.002);
        if (covered.has(key) || keys.has(key)) continue;
        keys.add(key);
        pts.push(p);
      }
    }
    if (pts.length > maxPoints) {
      const step = Math.ceil(pts.length / maxPoints);
      pts = pts.filter((_, i) => i % step === 0);
    }
    return { pts, keys };
  }

  const api = {
    distM, lineLengthM, sampleLine, decodePolyline6, overlapKm, addCells,
    GreenIndex, buildCorridorQuery, legStats, selfOverlapKm, encodePolyline6, spurJunction, spurKms, turnDegPerKm, curviness, chooseLegs, combine, corridorPoints,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Roads = api;
})(typeof window !== 'undefined' ? window : globalThis);
