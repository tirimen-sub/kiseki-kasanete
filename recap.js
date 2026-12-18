// ==========================================
// キセキ・カサネテ RECAP
// data/recap.json (tools/build-recap.mjs で生成) を、ストーリー形式の 3 ページとして canvas に描く。
// 画像として保存・共有できるよう、すべて 1080×1920 の canvas に描画している。
//
// 1 枚目の地図は斜めから見下ろす立体表示で、ドラッグで回転・ピンチで拡大できる。
//
// 位置の細かさについて:
//   recap.json の時点で軌跡は約 2km、宿泊地は約 10km の格子に丸め、自宅の周りは消してある。
//   さらに拡大できる倍率に上限 (TILT_ZOOM_MAX) を設け、平面の地図でも
//   表示幅を MIN_SPAN_KM 以上に保つ。
// ==========================================
(() => {
    'use strict';

    const W = 1080;
    const H = 1920;
    const PAGE_MS = 10000;  // 1 ページの表示時間
    const INTRO_MS = 2600;  // 線が伸びる・数字が増えるアニメーションの長さ
    const MIN_SPAN_KM = 300; // 平面の地図を寄せるときの最小の表示幅
    const EARTH_KM = 40075;

    // 色は白・グレー・黒を基本にし、色を使うのは時期ごとの線と点だけにする
    const COLORS = {
        bg: '#ffffff',
        box: '#f3f3f1',
        text: '#1a1a1a',
        sub: '#6b6b6b',
        faint: '#9a9a96',
        accent: '#1a1a1a',
        line: '#e4e4e1',
    };
    // 軌跡・宿泊地の点はすべてこの 1 色 (時期では塗り分けない)
    const LINE_COLOR = '#1f6fd1';
    // 都道府県は「行ったことがある (グレー)」か「まだ (白)」の 2 色だけ
    const PREF_STYLES = {
        visited: { label: '行ったことがある', fill: '#cfcfcb' },
        none: { label: 'まだ', fill: '#ffffff' },
    };
    const PREF_BORDER = '#b9b9b5';
    const visitedOf = (data) => (name) => (data.prefectures[name] ? 'visited' : 'none');
    const FONT_JP = "'Zen Kaku Gothic New', 'Hiragino Sans', 'Noto Sans JP', sans-serif";
    const FONT_NUM = "'Outfit', 'Zen Kaku Gothic New', 'Hiragino Sans', sans-serif";
    const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
    const PAD = 28; // 箱の内側の余白

    const canvas = document.getElementById('story-canvas');
    const ctx = canvas.getContext('2d');
    const progressEl = document.getElementById('story-progress');
    const loadingEl = document.getElementById('story-loading');
    const loadingText = document.getElementById('story-loading-text');
    const pauseButton = document.getElementById('pause-button');
    const mapTouch = document.getElementById('map-touch');
    const toastEl = document.getElementById('toast');
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // ---------- 小さな道具 ----------
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const easeOut = (t) => 1 - (1 - clamp(t, 0, 1)) ** 3;
    const fmt = (v, digits = 0) => v.toLocaleString('ja-JP', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    const font = (weight, size, family = FONT_JP) => `${weight} ${size}px ${family}`;
    const eraColor = () => LINE_COLOR;
    const shortRegion = (name) => (name === '北海道' ? name : name.replace(/[都府県]$/, ''));
    const DEG = Math.PI / 180;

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

    // ---------- ピクトグラム ----------
    // 24×24 の格子で描いた線のアイコン (stroke) と塗りのアイコン (fill)
    const ICONS = {
        route: { stroke: 'M6 20a2 2 0 1 0 0-4a2 2 0 0 0 0 4zM18 8a2 2 0 1 0 0-4a2 2 0 0 0 0 4zM6 16v-3a3 3 0 0 1 3-3h6a3 3 0 0 0 3-3v-1' },
        plane: { fill: 'M21 15.5v-2l-7.5-4.6V3.8a1.5 1.5 0 0 0-3 0v5.1L3 13.5v2l7.5-2.3v4.9l-2 1.5V21l3.5-1l3.5 1v-1.4l-2-1.5v-4.9z' },
        train: { stroke: 'M7 3h10a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3zM4 10h16M8 21l2-4M16 21l-2-4M8 13.5h.01M16 13.5h.01' },
        ship: { stroke: 'M3 16.5l2.2 3.5h13.6l2.2-3.5zM5.5 16.5V12h13v4.5M9 12V8h6v4M12 8V4.5' },
        globe: { stroke: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM3.5 12h17M12 3c3.2 3.2 3.2 14.8 0 18M12 3c-3.2 3.2-3.2 14.8 0 18' },
        flag: { stroke: 'M5 21V4M5 4h12l-2.5 4.5L17 13H5' },
        moon: { stroke: 'M20 14.5A8.5 8.5 0 1 1 9.5 4a6.8 6.8 0 0 0 10.5 10.5z' },
        bed: { stroke: 'M3 6v14M3 16h18M21 20v-6a3 3 0 0 0-3-3h-7v5M7 13.2a1.7 1.7 0 1 0 0-3.4a1.7 1.7 0 0 0 0 3.4z' },
        pin: { stroke: 'M12 21s7-6.5 7-12a7 7 0 0 0-14 0c0 5.5 7 12 7 12zM12 11.5a2.5 2.5 0 1 0 0-5a2.5 2.5 0 0 0 0 5z' },
        calendar: { stroke: 'M4 6h16v14H4zM4 10.5h16M8.5 3.5v4M15.5 3.5v4' },
        trophy: { stroke: 'M8 4h8v5a4 4 0 0 1-8 0zM8 6H5a3 3 0 0 0 3.5 4M16 6h3a3 3 0 0 1-3.5 4M12 13v4M8.5 20.5h7M10 17h4v3.5h-4z' },
        ruler: { stroke: 'M3 15.5L15.5 3L21 8.5L8.5 21zM7 11.5l2 2M10 8.5l2 2M13 5.5l2 2M5.5 14l1 1M8.5 11l1 1M11.5 8l1 1' },
        rotate: { stroke: 'M20 12a8 8 0 1 1-2.3-5.7M20 4v4.5h-4.5' },
    };
    const iconPaths = {};
    function drawIcon(c, name, x, y, size, color) {
        const icon = ICONS[name];
        if (!icon) return;
        if (!iconPaths[name]) iconPaths[name] = new Path2D(icon.stroke || icon.fill);
        c.save();
        c.translate(x, y);
        c.scale(size / 24, size / 24);
        if (icon.fill) {
            c.fillStyle = color;
            c.fill(iconPaths[name]);
        } else {
            c.strokeStyle = color;
            c.lineWidth = 2.2;
            c.lineCap = 'round';
            c.lineJoin = 'round';
            c.stroke(iconPaths[name]);
        }
        c.restore();
    }

    // ---------- 地図データ ----------
    // 沖縄県は平面の全国地図では日本海側の左上に枠で囲んで寄せる (全国地図の慣例)
    const OKINAWA = '沖縄県';
    const OKINAWA_SHIFT = [6.6, 16.2];
    const JAPAN_BOUNDS = { minLon: 128.6, maxLon: 146.0, minLat: 30.2, maxLat: 45.6 };

    let regions = []; // [{ name, rings: [[[lon, lat], ...]], lite: 間引いた rings }]

    // 折れ線の点を間引く (Douglas–Peucker)。立体表示は毎フレーム描き直すので軽くしておく
    function simplifyRing(ring, tolerance) {
        if (ring.length <= 4) return ring;
        const keep = new Uint8Array(ring.length);
        keep[0] = keep[ring.length - 1] = 1;
        const stack = [[0, ring.length - 1]];
        while (stack.length) {
            const [s, e] = stack.pop();
            const [x1, y1] = ring[s], [x2, y2] = ring[e];
            const dx = x2 - x1, dy = y2 - y1;
            const len2 = dx * dx + dy * dy || 1e-12;
            let maxD = 0, idx = -1;
            for (let i = s + 1; i < e; i++) {
                const u = clamp(((ring[i][0] - x1) * dx + (ring[i][1] - y1) * dy) / len2, 0, 1);
                const d = Math.hypot(ring[i][0] - (x1 + u * dx), ring[i][1] - (y1 + u * dy));
                if (d > maxD) { maxD = d; idx = i; }
            }
            if (maxD > tolerance && idx > 0) {
                keep[idx] = 1;
                stack.push([s, idx], [idx, e]);
            }
        }
        return ring.filter((_, i) => keep[i]);
    }

    function prepareRegions(geojson) {
        regions = geojson.features.filter(f => f.geometry).map(f => {
            const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
            // 穴は描画に影響しない程度なので外周だけ使う
            const rings = polys.map(p => p[0]).filter(Boolean);
            const lite = rings.map(ring => simplifyRing(ring, 0.008)).filter(ring => ring.length >= 4);
            return { name: f.properties.nam_ja || f.properties.name, rings, lite };
        });
    }

    // ---------- 平面の地図 (2・3 枚目) ----------
    function makeProjection(bounds, rect) {
        const kx = Math.cos(((bounds.minLat + bounds.maxLat) / 2) * DEG);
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
        const kx = Math.cos(midLat * DEG);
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
            ? (highlight.has(name) ? PREF_STYLES.visited : PREF_STYLES.none)
            : (PREF_STYLES[statusOf(name)] || PREF_STYLES.none));
        c.save();
        c.lineJoin = 'round';
        paths.forEach(({ name, path }) => {
            c.fillStyle = styleOf(name).fill;
            c.fill(path);
        });
        c.lineWidth = 1.2;
        c.strokeStyle = PREF_BORDER;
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
        c.strokeStyle = PREF_BORDER;
        c.lineWidth = 2;
        c.setLineDash([8, 8]);
        roundRect(c, minX - pad, minY - pad, maxX - minX + pad * 2, maxY - minY + pad * 2, 12);
        c.stroke();
        c.setLineDash([]);
    }

    function clipToBox(c, rect, radius = 30) {
        roundRect(c, rect.x, rect.y, rect.w, rect.h, radius);
        c.clip();
    }

    // 線を描く。白い縁取りを下に敷いて、重なった線や塗りの上でも見分けられるようにする。
    // items: [{ line: [[lon, lat], ...], color }]、progress (0〜1) で全体のどこまで描くかを決める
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

    // ---------- 立体の地図 (1 枚目) ----------
    // 地面を lon/lat の平面とし、真上から yaw だけ回して pitch だけ傾けた位置から透視投影で見る
    // 本州の弓なりが縦長の箱に沿うよう、少し回した向きを初期値にする
    const TILT_DEFAULT = { yaw: 34, pitch: 58, zoom: 1, lon: 137.2, lat: 36.6 };
    const TILT_ZOOM_MIN = 0.75;
    const TILT_ZOOM_MAX = 2.4; // これ以上は寄せない (位置が細かく見えすぎないように)
    const TILT_PITCH_MAX = 68;
    const CAMERA_DIST = 19;    // 度の単位。小さいほど遠近感が強い

    function createTiltView(rect) {
        const view = { ...TILT_DEFAULT, rect, interacted: false };
        const kx = Math.cos(36 * DEG);
        // zoom 1 で本州が箱に収まるくらいの大きさ
        const baseScale = rect.h / 12;
        let cache = null;

        view.reset = () => Object.assign(view, TILT_DEFAULT);

        // 毎フレーム呼ぶ前に一度だけ三角関数を計算しておく
        view.prepare = () => {
            cache = {
                cy: Math.cos(view.yaw * DEG), sy: Math.sin(view.yaw * DEG),
                cp: Math.cos(view.pitch * DEG), sp: Math.sin(view.pitch * DEG),
                s: baseScale * view.zoom,
                cx: rect.x + rect.w / 2,
                // 傾けると奥が詰まるので、中心を少し下げる
                cyScreen: rect.y + rect.h * (0.39 + 0.05 * (view.pitch / 60)),
            };
        };

        // (lon, lat, 高さ) → [x, y]。高さは緯度 1 度を 1 とする単位
        view.project = (lon, lat, h = 0) => {
            const x = (lon - view.lon) * kx;
            const y = lat - view.lat;
            const xr = x * cache.cy - y * cache.sy;
            const yr = x * cache.sy + y * cache.cy;
            const Y = yr * cache.cp + h * cache.sp;
            const depth = Math.max(2, CAMERA_DIST + yr * cache.sp - h * cache.cp);
            const f = CAMERA_DIST / depth;
            return [cache.cx + cache.s * xr * f, cache.cyScreen - cache.s * Y * f];
        };

        // 画面上の移動量 (canvas の px) を、地図の中心の移動に直す
        view.panBy = (dx, dy) => {
            const s = baseScale * view.zoom;
            const mx = dx / s;
            const my = -dy / s / Math.max(0.35, Math.cos(view.pitch * DEG));
            const cyw = Math.cos(view.yaw * DEG), syw = Math.sin(view.yaw * DEG);
            // 回転を戻す
            const x = mx * cyw + my * syw;
            const y = -mx * syw + my * cyw;
            view.lon = clamp(view.lon - x / kx, JAPAN_BOUNDS.minLon, JAPAN_BOUNDS.maxLon);
            view.lat = clamp(view.lat - y, JAPAN_BOUNDS.minLat, JAPAN_BOUNDS.maxLat);
        };
        view.rotateBy = (dYaw, dPitch) => {
            view.yaw = ((view.yaw + dYaw + 540) % 360) - 180;
            view.pitch = clamp(view.pitch + dPitch, 0, TILT_PITCH_MAX);
        };
        view.zoomBy = (factor) => {
            view.zoom = clamp(view.zoom * factor, TILT_ZOOM_MIN, TILT_ZOOM_MAX);
        };
        return view;
    }

    function drawTiltMap(c, view, data, p) {
        const { rect } = view;
        view.prepare();
        const statusOf = visitedOf(data);
        const P = view.project;
        const ringPath = (ring, h) => {
            const path = new Path2D();
            for (let i = 0; i < ring.length; i++) {
                const [x, y] = P(ring[i][0], ring[i][1], h);
                if (i === 0) path.moveTo(x, y); else path.lineTo(x, y);
            }
            path.closePath();
            return path;
        };

        c.save();
        clipToBox(c, rect);
        // 海
        c.fillStyle = COLORS.box;
        c.fillRect(rect.x, rect.y, rect.w, rect.h);

        // 陸の厚み: 少し下にずらした影を先に描く
        const top = regions.map(region => ({ name: region.name, paths: region.lite.map(ring => ringPath(ring, 0)) }));
        c.fillStyle = '#bdbdb9';
        regions.forEach(region => region.lite.forEach(ring => c.fill(ringPath(ring, -0.22))));
        // 県の塗り
        top.forEach(({ name, paths }) => {
            c.fillStyle = (PREF_STYLES[statusOf(name)] || PREF_STYLES.none).fill;
            paths.forEach(path => c.fill(path));
        });
        c.lineJoin = 'round';
        c.lineWidth = 1.2;
        c.strokeStyle = PREF_BORDER;
        top.forEach(({ paths }) => paths.forEach(path => c.stroke(path)));

        // 地上の軌跡
        const lines = data.eras.flatMap(era => data.track[era.code].map(line => ({ line, color: eraColor(data, era.code) })));
        drawRouteLines(c, (lon, lat) => P(lon, lat, 0.02), lines, p * 1.05, 3);

        // 飛行機は空に弧を描く。記録が途切れていただけの区間は地面に点線で結ぶ。
        // 海外への便は地図の外へ伸びるので描かない (海外の泊数は 3 枚目に出す)
        const arcP = easeOut((p - 0.55) / 0.45);
        const inView = ([lon, lat]) => lon >= JAPAN_BOUNDS.minLon && lon <= JAPAN_BOUNDS.maxLon
            && lat >= JAPAN_BOUNDS.minLat && lat <= JAPAN_BOUNDS.maxLat;
        if (arcP > 0) {
            c.lineCap = 'round';
            data.flightArcs.filter(arc => inView(arc.from) && inView(arc.to)).forEach(arc => {
                const [lon1, lat1] = arc.from;
                const [lon2, lat2] = arc.to;
                if (arc.kind === 'gap') {
                    const [x1, y1] = P(lon1, lat1, 0.02);
                    const [x2, y2] = P(lon1 + (lon2 - lon1) * arcP, lat1 + (lat2 - lat1) * arcP, 0.02);
                    c.setLineDash([6, 9]);
                    c.strokeStyle = eraColor(data, arc.era);
                    c.globalAlpha = 0.7;
                    c.lineWidth = 2.4;
                    c.beginPath();
                    c.moveTo(x1, y1);
                    c.lineTo(x2, y2);
                    c.stroke();
                    c.setLineDash([]);
                    c.globalAlpha = 1;
                    return;
                }
                const km = Math.hypot((lon2 - lon1) * 0.81, lat2 - lat1);
                const peak = Math.min(2.2, 0.35 + km * 0.1);
                const steps = 40;
                const path = new Path2D();
                const shadow = new Path2D();
                const end = Math.max(1, Math.round(steps * arcP));
                for (let i = 0; i <= end; i++) {
                    const t = i / steps;
                    const lon = lon1 + (lon2 - lon1) * t;
                    const lat = lat1 + (lat2 - lat1) * t;
                    const [x, y] = P(lon, lat, 4 * peak * t * (1 - t));
                    const [sx, sy] = P(lon, lat, 0);
                    if (i === 0) { path.moveTo(x, y); shadow.moveTo(sx, sy); } else { path.lineTo(x, y); shadow.lineTo(sx, sy); }
                }
                c.setLineDash([2, 10]);
                c.strokeStyle = 'rgba(22, 22, 29, 0.18)';
                c.lineWidth = 2;
                c.stroke(shadow);
                c.setLineDash([]);
                c.strokeStyle = '#ffffff';
                c.lineWidth = 6;
                c.stroke(path);
                c.strokeStyle = eraColor(data, arc.era);
                c.lineWidth = 2.6;
                c.stroke(path);
            });
        }
        c.restore();
    }

    // ---------- 共通の飾り ----------
    function drawBackground(c) {
        c.fillStyle = COLORS.bg;
        c.fillRect(0, 0, W, H);
    }

    // 線も影もない、塗りだけの箱
    function drawBox(c, x, y, w, h, fill = COLORS.box) {
        roundRect(c, x, y, w, h, 14);
        c.fillStyle = fill;
        c.fill();
    }

    // アイコン付きの小見出し
    function drawLabel(c, icon, text, x, y, { color = COLORS.sub, size = 26, iconColor = color } = {}) {
        drawIcon(c, icon, x, y - size * 0.92, size * 1.15, iconColor);
        c.textAlign = 'left';
        c.textBaseline = 'alphabetic';
        c.fillStyle = color;
        c.font = font(700, size);
        c.fillText(text, x + size * 1.15 + 10, y);
        return size * 1.15 + 10 + c.measureText(text).width;
    }

    // 見出しは左寄せの太字。上に小さく期間などを添える
    function drawHeader(c, note, icon, title) {
        c.textAlign = 'left';
        c.textBaseline = 'alphabetic';
        c.fillStyle = COLORS.sub;
        c.font = font(700, 28);
        c.fillText(note, 36, 196);
        drawIcon(c, icon, 34, 222, 60, COLORS.text);
        c.fillStyle = COLORS.text;
        fitText(c, title, 112, 274, W - 150, 900, 64);
    }

    function drawFooter(c) {
        c.textAlign = 'center';
        c.textBaseline = 'alphabetic';
        c.fillStyle = COLORS.faint;
        c.font = font(700, 22);
        c.fillText('キセキ・カサネテ', W / 2, H - 28);
    }

    function drawSwatchRow(c, items, y, { left = null, right = null, gap = 26, size = 24 } = {}) {
        c.font = font(700, size);
        const widths = items.map(item => size * 0.9 + 10 + c.measureText(item.label).width);
        const total = widths.reduce((a, b) => a + b, 0) + gap * (items.length - 1);
        let x = left !== null ? left : right !== null ? right - total : (W - total) / 2;
        items.forEach((item, i) => {
            roundRect(c, x, y - size * 0.45, size * 0.9, size * 0.9, 4);
            c.fillStyle = item.color;
            c.fill();
            if (item.color === '#ffffff') {
                c.lineWidth = 1.5;
                c.strokeStyle = PREF_BORDER;
                c.stroke();
            }
            c.fillStyle = COLORS.sub;
            c.textAlign = 'left';
            c.textBaseline = 'middle';
            c.fillText(item.label, x + size * 0.9 + 10, y + 1);
            x += widths[i] + gap;
        });
        return total;
    }

    // 箱の中に「アイコン付きラベル / 大きな数字 + 単位」を詰めて描く
    function drawStatBox(c, x, y, w, h, icon, label, value, unit, { valueColor = COLORS.text, valueSize = 76 } = {}) {
        drawBox(c, x, y, w, h);
        drawLabel(c, icon, label, x + PAD, y + PAD + 24);
        const vw = bigNumber(c, value, x + PAD, y + h - PAD + 4, valueSize, valueColor);
        if (unit) {
            c.fillStyle = COLORS.sub;
            c.font = font(700, 28);
            c.fillText(unit, x + PAD + vw + 10, y + h - PAD + 2);
        }
    }

    // 数字の字形の左端 (余白を除いた線の端) が x に来るように描く。他の要素と端を揃えるため
    function bigNumber(c, text, x, y, size, color, align = 'left') {
        c.font = font(800, size, FONT_NUM);
        c.textAlign = align;
        c.textBaseline = 'alphabetic';
        c.fillStyle = color;
        const m = c.measureText(text);
        const dx = align === 'left' ? m.actualBoundingBoxLeft : align === 'right' ? -m.actualBoundingBoxRight + m.width : 0;
        c.fillText(text, x + dx, y);
        return m.width + dx;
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

    // wrapText と同じ折り返しで、何行になるかだけを数える
    const measureCtx = document.createElement('canvas').getContext('2d');
    function countLines(text, fontSpec, maxWidth, maxLines) {
        measureCtx.font = fontSpec;
        let line = '', lines = 1;
        for (const part of text.split(' ')) {
            const next = line ? `${line} ${part}` : part;
            if (measureCtx.measureText(next).width > maxWidth && line) { lines++; line = part; } else line = next;
        }
        return Math.min(lines, maxLines);
    }

    // ---------- 1 枚目: 大学 3 年間の軌跡 ----------
    function makePage1(data) {
        // 下から積む: 数字の箱 3 つ → 総移動距離 → 残りを地図に
        const BOTTOM = H - 62, GAP = 16, STAT_H = 136, TOTAL_H = 256;
        const statY = BOTTOM - STAT_H, totalY = statY - GAP - TOTAL_H;
        const mapRect = { x: 32, y: 334, w: W - 64, h: totalY - GAP - 334 };
        const view = createTiltView(mapRect);
        const s = data.summary;
        const start = jstParts(data.period.start);
        const end = jstParts(data.period.end);

        return {
            label: `${data.year}年の軌跡。空路も含めた総移動距離 ${fmt(s.totalKm)} km、訪れた都道府県 ${s.prefectureCount}、飛行機 ${s.flights} 回、外泊 ${s.awayNights} 泊`,
            interactiveRect: mapRect,
            view,
            draw(c, t, { forExport = false } = {}) {
                const p = reducedMotion ? 1 : t / INTRO_MS;
                drawBackground(c);
                drawHeader(c, `${start.y}年${start.m}月${start.d}日〜${end.m}月${end.d}日`, 'route', `${data.year}年の軌跡`);

                drawBox(c, mapRect.x, mapRect.y, mapRect.w, mapRect.h);
                drawTiltMap(c, view, data, p);

                // 凡例 (箱の下端に重ねる)
                c.save();
                clipToBox(c, mapRect);
                c.fillStyle = COLORS.box;
                c.fillRect(mapRect.x, mapRect.y + mapRect.h - 64, mapRect.w, 64);
                c.restore();
                drawSwatchRow(c, [
                    { label: '軌跡', color: LINE_COLOR },
                    ...['visited', 'none'].map(k => ({ label: PREF_STYLES[k].label, color: PREF_STYLES[k].fill })),
                ], mapRect.y + mapRect.h - 32, { left: mapRect.x + PAD, size: 22, gap: 20 });

                // 操作の案内 (保存する画像には入れない)
                if (!forExport && !view.interacted) {
                    c.save();
                    c.font = font(700, 22);
                    const text = 'ドラッグで回転、ピンチで拡大';
                    const tw = c.measureText(text).width + 34;
                    const hx = mapRect.x + mapRect.w - PAD - tw, hy = mapRect.y + PAD - 10;
                    drawIcon(c, 'rotate', hx, hy + 12, 24, COLORS.sub);
                                        c.fillStyle = COLORS.sub;
                    c.textAlign = 'left';
                    c.textBaseline = 'middle';
                    c.fillText(text, hx + 34, hy + 24);
                    c.restore();
                }

                // 総移動距離 (空路・海路も含む)
                const bx = 32, by = totalY, bw = W - 64, bh = TOTAL_H;
                drawBox(c, bx, by, bw, bh);
                drawLabel(c, 'ruler', '総移動距離（空路も含む）', bx + PAD, by + PAD + 24);
                c.textAlign = 'right';
                c.fillStyle = COLORS.accent;
                c.font = font(900, 28);
                const earth = `地球 ${fmt(s.totalKm / EARTH_KM, 1)} 周分`;
                c.fillText(earth, bx + bw - PAD, by + PAD + 24);
                drawIcon(c, 'globe', bx + bw - PAD - c.measureText(earth).width - 40, by + PAD - 3, 32, COLORS.accent);
                const w = bigNumber(c, fmt(s.totalKm * easeOut(p)), bx + PAD, by + 146, 96, COLORS.text);
                c.fillStyle = COLORS.sub;
                c.font = font(700, 36, FONT_NUM);
                c.textAlign = 'left';
                c.fillText('km', bx + PAD + w + 10, by + 146);
                // 陸・空・海の内訳
                const modes = [
                    { icon: 'train', label: '陸', km: s.landKm, color: '#3b3f4c' },
                    { icon: 'plane', label: '空', km: s.airKm, color: '#0a8fd6' },
                    { icon: 'ship', label: '海', km: s.seaKm, color: '#14a3a3' },
                ];
                const cellW = (bw - PAD * 2 - 16 * 2) / 3;
                modes.forEach((mode, i) => {
                    const cx = bx + PAD + i * (cellW + 16);
                    const cy = by + bh - PAD - 64;
                    roundRect(c, cx, cy, cellW, 64, 18);
                    c.fillStyle = '#ffffff';
                    c.fill();
                    drawIcon(c, mode.icon, cx + 16, cy + 18, 28, mode.color);
                    c.textAlign = 'left';
                    c.textBaseline = 'middle';
                    c.fillStyle = COLORS.sub;
                    c.font = font(700, 24);
                    c.fillText(mode.label, cx + 54, cy + 33);
                    c.textAlign = 'right';
                    c.fillStyle = COLORS.text;
                    c.font = font(800, 30, FONT_NUM);
                    c.fillText(`${fmt(mode.km * easeOut(p))}`, cx + cellW - 52, cy + 34);
                    c.fillStyle = COLORS.sub;
                    c.font = font(700, 22, FONT_NUM);
                    c.fillText('km', cx + cellW - 16, cy + 35);
                });

                // 小さな数字 3 つ
                const gap = 16, sw = (W - 64 - gap * 2) / 3, sy = statY, sh = STAT_H;
                drawStatBox(c, 32, sy, sw, sh, 'flag', '都道府県', `${s.prefectureCount}`, `/ ${s.prefectureTotal}`, { valueSize: 68 });
                drawStatBox(c, 32 + sw + gap, sy, sw, sh, 'plane', '飛行機', `${s.flights}`, '回', { valueSize: 68 });
                drawStatBox(c, 32 + (sw + gap) * 2, sy, sw, sh, 'moon', '外泊', `${s.awayNights}`, '泊', { valueSize: 68 });
                drawFooter(c);
            },
        };
    }

    // ---------- 2 枚目: 2026 年でいちばん動いた日 (陸路) ----------
    function makePage2(data) {
        const day = data.bestDay;
        if (!day) return null;
        // 上から日付の箱、下から「ほかの日」「通った都道府県」を積み、残りを地図に
        const BOTTOM = H - 62, GAP = 16, HERO_Y = 334, HERO_H = 176;
        const others = day.ranking.slice(1, 5);
        const ROW_H = 62;
        const LIST_H = 84 + others.length * ROW_H;
        const listY = BOTTOM - LIST_H;
        const regionText = day.regions.map(shortRegion).join(' › ');
        const regionLines = countLines(regionText, font(700, 32), W - 64 - PAD * 2, 2);
        const REG_H = 104 + (regionLines - 1) * 46 + PAD;
        const regY = listY - GAP - REG_H;
        const mapRect = { x: 32, y: HERO_Y + HERO_H + GAP, w: W - 64, h: regY - GAP - (HERO_Y + HERO_H + GAP) };
        const routePoints = day.route.flat();
        const dayFlights = day.flights || [];
        // 地図の範囲には飛行機の出発地・到着地も含める
        const project = makeProjection(boundsAround([...routePoints, ...dayFlights.flatMap(f => [f.from, f.to])], mapRect, 0.14), mapRect);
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
            label: `${y}年でいちばん動いた日は ${m}月${d}日。${fmt(day.km)} km、${routeLabel}${dayFlights.length ? '（飛行機を含む）' : ''}`,
            draw(c, t) {
                const p = reducedMotion ? 1 : t / INTRO_MS;
                drawBackground(c);
                drawHeader(c, `${y}年・1日の移動距離`, 'route', `${y}年でいちばん動いた日`);

                // 日付と距離の箱
                const hx = 32, hy = HERO_Y, hw = W - 64, hh = HERO_H;
                drawBox(c, hx, hy, hw, hh);
                drawLabel(c, 'calendar', `${m}月${d}日（${weekday}）`, hx + PAD, hy + PAD + 34, { color: COLORS.text, size: 38, iconColor: COLORS.text });
                drawLabel(c, dayFlights.length ? 'plane' : 'train', `${routeLabel}${dayFlights.length ? '（飛行機）' : ''}`, hx + PAD, hy + hh - PAD - 6, { size: 28 });
                bigNumber(c, fmt(day.km * easeOut(p)), hx + hw - PAD - 76, hy + hh - PAD + 4, 136, COLORS.text, 'right');
                c.fillStyle = COLORS.sub;
                c.font = font(700, 44, FONT_NUM);
                c.textAlign = 'right';
                c.fillText('km', hx + hw - PAD, hy + hh - PAD + 4);

                // 地図
                drawBox(c, mapRect.x, mapRect.y, mapRect.w, mapRect.h);
                c.save();
                clipToBox(c, mapRect);
                drawBaseMap(c, project, { highlight: passed });
                drawRouteLines(c, project, lines, p * 1.02, 7);
                // 飛行機は点線の弧
                const flightP = easeOut((p - 0.3) / 0.7);
                if (flightP > 0) {
                    c.save();
                    c.setLineDash([12, 12]);
                    c.lineCap = 'round';
                    dayFlights.forEach(f => {
                        const [x1, y1] = project(f.from[0], f.from[1]);
                        const [x2, y2] = project(f.to[0], f.to[1]);
                        const len = Math.hypot(x2 - x1, y2 - y1) || 1;
                        const cx = (x1 + x2) / 2 - (y2 - y1) / len * len * 0.2;
                        const cy = (y1 + y2) / 2 + (x2 - x1) / len * len * 0.2;
                        const steps = 40, end = Math.round(steps * flightP);
                        c.beginPath();
                        for (let i = 0; i <= end; i++) {
                            const t2 = i / steps;
                            const px = (1 - t2) ** 2 * x1 + 2 * (1 - t2) * t2 * cx + t2 ** 2 * x2;
                            const py = (1 - t2) ** 2 * y1 + 2 * (1 - t2) * t2 * cy + t2 ** 2 * y2;
                            if (i === 0) c.moveTo(px, py); else c.lineTo(px, py);
                        }
                        c.strokeStyle = color;
                        c.lineWidth = 5;
                        c.stroke();
                        if (flightP >= 1) {
                            const t2 = 0.5;
                            const mx = (1 - t2) ** 2 * x1 + 2 * (1 - t2) * t2 * cx + t2 ** 2 * x2;
                            const my = (1 - t2) ** 2 * y1 + 2 * (1 - t2) * t2 * cy + t2 ** 2 * y2;
                            c.setLineDash([]);
                            c.beginPath();
                            c.arc(mx, my, 26, 0, Math.PI * 2);
                            c.fillStyle = '#ffffff';
                            c.fill();
                            drawIcon(c, 'plane', mx - 17, my - 17, 34, color);
                            c.setLineDash([12, 12]);
                        }
                    });
                    c.restore();
                }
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
                const ry = regY, rh = REG_H;
                drawBox(c, 32, ry, W - 64, rh);
                drawLabel(c, 'flag', '通った都道府県', 32 + PAD, ry + PAD + 24);
                c.textAlign = 'right';
                c.fillStyle = COLORS.text;
                c.font = font(800, 44, FONT_NUM);
                c.fillText(`${day.regions.length}`, W - 32 - PAD, ry + PAD + 30);
                c.textAlign = 'left';
                c.fillStyle = COLORS.text;
                c.font = font(700, 32);
                wrapText(c, regionText, 32 + PAD, ry + 104, W - 64 - PAD * 2, 46, 2);

                // ほかの日の箱
                const ly = listY, lh = LIST_H;
                drawBox(c, 32, ly, W - 64, lh);
                drawLabel(c, 'trophy', 'ほかの日', 32 + PAD, ly + PAD + 24);
                c.textAlign = 'right';
                c.fillStyle = COLORS.sub;
                c.font = font(700, 26);
                c.fillText(`1日平均 ${fmt(day.averageKm, 1)} km`, W - 32 - PAD, ly + PAD + 24);
                others.forEach((r, i) => {
                    const rowY = ly + 116 + i * ROW_H;
                    const rd = parseYmd(r.date);
                    c.globalAlpha = reducedMotion ? 1 : clamp((t - INTRO_MS * 0.5 - i * 150) / 400, 0, 1);
                    if (i > 0) {
                        c.fillStyle = COLORS.line;
                        c.fillRect(32 + PAD, rowY - 44, W - 64 - PAD * 2, 2);
                    }
                    c.textAlign = 'left';
                    c.fillStyle = COLORS.faint;
                    c.font = font(800, 34, FONT_NUM);
                    c.fillText(`${i + 2}`, 32 + PAD, rowY);
                    c.fillStyle = COLORS.text;
                    c.font = font(700, 32);
                    c.fillText(`${rd.m}/${rd.d}（${rd.weekday}）`, 108, rowY);
                    c.fillStyle = COLORS.sub;
                    c.fillText(r.startRegion && r.endRegion ? `${shortRegion(r.startRegion)} → ${shortRegion(r.endRegion)}` : '', 340, rowY);
                    c.textAlign = 'right';
                    c.fillStyle = COLORS.text;
                    c.font = font(800, 34, FONT_NUM);
                    c.fillText(`${fmt(r.km)} km`, W - 32 - PAD, rowY);
                    c.globalAlpha = 1;
                });
                drawFooter(c);
            },
        };
    }

    // ---------- 3 枚目: 泊まった場所 ----------
    function makePage3(data) {
        const stays = data.stays;
        const BOTTOM = H - 62, GAP = 16, STAT_Y = 334, STAT_H = 150, ROW_H = 54;
        const rankCount = Math.min(10, (stays.topRegions || []).length);
        const LIST_H = 84 + rankCount * ROW_H + 8;
        const listY = BOTTOM - LIST_H;
        const mapRect = { x: 32, y: STAT_Y + STAT_H + GAP, w: W - 64, h: listY - GAP - (STAT_Y + STAT_H + GAP) };
        // 地図は旅行で行った県と宿泊地が収まる範囲だけを映す (箱の中の余白を減らす)
        const extent = [];
        regions.filter(r => (stays.prefectures || []).includes(r.name))
            .forEach(r => r.lite.forEach(ring => ring.forEach(pt => extent.push(pt))));
        stays.cells.filter(cell => !cell.overseas).forEach(cell => extent.push([cell.lon, cell.lat]));
        const project = makeProjection(extent.length ? boundsAround(extent, mapRect, 0.04) : JAPAN_BOUNDS, mapRect);
        const domestic = stays.cells.filter(cell => !cell.overseas).sort((a, b) => b.nights - a.nights);
        const maxNights = Math.max(...domestic.map(cell => cell.nights), 1);
        const tripPrefs = new Set(stays.prefectures || []);
        const statusOf = name => (tripPrefs.has(name) ? 'visited' : 'none');
        const visits = data.visits || [];
        const overseasVisits = visits.filter(v => v.overseas);
        // 泊数のランキング (同じ泊数は同じ順位)
        const top = (stays.topRegions || []).slice(0, 10).map(v => ({ name: v.name, days: v.nights }));
        top.forEach((v, i) => { v.rank = i > 0 && top[i - 1].days === v.days ? top[i - 1].rank : i + 1; });
        const maxDays = Math.max(...top.map(v => v.days), 1);

        return {
            label: `旅行先。旅先で ${stays.nights} 泊、行った都道府県は ${tripPrefs.size}。`
                + `泊数の多い順に ${top.map(v => `${v.name} ${v.days}泊`).join('、')}`,
            draw(c, t) {
                const p = reducedMotion ? 1 : t / INTRO_MS;
                drawBackground(c);
                drawHeader(c, `${data.year}年・住んでいた県（〜4/13 島根、4/14〜 東京）を除く`, 'bed', '旅行先');

                // 数字の箱 2 つ
                const gap = 16, bw = (W - 64 - gap) / 2, by = STAT_Y, bh = STAT_H;
                drawStatBox(c, 32, by, bw, bh, 'moon', '旅先で泊まった', fmt(Math.round(stays.nights * easeOut(p))), '泊', { valueSize: 84 });
                drawStatBox(c, 32 + bw + gap, by, bw, bh, 'pin', '旅行で行った都道府県', `${tripPrefs.size}`,
                    overseasVisits.length ? `/ 47 + 海外${overseasVisits.length}` : '/ 47', { valueSize: 84 });

                drawBox(c, mapRect.x, mapRect.y, mapRect.w, mapRect.h);
                c.save();
                clipToBox(c, mapRect);
                drawBaseMap(c, project, { statusOf });
                // 大きな点から先に描き、小さな点を上に重ねる (小さな点が隠れないように)
                const shown = Math.ceil(domestic.length * easeOut(p));
                for (let i = 0; i < shown; i++) {
                    const cell = domestic[i];
                    const [x, y] = project(cell.lon, cell.lat);
                    const r = 5 + 17 * Math.sqrt(cell.nights / maxNights);
                    c.beginPath();
                    c.arc(x, y, r, 0, Math.PI * 2);
                    c.globalAlpha = 0.85;
                    c.fillStyle = eraColor(data, cell.era);
                    c.fill();
                    c.globalAlpha = 1;
                    c.lineWidth = 2.5;
                    c.strokeStyle = '#ffffff';
                    c.stroke();
                }
                c.restore();
                // 凡例は地図の右下 (太平洋側の空いているところ) にまとめる
                const lx = mapRect.x + mapRect.w - PAD;
                drawSwatchRow(c, ['visited', 'none'].map(k => ({ label: PREF_STYLES[k].label, color: PREF_STYLES[k].fill })), mapRect.y + mapRect.h - 72, { right: lx, size: 22, gap: 18 });
                c.textAlign = 'right';
                c.textBaseline = 'middle';
                c.fillStyle = COLORS.faint;
                c.font = font(700, 22);
                c.fillText('点の大きさ = 泊数', lx, mapRect.y + mapRect.h - 32);

                // 行った日数のランキング
                const ly = listY, lh = LIST_H;
                drawBox(c, 32, ly, W - 64, lh);
                drawLabel(c, 'trophy', 'よく泊まった旅行先', 32 + PAD, ly + PAD + 24);
                c.textAlign = 'right';
                c.textBaseline = 'alphabetic';
                c.fillStyle = COLORS.faint;
                c.font = font(700, 22);
                c.fillText('泊数', W - 32 - PAD, ly + PAD + 22);
                const rowH = ROW_H;
                top.forEach((v, i) => {
                    const rowY = ly + 78 + rowH * i + rowH * 0.62;
                    const appear = reducedMotion ? 1 : clamp((t - INTRO_MS * 0.4 - i * 90) / 500, 0, 1);
                    c.globalAlpha = appear;
                    c.textAlign = 'left';
                    c.textBaseline = 'alphabetic';
                    c.fillStyle = v.rank === 1 ? COLORS.text : COLORS.faint;
                    c.font = font(800, 30, FONT_NUM);
                    c.fillText(`${v.rank}`, 32 + PAD, rowY);
                    c.fillStyle = COLORS.text;
                    c.font = font(700, 30);
                    c.fillText(v.name, 112, rowY);
                    const barX = 290, barMax = W - 290 - 180;
                    roundRect(c, barX, rowY - 20, barMax, 16, 8);
                    c.fillStyle = '#ffffff';
                    c.fill();
                    roundRect(c, barX, rowY - 20, Math.max(16, barMax * (v.days / maxDays) * easeOut(appear)), 16, 8);
                    c.fillStyle = v.rank === 1 ? COLORS.text : '#a9a9a5';
                    c.fill();
                    c.textAlign = 'right';
                    c.fillStyle = COLORS.text;
                    c.font = font(800, 32, FONT_NUM);
                    c.fillText(fmt(v.days), W - 32 - PAD - 34, rowY);
                    c.fillStyle = COLORS.sub;
                    c.font = font(700, 24);
                    c.fillText('泊', W - 32 - PAD, rowY);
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
    let pausedByMap = false; // 地図を触ったので止めたか
    let dirty = true;        // 止まっている間も描き直しが必要か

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

    // 地図を触れるページでは、地図の上に操作用の透明な板を重ねる
    function placeMapTouch() {
        const rect = pages[pageIndex] && pages[pageIndex].interactiveRect;
        mapTouch.hidden = !rect;
        if (!rect) return;
        mapTouch.style.left = `${(rect.x / W) * 100}%`;
        mapTouch.style.top = `${(rect.y / H) * 100}%`;
        mapTouch.style.width = `${(rect.w / W) * 100}%`;
        mapTouch.style.height = `${(rect.h / H) * 100}%`;
    }

    function goTo(index) {
        if (pausedByMap) {
            pausedByMap = false;
            setPaused(false, true);
        }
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
        placeMapTouch();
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
        dirty = true;
    }

    function render() {
        const elapsed = elapsedNow();
        pages[pageIndex].draw(ctx, Math.min(elapsed, PAGE_MS));
        updateProgressBars(elapsed);
        dirty = false;
    }

    function tick() {
        requestAnimationFrame(tick);
        if (!pages.length) return;
        if (pausedAt === null && elapsedNow() >= PAGE_MS) {
            goTo(pageIndex + 1);
            return;
        }
        // 止まっている間は、地図を動かしたときだけ描き直す
        if (pausedAt === null || dirty) render();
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
            if (userPaused && !pausedByMap && pageIndex === pages.length - 1 && step > 0) return;
            goTo(pageIndex + step);
        });
        el.addEventListener('contextmenu', (event) => event.preventDefault());
    }
    bindTapZone(document.getElementById('tap-prev'), -1);
    bindTapZone(document.getElementById('tap-next'), 1);

    // 地図: 1 本指 (左ドラッグ) で回転、2 本指で拡大と移動、右ドラッグ / Shift + ドラッグで移動、ホイールで拡大
    const pointers = new Map();
    let lastPinch = null;

    function currentView() {
        const page = pages[pageIndex];
        return page && page.view;
    }

    // 画面上の px を canvas の px に直す倍率
    const cssToCanvas = () => W / canvas.clientWidth;

    function startMapInteraction() {
        const view = currentView();
        if (!view) return;
        view.interacted = true;
        // 触ったらそのページで止める (次へ進むとまた再生する)
        if (pausedAt === null) {
            pausedByMap = true;
            setPaused(true, true);
        }
    }

    function pinchState() {
        const [a, b] = [...pointers.values()];
        return { dist: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
    }

    mapTouch.addEventListener('pointerdown', (event) => {
        mapTouch.setPointerCapture(event.pointerId);
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, pan: event.button === 2 || event.shiftKey });
        if (pointers.size === 2) lastPinch = pinchState();
        startMapInteraction();
    });

    mapTouch.addEventListener('pointermove', (event) => {
        const view = currentView();
        const prev = pointers.get(event.pointerId);
        if (!view || !prev) return;
        const k = cssToCanvas();
        if (pointers.size === 1) {
            const dx = (event.clientX - prev.x) * k;
            const dy = (event.clientY - prev.y) * k;
            if (prev.pan) view.panBy(dx, dy);
            else view.rotateBy(-dx * 0.25, -dy * 0.2);
        }
        prev.x = event.clientX;
        prev.y = event.clientY;
        if (pointers.size === 2 && lastPinch) {
            const next = pinchState();
            if (lastPinch.dist > 0) view.zoomBy(next.dist / lastPinch.dist);
            view.panBy((next.mx - lastPinch.mx) * k, (next.my - lastPinch.my) * k);
            lastPinch = next;
        }
        dirty = true;
    });

    const endPointer = (event) => {
        pointers.delete(event.pointerId);
        lastPinch = pointers.size === 2 ? pinchState() : null;
    };
    mapTouch.addEventListener('pointerup', endPointer);
    mapTouch.addEventListener('pointercancel', endPointer);
    mapTouch.addEventListener('contextmenu', (event) => event.preventDefault());

    mapTouch.addEventListener('wheel', (event) => {
        const view = currentView();
        if (!view) return;
        event.preventDefault();
        startMapInteraction();
        view.zoomBy(Math.exp(-event.deltaY * 0.0015));
        dirty = true;
    }, { passive: false });

    mapTouch.addEventListener('dblclick', () => {
        const view = currentView();
        if (!view) return;
        view.reset();
        dirty = true;
    });

    pauseButton.addEventListener('click', () => {
        pausedByMap = false;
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

    // アニメーションが終わった状態のページを画像にする (地図は今の角度のまま)
    function renderPageImage(index) {
        const off = document.createElement('canvas');
        off.width = W;
        off.height = H;
        pages[index].draw(off.getContext('2d'), PAGE_MS, { forExport: true });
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
