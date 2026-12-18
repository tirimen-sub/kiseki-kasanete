#!/usr/bin/env node
// ==========================================
// Recap (recap.html) 用のデータを作るスクリプト
//
//   node tools/build-recap.mjs                 … ルートの *_aslog.csv をすべて読み込む
//   node tools/build-recap.mjs a.csv b.csv     … ファイルを指定する
//
// 出力: data/recap.json
//
// Recap は共有されることを前提にしたページなので、細かい位置が出ないようにここで粗くしておく。
//   ・軌跡は約 2km の格子に丸め、自宅 (よく泊まる場所) の周り 4km は消す
//   ・「一番動いた日」のルートは約 1km の格子に丸め、同じく自宅の周りは消す
//   ・宿泊地は約 10km の格子の中心に寄せ、自宅は載せない
// ブラウザ側でも、この粗さより細かく見えるほどは拡大しない。
// ==========================================
import fs from 'node:fs';
import path from 'node:path';
import {
    ROOT, REGION_GEOJSON_PATHS, loadPoints, removeGpsSpikes, haversineDistance, detectFlights,
} from './build-data.mjs';

const CSV_PATHS = (process.argv.length > 2
    ? process.argv.slice(2)
    : fs.readdirSync(ROOT).filter(name => name.endsWith('_aslog.csv')).sort()
).map(name => path.resolve(ROOT, name));
const OUT_PATH = path.join(ROOT, 'data/recap.json');

// main.js の時期区分と同じ (端末の時刻ではなく日本時間で固定)
const TIME_UNIV_1 = Date.parse('2024-03-10T00:00:00+09:00');
const TIME_UNIV_2 = Date.parse('2025-03-31T00:00:00+09:00');
const TIME_UNIV_3 = Date.parse('2026-04-01T00:00:00+09:00');
const ERAS = [
    { code: 'u1', label: '大学1年', color: '#00d2ff', start: TIME_UNIV_1, end: TIME_UNIV_2 },
    { code: 'u2', label: '大学2年', color: '#7fd36a', start: TIME_UNIV_2, end: TIME_UNIV_3 },
    { code: 'u3', label: '大学3年', color: '#b36bff', start: TIME_UNIV_3, end: Infinity },
];
// Recap で集計する年 (この年の 1/1 から記録の最後まで)
const RECAP_YEAR = 2026;
const RECAP_START = Date.parse(`${RECAP_YEAR}-01-01T00:00:00+09:00`);
// 2026/4/14 に島根から東京へ引っ越した
const HOME_MOVE_TIME = Date.parse('2026-04-14T00:00:00+09:00');
const eraOf = (t) => (t < TIME_UNIV_2 ? 'u1' : t < TIME_UNIV_3 ? 'u2' : 'u3');

const BEST_DAY_YEAR = RECAP_YEAR;
const JST_MS = 9 * 3600e3;
const DAY_MS = 86400e3;
const jstDate = (t) => new Date(t + JST_MS).toISOString().slice(0, 10);

// 日本の範囲 (沖縄・小笠原まで含む)。この外にいた記録は海外として集計しない
const isAbroad = (p) => p.lat < 24 || p.lat > 46 || p.lon < 122 || p.lon > 154;

// 粗くする格子 (度)
const TRACK_GRID = 0.02;
const ROUTE_GRID = 0.01;
const STAY_GRID = 0.1;
const HOME_MASK_KM = 4;
const HOME_MIN_NIGHTS = 60;

const snap = (v, grid) => Math.round(v / grid) * grid;
const round = (v, digits) => Number(v.toFixed(digits));

// ---------- 地域判定 ----------
function regionLabel(properties = {}) {
    return properties.nam_ja || properties.name || properties.nam || '';
}

function pointInRing(lon, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
        if (((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
}

function buildRegionIndex(features) {
    const regions = [];
    for (const feature of features) {
        if (!feature.geometry) continue;
        const name = regionLabel(feature.properties);
        const overseas = !!(feature.properties && feature.properties.overseas);
        const polys = feature.geometry.type === 'Polygon' ? [feature.geometry.coordinates] : feature.geometry.coordinates;
        const polygons = polys.filter(p => p[0]).map(rings => {
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            for (const [x, y] of rings[0]) {
                if (x < minX) minX = x; if (x > maxX) maxX = x;
                if (y < minY) minY = y; if (y > maxY) maxY = y;
            }
            return { rings, minX, minY, maxX, maxY };
        });
        regions.push({ name, overseas, polygons });
    }
    const cache = new Map();
    return (lon, lat) => {
        // 約 100m の格子で判定結果を使い回す
        const key = `${Math.round(lon * 1e3)},${Math.round(lat * 1e3)}`;
        const hit = cache.get(key);
        if (hit !== undefined) return hit;
        let found = null;
        outer: for (const region of regions) {
            for (const poly of region.polygons) {
                if (lon < poly.minX || lon > poly.maxX || lat < poly.minY || lat > poly.maxY) continue;
                if (!pointInRing(lon, lat, poly.rings[0])) continue;
                let inHole = false;
                for (let h = 1; h < poly.rings.length; h++) {
                    if (pointInRing(lon, lat, poly.rings[h])) { inHole = true; break; }
                }
                if (!inHole) { found = region; break outer; }
            }
        }
        cache.set(key, found);
        return found;
    };
}

// 陸地の県境データは海岸線を丸めてあるので、海沿いの線路が「海」と判定されることがある。
// 少しずらした点も調べて、どれかが陸なら陸とみなす。
function makeLandRegionFinder(findRegion) {
    const OFFSETS = [[0, 0], [0.01, 0], [-0.01, 0], [0, 0.01], [0, -0.01]];
    return (lon, lat) => {
        for (const [dx, dy] of OFFSETS) {
            const region = findRegion(lon + dx, lat + dy);
            if (region) return region;
        }
        return null;
    };
}

// ---------- 宿泊地 ----------
// 各日の 27:00 (翌 3:00) にいた場所をその夜の宿泊地とする。
// 記録は動いているときにしか残らないことが多いので、その前後の点が 3km 以内なら
// (間が空いていても) そこに留まっていたとみなす。
function findNights(points, from, to) {
    const times = points.map(p => p.time);
    const lastAtOrBefore = (t) => {
        let lo = 0, hi = times.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (times[mid] <= t) lo = mid + 1; else hi = mid;
        }
        return lo - 1;
    };
    const nights = [];
    // from を含む日本時間の日付の 0 時から
    let day = Math.floor((from + JST_MS) / DAY_MS) * DAY_MS - JST_MS;
    for (; day + DAY_MS + 3 * 3600e3 <= to; day += DAY_MS) {
        const t = day + DAY_MS + 3 * 3600e3;
        const i = lastAtOrBefore(t);
        if (i < 0 || i + 1 >= points.length) continue;
        const a = points[i], b = points[i + 1];
        if (haversineDistance(a.lat, a.lon, b.lat, b.lon) >= 3) continue; // 夜通し移動していた
        // 0 時〜5 時のあいだに 15km 以上動いていたら、夜行バスなどで移動中だったとみなして泊にしない
        // (数 km の動きは GPS のぶれや深夜・早朝の外出として泊に残す)
        let moving = false;
        for (let j = lastAtOrBefore(t - 3 * 3600e3) + 1; j < points.length && times[j] <= t + 2 * 3600e3; j++) {
            if (haversineDistance(a.lat, a.lon, points[j].lat, points[j].lon) >= 15) { moving = true; break; }
        }
        if (moving) continue;
        nights.push({ date: jstDate(day), lat: a.lat, lon: a.lon, time: t });
    }
    return nights;
}

// 何十泊もしている場所を「自宅」とする (大学の下宿と実家)。正確な位置は出力しない
function findHomes(nights) {
    const cells = new Map();
    for (const n of nights) {
        const key = `${snap(n.lat, 0.05).toFixed(2)},${snap(n.lon, 0.05).toFixed(2)}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(n);
    }
    const homes = [];
    for (const list of cells.values()) {
        if (list.length < HOME_MIN_NIGHTS) continue;
        const lats = list.map(n => n.lat).sort((a, b) => a - b);
        const lons = list.map(n => n.lon).sort((a, b) => a - b);
        homes.push({ lat: lats[lats.length >> 1], lon: lons[lons.length >> 1], nights: list.length });
    }
    return homes;
}

// ---------- 線を粗くする ----------
function coarsenPolyline(coords, grid, homes) {
    // coords: [[lon, lat], ...]。格子に丸めて連続する重複を除き、自宅の周りでは線を切る
    const out = [];
    let current = [];
    const flush = () => { if (current.length >= 2) out.push(current); current = []; };
    for (const [lon, lat] of coords) {
        if (homes.some(h => haversineDistance(h.lat, h.lon, lat, lon) < HOME_MASK_KM)) { flush(); continue; }
        const q = [round(snap(lon, grid), 2), round(snap(lat, grid), 2)];
        const last = current[current.length - 1];
        if (last && last[0] === q[0] && last[1] === q[1]) continue;
        current.push(q);
    }
    flush();
    return out;
}

// 格子に丸めた折れ線から、ほぼ一直線に並ぶ点を間引く (Douglas–Peucker)
function simplify(line, tolerance) {
    if (line.length <= 2) return line;
    const keep = new Uint8Array(line.length);
    keep[0] = keep[line.length - 1] = 1;
    const stack = [[0, line.length - 1]];
    while (stack.length) {
        const [s, e] = stack.pop();
        const [x1, y1] = line[s], [x2, y2] = line[e];
        const dx = x2 - x1, dy = y2 - y1;
        const len2 = dx * dx + dy * dy || 1e-12;
        let maxD = 0, idx = -1;
        for (let i = s + 1; i < e; i++) {
            const [x, y] = line[i];
            const u = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2));
            const d = Math.hypot(x - (x1 + u * dx), y - (y1 + u * dy));
            if (d > maxD) { maxD = d; idx = i; }
        }
        if (maxD > tolerance && idx > 0) {
            keep[idx] = 1;
            stack.push([s, idx], [idx, e]);
        }
    }
    return line.filter((_, i) => keep[i]);
}

function main() {
    const t0 = Date.now();
    const { points: allPoints } = removeGpsSpikes(loadPoints(CSV_PATHS));
    const features = REGION_GEOJSON_PATHS.flatMap(file => JSON.parse(fs.readFileSync(file, 'utf8')).features);
    const findRegion = buildRegionIndex(features);
    const findLandRegion = makeLandRegionFinder(findRegion);
    const japanNames = features.filter(f => !(f.properties && f.properties.overseas)).map(f => regionLabel(f.properties));

    // 大学入学以降だけを使う
    const startIndex = allPoints.findIndex(p => p.time >= RECAP_START);
    // 海外 (日本の範囲の外) にいた点と、海外へ行き来した飛行区間はまるごと除く
    const periodPoints = allPoints.slice(startIndex);
    const abroad = new Uint8Array(periodPoints.length);
    periodPoints.forEach((p, i) => { if (isAbroad(p)) abroad[i] = 1; });
    detectFlights(periodPoints).forEach(([dep, arr]) => {
        if (abroad[dep] || abroad[arr]) for (let k = dep; k <= arr; k++) abroad[k] = 1;
    });
    const points = periodPoints.filter((_, i) => !abroad[i]);
    const n = points.length;
    const periodStart = points[0].time;
    const periodEnd = points[n - 1].time;

    const flights = detectFlights(points);
    const inFlight = new Uint8Array(n);
    flights.forEach(([dep, arr]) => { for (let k = dep; k <= arr; k++) inFlight[k] = 1; });

    // ---------- 距離 (build-data.mjs と同じ規則: 精度 30m 以内の点を結び、10m 超の移動を加算) ----------
    const eraKm = { u1: 0, u2: 0, u3: 0 };
    const modeKm = { land: 0, air: 0, sea: 0 };
    const dayKm = new Map(); // 'YYYY-MM-DD' → km (陸・空・海すべて)
    let last = null, lastIndex = -1;
    for (let i = 0; i < n; i++) {
        const p = points[i];
        if (p.acc > 30) continue;
        if (!last) { last = p; lastIndex = i; continue; }
        const d = haversineDistance(last.lat, last.lon, p.lat, p.lon);
        if (d <= 0.01) continue;
        eraKm[eraOf(p.time)] += d;
        let mode = 'land';
        if (inFlight[i] && inFlight[lastIndex]) mode = 'air';
        else if (!findLandRegion(last.lon, last.lat) && !findLandRegion(p.lon, p.lat)) mode = 'sea';
        // 記録が途切れたまま遠くへ移動した区間 (飛行機) も空路にする
        else if (d > 150 && (p.time - last.time) < d / 300 * 3600e3) mode = 'air';
        modeKm[mode] += d;
        const key = jstDate(p.time);
        dayKm.set(key, (dayKm.get(key) || 0) + d);
        last = p;
        lastIndex = i;
    }
    const totalKm = eraKm.u1 + eraKm.u2 + eraKm.u3;

    // ---------- 宿泊 ----------
    // 自宅は大学入学後のすべての夜から見つける (1 年分だけだと泊数が足りないことがあるため)
    const homes = findHomes(findNights(allPoints, TIME_UNIV_1, periodEnd));
    const nights = findNights(allPoints, periodStart, periodEnd).filter(nt => !isAbroad(nt));
    const isHome = (lat, lon) => homes.some(h => haversineDistance(h.lat, h.lon, lat, lon) < HOME_MASK_KM);
    const awayNights = nights.filter(nt => !isHome(nt.lat, nt.lon));
    // 住んでいた県 (2026/4/14 より前は島根、それ以降は東京)。3 枚目は住んでいた県を除いた旅行先だけを数える
    const homePrefOn = time => (time < HOME_MOVE_TIME ? '島根県' : '東京都');

    // ---------- 都道府県の状態 ----------
    // stay: 泊まった / visit: 30 分以上とどまった / pass: 通っただけ
    // 飛行機で上空を通っただけの県は数えない (飛行区間と、高度 300m を超える点は除く)
    const stationaryMs = new Map();
    const passed = new Set();
    const visitDays = new Map(); // 県 → その県の記録がある日 (日本時間) の集合
    const tripDays = new Map(); // 同じ集計で、その日に住んでいた県を除いたもの
    for (let i = 0; i < n; i++) {
        if (inFlight[i]) continue;
        const p = points[i];
        if (p.alt > 300) continue;
        const region = findRegion(p.lon, p.lat);
        if (!region) continue;
        passed.add(region.name);
        if (!visitDays.has(region.name)) visitDays.set(region.name, new Set());
        visitDays.get(region.name).add(jstDate(p.time));
        if (region.name !== homePrefOn(p.time)) {
            if (!tripDays.has(region.name)) tripDays.set(region.name, new Set());
            tripDays.get(region.name).add(jstDate(p.time));
        }
        if (i + 1 < n) {
            const q = points[i + 1];
            if (haversineDistance(p.lat, p.lon, q.lat, q.lon) < 0.3) {
                const dt = Math.min(q.time - p.time, 6 * 3600e3);
                stationaryMs.set(region.name, (stationaryMs.get(region.name) || 0) + dt);
            }
        }
    }
    const stayedRegions = new Set();
    const nightsByRegion = new Map();
    for (const nt of nights) {
        const region = findRegion(nt.lon, nt.lat) || findLandRegion(nt.lon, nt.lat);
        if (!region) continue;
        nt.region = region.name;
        nt.overseas = region.overseas;
        stayedRegions.add(region.name);
    }
    // 旅行先での宿泊: 自宅以外で、かつその夜に住んでいた県の外
    const tripNights = awayNights.filter(nt => nt.region && nt.region !== homePrefOn(nt.time));
    for (const nt of tripNights) {
        nightsByRegion.set(nt.region, (nightsByRegion.get(nt.region) || 0) + 1);
    }
    const prefectures = {};
    for (const name of japanNames) {
        if (stayedRegions.has(name)) prefectures[name] = 'stay';
        else if ((stationaryMs.get(name) || 0) >= 30 * 60e3) prefectures[name] = 'visit';
        else if (passed.has(name)) prefectures[name] = 'pass';
    }
    // 旅行先として行った日数のランキング
    const visits = [...tripDays.entries()]
        .map(([name, days]) => ({ name, days: days.size, overseas: !japanNames.includes(name) }))
        .sort((a, b) => b.days - a.days);
    const overseas = [...passed].filter(name => !japanNames.includes(name)).map(name => ({
        name, nights: nightsByRegion.get(name) || 0,
    }));

    // ---------- 軌跡 (時期ごと) ----------
    // 12 時間以上の空白と飛行区間で切る。飛行区間は出発地と到着地を結ぶ 1 本の弧としてブラウザで描く
    const track = { u1: [], u2: [], u3: [] };
    const flightArcs = [];
    {
        let coords = [];
        let era = null;
        const flushTrack = () => {
            if (era && coords.length >= 2) {
                coarsenPolyline(coords, TRACK_GRID, homes).forEach(line => track[era].push(simplify(line, TRACK_GRID * 0.75)));
            }
            coords = [];
        };
        const flightByDep = new Map(flights.map(([dep, arr]) => [dep, arr]));
        for (let i = 0; i < n; i++) {
            const p = points[i];
            const e = eraOf(p.time);
            if (i > 0) {
                const q = points[i - 1];
                const jumpKm = haversineDistance(q.lat, q.lon, p.lat, p.lon);
                // 記録が途切れたまま遠くへ移動した区間は直線で結ばない (150km 以上なら飛行機の弧にする)
                if (p.time - q.time > 12 * 3600e3 || e !== era || jumpKm > 30) flushTrack();
                if (jumpKm > 150) {
                    // 300km/h より速ければ飛行機、遅ければ記録が途切れていただけ (地上を移動)
                    const hours = Math.max((p.time - q.time) / 3600e3, 1 / 60);
                    flightArcs.push({
                        era: e,
                        kind: jumpKm / hours > 300 ? 'flight' : 'gap',
                        from: [round(snap(q.lon, STAY_GRID), 2), round(snap(q.lat, STAY_GRID), 2)],
                        to: [round(snap(p.lon, STAY_GRID), 2), round(snap(p.lat, STAY_GRID), 2)],
                    });
                }
            }
            era = e;
            coords.push([p.lon, p.lat]);
            const arr = flightByDep.get(i);
            if (arr !== undefined) {
                flushTrack();
                const a = points[i], b = points[arr];
                flightArcs.push({
                    era: e,
                    kind: 'flight',
                    from: [round(snap(a.lon, STAY_GRID), 2), round(snap(a.lat, STAY_GRID), 2)],
                    to: [round(snap(b.lon, STAY_GRID), 2), round(snap(b.lat, STAY_GRID), 2)],
                });
                i = arr - 1;
            }
        }
        flushTrack();
    }

    // ---------- 2026 年で一番動いた日 (陸・空・海すべての距離) ----------
    const yearDays = [...dayKm.entries()]
        .filter(([date]) => date.startsWith(`${BEST_DAY_YEAR}-`))
        .sort((a, b) => b[1] - a[1]);
    const describeDay = (date) => {
        const from = Date.parse(`${date}T00:00:00+09:00`);
        const to = from + DAY_MS;
        const dayPoints = [];
        for (let i = 0; i < n; i++) {
            const p = points[i];
            if (p.time < from || p.time >= to || inFlight[i]) continue;
            dayPoints.push(p);
        }
        // 地上の線は 30km 以上の飛びで切り、飛行機 (検出した飛行区間と、記録が途切れたまま速く移動した区間) は弧にする
        const groundLines = [];
        const arcs = [];
        let current = [];
        for (let i = 0; i < dayPoints.length; i++) {
            const p = dayPoints[i];
            const q = dayPoints[i - 1];
            if (q) {
                const jump = haversineDistance(q.lat, q.lon, p.lat, p.lon);
                if (jump > 30) {
                    groundLines.push(current);
                    current = [];
                    const hours = Math.max((p.time - q.time) / 3600e3, 1 / 60);
                    if (jump > 150 && jump / hours > 300) arcs.push([q, p]);
                }
            }
            current.push(p);
        }
        groundLines.push(current);
        flights.forEach(([dep, arr]) => {
            if (points[dep].time >= from && points[dep].time < to) arcs.push([points[dep], points[arr]]);
        });
        const regions = [];
        for (const p of dayPoints) {
            if (p.alt > 300) continue;
            const region = findRegion(p.lon, p.lat);
            if (region && regions[regions.length - 1] !== region.name) regions.push(region.name);
        }
        // 同じ県を行き来しても 1 回だけ数える (順番は最初に入った順)
        const uniqueRegions = [...new Set(regions)];
        // 実際に動いていた時間帯 (前後の滞在を除く)
        let moveStart = null, moveEnd = null;
        for (let i = 1; i < dayPoints.length; i++) {
            const a = dayPoints[i - 1], b = dayPoints[i];
            if (haversineDistance(a.lat, a.lon, b.lat, b.lon) > 0.2) {
                if (moveStart === null) moveStart = a.time;
                moveEnd = b.time;
            }
        }
        return {
            date,
            km: round(dayKm.get(date), 1),
            groundLines,
            arcs,
            regions: uniqueRegions,
            startRegion: regions[0] || null,
            endRegion: regions[regions.length - 1] || null,
            moveStart, moveEnd,
            dayPoints,
        };
    };
    const ranking = yearDays.slice(0, 5).map(([date]) => describeDay(date));
    const best = ranking[0];
    const bestDay = best && {
        date: best.date,
        era: eraOf(Date.parse(`${best.date}T12:00:00+09:00`)),
        km: best.km,
        regions: best.regions,
        startRegion: best.startRegion,
        endRegion: best.endRegion,
        // 時刻は 30 分単位に丸める
        moveStart: best.moveStart && Math.round(best.moveStart / 1800e3) * 1800e3,
        moveEnd: best.moveEnd && Math.round(best.moveEnd / 1800e3) * 1800e3,
        route: best.groundLines.flatMap(line => coarsenPolyline(line.map(p => [p.lon, p.lat]), ROUTE_GRID, homes))
            .map(line => simplify(line, ROUTE_GRID * 0.75)),
        // 同じ便が「飛行区間」と「記録の飛び」の両方で見つかることがあるので重複を除く
        flights: [...new Map(best.arcs.map(([a, b]) => {
            const arc = {
                from: [round(snap(a.lon, STAY_GRID), 2), round(snap(a.lat, STAY_GRID), 2)],
                to: [round(snap(b.lon, STAY_GRID), 2), round(snap(b.lat, STAY_GRID), 2)],
            };
            return [JSON.stringify(arc), arc];
        })).values()],
        ranking: ranking.map(day => ({ date: day.date, km: day.km, startRegion: day.startRegion, endRegion: day.endRegion })),
        daysMoved: yearDays.filter(([, km]) => km >= 1).length,
        averageKm: round(yearDays.reduce((sum, [, km]) => sum + km, 0) / Math.max(1, yearDays.length), 1),
    };

    // ---------- 宿泊地 (約 10km の格子にまとめる) ----------
    const stayCells = new Map();
    for (const nt of tripNights) {
        const lon = round(snap(nt.lon, STAY_GRID), 2);
        const lat = round(snap(nt.lat, STAY_GRID), 2);
        const key = `${lon},${lat}`;
        if (!stayCells.has(key)) stayCells.set(key, { lon, lat, nights: 0, region: nt.region || null, overseas: !!nt.overseas, eras: { u1: 0, u2: 0, u3: 0 } });
        const cell = stayCells.get(key);
        cell.nights++;
        cell.eras[eraOf(nt.time)]++;
    }
    const stays = [...stayCells.values()].map(cell => ({
        ...cell,
        // いちばん多く泊まった時期の色で塗る
        era: Object.entries(cell.eras).sort((a, b) => b[1] - a[1])[0][0],
    }));
    const topRegions = [...nightsByRegion.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
        .map(([name, count]) => ({ name, nights: count }));

    const recap = {
        version: 1,
        note: 'tools/build-recap.mjs で生成。位置は共有用に粗くしてある',
        generatedFrom: CSV_PATHS.map(p => path.basename(p)),
        period: { start: periodStart, end: periodEnd },
        year: RECAP_YEAR,
        // 期間に含まれる時期だけ
        eras: ERAS.filter(({ code }) => eraKm[code] > 0).map(({ code, label, color }) => ({ code, label, color, km: round(eraKm[code], 1) })),
        summary: {
            totalKm: round(totalKm, 1),
            landKm: round(modeKm.land, 1),
            airKm: round(modeKm.air, 1),
            seaKm: round(modeKm.sea, 1),
            flights: flights.length,
            prefectureCount: Object.keys(prefectures).length,
            prefectureTotal: japanNames.length,
            stayedPrefectureCount: Object.values(prefectures).filter(s => s === 'stay').length,
            awayNights: awayNights.length,
            overseas,
        },
        prefectures,
        visits,
        track,
        flightArcs,
        bestDay,
        stays: {
            nights: tripNights.length,
            prefectures: [...tripDays.keys()].filter(name => japanNames.includes(name)),
            places: stays.length,
            regions: nightsByRegion.size,
            topRegions,
            cells: stays,
        },
    };

    fs.writeFileSync(OUT_PATH, JSON.stringify(recap));
    const trackPoints = Object.values(track).flat().reduce((sum, line) => sum + line.length, 0);
    console.log(`homes: ${homes.length} (${homes.map(h => `${h.nights} 泊`).join(', ')})`);
    console.log(`total ${totalKm.toFixed(0)} km  (land ${modeKm.land.toFixed(0)} / air ${modeKm.air.toFixed(0)} / sea ${modeKm.sea.toFixed(0)})`);
    console.log(`flights ${flights.length}, prefectures ${recap.summary.prefectureCount}, away nights ${awayNights.length} in ${stays.length} cells`);
    if (bestDay) console.log(`best day ${bestDay.date}: ${bestDay.km} km  ${bestDay.regions.join(' → ')}`);
    console.log(`track points ${trackPoints}`);
    console.log(`wrote ${path.relative(ROOT, OUT_PATH)}: ${(fs.statSync(OUT_PATH).size / 1024).toFixed(0)} KB in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main();
