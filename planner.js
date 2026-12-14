// Pure planning logic (no network, no DOM) so it can be tested in Node.
(function (root) {
  // Scenic categories. `weight` is how much a stop of this kind is worth.
  // Scenic categories. `weight` is how much a stop of this kind is worth.
  // `svg` is inner markup for a 24x24 stroke icon; `color` tints the map pin.
  const CATEGORIES = [
    { key: 'national_park', label: 'National park', weight: 6, color: '#1f6f43',
      svg: '<path d="M2 20l7-12 4 6 3-4 6 10z"/><path d="M9 20v-4"/>',
      q: 'nwr["boundary"="national_park"]["name"]',
      match: t => t.boundary === 'national_park' },
    { key: 'viewpoint', label: 'Viewpoint', weight: 5, color: '#b5541c',
      svg: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/>',
      q: 'nwr["tourism"="viewpoint"]',
      match: t => t.tourism === 'viewpoint' },
    { key: 'waterfall', label: 'Waterfall', weight: 5, color: '#1b6fa8',
      svg: '<path d="M5 3h14M7 3v9M12 3v13M17 3v9"/><path d="M4 19c2 1.5 4 1.5 6 0s4-1.5 6 0 3 1 4 .5"/>',
      q: 'nwr["waterway"="waterfall"]',
      match: t => t.waterway === 'waterfall' },
    { key: 'nature_reserve', label: 'Nature reserve', weight: 4, color: '#3a7d2c',
      svg: '<path d="M5 19C5 10 11 5 20 4c-1 9-6 15-15 15z"/><path d="M5 19l8-8"/>',
      q: 'nwr["leisure"="nature_reserve"]["name"]',
      match: t => t.leisure === 'nature_reserve' },
    { key: 'beach', label: 'Beach', weight: 4, color: '#c9932a',
      svg: '<circle cx="16" cy="7" r="3"/><path d="M2 17c2.5-2 5-2 7.5 0s5 2 7.5 0 3.5-1.5 5-.5M2 21h20"/>',
      q: 'nwr["natural"="beach"]["name"]',
      match: t => t.natural === 'beach' },
    { key: 'lake', label: 'Lake', weight: 3, color: '#2b84b8',
      svg: '<path d="M2 9c2.5-2 5-2 7.5 0s5 2 7.5 0 3.5-1.5 5-.5M2 15c2.5-2 5-2 7.5 0s5 2 7.5 0 3.5-1.5 5-.5"/>',
      q: 'nwr["natural"="water"]["water"="lake"]["name"]',
      match: t => t.natural === 'water' && t.water === 'lake' },
    { key: 'peak', label: 'Peak', weight: 3, color: '#6b5a4a',
      svg: '<path d="M3 20L10 6l4 7 2-3 5 10z"/><path d="M8.5 9l1.5 2 1.5-2"/>',
      q: 'node["natural"="peak"]["name"]',
      match: t => t.natural === 'peak' },
    { key: 'park', label: 'Park', weight: 2, color: '#2f8f4e',
      svg: '<path d="M12 3l6 9h-3l4 6H5l4-6H6z"/><path d="M12 18v3"/>',
      q: 'nwr["leisure"="park"]["name"]',
      match: t => t.leisure === 'park' },
    { key: 'garden', label: 'Garden', weight: 2, color: '#b23a72',
      svg: '<circle cx="12" cy="9" r="2.5"/><path d="M12 6.5C12 3 16 3 15 6.5M14.4 9.8c3 1.6 1 5-1.3 2.4M9.6 9.8c-3 1.6-1 5 1.3 2.4M12 6.5C12 3 8 3 9 6.5M12 12v9M12 17c2-2 4-2 5-1"/>',
      q: 'nwr["leisure"="garden"]["name"]',
      match: t => t.leisure === 'garden' },
    // Drive-through only: never a stop, used to route the drive through woods.
    { key: 'forest', label: 'Forest', weight: 3, color: '#2d6a3e', driveOnly: true,
      svg: '<path d="M7 3l4 7H8l3 5H3l3-5H3z"/><path d="M17 6l4 7h-3l3 5h-8l3-5h-3z"/><path d="M7 15v5M17 18v3"/>',
      q: 'nwr["landuse"="forest"]["name"]',
      match: t => t.landuse === 'forest' || t.natural === 'wood' },
    { key: 'attraction', label: 'Attraction', weight: 2, color: '#7a4fb0',
      svg: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>',
      q: 'nwr["tourism"="attraction"]["name"]',
      match: t => t.tourism === 'attraction' },
  ];

  const ROAD_FACTOR = 1.3; // road distance is roughly 1.3x straight-line distance

  function haversine(a, b) {
    const R = 6371000;
    const rad = x => (x * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  // Box around start and end, padded by radiusM metres.
  function searchBBox(start, end, radiusM) {
    const latPad = radiusM / 111320;
    const midLat = (start.lat + end.lat) / 2;
    const lonPad = radiusM / (111320 * Math.max(0.2, Math.cos((midLat * Math.PI) / 180)));
    return {
      south: Math.min(start.lat, end.lat) - latPad,
      north: Math.max(start.lat, end.lat) + latPad,
      west: Math.min(start.lon, end.lon) - lonPad,
      east: Math.max(start.lon, end.lon) + lonPad,
    };
  }

  function buildOverpassQuery(bbox, enabledKeys, perCategoryLimit = 250) {
    const b = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
    const parts = CATEGORIES
      .filter(c => enabledKeys.includes(c.key) || c.driveOnly)
      .map(c => `${c.q}(${b});out tags bb ${perCategoryLimit};`);
    return `[out:json][timeout:45];\n${parts.join('\n')}`;
  }

  // Overpass JSON -> scored candidate list.
  function parseCandidates(osmJson, enabledKeys) {
    const enabled = CATEGORIES.filter(c => enabledKeys.includes(c.key) || c.driveOnly);
    const seen = new Set();
    const out = [];
    for (const el of (osmJson && osmJson.elements) || []) {
      const bb = el.bounds;
      const lat = el.lat != null ? el.lat : el.center ? el.center.lat : bb && (bb.minlat + bb.maxlat) / 2;
      const lon = el.lon != null ? el.lon : el.center ? el.center.lon : bb && (bb.minlon + bb.maxlon) / 2;
      if (lat == null || lon == null) continue;
      const id = `${el.type}/${el.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const t = el.tags || {};
      const cat = enabled.filter(c => c.match(t)).sort((a, b) => b.weight - a.weight)[0];
      if (!cat) continue;
      let score = cat.weight;
      if (t.wikipedia || t.wikidata) score += 2; // "notable" signal
      if (t.name) score += 0.5;
      // Bigger green/blue areas are worth more; tiny plazas less.
      const areaKm2 = bb ? bboxAreaKm2(bb) : 0;
      if (bb && AREA_CATS.has(cat.key)) {
        if (areaKm2 < 0.02) score -= 1;
        else score += Math.min(3, Math.log10(areaKm2 * 10 + 1) * 1.5);
      }
      // Urban "viewpoints" (rooftop bars etc.) usually carry amenity tags.
      if (cat.key === 'viewpoint' && (t.amenity || t.shop)) score -= 2;
      // Low "peaks" are usually city hills; tall ones are the real thing.
      if (cat.key === 'peak') {
        const ele = parseFloat(t.ele);
        if (!isNaN(ele)) score += ele < 150 ? -1.5 : Math.min(2, ele / 1000);
      }
      score = Math.max(0.5, score);
      out.push({
        id, lat, lon, score: +score.toFixed(2), areaKm2: +areaKm2.toFixed(3),
        // Outline box of big green areas, used to score roads that run through them.
        bb: bb && AREA_CATS.has(cat.key) && cat.key !== 'lake' && areaKm2 > 0.25
          ? [+bb.minlon.toFixed(5), +bb.minlat.toFixed(5), +bb.maxlon.toFixed(5), +bb.maxlat.toFixed(5)] : null,
        name: t.name || cat.label,
        category: cat.key, label: cat.label, notable: !!(t.wikipedia || t.wikidata),
        description: t.description || '', website: t.website || t['contact:website'] || '',
        wiki: t.wikipedia || '', image: t.image || '',
        osmUrl: `https://www.openstreetmap.org/${el.type}/${el.id}`,
      });
    }
    return dedupeNearby(out, 250);
  }

  const AREA_CATS = new Set(['national_park', 'nature_reserve', 'park', 'garden', 'lake', 'beach', 'forest']);

  function bboxAreaKm2(bb) {
    const h = (bb.maxlat - bb.minlat) * 111.32;
    const w = (bb.maxlon - bb.minlon) * 111.32 * Math.cos(((bb.minlat + bb.maxlat) / 2) * Math.PI / 180);
    return Math.max(0, h * w * 0.6); // bounding boxes overstate area; ~0.6 is a typical fill ratio
  }

  // Drop candidates within minDist metres of a higher-scoring one.
  function dedupeNearby(cands, minDist) {
    const sorted = [...cands].sort((a, b) => b.score - a.score);
    const kept = [];
    for (const c of sorted) {
      if (!kept.some(k => haversine(k, c) < minDist)) kept.push(c);
    }
    return kept;
  }

  // Cheap straight-line filter to pick at most `limit` candidates worth
  // sending to the (expensive) routing table.
  // opts: { speed (m/s), extraSeconds, dwell (s), limit }
  function preselect(cands, start, end, opts) {
    const direct = haversine(start, end);
    const feasible = [];
    const norm = s => String(s || '').toLowerCase().trim();
    const endNames = new Set([norm(start.name), norm(end.name)]);
    for (const c of cands) {
      if (CATEGORIES.find(k => k.key === c.category).driveOnly) continue;
      // Never suggest the start or destination as a "stop".
      if (haversine(start, c) < 400 || haversine(end, c) < 400 || endNames.has(norm(c.name))) continue;
      const detourM = (haversine(start, c) + haversine(c, end) - direct) * ROAD_FACTOR;
      const estDetour = detourM / opts.speed + opts.dwell;
      if (estDetour <= opts.extraSeconds) feasible.push({ ...c, estDetour });
    }
    const byScore = [...feasible].sort((a, b) => b.score - a.score || a.estDetour - b.estDetour);
    const byRatio = [...feasible].sort(
      (a, b) => b.score / (b.estDetour + 300) - a.score / (a.estDetour + 300));
    const pick = new Map();
    for (const c of byScore.slice(0, Math.ceil(opts.limit * 0.6))) pick.set(c.id, c);
    for (const c of byRatio) {
      if (pick.size >= opts.limit) break;
      pick.set(c.id, c);
    }
    return [...pick.values()];
  }

  // Greedy insertion: repeatedly add the stop with the best
  // scenic value per extra second, while the total fits the budget.
  // matrix[i][j] = travel seconds; index 0 = start, 1 = end, k+2 = cands[k].
  // opts: { budget (s), dwell (s), maxStops }
  function planStops(matrix, cands, opts) {
    const d = (i, j) => {
      const v = matrix[i] && matrix[i][j];
      return v == null ? Infinity : v;
    };
    const order = [0, 1];
    let total = d(0, 1);
    if (!isFinite(total)) throw new Error('No route found between start and destination.');
    const used = new Set();
    const catCount = {};

    while (order.length - 2 < opts.maxStops) {
      let best = null;
      for (let k = 0; k < cands.length; k++) {
        if (used.has(k) || (opts.skip && opts.skip.has(k))) continue;
        const idx = k + 2;
        const c = cands[k];
        // Diminishing returns for repeating the same kind of place,
        // and for stops clustered right next to one already chosen.
        let value = c.score * Math.pow(0.6, catCount[c.category] || 0);
        for (const j of used) {
          const dist = haversine(c, cands[j]);
          if (dist < 1500) value *= 0.35 + 0.65 * (dist / 1500);
        }
        value = Math.pow(value, 1.5); // prefer one great stop over several so-so ones
        for (let p = 0; p < order.length - 1; p++) {
          const a = order[p], b = order[p + 1];
          const added = d(a, idx) + d(idx, b) - d(a, b) + opts.dwell;
          if (!isFinite(added) || total + added > opts.budget) continue;
          const ratio = value / Math.max(added, 60);
          if (!best || ratio > best.ratio) best = { k, idx, p, added, ratio };
        }
      }
      if (!best) break;
      order.splice(best.p + 1, 0, best.idx);
      total += best.added;
      used.add(best.k);
      const cat = cands[best.k].category;
      catCount[cat] = (catCount[cat] || 0) + 1;
    }
    // Greedy insertion can leave a zig-zag; tidy the visiting order.
    const tidy = optimizeOrder(order, d);
    const stopsCount = tidy.order.length - 2;
    return {
      stops: tidy.order.slice(1, -1).map(i => cands[i - 2]),
      estSeconds: tidy.cost + stopsCount * opts.dwell,
    };
  }

  function routeCost(order, d) {
    let s = 0;
    for (let i = 0; i < order.length - 1; i++) s += d(order[i], order[i + 1]);
    return s;
  }

  // Improve a visiting order (first and last stay fixed) with 2-opt
  // (reverse a stretch) and or-opt (move one stop). Fine for <= 20 stops.
  function optimizeOrder(order, d) {
    let best = order.slice();
    let bestCost = routeCost(best, d);
    let improved = true;
    for (let pass = 0; improved && pass < 50; pass++) {
      improved = false;
      for (let i = 1; i < best.length - 2; i++) {
        for (let j = i + 1; j < best.length - 1; j++) {
          const cand = [...best.slice(0, i), ...best.slice(i, j + 1).reverse(), ...best.slice(j + 1)];
          const c = routeCost(cand, d);
          if (c + 1e-6 < bestCost) { best = cand; bestCost = c; improved = true; }
        }
      }
      for (let i = 1; i < best.length - 1; i++) {
        for (let j = 1; j < best.length - 1; j++) {
          if (i === j) continue;
          const cand = best.slice();
          const [x] = cand.splice(i, 1);
          cand.splice(j, 0, x);
          const c = routeCost(cand, d);
          if (c + 1e-6 < bestCost) { best = cand; bestCost = c; improved = true; }
        }
      }
    }
    return { order: best, cost: bestCost };
  }

  // Cheapest place to insert one extra point into an ordered route.
  // durations: function(i, j) -> seconds. Returns { pos, added } or null.
  function cheapestInsertion(order, idx, d) {
    let best = null;
    for (let p = 0; p < order.length - 1; p++) {
      const a = order[p], b = order[p + 1];
      const added = d(a, idx) + d(idx, b) - d(a, b);
      if (isFinite(added) && (!best || added < best.added)) best = { pos: p + 1, added };
    }
    return best;
  }

  // ---- Daylight (sunrise/sunset), after the SunCalc / NOAA approach ----
  function sunTimes(date, lat, lon) {
    const rad = Math.PI / 180, dayMs = 86400000, J1970 = 2440588, J2000 = 2451545, J0 = 0.0009;
    const fromJulian = j => new Date((j + 0.5 - J1970) * dayMs);
    const days = date.valueOf() / dayMs - 0.5 + J1970 - J2000;
    const e = rad * 23.4397;
    const lw = rad * -lon, phi = rad * lat;
    const n = Math.round(days - J0 - lw / (2 * Math.PI));
    const ds = J0 + lw / (2 * Math.PI) + n;
    const M = rad * (357.5291 + 0.98560028 * ds);
    const C = rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    const L = M + C + rad * 102.9372 + Math.PI;
    const dec = Math.asin(Math.sin(e) * Math.sin(L));
    const Jnoon = J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
    const cosw = (Math.sin(-0.833 * rad) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
    if (cosw > 1) return { polarNight: true };
    if (cosw < -1) return { midnightSun: true };
    const w = Math.acos(cosw);
    const a = J0 + (w + lw) / (2 * Math.PI) + n;
    const Jset = J2000 + a + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
    return { sunrise: fromJulian(Jnoon - (Jset - Jnoon)), sunset: fromJulian(Jset) };
  }

  // 'dark' | 'golden' (within an hour before sunset or after sunrise) | 'day'
  function lightAt(date, lat, lon) {
    const s = sunTimes(date, lat, lon);
    if (s.polarNight) return 'dark';
    if (s.midnightSun) return 'day';
    if (date < s.sunrise || date > s.sunset) return 'dark';
    const hour = 3600000;
    if (s.sunset - date < hour || date - s.sunrise < hour) return 'golden';
    return 'day';
  }

  // ---- Turn-by-turn wording for OSRM steps ----
  function roadName(step) {
    if (step.name && step.ref) return `${step.name} (${step.ref})`;
    return step.name || step.ref || '';
  }

  function stepInstruction(step) {
    const m = step.maneuver || {};
    const mod = m.modifier || '';
    const road = roadName(step);
    const onto = road ? ` onto ${road}` : '';
    const dirWord = {
      'uturn': 'Make a U-turn', 'sharp right': 'Turn sharp right', 'right': 'Turn right',
      'slight right': 'Bear right', 'straight': 'Continue straight', 'slight left': 'Bear left',
      'left': 'Turn left', 'sharp left': 'Turn sharp left',
    }[mod] || 'Continue';
    const side = mod.includes('left') ? 'left' : mod.includes('right') ? 'right' : '';
    switch (m.type) {
      case 'depart': return `Head ${compass(m.bearing_after)}${road ? ` on ${road}` : ''}`;
      case 'arrive': return 'Arrive';
      case 'merge': return `Merge${side ? ` ${side}` : ''}${onto}`;
      case 'on ramp': return `Take the ramp${side ? ` on the ${side}` : ''}${onto}`;
      case 'off ramp': return `Take the exit${side ? ` on the ${side}` : ''}${onto}`;
      case 'fork': return `Keep ${side || 'straight'} at the fork${onto}`;
      case 'end of road': return `At the end of the road, turn ${side || 'ahead'}${onto}`;
      case 'roundabout':
      case 'rotary':
        return `At the roundabout, take the ${ordinal(m.exit || 1)} exit${onto}`;
      case 'exit roundabout':
      case 'exit rotary': return `Exit the roundabout${onto}`;
      case 'new name': return `Continue${onto}`;
      case 'continue': return mod && mod !== 'straight' ? `${dirWord}${road ? ` to stay on ${road}` : ''}` : `Continue${onto}`;
      default: return `${dirWord}${onto}`;
    }
  }

  function compass(bearing) {
    if (bearing == null) return 'out';
    const dirs = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
    return dirs[Math.round(bearing / 45) % 8];
  }

  function ordinal(n) {
    const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  // Icon key for a maneuver (used by the UI to pick an arrow).
  function stepIcon(step) {
    const m = step.maneuver || {};
    if (m.type === 'depart') return 'depart';
    if (m.type === 'arrive') return 'arrive';
    if (/roundabout|rotary/.test(m.type)) return 'roundabout';
    const mod = m.modifier || 'straight';
    if (mod === 'uturn') return 'uturn';
    if (mod.includes('left')) return mod.includes('slight') ? 'slight-left' : 'left';
    if (mod.includes('right')) return mod.includes('slight') ? 'slight-right' : 'right';
    return 'straight';
  }

  function formatDistance(m, imperial) {
    if (imperial) {
      const mi = m / 1609.344;
      if (mi < 0.1) return `${Math.round(m * 3.28084 / 10) * 10} ft`;
      return `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
    }
    if (m < 1000) return `${Math.round(m / 10) * 10} m`;
    return `${m < 10000 ? (m / 1000).toFixed(1) : Math.round(m / 1000)} km`;
  }

  function formatDuration(sec) {
    const m = Math.round(sec / 60);
    if (m < 60) return `${m} min`;
    return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
  }

  const api = {
    CATEGORIES, haversine, searchBBox, buildOverpassQuery, parseCandidates,
    dedupeNearby, preselect, planStops, formatDuration, formatDistance,
    cheapestInsertion, optimizeOrder, routeCost, stepInstruction, stepIcon, sunTimes, lightAt,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Planner = api;
})(typeof window !== 'undefined' ? window : globalThis);
