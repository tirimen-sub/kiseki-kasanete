// ==========================================
// キセキ・カサネテ RECAP
// data/recap.json (tools/build-recap.mjs で生成) を、ストーリー形式の 3 ページとして canvas に描く。
// 画像として保存・共有できるよう、すべて 1080×1920 の canvas に描画している。
//
// 位置の細かさについて:
//   recap.json の時点で軌跡は約 2km、宿泊地は約 10km の格子に丸め、自宅の周りは消してある。
//   さらに地図は自由に拡大できない固定表示にし、いちばん寄るページでも表示幅を
//   MIN_SPAN_KM 以上に保つ。
// ==========================================
(() => {
    'use strict';

    const W = 1080;
    const H = 1920;
    const PAGE_MS = 10000;  // 1 ページの表示時間
    const INTRO_MS = 2600;  // 線が伸びる・数字が増えるアニメーションの長さ
    const MIN_SPAN_KM = 300; // 地図を寄せるときの最小の表示幅
    const EARTH_KM = 40075;

    const COLORS = {
        bg: '#f4f4f7',
        box: '#ffffff',
        text: '#16161d',
        sub: 'rgba(22, 22, 29, 0.6)',
        faint: 'rgba(22, 22, 29, 0.38)',
        accent: '#e8336d',
    };
    // 白地でも見分けやすいよう、線や点には時期の色を濃くしたものを使う
    const ERA_DRAW_COLORS = { u1: '#0a8fd6', u2: '#22a04b', u3: '#8a4dff' };
    // 都道府県の塗り分け (線が主役なので塗りは淡く)
    const PREF_STYLES = {
        stay: { label: '泊まった', fill: '#ffd3df', swatch: '#ffb3c8' },
        visit: { label: '立ち寄った', fill: '#ffecc2', swatch: '#ffd98a' },
        pass: { label: '通っただけ', fill: '#e3e6f7', swatch: '#c9cff0' },
        none: { label: 'まだ', fill: '#eceef2', swatch: '#dfe2e8' },
        route: { label: '通った', fill: '#dceee2', swatch: '#c3e3cd' },
    };
    const FONT_JP = "'Zen Kaku Gothic New', 'Hiragino Sans', 'Noto Sans JP', sans-serif";
    const FONT_NUM = "'Outfit', 'Zen Kaku Gothic New', 'Hiragino Sans', sans-serif";
    const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

    const canvas = document.getElementById('story-canvas');
    const ctx = canvas.getContext('2d');
    const progressEl = document.getElementById('story-progress');
    const loadingEl = document.getElementById('story-loading');
    const loadingText = document.getElementById('story-loading-text');
    const pauseButton = document.getElementById('pause-button');
    const toastEl = document.getElementById('toast');
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // ---------- 小さな道具 ----------
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const easeOut = (t) => 1 - (1 - clamp(t, 0, 1)) ** 3;
    const fmt = (v, digits = 0) => v.toLocaleString('ja-JP', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    const font = (weight, size, family = FONT_JP) => `${weight} ${size}px ${family}`;
    const eraColor = (data, code) => ERA_DRAW_COLORS[code] || (data.eras.find(e => e.code === code) || {}).color || COLORS.accent;
    const shortRegion = (name) => (name === '北海道' ? name : name.replace(/[都府県]$/, ''));

    function parseYmd(ymd) {
        const [y, m, d] = ymd.split('-').map(Number);
        return { y, m, d, weekday: WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] };
    }

    const jstParts = (t) => {
        const d = new Date(t + 9 * 3600e3);
        return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
    };


    function roundRect(c, x, y, w, h, r) {
        c.beginPath();
        c.moveTo(x + r, y);
        c.arcTo(x + w, y, x + w, y + h, r);
        c.arcTo(x + w, y + h, x, y + h, r);
        c.arcTo(x, y + h, x, y, r);
        c.arcTo(x, y, x + w, y, r);
        c.closePath();
    }

    // 幅に収まるまで文字を小さくして描く
    function fitText(c, text, x, y, maxWidth, weight, size, family = FONT_JP, minSize = 18) {
        let s = size;
        c.font = font(weight, s, family);
        while (s > minSize && c.measureText(text).width > maxWidth) {
            s -= 2;
            c.font = font(weight, s, family);
        }
        c.fillText(text, x, y);
        return s;
    }

    // ---------- 地図 ----------
    // 沖縄県は日本海側の左上に枠で囲んで寄せる (全国地図の慣例)
    const OKINAWA = '沖縄県';
    const OKINAWA_SHIFT = [6.6, 16.2];
    const JAPAN_BOUNDS = { minLon: 128.6, maxLon: 146.0, minLat: 30.2, maxLat: 45.6 };

    let regions = []; // [{ name, rings: [[[lon, lat], ...], ...] }]

    function prepareRegions(geojson) {
        regions = geojson.features.filter(f => f.geometry).map(f => {
            const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
            // 穴は描画に影響しない程度なので外周だけ使う
            return { name: f.properties.nam_ja || f.properties.name, rings: polys.map(p => p[0]).filter(Boolean) };
        });
    }

    function makeProjection(bounds, rect) {
        const kx = Math.cos(((bounds.minLat + bounds.maxLat) / 2) * Math.PI / 180);
        const spanX = (bounds.maxLon - bounds.minLon) * kx;
        const spanY = bounds.maxLat - bounds.minLat;
        const s = Math.min(rect.w / spanX, rect.h / spanY);
        const ox = rect.x + (rect.w - spanX * s) / 2;
        const oy = rect.y + (rect.h - spanY * s) / 2;
        const project = (lon, lat) => [ox + (lon - bounds.minLon) * kx * s, oy + (bounds.maxLat - lat) * s];
        project.scale = s;
        project.rect = rect;
        return project;
    }

    // 指定範囲を、最小の表示幅を保ちながら rect の縦横比に合わせて広げる
    function boundsAround(points, rect, paddingRatio = 0.12) {
        let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
        points.forEach(([lon, lat]) => {
            minLon = Math.min(minLon, lon); maxLon = Math.max(maxLon, lon);
            minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
        });
        const midLat = (minLat + maxLat) / 2;
        const midLon = (minLon + maxLon) / 2;
        const kx = Math.cos(midLat * Math.PI / 180);
        const kmPerDegLat = 111.2;
        let wKm = (maxLon - minLon) * kx * kmPerDegLat * (1 + paddingRatio * 2);
        let hKm = (maxLat - minLat) * kmPerDegLat * (1 + paddingRatio * 2);
        wKm = Math.max(wKm, MIN_SPAN_KM);
        hKm = Math.max(hKm, MIN_SPAN_KM);
        const aspect = rect.w / rect.h;
        if (wKm / hKm < aspect) wKm = hKm * aspect; else hKm = wKm / aspect;
        const dLon = wKm / (kx * kmPerDegLat) / 2;
        const dLat = hKm / kmPerDegLat / 2;
        return { minLon: midLon - dLon, maxLon: midLon + dLon, minLat: midLat - dLat, maxLat: midLat + dLat };
    }

    function regionPath(region, project, inset) {
        const path = new Path2D();
        const shift = inset && region.name === OKINAWA ? OKINAWA_SHIFT : [0, 0];
        region.rings.forEach(ring => {
            ring.forEach(([lon, lat], i) => {
                const [x, y] = project(lon + shift[0], lat + shift[1]);
                if (i === 0) path.moveTo(x, y); else path.lineTo(x, y);
            });
            path.closePath();
        });
        return path;
    }

    // ページごとに投影が変わるので、県の Path2D は投影ごとに作って使い回す
    const pathCache = new WeakMap();
    function regionPaths(project, inset) {
        let cached = pathCache.get(project);
        if (!cached) {
            cached = regions.map(region => ({ name: region.name, path: regionPath(region, project, inset) }));
            pathCache.set(project, cached);
        }
        return cached;
    }

    function drawBaseMap(c, project, { inset = false, statusOf = () => 'none', highlight = null } = {}) {
        const paths = regionPaths(project, inset);
        const styleOf = (name) => (highlight
            ? (highlight.has(name) ? PREF_STYLES.route : PREF_STYLES.none)
            : (PREF_STYLES[statusOf(name)] || PREF_STYLES.none));
        c.save();
        c.lineJoin = 'round';
        paths.forEach(({ name, path }) => {
            c.fillStyle = styleOf(name).fill;
            c.fill(path);
        });
        // 県境は白い細線 (塗りの差だけで県が分かるようにする)
        c.lineWidth = 1.6;
        c.strokeStyle = '#ffffff';
        paths.forEach(({ path }) => c.stroke(path));
        if (inset) drawOkinawaFrame(c, project);
        c.restore();
    }

    function drawOkinawaFrame(c, project) {
        const okinawa = regions.find(r => r.name === OKINAWA);
        if (!okinawa) return;
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        okinawa.rings.forEach(ring => ring.forEach(([lon, lat]) => {
            const [x, y] = project(lon + OKINAWA_SHIFT[0], lat + OKINAWA_SHIFT[1]);
            minX = Math.min(minX, x); maxX = Math.max(maxX, x);
            minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        }));
        const pad = 14;
        c.strokeStyle = 'rgba(20, 20, 40, 0.18)';
        c.lineWidth = 2;
        c.setLineDash([8, 8]);
        roundRect(c, minX - pad, minY - pad, maxX - minX + pad * 2, maxY - minY + pad * 2, 12);
        c.stroke();
        c.setLineDash([]);
    }

    // 地図の枠の外 (小笠原の島々や海外への弧) が他の要素に重ならないよう切り取る
    function clipToMap(c, rect, radius = 36) {
        roundRect(c, rect.x, rect.y, rect.w, rect.h, radius);
        c.clip();
    }

    // 線を描く。白い縁取りを下に敷いて、重なった線や塗りの上でも見分けられるようにする。
    // progress (0〜1) で全体のどこまで描くかを決める
    function drawRouteLines(c, project, items, progress, width = 3) {
        const total = items.reduce((sum, item) => sum + item.line.length, 0);
        let budget = total * clamp(progress, 0, 1);
        const paths = [];
        for (const { line, color } of items) {
            if (budget < 2) break;
            const count = Math.min(line.length, Math.floor(budget));
            budget -= line.length;
            const path = new Path2D();
            for (let i = 0; i < count; i++) {
                const [x, y] = project(line[i][0], line[i][1]);
                if (i === 0) path.moveTo(x, y); else path.lineTo(x, y);
            }
            paths.push({ path, color });
        }
        c.save();
        c.lineCap = 'round';
        c.lineJoin = 'round';
        // 線ごとに「縁取り → 色」の順で描くと、後の時期の線が前の線の上にくっきり乗る
        paths.forEach(({ path, color }) => {
            c.strokeStyle = '#ffffff';
            c.lineWidth = width + 4;
            c.stroke(path);
            c.strokeStyle = color;
            c.lineWidth = width;
            c.stroke(path);
        });
        c.restore();
    }

    function drawFlightArcs(c, project, arcs, data, progress) {
        c.save();
        c.setLineDash([10, 10]);
        c.lineCap = 'round';
        c.lineWidth = 3;
        c.lineWidth = 2.2;
        c.globalAlpha = 0.55 * easeOut(progress);
        const inView = ([lon, lat]) => lon >= JAPAN_BOUNDS.minLon && lon <= JAPAN_BOUNDS.maxLon
            && lat >= JAPAN_BOUNDS.minLat && lat <= JAPAN_BOUNDS.maxLat;
        // 海外への便は地図の外へ伸びて凡例に重なるので描かない (海外の泊数は 3 枚目に出す)
        arcs.filter(arc => inView(arc.from) && inView(arc.to)).forEach(arc => {
            const [x1, y1] = project(arc.from[0], arc.from[1]);
            const [x2, y2] = project(arc.to[0], arc.to[1]);
            const mx = (x1 + x2) / 2;
            const my = (y1 + y2) / 2;
            const len = Math.hypot(x2 - x1, y2 - y1);
            // 進行方向に対して左へ膨らませる
            const nx = -(y2 - y1) / (len || 1);
            const ny = (x2 - x1) / (len || 1);
            c.strokeStyle = eraColor(data, arc.era);
            c.beginPath();
            c.moveTo(x1, y1);
            c.quadraticCurveTo(mx + nx * len * 0.18, my + ny * len * 0.18, x2, y2);
            c.stroke();
        });
        c.restore();
    }

    // ---------- 共通の飾り ----------
    function drawBackground(c, tints) {
        c.fillStyle = COLORS.bg;
        c.fillRect(0, 0, W, H);
        // ごく淡い色のにじみ
        tints.forEach(([x, y, r, color]) => {
            const g = c.createRadialGradient(x, y, 0, x, y, r);
            g.addColorStop(0, color);
            g.addColorStop(1, 'rgba(255, 255, 255, 0)');
            c.fillStyle = g;
            c.fillRect(0, 0, W, H);
        });
    }

    // 線のない箱 (数字や地図を載せる台)
    function drawBox(c, x, y, w, h, fill = COLORS.box) {
        c.save();
        c.shadowColor = 'rgba(30, 30, 60, 0.07)';
        c.shadowBlur = 30;
        c.shadowOffsetY = 8;
        roundRect(c, x, y, w, h, 36);
        c.fillStyle = fill;
        c.fill();
        c.restore();
    }

    function drawKicker(c, text, y) {
        c.fillStyle = COLORS.sub;
        c.font = font(600, 26, FONT_NUM);
        c.textAlign = 'center';
        c.textBaseline = 'alphabetic';
        if ('letterSpacing' in c) c.letterSpacing = '6px';
        c.fillText(text, W / 2, y);
        if ('letterSpacing' in c) c.letterSpacing = '0px';
    }

    // 黒い札に白で見出しを書く
    function drawTitleBadge(c, text, y, tilt = -0.02) {
        c.save();
        c.font = font(900, 62);
        const w = Math.min(W - 120, c.measureText(text).width + 110);
        const h = 112;
        c.translate(W / 2, y + h / 2);
        c.rotate(tilt);
        roundRect(c, -w / 2, -h / 2, w, h, h / 2);
        c.fillStyle = COLORS.text;
        c.fill();
        c.fillStyle = '#ffffff';
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        fitText(c, text, 0, 4, w - 70, 900, 62);
        c.restore();
    }

    function drawFooter(c) {
        c.textAlign = 'center';
        c.textBaseline = 'alphabetic';
        c.fillStyle = COLORS.faint;
        c.font = font(700, 24);
        c.fillText('キセキ・カサネテ  ·  RECAP', W / 2, H - 40);
    }

    function drawSwatch(c, x, y, label, color, size = 24) {
        c.font = font(700, size);
        roundRect(c, x, y - size * 0.45, size * 0.9, size * 0.9, 6);
        c.fillStyle = color;
        c.fill();
        c.fillStyle = COLORS.sub;
        c.textAlign = 'left';
        c.textBaseline = 'middle';
        c.fillText(label, x + size * 0.9 + 10, y + 1);
        return size * 0.9 + 10 + c.measureText(label).width;
    }

    function drawSwatchRow(c, items, y, { left = null, right = null, gap = 30, size = 24 } = {}) {
        c.font = font(700, size);
        const widths = items.map(item => size * 0.9 + 10 + c.measureText(item.label).width);
        const total = widths.reduce((a, b) => a + b, 0) + gap * (items.length - 1);
        let x = left !== null ? left : right !== null ? right - total : (W - total) / 2;
        items.forEach((item, i) => {
            drawSwatch(c, x, y, item.label, item.color, size);
            x += widths[i] + gap;
        });
    }

    // 箱の中に「ラベル / 大きな数字 + 単位」を描く
    function drawStatBox(c, x, y, w, h, label, value, unit, { fill = COLORS.box, valueColor = COLORS.text } = {}) {
        drawBox(c, x, y, w, h, fill);
        c.textAlign = 'left';
        c.textBaseline = 'alphabetic';
        c.fillStyle = COLORS.sub;
        c.font = font(700, 26);
        c.fillText(label, x + 34, y + 56);
        c.font = font(800, 76, FONT_NUM);
        const vw = c.measureText(value).width;
        c.fillStyle = valueColor;
        c.fillText(value, x + 34, y + h - 36);
        if (unit) {
            c.fillStyle = COLORS.sub;
            c.font = font(700, 28);
            c.fillText(unit, x + 34 + vw + 10, y + h - 38);
        }
    }

    function bigNumber(c, text, x, y, size, color, align = 'left') {
        c.font = font(800, size, FONT_NUM);
        c.textAlign = align;
        c.textBaseline = 'alphabetic';
        c.fillStyle = color;
        c.fillText(text, x, y);
        return c.measureText(text).width;
    }

    // ---------- 1 枚目: 大学 3 年間の軌跡 ----------
    function makePage1(data) {
        const boxRect = { x: 40, y: 380, w: W - 80, h: 980 };
        const mapRect = { x: 60, y: 400, w: W - 120, h: 880 };
        const project = makeProjection(JAPAN_BOUNDS, mapRect);
        const eraOrder = data.eras.map(e => e.code);
        const lines = eraOrder.flatMap(code => data.track[code].map(line => ({ line, color: eraColor(data, code) })));
        const s = data.summary;
        const start = jstParts(data.period.start);
        const end = jstParts(data.period.end);
        const statusOf = (name) => data.prefectures[name] || 'none';

        return {
            label: `大学3年間の軌跡。総移動距離 ${fmt(s.totalKm)} km、訪れた都道府県 ${s.prefectureCount}、飛行機 ${s.flights} 回、外泊 ${s.awayNights} 泊`,
            draw(c, t) {
                const p = reducedMotion ? 1 : t / INTRO_MS;
                drawBackground(c, [[120, 300, 700, 'rgba(120, 180, 255, 0.18)'], [1000, 1700, 800, 'rgba(255, 140, 180, 0.16)']]);
                drawKicker(c, `${start.y}.${start.m} — ${end.y}.${end.m}`, 206);
                drawTitleBadge(c, '大学3年間の軌跡', 238);

                drawBox(c, boxRect.x, boxRect.y, boxRect.w, boxRect.h);
                c.save();
                clipToMap(c, boxRect);
                drawBaseMap(c, project, { inset: true, statusOf });
                drawFlightArcs(c, project, data.flightArcs, data, (p - 0.6) / 0.4);
                drawRouteLines(c, project, lines, p * 1.05, 3);
                c.restore();
                // 凡例: 線の色 (時期) と塗りの色 (訪れ方)
                // 凡例は地図の右下 (太平洋側の空いているところ) に置く
                drawSwatchRow(c, data.eras.map(era => ({ label: era.label, color: eraColor(data, era.code) })), 1222, { right: W - 80, size: 24, gap: 22 });
                const prefLegend = ['stay', 'visit', 'pass', 'none'].map(k => ({ label: PREF_STYLES[k].label, color: PREF_STYLES[k].swatch }));
                drawSwatchRow(c, prefLegend, 1276, { right: W - 80, size: 24, gap: 22 });

                // 総移動距離の箱
                const bx = 40, by = 1384, bw = W - 80, bh = 250;
                drawBox(c, bx, by, bw, bh);
                c.textAlign = 'left';
                c.textBaseline = 'alphabetic';
                c.fillStyle = COLORS.sub;
                c.font = font(700, 28);
                c.fillText('総移動距離', bx + 34, by + 58);
                c.textAlign = 'right';
                c.fillStyle = COLORS.accent;
                c.font = font(900, 30);
                c.fillText(`地球 ${fmt(s.totalKm / EARTH_KM, 1)} 周分`, bx + bw - 34, by + 58);
                const w = bigNumber(c, fmt(s.totalKm * easeOut(p)), bx + 30, by + 166, 116, COLORS.text);
                c.fillStyle = COLORS.sub;
                c.font = font(700, 42, FONT_NUM);
                c.textAlign = 'left';
                c.fillText('km', bx + 30 + w + 14, by + 166);
                // 時期ごとの割合
                const barX = bx + 34, barY = by + 192, barW = bw - 68, barH = 20;
                roundRect(c, barX, barY, barW, barH, barH / 2);
                c.fillStyle = '#eceef3';
                c.fill();
                c.save();
                roundRect(c, barX, barY, barW, barH, barH / 2);
                c.clip();
                let x = barX;
                data.eras.forEach(era => {
                    const ew = barW * (era.km / s.totalKm) * easeOut((p - 0.2) / 0.8);
                    c.fillStyle = eraColor(data, era.code);
                    c.fillRect(x, barY, ew, barH);
                    x += ew;
                });
                c.restore();
                c.font = font(700, 22);
                c.textBaseline = 'alphabetic';
                let lx = barX;
                data.eras.forEach(era => {
                    const share = Math.round((era.km / s.totalKm) * 100);
                    c.textAlign = 'left';
                    c.fillStyle = COLORS.sub;
                    const label = `${era.label} ${fmt(era.km)}km (${share}%)`;
                    c.fillText(label, lx, by + 240);
                    lx += c.measureText(label).width + 28;
                });

                // 小さな数字 3 つ
                const gap = 20, sw = (W - 80 - gap * 2) / 3, sy = 1660, sh = 190;
                drawStatBox(c, 40, sy, sw, sh, '都道府県', `${s.prefectureCount}`, `/ ${s.prefectureTotal}`);
                drawStatBox(c, 40 + sw + gap, sy, sw, sh, '飛行機', `${s.flights}`, '回');
                drawStatBox(c, 40 + (sw + gap) * 2, sy, sw, sh, '外泊', `${s.awayNights}`, '泊');
                drawFooter(c);
            },
        };
    }

    // ---------- 2 枚目: 2026 年でいちばん動いた日 (陸路) ----------
    function makePage2(data) {
        const day = data.bestDay;
        if (!day) return null;
        const mapRect = { x: 40, y: 630, w: W - 80, h: 650 };
        const routePoints = day.route.flat();
        const project = makeProjection(boundsAround(routePoints, mapRect), mapRect);
        const color = eraColor(data, day.era);
        const lines = day.route.map(line => ({ line, color }));
        const passed = new Set(day.regions);
        const { y, m, d, weekday } = parseYmd(day.date);
        const routeLabel = day.startRegion && day.endRegion && day.startRegion !== day.endRegion
            ? `${shortRegion(day.startRegion)} → ${shortRegion(day.endRegion)}`
            : (day.startRegion ? shortRegion(day.startRegion) : '');
        const first = routePoints[0];
        const last = routePoints[routePoints.length - 1];

        return {
            label: `${y}年でいちばん動いた日は ${m}月${d}日。陸路だけで ${fmt(day.km)} km、${routeLabel}`,
            draw(c, t) {
                const p = reducedMotion ? 1 : t / INTRO_MS;
                drawBackground(c, [[980, 300, 700, 'rgba(120, 220, 150, 0.18)'], [100, 1600, 800, 'rgba(120, 180, 255, 0.16)']]);
                drawKicker(c, `${y}  ·  BY LAND`, 206);
                drawTitleBadge(c, `${y}年 いちばん動いた日`, 238, 0.015);

                // 日付と距離の箱
                const hx = 40, hy = 380, hw = W - 80, hh = 230;
                drawBox(c, hx, hy, hw, hh);
                c.textAlign = 'left';
                c.textBaseline = 'alphabetic';
                c.fillStyle = COLORS.text;
                c.font = font(900, 46);
                c.fillText(`${m}月${d}日（${weekday}）`, hx + 34, hy + 72);
                c.fillStyle = COLORS.sub;
                c.font = font(700, 28);
                c.fillText(`陸路だけで ${routeLabel}`, hx + 34, hy + 122);
                const w = bigNumber(c, fmt(day.km * easeOut(p)), hx + hw - 104, hy + 196, 128, color, 'right');
                c.fillStyle = COLORS.sub;
                c.font = font(700, 44, FONT_NUM);
                c.textAlign = 'right';
                c.fillText('km', hx + hw - 34, hy + 196);
                void w;

                // 地図
                drawBox(c, mapRect.x, mapRect.y, mapRect.w, mapRect.h);
                c.save();
                clipToMap(c, mapRect);
                drawBaseMap(c, project, { highlight: passed });
                drawRouteLines(c, project, lines, p * 1.02, 7);
                if (p >= 1 && first && last) {
                    [[first, '出発'], [last, '到着']].forEach(([pt, label]) => {
                        const [px, py] = project(pt[0], pt[1]);
                        c.beginPath();
                        c.arc(px, py, 13, 0, Math.PI * 2);
                        c.fillStyle = '#fff';
                        c.fill();
                        c.lineWidth = 6;
                        c.strokeStyle = color;
                        c.stroke();
                        c.font = font(900, 26);
                        c.textAlign = 'center';
                        c.textBaseline = 'alphabetic';
                        c.lineWidth = 8;
                        c.strokeStyle = '#ffffff';
                        c.strokeText(label, px, py - 26);
                        c.fillStyle = COLORS.text;
                        c.fillText(label, px, py - 26);
                    });
                }
                c.restore();

                // 通った都道府県の箱
                const ry = 1300, rh = 190;
                drawBox(c, 40, ry, W - 80, rh);
                c.textAlign = 'left';
                c.textBaseline = 'alphabetic';
                c.fillStyle = COLORS.sub;
                c.font = font(700, 26);
                c.fillText('通った都道府県', 74, ry + 54);
                c.textAlign = 'right';
                c.fillStyle = COLORS.text;
                c.font = font(800, 40, FONT_NUM);
                c.fillText(`${day.regions.length}`, W - 74, ry + 58);
                c.textAlign = 'left';
                c.fillStyle = COLORS.text;
                c.font = font(700, 30);
                wrapText(c, day.regions.map(shortRegion).join(' › '), 74, ry + 112, W - 148, 44, 2);

                // ほかの日の箱
                const ly = 1510, lh = 350;
                drawBox(c, 40, ly, W - 80, lh);
                c.textAlign = 'left';
                c.fillStyle = COLORS.sub;
                c.font = font(700, 26);
                c.fillText('ほかの日', 74, ly + 54);
                c.textAlign = 'right';
                c.fillText(`1日平均 ${fmt(day.averageKm, 1)} km`, W - 74, ly + 54);
                day.ranking.slice(1, 5).forEach((r, i) => {
                    const rowY = ly + 120 + i * 62;
                    const rd = parseYmd(r.date);
                    c.globalAlpha = reducedMotion ? 1 : clamp((t - INTRO_MS * 0.5 - i * 150) / 400, 0, 1);
                    if (i > 0) {
                        c.fillStyle = '#eef0f4';
                        c.fillRect(74, rowY - 44, W - 148, 2);
                    }
                    c.textAlign = 'left';
                    c.fillStyle = COLORS.faint;
                    c.font = font(800, 30, FONT_NUM);
                    c.fillText(`${i + 2}`, 74, rowY);
                    c.fillStyle = COLORS.text;
                    c.font = font(700, 28);
                    c.fillText(`${rd.m}/${rd.d}（${rd.weekday}）`, 120, rowY);
                    c.fillStyle = COLORS.sub;
                    c.fillText(r.startRegion && r.endRegion ? `${shortRegion(r.startRegion)} → ${shortRegion(r.endRegion)}` : '', 340, rowY);
                    c.textAlign = 'right';
                    c.fillStyle = COLORS.text;
                    c.font = font(800, 30, FONT_NUM);
                    c.fillText(`${fmt(r.km)} km`, W - 74, rowY);
                    c.globalAlpha = 1;
                });
                drawFooter(c);
            },
        };
    }

    function wrapText(c, text, x, y, maxWidth, lineHeight, maxLines) {
        const parts = text.split(' ');
        let line = '';
        let lineCount = 0;
        for (let i = 0; i < parts.length; i++) {
            const next = line ? `${line} ${parts[i]}` : parts[i];
            if (c.measureText(next).width > maxWidth && line) {
                if (lineCount === maxLines - 1) {
                    c.fillText(`${line} …`, x, y + lineCount * lineHeight);
                    return;
                }
                c.fillText(line, x, y + lineCount * lineHeight);
                lineCount++;
                line = parts[i];
            } else line = next;
        }
        if (line) c.fillText(line, x, y + lineCount * lineHeight);
    }

    // ---------- 3 枚目: 泊まった場所 ----------
    function makePage3(data) {
        const mapRect = { x: 40, y: 600, w: W - 80, h: 840 };
        const project = makeProjection(JAPAN_BOUNDS, { x: 60, y: 610, w: W - 120, h: 760 });
        const stays = data.stays;
        const domestic = stays.cells.filter(cell => !cell.overseas).sort((a, b) => b.nights - a.nights);
        const overseas = data.summary.overseas.filter(o => o.nights > 0);
        const maxNights = Math.max(...domestic.map(cell => cell.nights), 1);
        const statusOf = (name) => (data.prefectures[name] === 'stay' ? 'stay' : 'none');

        return {
            label: `泊まった場所。自宅以外で ${stays.nights} 泊、${data.summary.stayedPrefectureCount} 都道府県`,
            draw(c, t) {
                const p = reducedMotion ? 1 : t / INTRO_MS;
                drawBackground(c, [[100, 300, 700, 'rgba(255, 140, 180, 0.16)'], [1000, 1500, 800, 'rgba(160, 130, 255, 0.16)']]);
                drawKicker(c, 'WHERE I SLEPT', 206);
                drawTitleBadge(c, '泊まった場所', 238, -0.015);

                // 数字の箱 2 つ
                const gap = 20, bw = (W - 80 - gap) / 2, by = 380, bh = 190;
                drawStatBox(c, 40, by, bw, bh, '自宅以外で', fmt(Math.round(stays.nights * easeOut(p))), '泊', { valueColor: COLORS.accent });
                drawStatBox(c, 40 + bw + gap, by, bw, bh, '泊まった都道府県', `${data.summary.stayedPrefectureCount}`,
                    overseas.length ? `+ 海外${overseas.length}` : '');

                drawBox(c, mapRect.x, mapRect.y, mapRect.w, mapRect.h);
                c.save();
                clipToMap(c, mapRect);
                drawBaseMap(c, project, { inset: true, statusOf });
                // 大きな点から先に描き、小さな点を上に重ねる (小さな点が隠れないように)
                const shown = Math.ceil(domestic.length * easeOut(p));
                for (let i = 0; i < shown; i++) {
                    const cell = domestic[i];
                    const [x, y] = project(cell.lon, cell.lat);
                    const r = 7 + 22 * Math.sqrt(cell.nights / maxNights);
                    c.beginPath();
                    c.arc(x, y, r, 0, Math.PI * 2);
                    c.globalAlpha = 0.85;
                    c.fillStyle = eraColor(data, cell.era);
                    c.fill();
                    c.globalAlpha = 1;
                    c.lineWidth = 3;
                    c.strokeStyle = '#ffffff';
                    c.stroke();
                }
                c.restore();
                drawSwatchRow(c, data.eras.map(era => ({ label: era.label, color: eraColor(data, era.code) })), 1400, { left: 80, size: 24, gap: 24 });
                c.textAlign = 'right';
                c.textBaseline = 'middle';
                c.fillStyle = COLORS.faint;
                c.font = font(700, 24);
                c.fillText('点の大きさ = 泊数', W - 80, 1401);

                // 都道府県ランキングの箱
                const ly = 1460, lh = 400;
                drawBox(c, 40, ly, W - 80, lh);
                c.textAlign = 'left';
                c.textBaseline = 'alphabetic';
                c.fillStyle = COLORS.sub;
                c.font = font(700, 26);
                c.fillText('よく泊まった都道府県', 74, ly + 54);
                const top = stays.topRegions.slice(0, 5);
                const maxTop = Math.max(...top.map(r => r.nights), 1);
                top.forEach((r, i) => {
                    const rowY = ly + 120 + i * 60;
                    const appear = reducedMotion ? 1 : clamp((t - INTRO_MS * 0.4 - i * 140) / 500, 0, 1);
                    c.globalAlpha = appear;
                    c.textAlign = 'left';
                    c.fillStyle = i === 0 ? COLORS.accent : COLORS.faint;
                    c.font = font(800, 32, FONT_NUM);
                    c.fillText(`${i + 1}`, 74, rowY);
                    c.fillStyle = COLORS.text;
                    c.font = font(700, 30);
                    c.fillText(r.name, 120, rowY);
                    const barX = 300, barMax = W - 300 - 190;
                    roundRect(c, barX, rowY - 22, barMax, 18, 9);
                    c.fillStyle = '#eef0f4';
                    c.fill();
                    roundRect(c, barX, rowY - 22, Math.max(18, barMax * (r.nights / maxTop) * easeOut(appear)), 18, 9);
                    c.fillStyle = i === 0 ? COLORS.accent : '#b9bfcc';
                    c.fill();
                    c.textAlign = 'right';
                    c.fillStyle = COLORS.text;
                    c.font = font(800, 32, FONT_NUM);
                    c.fillText(`${r.nights}`, W - 112, rowY);
                    c.fillStyle = COLORS.sub;
                    c.font = font(700, 26);
                    c.fillText('泊', W - 74, rowY);
                    c.globalAlpha = 1;
                });
                drawFooter(c);
            },
        };
    }

    // ---------- ストーリーの再生 ----------
    let pages = [];
    let pageIndex = 0;
    let pageStartedAt = 0;
    let pausedAt = null;     // 一時停止した時刻 (null なら再生中)
    let userPaused = false;  // ボタンで止めたか (押している間だけ止めるのとは別)
    let rafId = 0;

    function buildProgressBars() {
        progressEl.innerHTML = pages.map(() => '<span><i></i></span>').join('');
    }

    function updateProgressBars(elapsed) {
        [...progressEl.children].forEach((bar, i) => {
            const fill = i < pageIndex ? 1 : i > pageIndex ? 0 : clamp(elapsed / PAGE_MS, 0, 1);
            bar.firstChild.style.width = `${fill * 100}%`;
        });
    }

    function elapsedNow(now = performance.now()) {
        return (pausedAt ?? now) - pageStartedAt;
    }

    function goTo(index) {
        if (index < 0) index = 0;
        if (index >= pages.length) {
            // 最後まで見たら最後のページで止める
            index = pages.length - 1;
            pageStartedAt = performance.now() - PAGE_MS;
            setPaused(true, true);
            render();
            return;
        }
        pageIndex = index;
        pageStartedAt = performance.now();
        if (pausedAt !== null) pausedAt = pageStartedAt;
        canvas.setAttribute('aria-label', pages[pageIndex].label);
        render();
    }

    function setPaused(paused, fromUser = false) {
        const now = performance.now();
        if (paused && pausedAt === null) pausedAt = now;
        if (!paused && pausedAt !== null) {
            pageStartedAt += now - pausedAt;
            pausedAt = null;
        }
        if (fromUser) {
            userPaused = paused;
            pauseButton.classList.toggle('paused', paused);
            pauseButton.setAttribute('aria-label', paused ? '再生' : '一時停止');
        }
    }

    function render() {
        const elapsed = elapsedNow();
        pages[pageIndex].draw(ctx, Math.min(elapsed, PAGE_MS));
        updateProgressBars(elapsed);
    }

    function tick() {
        rafId = requestAnimationFrame(tick);
        if (!pages.length) return;
        if (pausedAt === null && elapsedNow() >= PAGE_MS) {
            goTo(pageIndex + 1);
            return;
        }
        render();
    }

    // ---------- 操作 ----------
    // 押している間は止め、短く押したら前後のページへ (Instagram のストーリーと同じ)
    let holdTimer = 0;
    let held = false;

    function bindTapZone(el, step) {
        el.addEventListener('pointerdown', () => {
            held = false;
            clearTimeout(holdTimer);
            holdTimer = setTimeout(() => {
                held = true;
                if (!userPaused) setPaused(true);
            }, 220);
        });
        const release = () => {
            clearTimeout(holdTimer);
            if (held && !userPaused) setPaused(false);
        };
        el.addEventListener('pointerup', release);
        el.addEventListener('pointercancel', release);
        el.addEventListener('pointerleave', release);
        el.addEventListener('click', () => {
            if (held) { held = false; return; }
            if (userPaused && pageIndex === pages.length - 1 && step > 0) return;
            goTo(pageIndex + step);
        });
        el.addEventListener('contextmenu', (event) => event.preventDefault());
    }
    bindTapZone(document.getElementById('tap-prev'), -1);
    bindTapZone(document.getElementById('tap-next'), 1);

    pauseButton.addEventListener('click', () => {
        // 最後まで再生し終えていたら最初から
        if (userPaused && pageIndex === pages.length - 1 && elapsedNow() >= PAGE_MS) {
            setPaused(false, true);
            goTo(0);
            return;
        }
        setPaused(!userPaused, true);
    });

    document.addEventListener('keydown', (event) => {
        if (!pages.length) return;
        if (event.key === 'ArrowRight') goTo(pageIndex + 1);
        else if (event.key === 'ArrowLeft') goTo(pageIndex - 1);
        else if (event.key === ' ') { event.preventDefault(); pauseButton.click(); }
        else if (event.key === 'Escape') window.location.href = './';
    });

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) setPaused(true);
        else if (!userPaused) setPaused(false);
    });

    // ---------- 保存と共有 ----------
    function showToast(text) {
        toastEl.textContent = text;
        toastEl.classList.add('visible');
        clearTimeout(showToast.timer);
        showToast.timer = setTimeout(() => toastEl.classList.remove('visible'), 2200);
    }

    // アニメーションが終わった状態のページを画像にする
    function renderPageImage(index) {
        const off = document.createElement('canvas');
        off.width = W;
        off.height = H;
        pages[index].draw(off.getContext('2d'), PAGE_MS);
        return new Promise(resolve => off.toBlob(resolve, 'image/png'));
    }

    const fileName = (index) => `kiseki-recap-${index + 1}.png`;

    function download(blob, name) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function shareOrSave(preferShare) {
        if (!pages.length) return;
        const index = pageIndex;
        const blob = await renderPageImage(index);
        if (!blob) { showToast('画像を作れませんでした'); return; }
        const file = new File([blob], fileName(index), { type: 'image/png' });
        // スマホでは共有シートから「画像を保存」やストーリーへの投稿ができる
        if (navigator.canShare && navigator.canShare({ files: [file] }) && (preferShare || /iPhone|iPad|Android/i.test(navigator.userAgent))) {
            try {
                await navigator.share({ files: [file], title: 'キセキ・カサネテ RECAP' });
                return;
            } catch (error) {
                if (error && error.name === 'AbortError') return;
            }
        }
        if (preferShare && navigator.share) {
            try {
                await navigator.share({ title: 'キセキ・カサネテ RECAP', url: window.location.href });
                return;
            } catch (error) {
                if (error && error.name === 'AbortError') return;
            }
        }
        download(blob, fileName(index));
        showToast('画像を保存しました');
    }

    document.getElementById('save-button').addEventListener('click', () => shareOrSave(false));
    document.getElementById('share-button').addEventListener('click', () => shareOrSave(true));

    // ---------- 起動 ----------
    async function waitForFonts() {
        if (!document.fonts || !document.fonts.load) return;
        const loads = [
            `500 20px 'Zen Kaku Gothic New'`, `700 20px 'Zen Kaku Gothic New'`, `900 20px 'Zen Kaku Gothic New'`,
            `600 20px 'Outfit'`, `800 20px 'Outfit'`,
        ].map(f => document.fonts.load(f, 'あ1'));
        // フォントが取れなくても端末のフォントで続ける
        await Promise.race([Promise.allSettled(loads), new Promise(resolve => setTimeout(resolve, 3000))]);
    }

    async function boot() {
        try {
            const [recap, japan] = await Promise.all([
                fetch('data/recap.json').then(r => { if (!r.ok) throw new Error(`recap.json: HTTP ${r.status}`); return r.json(); }),
                fetch('data/japan-prefectures.json').then(r => { if (!r.ok) throw new Error(`japan-prefectures.json: HTTP ${r.status}`); return r.json(); }),
                waitForFonts(),
            ]);
            prepareRegions(japan);
            pages = [makePage1(recap), makePage2(recap), makePage3(recap)].filter(Boolean);
            buildProgressBars();
            const start = Number(new URLSearchParams(window.location.search).get('page')) - 1;
            goTo(Number.isInteger(start) && start > 0 ? Math.min(start, pages.length - 1) : 0);
            loadingEl.classList.add('hidden');
            tick();
        } catch (error) {
            console.error(error);
            loadingText.textContent = `読み込みに失敗しました: ${error.message || error}`;
        }
    }

    boot();
})();
