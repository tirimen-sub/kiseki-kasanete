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
        bg: '#07060f',
        text: '#ffffff',
        sub: 'rgba(255, 255, 255, 0.66)',
        faint: 'rgba(255, 255, 255, 0.4)',
        accent: '#ff5c8a',
        gold: '#ffd166',
    };
    // 都道府県の塗り分け
    const PREF_STYLES = {
        stay: { label: '泊まった', fill: 'rgba(255, 92, 138, 0.62)', stroke: 'rgba(255, 170, 196, 0.9)' },
        visit: { label: '立ち寄った', fill: 'rgba(255, 209, 102, 0.42)', stroke: 'rgba(255, 224, 150, 0.8)' },
        pass: { label: '通っただけ', fill: 'rgba(148, 163, 255, 0.24)', stroke: 'rgba(180, 190, 255, 0.55)' },
        none: { label: 'まだ', fill: 'rgba(255, 255, 255, 0.06)', stroke: 'rgba(255, 255, 255, 0.2)' },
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
    const eraColor = (data, code) => (data.eras.find(e => e.code === code) || {}).color || COLORS.accent;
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
        c.save();
        c.lineJoin = 'round';
        paths.forEach(({ name, path }) => {
            const style = PREF_STYLES[statusOf(name)] || PREF_STYLES.none;
            c.fillStyle = highlight && highlight.has(name) ? 'rgba(255, 255, 255, 0.16)' : style.fill;
            c.fill(path);
        });
        c.lineWidth = 1.4;
        paths.forEach(({ name, path }) => {
            const style = PREF_STYLES[statusOf(name)] || PREF_STYLES.none;
            c.strokeStyle = highlight && highlight.has(name) ? 'rgba(255, 255, 255, 0.5)' : style.stroke;
            c.stroke(path);
        });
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
        c.strokeStyle = 'rgba(255, 255, 255, 0.22)';
        c.lineWidth = 2;
        c.setLineDash([8, 8]);
        roundRect(c, minX - pad, minY - pad, maxX - minX + pad * 2, maxY - minY + pad * 2, 12);
        c.stroke();
        c.setLineDash([]);
    }

    // 地図の枠の外 (小笠原の島々や海外への弧) が下の文字に重ならないよう切り取る
    function clipToMap(c, rect) {
        c.beginPath();
        c.rect(rect.x - 30, rect.y - 20, rect.w + 60, rect.h + 20);
        c.clip();
    }

    // 線を光らせて描く。progress (0〜1) で全体のどこまで描くかを決める
    function drawGlowLines(c, project, items, progress, width = 3) {
        const total = items.reduce((sum, item) => sum + item.line.length, 0);
        let budget = total * clamp(progress, 0, 1);
        c.save();
        c.lineCap = 'round';
        c.lineJoin = 'round';
        c.globalCompositeOperation = 'lighter';
        for (const { line, color } of items) {
            if (budget < 2) break;
            const count = Math.min(line.length, Math.floor(budget));
            budget -= line.length;
            const path = new Path2D();
            for (let i = 0; i < count; i++) {
                const [x, y] = project(line[i][0], line[i][1]);
                if (i === 0) path.moveTo(x, y); else path.lineTo(x, y);
            }
            c.strokeStyle = color;
            c.globalAlpha = 0.28;
            c.lineWidth = width * 3.2;
            c.stroke(path);
            c.globalAlpha = 0.95;
            c.lineWidth = width;
            c.stroke(path);
        }
        c.restore();
    }

    function drawFlightArcs(c, project, arcs, data, progress) {
        c.save();
        c.globalCompositeOperation = 'lighter';
        c.setLineDash([10, 12]);
        c.lineWidth = 2.4;
        c.globalAlpha = 0.75 * easeOut(progress);
        arcs.forEach(arc => {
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
    function drawBackground(c, glows) {
        c.fillStyle = COLORS.bg;
        c.fillRect(0, 0, W, H);
        glows.forEach(([x, y, r, color, alpha]) => {
            const g = c.createRadialGradient(x, y, 0, x, y, r);
            g.addColorStop(0, color);
            g.addColorStop(1, 'rgba(0, 0, 0, 0)');
            c.globalAlpha = alpha;
            c.fillStyle = g;
            c.fillRect(0, 0, W, H);
        });
        c.globalAlpha = 1;
        // 細かい点の網
        c.fillStyle = 'rgba(255, 255, 255, 0.045)';
        for (let y = 24; y < H; y += 36) {
            for (let x = (y / 36) % 2 ? 24 : 42; x < W; x += 36) c.fillRect(x, y, 2, 2);
        }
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

    // ステッカーのような白い札に見出しを書く
    function drawTitleBadge(c, text, y, tilt = -0.025) {
        c.save();
        c.font = font(900, 64);
        const w = Math.min(W - 120, c.measureText(text).width + 110);
        const h = 118;
        c.translate(W / 2, y + h / 2);
        c.rotate(tilt);
        c.shadowColor = 'rgba(255, 92, 138, 0.55)';
        c.shadowBlur = 40;
        c.fillStyle = '#ffffff';
        roundRect(c, -w / 2, -h / 2, w, h, h / 2);
        c.fill();
        c.shadowBlur = 0;
        c.lineWidth = 5;
        c.strokeStyle = '#111';
        c.stroke();
        c.fillStyle = '#111';
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        fitText(c, text, 0, 4, w - 70, 900, 64);
        c.restore();
    }

    function drawFooter(c) {
        c.textAlign = 'center';
        c.textBaseline = 'alphabetic';
        c.fillStyle = COLORS.faint;
        c.font = font(700, 24);
        c.fillText('キセキ・カサネテ  ·  RECAP', W / 2, H - 52);
    }

    function drawChip(c, x, y, label, fill, stroke, { size = 26, align = 'left' } = {}) {
        c.font = font(700, size);
        const w = c.measureText(label).width + 64;
        const h = size + 26;
        const left = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
        roundRect(c, left, y, w, h, h / 2);
        c.fillStyle = 'rgba(255, 255, 255, 0.07)';
        c.fill();
        c.beginPath();
        c.arc(left + 26, y + h / 2, 9, 0, Math.PI * 2);
        c.fillStyle = fill;
        c.fill();
        c.lineWidth = 2;
        c.strokeStyle = stroke;
        c.stroke();
        c.fillStyle = COLORS.text;
        c.textAlign = 'left';
        c.textBaseline = 'middle';
        c.fillText(label, left + 46, y + h / 2 + 1);
        return w;
    }

    function drawLegend(c, y, statuses) {
        c.font = font(700, 24);
        const widths = statuses.map(s => c.measureText(PREF_STYLES[s].label).width + 64);
        const gap = 14;
        let x = (W - (widths.reduce((a, b) => a + b, 0) + gap * (widths.length - 1))) / 2;
        statuses.forEach((s, i) => {
            const style = PREF_STYLES[s];
            drawChip(c, x, y, style.label, style.fill, style.stroke, { size: 24 });
            x += widths[i] + gap;
        });
    }

    function drawStatBlock(c, x, y, label, value, unit, align = 'center') {
        c.textAlign = align;
        c.textBaseline = 'alphabetic';
        c.fillStyle = COLORS.sub;
        c.font = font(700, 26);
        c.fillText(label, x, y);
        c.font = font(800, 64, FONT_NUM);
        const valueWidth = c.measureText(value).width;
        c.font = font(700, 28);
        const unitWidth = unit ? c.measureText(unit).width + 8 : 0;
        const total = valueWidth + unitWidth;
        const left = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
        c.textAlign = 'left';
        c.fillStyle = COLORS.text;
        c.font = font(800, 64, FONT_NUM);
        c.fillText(value, left, y + 74);
        if (unit) {
            c.fillStyle = COLORS.sub;
            c.font = font(700, 28);
            c.fillText(unit, left + valueWidth + 8, y + 74);
        }
    }

    function gradientText(c, text, x, y, size, colors, align = 'center') {
        c.font = font(800, size, FONT_NUM);
        c.textAlign = align;
        c.textBaseline = 'alphabetic';
        const w = c.measureText(text).width;
        const left = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
        const g = c.createLinearGradient(left, y - size, left + w, y);
        colors.forEach((color, i) => g.addColorStop(i / (colors.length - 1), color));
        c.shadowColor = 'rgba(255, 92, 138, 0.45)';
        c.shadowBlur = 36;
        c.fillStyle = g;
        c.fillText(text, x, y);
        c.shadowBlur = 0;
        return w;
    }

    // ---------- 1 枚目: 大学 3 年間の軌跡 ----------
    function makePage1(data) {
        const mapRect = { x: 30, y: 390, w: W - 60, h: 930 };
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
                drawBackground(c, [
                    [180, 520, 620, '#1d4ed8', 0.55],
                    [960, 1200, 640, '#b36bff', 0.4],
                    [520, 1800, 700, '#ff5c8a', 0.25],
                ]);
                drawKicker(c, `${start.y}.${start.m} — ${end.y}.${end.m}`, 214);
                drawTitleBadge(c, '大学3年間の軌跡', 248);

                c.save();
                clipToMap(c, mapRect);
                drawBaseMap(c, project, { inset: true, statusOf });
                drawGlowLines(c, project, lines, p * 1.05, 2.6);
                drawFlightArcs(c, project, data.flightArcs, data, (p - 0.6) / 0.4);
                c.restore();
                drawLegend(c, 1330, ['stay', 'visit', 'pass', 'none']);

                // 総移動距離
                const km = s.totalKm * easeOut(p);
                c.textAlign = 'left';
                c.fillStyle = COLORS.sub;
                c.font = font(700, 30);
                c.fillText('総移動距離', 80, 1466);
                const w = gradientText(c, fmt(km), 76, 1588, 132, ['#ffffff', '#ffd1e0', '#ff5c8a'], 'left');
                c.fillStyle = COLORS.text;
                c.font = font(700, 48, FONT_NUM);
                c.fillText('km', 76 + w + 14, 1588);
                c.textAlign = 'right';
                c.fillStyle = COLORS.gold;
                c.font = font(900, 34);
                c.fillText(`地球 ${fmt(s.totalKm / EARTH_KM, 1)} 周分`, W - 80, 1466);

                // 時期ごとの割合
                const barX = 80, barY = 1622, barW = W - 160, barH = 22;
                let x = barX;
                roundRect(c, barX, barY, barW, barH, barH / 2);
                c.save();
                c.clip();
                data.eras.forEach(era => {
                    const ew = barW * (era.km / s.totalKm) * easeOut((p - 0.2) / 0.8);
                    c.fillStyle = era.color;
                    c.fillRect(x, barY, ew, barH);
                    x += ew;
                });
                c.restore();
                c.font = font(700, 24);
                c.textBaseline = 'alphabetic';
                let lx = barX;
                data.eras.forEach(era => {
                    c.textAlign = 'left';
                    c.fillStyle = era.color;
                    c.beginPath();
                    c.arc(lx + 8, 1680, 8, 0, Math.PI * 2);
                    c.fill();
                    c.fillStyle = COLORS.sub;
                    const label = `${era.label} ${fmt(era.km)}km`;
                    c.fillText(label, lx + 24, 1689);
                    lx += c.measureText(label).width + 60;
                });

                // 小さな数字 3 つ
                const cols = [W / 6, W / 2, (W * 5) / 6];
                drawStatBlock(c, cols[0], 1752, '都道府県', `${s.prefectureCount}`, `/ ${s.prefectureTotal}`);
                drawStatBlock(c, cols[1], 1752, '飛行機', `${s.flights}`, '回');
                drawStatBlock(c, cols[2], 1752, '外泊', `${s.awayNights}`, '泊');
                drawFooter(c);
            },
        };
    }

    // ---------- 2 枚目: 2026 年でいちばん動いた日 (陸路) ----------
    function makePage2(data) {
        const day = data.bestDay;
        if (!day) return null;
        const mapRect = { x: 60, y: 690, w: W - 120, h: 640 };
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
                drawBackground(c, [
                    [900, 380, 620, color, 0.38],
                    [120, 1100, 600, '#1d4ed8', 0.45],
                    [700, 1900, 700, '#ff5c8a', 0.22],
                ]);
                drawKicker(c, `${y}  ·  BY LAND`, 214);
                drawTitleBadge(c, `${y}年 いちばん動いた日`, 248, 0.02);

                c.textAlign = 'center';
                c.textBaseline = 'alphabetic';
                c.fillStyle = COLORS.text;
                c.font = font(900, 58);
                c.fillText(`${m}月${d}日（${weekday}）`, W / 2, 476);
                const w = gradientText(c, fmt(day.km * easeOut(p)), W / 2 - 40, 626, 156, ['#ffffff', '#fff2c2', COLORS.gold]);
                c.textAlign = 'left';
                c.fillStyle = COLORS.text;
                c.font = font(700, 52, FONT_NUM);
                c.fillText('km', W / 2 - 40 + w / 2 + 14, 626);
                c.textAlign = 'center';
                c.fillStyle = COLORS.sub;
                c.font = font(700, 30);
                c.fillText(`陸路だけで  ${routeLabel}`, W / 2, 680);

                // 地図
                c.save();
                roundRect(c, mapRect.x, mapRect.y + 20, mapRect.w, mapRect.h - 20, 36);
                c.fillStyle = 'rgba(255, 255, 255, 0.04)';
                c.fill();
                c.clip();
                drawBaseMap(c, project, { highlight: passed });
                drawGlowLines(c, project, lines, p * 1.02, 6);
                if (p >= 1 && first && last) {
                    [[first, '出発'], [last, '到着']].forEach(([pt, label]) => {
                        const [px, py] = project(pt[0], pt[1]);
                        c.beginPath();
                        c.arc(px, py, 12, 0, Math.PI * 2);
                        c.fillStyle = '#fff';
                        c.fill();
                        c.lineWidth = 5;
                        c.strokeStyle = color;
                        c.stroke();
                        c.font = font(900, 26);
                        c.textAlign = 'center';
                        c.lineWidth = 6;
                        c.strokeStyle = 'rgba(7, 6, 15, 0.85)';
                        c.strokeText(label, px, py - 24);
                        c.fillStyle = '#fff';
                        c.fillText(label, px, py - 24);
                    });
                }
                c.restore();

                // 通った都道府県
                c.textAlign = 'left';
                c.fillStyle = COLORS.sub;
                c.font = font(700, 28);
                c.fillText(`通った都道府県  ${day.regions.length}`, 80, 1392);
                c.fillStyle = COLORS.text;
                c.font = font(700, 30);
                const chain = day.regions.map(shortRegion).join(' › ');
                wrapText(c, chain, 80, 1440, W - 160, 44, 2);

                // ランキング 2〜5 位
                c.fillStyle = COLORS.sub;
                c.font = font(700, 28);
                c.fillText('ほかの日', 80, 1566);
                c.textAlign = 'right';
                c.fillStyle = COLORS.faint;
                c.font = font(700, 24);
                c.fillText(`${y}年の1日平均 ${fmt(day.averageKm, 1)} km`, W - 80, 1566);
                day.ranking.slice(1, 5).forEach((r, i) => {
                    const rowY = 1606 + i * 58;
                    const rd = parseYmd(r.date);
                    c.globalAlpha = clamp((t - INTRO_MS * 0.5 - i * 150) / 400, 0, 1) || (reducedMotion ? 1 : 0);
                    c.fillStyle = 'rgba(255, 255, 255, 0.07)';
                    roundRect(c, 70, rowY - 38, W - 140, 50, 25);
                    c.fill();
                    c.fillStyle = COLORS.gold;
                    c.font = font(800, 30, FONT_NUM);
                    c.textAlign = 'left';
                    c.fillText(`${i + 2}`, 96, rowY);
                    c.fillStyle = COLORS.text;
                    c.font = font(700, 28);
                    c.fillText(`${rd.m}/${rd.d}（${rd.weekday}）`, 140, rowY);
                    c.fillStyle = COLORS.sub;
                    c.fillText(r.startRegion && r.endRegion ? `${shortRegion(r.startRegion)} → ${shortRegion(r.endRegion)}` : '', 360, rowY);
                    c.textAlign = 'right';
                    c.fillStyle = COLORS.text;
                    c.font = font(800, 30, FONT_NUM);
                    c.fillText(`${fmt(r.km)} km`, W - 96, rowY);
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
        const mapRect = { x: 30, y: 560, w: W - 60, h: 860 };
        const project = makeProjection(JAPAN_BOUNDS, mapRect);
        const stays = data.stays;
        const domestic = stays.cells.filter(cell => !cell.overseas).sort((a, b) => b.nights - a.nights);
        const overseas = data.summary.overseas.filter(o => o.nights > 0);
        const maxNights = Math.max(...domestic.map(cell => cell.nights), 1);
        const statusOf = (name) => (data.prefectures[name] === 'stay' ? 'stay' : 'none');

        return {
            label: `泊まった場所。自宅以外で ${stays.nights} 泊、${stays.regions} の都道府県と地域`,
            draw(c, t) {
                const p = reducedMotion ? 1 : t / INTRO_MS;
                drawBackground(c, [
                    [160, 400, 600, '#ff5c8a', 0.35],
                    [980, 900, 620, '#00d2ff', 0.3],
                    [400, 1800, 700, '#b36bff', 0.35],
                ]);
                drawKicker(c, 'WHERE I SLEPT', 214);
                drawTitleBadge(c, '泊まった場所', 248, -0.02);

                c.textAlign = 'center';
                c.textBaseline = 'alphabetic';
                const w = gradientText(c, fmt(Math.round(stays.nights * easeOut(p))), W / 2 - 40, 508, 150, ['#ffffff', '#c7f0ff', '#00d2ff']);
                c.textAlign = 'left';
                c.fillStyle = COLORS.text;
                c.font = font(900, 56);
                c.fillText('泊', W / 2 - 40 + w / 2 + 14, 508);
                c.textAlign = 'center';
                c.fillStyle = COLORS.sub;
                c.font = font(700, 30);
                c.fillText(`自宅以外で · ${data.summary.stayedPrefectureCount} 都道府県${overseas.length ? ` + 海外${overseas.length}` : ''}`, W / 2, 560);

                c.save();
                clipToMap(c, mapRect);
                drawBaseMap(c, project, { inset: true, statusOf });
                // 小さな点から先に、大きな点を上に描く
                const shown = Math.ceil(domestic.length * easeOut(p));
                for (let i = domestic.length - 1; i >= 0; i--) {
                    if (domestic.length - 1 - i >= shown) continue;
                    const cell = domestic[i];
                    const [x, y] = project(cell.lon, cell.lat);
                    const r = 7 + 26 * Math.sqrt(cell.nights / maxNights);
                    const color = eraColor(data, cell.era);
                    const g = c.createRadialGradient(x, y, 0, x, y, r * 2.2);
                    g.addColorStop(0, color);
                    g.addColorStop(1, 'rgba(0, 0, 0, 0)');
                    c.globalAlpha = 0.3;
                    c.fillStyle = g;
                    c.beginPath();
                    c.arc(x, y, r * 2.2, 0, Math.PI * 2);
                    c.fill();
                    c.globalAlpha = 0.95;
                    c.fillStyle = color;
                    c.beginPath();
                    c.arc(x, y, r * 0.55, 0, Math.PI * 2);
                    c.fill();
                    c.lineWidth = 2;
                    c.strokeStyle = 'rgba(7, 6, 15, 0.7)';
                    c.stroke();
                }
                c.restore();
                // 時期の凡例
                c.font = font(700, 24);
                const legendItems = data.eras.map(era => ({ text: era.label, color: era.color }));
                let lx = 80;
                legendItems.forEach(item => {
                    c.fillStyle = item.color;
                    c.beginPath();
                    c.arc(lx + 9, 1430, 9, 0, Math.PI * 2);
                    c.fill();
                    c.fillStyle = COLORS.sub;
                    c.textAlign = 'left';
                    c.fillText(item.text, lx + 26, 1439);
                    lx += c.measureText(item.text).width + 62;
                });
                c.textAlign = 'right';
                c.fillStyle = COLORS.faint;
                c.fillText('点の大きさ = 泊数', W - 80, 1439);

                // 都道府県ランキング
                const top = stays.topRegions.slice(0, 5);
                const maxTop = Math.max(...top.map(r => r.nights), 1);
                top.forEach((r, i) => {
                    const rowY = 1514 + i * 62;
                    const appear = reducedMotion ? 1 : clamp((t - INTRO_MS * 0.4 - i * 140) / 500, 0, 1);
                    c.globalAlpha = appear;
                    c.textAlign = 'left';
                    c.fillStyle = i === 0 ? COLORS.gold : COLORS.sub;
                    c.font = font(800, 34, FONT_NUM);
                    c.fillText(`${i + 1}`, 82, rowY);
                    c.fillStyle = COLORS.text;
                    c.font = font(700, 32);
                    c.fillText(r.name, 130, rowY);
                    const barX = 340, barMax = W - 340 - 200;
                    roundRect(c, barX, rowY - 22, Math.max(14, barMax * (r.nights / maxTop) * easeOut(appear)), 18, 9);
                    c.fillStyle = i === 0 ? COLORS.accent : 'rgba(255, 255, 255, 0.35)';
                    c.fill();
                    c.textAlign = 'right';
                    c.fillStyle = COLORS.text;
                    c.font = font(800, 32, FONT_NUM);
                    c.fillText(`${r.nights}`, W - 130, rowY);
                    c.fillStyle = COLORS.sub;
                    c.font = font(700, 26);
                    c.fillText('泊', W - 88, rowY);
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
