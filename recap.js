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
    // 高さは画面の縦横比に合わせて変える (スマホでは全画面)。保存する画像はいつも 1080x1920
    const EXPORT_H = 1920;
    let H = EXPORT_H;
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
        faint: '#7d7d78', // 背景のグレーの上でも読める濃さ
        accent: '#1a1a1a',
        line: '#e4e4e1',
    };
    // 軌跡・宿泊地の点はすべてこの 1 色 (時期では塗り分けない)
    const LINE_COLOR = '#1f6fd1';
    // 都道府県は「行ったことがある (グレー)」か「まだ (白)」の 2 色だけ
    const PREF_STYLES = {
        visited: { label: '行ったことがある', fill: '#dde9f8' },
        none: { label: 'まだ', fill: '#ffffff' },
    };
    const PREF_BORDER = '#bcd2ee';
    const visitedOf = (data) => (name) => (data.prefectures[name] ? 'visited' : 'none');
    const FONT_JP = "'Zen Kaku Gothic New', 'Hiragino Sans', 'Noto Sans JP', sans-serif";
    const FONT_NUM = "'Outfit', 'Zen Kaku Gothic New', 'Hiragino Sans', sans-serif";
    const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
    // 余白は 1 種類: 画面の端・箱どうしの間・箱の内側すべて 24
    const PAD = 24;
    const M = PAD; // 画面の左右の余白
    const GAP_ = PAD; // 箱どうしの間
    // 画面上部のバー (ノッチ込み) と下のホームバーの分。保存する画像では 0
    let SAFE_T = 0;
    let SAFE_B = 0;
    let TOP = 318; // 見出しの下、最初の箱の上端
    let BOTTOM = H - M; // 最後の箱の下端 (下も左右と同じ余白)
    function setLayout(height, safeTop, safeBottom) {
        H = height;
        SAFE_T = safeTop;
        SAFE_B = safeBottom;
        TOP = 318 + SAFE_T;
        BOTTOM = H - M - SAFE_B;
    }

    const canvas = document.getElementById('story-canvas');
    const storyEl = document.getElementById('story');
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
        // 操作の案内用 (指の位置を丸、動きを矢印で表す)
        gestureDrag: { stroke: 'M12 9.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5zM12 2.5v4.5M12 17v4.5M2.5 12H7M17 12h4.5M10 4.5l2-2l2 2M10 19.5l2 2l2-2M4.5 10l-2 2l2 2M19.5 10l2 2l-2 2' },
        gesturePinch: { stroke: 'M8.5 13.5a2 2 0 1 0 0 4a2 2 0 1 0 0-4zM15.5 6.5a2 2 0 1 0 0 4a2 2 0 1 0 0-4zM6.5 17.5L3 21M3 17v4h4M17.5 6.5L21 3M17 3h4v4' },
        gestureTwist: { stroke: 'M6.5 10a2 2 0 1 0 0 4a2 2 0 1 0 0-4zM17.5 10a2 2 0 1 0 0 4a2 2 0 1 0 0-4zM5 7.5A8.5 8.5 0 0 1 17.5 5.5M17.5 5.5l.3-3M17.5 5.5l-3 .4M19 16.5A8.5 8.5 0 0 1 6.5 18.5M6.5 18.5l-.3 3M6.5 18.5l3-.4' },
        mouse: { stroke: 'M12 3a6 6 0 0 0-6 6v6a6 6 0 0 0 12 0V9a6 6 0 0 0-6-6zM6 10.5h12M12 3v7.5' },
        car: { stroke: 'M4.5 16.5v-5l2-5A2 2 0 0 1 8.4 5h7.2a2 2 0 0 1 1.9 1.5l2 5v5zM4.5 11.5h15M7 16.5v2.5M17 16.5v2.5M8 14h.01M16 14h.01' },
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

    // マウスのアイコン。part ('left' | 'right' | 'wheel') を塗る
    function drawMouseIcon(c, x, y, size, part, color) {
        c.save();
        c.translate(x, y);
        c.scale(size / 24, size / 24);
        c.fillStyle = color;
        if (part === 'wheel') {
            roundRect(c, 10.6, 5.2, 2.8, 4.2, 1.4);
            c.fill();
        } else {
            c.beginPath();
            if (part === 'left') { c.moveTo(12, 3); c.arc(12, 9, 6, -Math.PI / 2, Math.PI, true); c.lineTo(6, 10.5); c.lineTo(12, 10.5); }
            else { c.moveTo(12, 3); c.arc(12, 9, 6, -Math.PI / 2, 0); c.lineTo(18, 10.5); c.lineTo(12, 10.5); }
            c.closePath();
            c.fill();
        }
        c.restore();
        drawIcon(c, 'mouse', x, y, size, color);
    }

    // 地図の操作の案内。アイコンと短い言葉の札を右上に並べる
    function drawGestureHints(c, rect) {
        const fine = window.matchMedia('(pointer: fine)').matches;
        const items = fine
            ? [{ mouse: 'left', label: '移動' }, { mouse: 'right', label: '回転' }, { mouse: 'wheel', label: '拡大' }]
            : [{ icon: 'gestureDrag', label: '移動' }, { icon: 'gesturePinch', label: '拡大' }, { icon: 'gestureTwist', label: '回転' }];
        c.save();
        c.font = font(700, 24);
        const iconSize = 34, chipH = 52, gap = 10;
        const widths = items.map(item => 14 + iconSize + 8 + c.measureText(item.label).width + 16);
        let x = rect.x + rect.w - PAD - widths.reduce((a, b) => a + b, 0) - gap * (items.length - 1);
        const y = rect.y + PAD - 6;
        items.forEach((item, i) => {
            roundRect(c, x, y, widths[i], chipH, chipH / 2);
            c.fillStyle = 'rgba(255, 255, 255, 0.92)';
            c.fill();
            const ix = x + 14, iy = y + (chipH - iconSize) / 2;
            if (item.mouse) drawMouseIcon(c, ix, iy, iconSize, item.mouse, COLORS.text);
            else drawIcon(c, item.icon, ix, iy, iconSize, COLORS.text);
            c.fillStyle = COLORS.text;
            c.textAlign = 'left';
            c.textBaseline = 'middle';
            c.fillText(item.label, ix + iconSize + 8, y + chipH / 2 + 1);
            x += widths[i] + gap;
        });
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

    // 県の塗りは毎フレーム描くと重いので、地図の箱の大きさの画像に一度だけ描いて使い回す
    const baseMapCache = new WeakMap();
    function drawBaseMap(c, project, opts = {}) {
        const rect = project.rect;
        let layer = baseMapCache.get(project);
        if (!layer) {
            layer = document.createElement('canvas');
            layer.width = Math.ceil(rect.w);
            layer.height = Math.ceil(rect.h);
            const lc = layer.getContext('2d');
            lc.translate(-rect.x, -rect.y);
            drawBaseMapNow(lc, project, opts);
            baseMapCache.set(project, layer);
        }
        c.drawImage(layer, rect.x, rect.y);
    }

    function drawBaseMapNow(c, project, { inset = false, statusOf = () => 'none', highlight = null } = {}) {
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
    // 北が上、手前から斜めに見下ろす向きを初期値にする。大きさと中心は行った範囲に合わせて決める (fitTo)
    const TILT_DEFAULT = { yaw: 0, pitch: 42, zoom: 1, lon: 137.2, lat: 36.6 };
    const TILT_ZOOM_MIN = 0.75; // 初期の大きさに対する倍率
    const TILT_ZOOM_MAX = 2.4; // これ以上は寄せない (位置が細かく見えすぎないように)
    const TILT_PITCH_MAX = 68;
    const CAMERA_DIST = 19;    // 度の単位。小さいほど遠近感が強い

    function createTiltView(rect) {
        const view = { ...TILT_DEFAULT, rect, interacted: false };
        const kx = Math.cos(36 * DEG);
        // zoom 1 で本州が箱に収まるくらいの大きさ
        const baseScale = rect.h / 12;
        let cache = null;

        let home = { ...TILT_DEFAULT };
        view.reset = () => Object.assign(view, home);
        // points ([lon, lat]) が箱 (上下の余白 insetTop / insetBottom を除く) に収まる初期の向きを決める
        view.fitTo = (points, insetTop, insetBottom) => {
            Object.assign(view, TILT_DEFAULT);
            let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
            points.forEach(([lon, lat]) => {
                minLon = Math.min(minLon, lon); maxLon = Math.max(maxLon, lon);
                minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
            });
            view.lon = (minLon + maxLon) / 2;
            view.lat = (minLat + maxLat) / 2;
            const availH = rect.h - insetTop - insetBottom;
            const targetX = rect.x + rect.w / 2, targetY = rect.y + insetTop + availH / 2;
            for (let pass = 0; pass < 3; pass++) {
                view.prepare();
                let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
                points.forEach(([lon, lat]) => {
                    const [x, y] = view.project(lon, lat);
                    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
                });
                const k = Math.min((rect.w - PAD * 2) / (x1 - x0), availH / (y1 - y0));
                view.zoom *= pass === 0 ? k : Math.sqrt(k);
                view.prepare();
                x0 = Infinity; x1 = -Infinity; y0 = Infinity; y1 = -Infinity;
                points.forEach(([lon, lat]) => {
                    const [x, y] = view.project(lon, lat);
                    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
                });
                view.panBy(targetX - (x0 + x1) / 2, targetY - (y0 + y1) / 2);
            }
            home = { yaw: view.yaw, pitch: view.pitch, zoom: view.zoom, lon: view.lon, lat: view.lat };
            view.homeZoom = view.zoom;
        };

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
            const before = view.zoom;
            const base = view.homeZoom || 1;
            view.zoom = clamp(view.zoom * factor, base * TILT_ZOOM_MIN, base * TILT_ZOOM_MAX);
            return view.zoom / before;
        };
        // 画面上で angle (ラジアン、時計回りが正) だけ回す。(sx, sy) の下の場所はなるべく動かさない
        view.rotateAt = (angle, sx, sy) => {
            view.rotateBy(-angle / DEG, 0);
            const cx = rect.x + rect.w / 2;
            const cyScreen = rect.y + rect.h * (0.39 + 0.05 * (view.pitch / 60));
            const ox = sx - cx, oy = sy - cyScreen;
            const rx = ox * Math.cos(angle) - oy * Math.sin(angle);
            const ry = ox * Math.sin(angle) + oy * Math.cos(angle);
            view.panBy(ox - rx, oy - ry);
        };
        // (sx, sy) (canvas の px) の下にある場所を動かさずに拡大・縮小する (本家のホイールと同じ)
        view.zoomAt = (factor, sx, sy) => {
            const f = view.zoomBy(factor);
            const cx = rect.x + rect.w / 2;
            const cyScreen = rect.y + rect.h * (0.39 + 0.05 * (view.pitch / 60));
            view.panBy((sx - cx) * (1 - f), (sy - cyScreen) * (1 - f));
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
        // 海と陸は、向きが変わったときだけ描き直す (アニメーション中は画像を使い回す)
        const landKey = [view.yaw, view.pitch, view.zoom, view.lon, view.lat].join('|');
        if (!view.landLayer || view.landKey !== landKey) {
            const layer = view.landLayer || document.createElement('canvas');
            layer.width = Math.ceil(rect.w);
            layer.height = Math.ceil(rect.h);
            const lc = layer.getContext('2d');
            lc.translate(-rect.x, -rect.y);
            lc.fillStyle = COLORS.box;
            lc.fillRect(rect.x, rect.y, rect.w, rect.h);
            // 陸の厚み: 少し下にずらした影を先に描く
            const top = regions.map(region => ({ name: region.name, paths: region.lite.map(ring => ringPath(ring, 0)) }));
            lc.fillStyle = '#c6d8f0';
            regions.forEach(region => region.lite.forEach(ring => lc.fill(ringPath(ring, -0.22))));
            // 県の塗り
            top.forEach(({ name, paths }) => {
                lc.fillStyle = (PREF_STYLES[statusOf(name)] || PREF_STYLES.none).fill;
                paths.forEach(path => lc.fill(path));
            });
            lc.lineJoin = 'round';
            lc.lineWidth = 1.2;
            lc.strokeStyle = PREF_BORDER;
            top.forEach(({ paths }) => paths.forEach(path => lc.stroke(path)));
            view.landLayer = layer;
            view.landKey = landKey;
        }
        c.drawImage(view.landLayer, rect.x, rect.y);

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
    // 見出しは 1 かたまり: タイトルの下に補足。サイト名は画面上部のバーにあるので描かない
    function drawHeader(c, note, icon, title) {
        c.textAlign = 'left';
        c.textBaseline = 'alphabetic';
        drawIcon(c, icon, M, 196 + SAFE_T, 56, COLORS.text);
        c.fillStyle = COLORS.text;
        fitText(c, title, M + 74, 246 + SAFE_T, W - M * 2 - 74, 900, 60);
        c.fillStyle = COLORS.sub;
        c.font = font(700, 26);
        c.fillText(note, M, 290 + SAFE_T);
    }

    // 保存する画像には上部のバーが入らないので、その位置にサイト名を入れる
    function drawBrand(c, forExport) {
        if (!forExport) return;
        c.textAlign = 'left';
        c.textBaseline = 'alphabetic';
        c.fillStyle = COLORS.text;
        c.font = font(900, 30);
        c.fillText('キセキ・カサネテ  RECAP', M, 128);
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
        const dx = align === 'left' ? m.actualBoundingBoxLeft : align === 'right' ? -m.actualBoundingBoxRight : 0;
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


    // ---------- 1 枚目: 大学 3 年間の軌跡 ----------
    function makePage1(data) {
        // 下段: 左に総移動距離、右に都道府県と外泊を縦に 2 つ。残りを地図に
        // 右上の箱の数字と左の総移動距離の数字は、ベースラインを揃える (NUM_BASE)
        const GAP = GAP_, STAT_W = 300, NUM_BASE = 140;
        const STAT1_H = NUM_BASE + PAD - 4, STAT2_H = 136;
        const TOTAL_H = STAT1_H + GAP + STAT2_H;
        const totalY = BOTTOM - TOTAL_H;
        const mapRect = { x: M, y: TOP, w: W - M * 2, h: totalY - GAP - TOP };
        const view = createTiltView(mapRect);
        // 初期の向き: 北が上。行った県と軌跡がちょうど収まる大きさ (上は操作の案内、下は凡例の分をあける)
        {
            const fitPoints = [];
            regions.filter(r => data.prefectures[r.name]).forEach(r => r.lite.forEach(ring => ring.forEach(pt => fitPoints.push(pt))));
            data.eras.forEach(era => data.track[era.code].forEach(line => line.forEach(pt => fitPoints.push(pt))));
            // 東京都の小笠原諸島などの離島まで入れると本土が小さくなるので、本土の範囲に絞る
            const mainland = fitPoints.filter(([lon, lat]) => lon >= JAPAN_BOUNDS.minLon && lon <= JAPAN_BOUNDS.maxLon
                && lat >= 31 && lat <= JAPAN_BOUNDS.maxLat);
            if (mainland.length) view.fitTo(mainland, PAD + 72, 72);
        }
        const s = data.summary;
        const start = jstParts(data.period.start);
        const end = jstParts(data.period.end);

        return {
            label: `${data.year}年の軌跡。空路も含めた総移動距離 ${fmt(s.totalKm)} km、訪れた都道府県 ${s.prefectureCount}、外泊 ${s.awayNights} 泊`,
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
                ], mapRect.y + mapRect.h - 32, { left: mapRect.x + PAD, size: 24, gap: 20 });

                // 操作の案内 (保存する画像には入れない)
                if (!forExport && !view.interacted) drawGestureHints(c, mapRect);

                // 総移動距離 (空路・海路も含む)
                const bx = M, by = totalY, bw = W - M * 2 - STAT_W - GAP, bh = TOTAL_H;
                drawBox(c, bx, by, bw, bh);
                drawLabel(c, 'ruler', '総移動距離（空路も含む）', bx + PAD, by + PAD + 24);
                const w = bigNumber(c, fmt(s.totalKm * easeOut(p)), bx + PAD, by + NUM_BASE, 96, COLORS.text);
                c.fillStyle = COLORS.sub;
                c.font = font(700, 36, FONT_NUM);
                c.textAlign = 'left';
                c.fillText('km', bx + PAD + w + 10, by + NUM_BASE);
                // 補足 (地球何周分) は数字の下に弱く
                drawLabel(c, 'globe', `地球 ${fmt(s.totalKm / EARTH_KM, 1)} 周分`, bx + PAD, by + NUM_BASE + 50, { size: 24 });
                // 陸・空・海の内訳
                const modes = [
                    { icon: 'train', label: '陸', km: s.landKm, color: '#3b3f4c' },
                    { icon: 'plane', label: '空', km: s.airKm, color: '#0a8fd6' },
                    { icon: 'ship', label: '海', km: s.seaKm, color: '#14a3a3' },
                ];
                // 箱の下端に置き、右下の「外泊」の箱の数字と下を揃える
                const cellGap = 12, cellH = 60;
                const cellW = (bw - PAD * 2 - cellGap * 2) / 3;
                modes.forEach((mode, i) => {
                    const cx = bx + PAD + i * (cellW + cellGap);
                    const cy = by + bh - PAD - cellH;
                    roundRect(c, cx, cy, cellW, cellH, 14);
                    c.fillStyle = '#ffffff';
                    c.fill();
                    // アイコンのすぐ後ろに数字を左揃えで置く (箱ごとに間が変わらないように)
                    drawIcon(c, mode.icon, cx + 14, cy + 16, 28, mode.color);
                    c.textBaseline = 'middle';
                    c.textAlign = 'left';
                    c.fillStyle = COLORS.text;
                    c.font = font(800, 28, FONT_NUM);
                    const num = fmt(mode.km * easeOut(p));
                    c.fillText(num, cx + 52, cy + cellH / 2 + 1);
                    const nw = c.measureText(num).width;
                    c.fillStyle = COLORS.sub;
                    c.font = font(700, 20, FONT_NUM);
                    c.fillText('km', cx + 52 + nw + 6, cy + cellH / 2 + 2);
                });

                // 右側に縦に 2 つ
                const sx = W - M - STAT_W;
                drawStatBox(c, sx, totalY, STAT_W, STAT1_H, 'flag', '都道府県', `${s.prefectureCount}`, `/ ${s.prefectureTotal}`, { valueSize: 68 });
                drawStatBox(c, sx, totalY + STAT1_H + GAP, STAT_W, STAT2_H, 'moon', '外泊', `${s.awayNights}`, '泊', { valueSize: 68 });
                drawBrand(c, forExport);
            },
        };
    }

    // ---------- 2 枚目: 2026 年でいちばん動いた日 (陸路) ----------
    function makePage2(data) {
        const day = data.bestDay;
        if (!day) return null;
        // 上に日付の箱、下に「ほかの日」。残りを地図に (通った都道府県は日付の箱に入れる)
        const GAP = GAP_, HERO_Y = TOP, HERO_H = 176;
        const others = day.ranking.slice(1, 5);
        const ROW_H = 62;
        const LIST_H = 84 + others.length * ROW_H;
        const listY = BOTTOM - LIST_H;
        const mapRect = { x: M, y: HERO_Y + HERO_H + GAP, w: W - M * 2, h: listY - GAP - (HERO_Y + HERO_H + GAP) };
        const routePoints = day.route.flat();
        const dayFlights = day.flights || [];
        // 地図の範囲には飛行機の出発地・到着地も含める
        const project = makeProjection(boundsAround([...routePoints, ...dayFlights.flatMap(f => [f.from, f.to])], mapRect, 0.14), mapRect);
        const color = eraColor(data, day.era);
        const lines = day.route.map(line => ({ line, color }));
        const passed = new Set(day.regions);
        const { y, m, d, weekday } = parseYmd(day.date);
        // 通った都道府県を順に。多いときは出発と到着だけ
        const routeLabel = day.regions.length && day.regions.length <= 4
            ? day.regions.map(shortRegion).join(' › ')
            : day.startRegion && day.endRegion && day.startRegion !== day.endRegion
                ? `${shortRegion(day.startRegion)} → ${shortRegion(day.endRegion)}（${day.regions.length}都道府県）`
                : (day.startRegion ? shortRegion(day.startRegion) : '');
        const first = routePoints[0];
        const last = routePoints[routePoints.length - 1];

        return {
            label: `${y}年でいちばん動いた日は ${m}月${d}日。${fmt(day.km)} km、${routeLabel}${dayFlights.length ? '（飛行機を含む）' : ''}`,
            draw(c, t, { forExport = false } = {}) {
                const p = reducedMotion ? 1 : t / INTRO_MS;
                drawBackground(c);
                drawHeader(c, `${y}年・1日の移動距離`, 'route', `${y}年でいちばん動いた日`);

                // 日付と距離の箱
                const hx = M, hy = HERO_Y, hw = W - M * 2, hh = HERO_H;
                drawBox(c, hx, hy, hw, hh);
                drawLabel(c, 'calendar', `${m}月${d}日（${weekday}）`, hx + PAD, hy + PAD + 34, { color: COLORS.text, size: 38, iconColor: COLORS.text });
                drawLabel(c, dayFlights.length ? 'plane' : 'train', routeLabel, hx + PAD, hy + hh - PAD - 6, { size: 28 });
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
                            const ax = (1 - t2) ** 2 * x1 + 2 * (1 - t2) * t2 * cx + t2 ** 2 * x2;
                            const ay = (1 - t2) ** 2 * y1 + 2 * (1 - t2) * t2 * cy + t2 ** 2 * y2;
                            // 弧のふくらむ側へ線から離して置く
                            const [mx, my] = offsetFromLine(ax, ay, ax - (x1 + x2) / 2, ay - (y1 + y2) / 2, x2 - x1, y2 - y1);
                            c.setLineDash([]);
                            drawRouteBadge(c, 'plane', mx, my, color);
                            c.setLineDash([12, 12]);
                        }
                    });
                    c.restore();
                }
                // 地上の区間 (車) にも車のアイコンを置く。画面上で短すぎる区間は除き、いちばん長い区間には必ず置く
                if (dayFlights.length && p >= 1) {
                    const ground = day.route.map(line => {
                        const pts = line.map(([lon, lat]) => project(lon, lat));
                        let len = 0;
                        for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
                        return { pts, len };
                    }).sort((a, b) => b.len - a.len);
                    ground.forEach((g, i) => {
                        if (g.pts.length < 2 || (i > 0 && g.len < 90)) return;
                        // 線の長さの半分の位置
                        let half = g.len / 2, k = 1;
                        for (; k < g.pts.length; k++) {
                            const seg = Math.hypot(g.pts[k][0] - g.pts[k - 1][0], g.pts[k][1] - g.pts[k - 1][1]);
                            if (half <= seg) break;
                            half -= seg;
                        }
                        const [ax, ay] = g.pts[k - 1], [bx, by] = g.pts[Math.min(k, g.pts.length - 1)];
                        const seg = Math.hypot(bx - ax, by - ay) || 1;
                        const px = ax + (bx - ax) * Math.min(1, half / seg);
                        const py = ay + (by - ay) * Math.min(1, half / seg);
                        // 線の向きに直角な 2 方向のうち、ほかの線や出発・到着の印から遠い側へ離して置く
                        const others = [...ground.flatMap(o => o.pts), ...[first, last].filter(Boolean).map(pt => project(pt[0], pt[1]))];
                        const clearance = ([qx, qy]) => Math.min(...others.map(([ox, oy]) => Math.hypot(ox - qx, oy - qy)));
                        const sideA = offsetFromLine(px, py, by - ay, -(bx - ax), bx - ax, by - ay);
                        const sideB = offsetFromLine(px, py, -(by - ay), bx - ax, bx - ax, by - ay);
                        const [mx, my] = clearance(sideA) >= clearance(sideB) ? sideA : sideB;
                        drawRouteBadge(c, 'car', mx, my, color);
                    });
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

                // ほかの日の箱
                const ly = listY, lh = LIST_H;
                drawBox(c, M, ly, W - M * 2, lh);
                drawLabel(c, 'trophy', 'ほかの日', M + PAD, ly + PAD + 24);
                c.textAlign = 'right';
                c.fillStyle = COLORS.sub;
                c.font = font(700, 26);
                c.fillText(`1日平均 ${fmt(day.averageKm, 1)} km`, W - M - PAD, ly + PAD + 24);
                others.forEach((r, i) => {
                    const rowY = ly + 116 + i * ROW_H;
                    const rd = parseYmd(r.date);
                    c.globalAlpha = reducedMotion ? 1 : clamp((t - INTRO_MS * 0.5 - i * 150) / 400, 0, 1);
                    if (i > 0) {
                        c.fillStyle = COLORS.line;
                        c.fillRect(M + PAD, rowY - 44, W - M * 2 - PAD * 2, 2);
                    }
                    c.textAlign = 'left';
                    c.fillStyle = COLORS.faint;
                    c.font = font(800, 34, FONT_NUM);
                    c.fillText(`${i + 2}`, M + PAD, rowY);
                    c.fillStyle = COLORS.text;
                    c.font = font(700, 32);
                    c.fillText(`${rd.m}/${rd.d}（${rd.weekday}）`, 108, rowY);
                    c.fillStyle = COLORS.sub;
                    c.fillText(r.startRegion && r.endRegion ? `${shortRegion(r.startRegion)} → ${shortRegion(r.endRegion)}` : '', 340, rowY);
                    c.textAlign = 'right';
                    c.fillStyle = COLORS.text;
                    c.font = font(800, 34, FONT_NUM);
                    c.fillText(`${fmt(r.km)} km`, W - M - PAD, rowY);
                    c.globalAlpha = 1;
                });
                drawBrand(c, forExport);
            },
        };
    }

    // ---------- 3 枚目: 泊まった場所 ----------
    // マップピン: 先端が (x, y)、頭の半径が r
    function drawPin(c, x, y, r, color) {
        const d = r * 2.4; // 先端から頭の中心まで
        const cy = y - d;
        const phi = Math.acos(r / d);
        c.beginPath();
        c.moveTo(x, y);
        c.arc(x, cy, r, Math.PI / 2 + phi, Math.PI / 2 - phi + Math.PI * 2);
        c.closePath();
        c.fillStyle = color;
        c.fill();
        c.lineJoin = 'round';
        c.lineWidth = 2.5;
        c.strokeStyle = '#ffffff';
        c.stroke();
        c.beginPath();
        c.arc(x, cy, r * 0.38, 0, Math.PI * 2);
        c.fillStyle = '#ffffff';
        c.fill();
    }

    // 線の上の点 (x, y) から、向き (nx, ny) へアイコンをずらした位置。
    // 向きが決まらないときは線の向き (tx, ty) に直角な方向
    const BADGE_R = 24, BADGE_GAP = 16;
    function offsetFromLine(x, y, nx, ny, tx, ty) {
        let len = Math.hypot(nx, ny);
        if (len < 1) { nx = ty; ny = -tx; len = Math.hypot(nx, ny) || 1; }
        nx /= len; ny /= len;
        const d = BADGE_R + BADGE_GAP;
        return [x + nx * d, y + ny * d];
    }

    // 移動手段のアイコン (白い丸に色のアイコン、細い縁取り)
    function drawRouteBadge(c, icon, x, y, color) {
        c.save();
        c.beginPath();
        c.arc(x, y, BADGE_R, 0, Math.PI * 2);
        c.fillStyle = '#ffffff';
        c.fill();
        c.lineWidth = 2;
        c.strokeStyle = color;
        c.stroke();
        c.restore();
        drawIcon(c, icon, x - 16, y - 16, 32, color);
    }

    function makePage3(data) {
        const stays = data.stays;
        const GAP = GAP_, STAT_Y = TOP, STAT_H = 136, ROW_H = 56, RANK_MAX = 5;
        const rankCount = Math.min(RANK_MAX, (stays.topRegions || []).length);
        const LIST_H = 78 + rankCount * ROW_H + 4;
        const listY = BOTTOM - LIST_H;
        const mapRect = { x: M, y: STAT_Y + STAT_H + GAP, w: W - M * 2, h: listY - GAP - (STAT_Y + STAT_H + GAP) };
        // 地図は旅行で行った県と宿泊地が収まる範囲だけを映す (箱の中の余白を減らす)
        const extent = [];
        regions.filter(r => (stays.prefectures || []).includes(r.name))
            .forEach(r => r.lite.forEach(ring => ring.forEach(pt => extent.push(pt))));
        stays.cells.filter(cell => !cell.overseas).forEach(cell => extent.push([cell.lon, cell.lat]));
        // 東京都の小笠原諸島などの離島まで入れると本土が片寄るので、本土の範囲に絞ってから中央に置く
        const mainland = extent.filter(([lon, lat]) => lon >= JAPAN_BOUNDS.minLon && lon <= JAPAN_BOUNDS.maxLon
            && lat >= 31 && lat <= JAPAN_BOUNDS.maxLat);
        // 下の凡例の分をあけた範囲の中央に置く
        const fitRect = { x: mapRect.x, y: mapRect.y, w: mapRect.w, h: mapRect.h - 56 };
        const project = makeProjection(mainland.length ? boundsAround(mainland, fitRect, 0.06) : JAPAN_BOUNDS, fitRect);
        project.rect = mapRect;
        const domestic = stays.cells.filter(cell => !cell.overseas).sort((a, b) => b.nights - a.nights);
        const maxNights = Math.max(...domestic.map(cell => cell.nights), 1);
        const tripPrefs = new Set(stays.prefectures || []);
        const statusOf = name => (tripPrefs.has(name) ? 'visited' : 'none');
        const visits = data.visits || [];
        const overseasVisits = visits.filter(v => v.overseas);
        // 泊数のランキング (同じ泊数は同じ順位)
        const top = (stays.topRegions || []).slice(0, RANK_MAX).map(v => ({ name: v.name, days: v.nights }));
        top.forEach((v, i) => { v.rank = i > 0 && top[i - 1].days === v.days ? top[i - 1].rank : i + 1; });
        const maxDays = Math.max(...top.map(v => v.days), 1);

        return {
            label: `旅行先。旅先で ${stays.nights} 泊、行った都道府県は ${tripPrefs.size}。`
                + `泊数の多い順に ${top.map(v => `${v.name} ${v.days}泊`).join('、')}`,
            draw(c, t, { forExport = false } = {}) {
                const p = reducedMotion ? 1 : t / INTRO_MS;
                drawBackground(c);
                drawHeader(c, `${data.year}年・住んでいた県（〜4/13 島根、4/14〜 東京）を除く`, 'bed', '旅行先');

                // 数字の箱 2 つ
                const gap = GAP_, bw = (W - M * 2 - gap) / 2, by = STAT_Y, bh = STAT_H;
                drawStatBox(c, M, by, bw, bh, 'moon', '旅先での宿泊', fmt(Math.round(stays.nights * easeOut(p))), '泊', { valueSize: 68 });
                drawStatBox(c, M + bw + gap, by, bw, bh, 'pin', '旅先の都道府県', `${tripPrefs.size}`,
                    overseasVisits.length ? `/ 47 + 海外${overseasVisits.length}` : '/ 47', { valueSize: 68 });

                drawBox(c, mapRect.x, mapRect.y, mapRect.w, mapRect.h);
                c.save();
                clipToBox(c, mapRect);
                drawBaseMap(c, project, { statusOf });
                // 宿泊地はマップピン。泊数の多い順に現れ、描くのは北から南の順
                // (南のピンが手前に来るので、ピンの先が隠れない)
                const shown = Math.ceil(domestic.length * easeOut(p));
                domestic.slice(0, shown)
                    .map(cell => ({ cell, pt: project(cell.lon, cell.lat) }))
                    .sort((a, b) => a.pt[1] - b.pt[1])
                    .forEach(({ cell, pt }) => {
                        const r = 9 + 11 * Math.sqrt(cell.nights / maxNights);
                        drawPin(c, pt[0], pt[1], r, eraColor(data, cell.era));
                    });
                c.restore();
                // 凡例は 1 枚目と同じく地図の左下、箱の内側の余白に揃える
                drawSwatchRow(c, [
                    { label: '宿泊地（ピンの大きさ = 泊数）', color: LINE_COLOR },
                    ...['visited', 'none'].map(k => ({ label: PREF_STYLES[k].label, color: PREF_STYLES[k].fill })),
                ], mapRect.y + mapRect.h - 32, { left: mapRect.x + PAD, size: 24, gap: 20 });

                // 泊数のランキング (トップ 5)
                const ly = listY, lh = LIST_H;
                drawBox(c, M, ly, W - M * 2, lh);
                drawLabel(c, 'trophy', 'よく泊まった旅行先', M + PAD, ly + PAD + 24);
                const rowH = ROW_H;
                top.forEach((v, i) => {
                    const rowY = ly + 72 + rowH * i + rowH * 0.62;
                    const appear = reducedMotion ? 1 : clamp((t - INTRO_MS * 0.4 - i * 90) / 500, 0, 1);
                    c.globalAlpha = appear;
                    c.textAlign = 'left';
                    c.textBaseline = 'alphabetic';
                    c.fillStyle = v.rank === 1 ? COLORS.text : COLORS.faint;
                    c.font = font(800, 30, FONT_NUM);
                    c.fillText(`${v.rank}`, M + PAD, rowY);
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
                    c.fillText(fmt(v.days), W - M - PAD - 34, rowY);
                    c.fillStyle = COLORS.sub;
                    c.font = font(700, 24);
                    c.fillText('泊', W - M - PAD, rowY);
                    c.globalAlpha = 1;
                });
                drawBrand(c, forExport);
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
            bar.firstChild.style.transform = `scaleX(${fill})`;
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
        // 描き直すのはアニメーションの間と、地図を動かしたときだけ。進行バーは HTML なので毎フレーム更新する
        const elapsed = elapsedNow();
        const animMs = pages[pageIndex].animMs ?? INTRO_MS;
        if (dirty || (pausedAt === null && elapsed < animMs + 200)) render();
        else updateProgressBars(elapsed);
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
        return {
            dist: Math.hypot(a.x - b.x, a.y - b.y),
            angle: Math.atan2(b.y - a.y, b.x - a.x),
            mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2,
        };
    }

    // 操作は本家 (地図サイト) と同じ:
    //   マウス: 左ドラッグで移動、右ドラッグで回転、中ドラッグで拡大縮小、ホイールでカーソル位置へ拡大縮小
    //   タッチ: 1 本指で移動、2 本指でピンチ (拡大縮小と移動)
    // 指を離したあとも少し滑る (本家の慣性と同じ感じ)
    const canvasPoint = (clientX, clientY) => {
        const box = canvas.getBoundingClientRect();
        return [(clientX - box.left) * cssToCanvas(), (clientY - box.top) * cssToCanvas()];
    };
    let inertia = null; // { kind: 'pan' | 'rotate', vx, vy }
    let inertiaFrame = 0;
    function stopInertia() {
        inertia = null;
        cancelAnimationFrame(inertiaFrame);
    }
    function runInertia() {
        const view = currentView();
        if (!view || !inertia) return;
        if (inertia.kind === 'pan') view.panBy(inertia.vx, inertia.vy);
        else view.rotateBy(inertia.vx, inertia.vy);
        inertia.vx *= 0.9;
        inertia.vy *= 0.9;
        dirty = true;
        if (Math.hypot(inertia.vx, inertia.vy) > 0.05) inertiaFrame = requestAnimationFrame(runInertia);
        else inertia = null;
    }

    // タッチは touch イベントで扱う (iPhone では 2 本指の操作が pointer イベントに届かないことがあるため)。
    // マウスとペンは pointer イベント
    mapTouch.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'touch') return;
        stopInertia();
        mapTouch.setPointerCapture(event.pointerId);
        const mode = event.pointerType === 'mouse'
            ? (event.button === 2 ? 'rotate' : event.button === 1 ? 'zoom' : 'pan')
            : 'pan';
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, mode, vx: 0, vy: 0 });
        if (pointers.size === 2) lastPinch = pinchState();
        startMapInteraction();
    });

    mapTouch.addEventListener('pointermove', (event) => {
        if (event.pointerType === 'touch') return;
        const view = currentView();
        const prev = pointers.get(event.pointerId);
        if (!view || !prev) return;
        const k = cssToCanvas();
        if (pointers.size === 1) {
            const dx = (event.clientX - prev.x) * k;
            const dy = (event.clientY - prev.y) * k;
            if (prev.mode === 'pan') {
                view.panBy(dx, dy);
                prev.vx = dx; prev.vy = dy;
            } else if (prev.mode === 'rotate') {
                const ry = -dx * 0.25, rp = -dy * 0.2;
                view.rotateBy(ry, rp);
                prev.vx = ry; prev.vy = rp;
            } else {
                view.zoomBy(Math.pow(0.95, dy / 10));
            }
        }
        prev.x = event.clientX;
        prev.y = event.clientY;
        if (pointers.size === 2 && lastPinch) {
            const next = pinchState();
            const [px, py] = canvasPoint(next.mx, next.my);
            if (lastPinch.dist > 0) view.zoomAt(next.dist / lastPinch.dist, px, py);
            // 2 本指をひねると回転 (指の真ん中を中心に回す)
            let dAngle = next.angle - lastPinch.angle;
            if (dAngle > Math.PI) dAngle -= Math.PI * 2;
            if (dAngle < -Math.PI) dAngle += Math.PI * 2;
            if (Math.abs(dAngle) > 0.002) view.rotateAt(dAngle, px, py);
            view.panBy((next.mx - lastPinch.mx) * k, (next.my - lastPinch.my) * k);
            lastPinch = next;
        }
        dirty = true;
    });

    const endPointer = (event) => {
        if (event.pointerType === 'touch') return;
        const prev = pointers.get(event.pointerId);
        pointers.delete(event.pointerId);
        lastPinch = pointers.size === 2 ? pinchState() : null;
        if (prev && pointers.size === 0 && (prev.mode === 'pan' || prev.mode === 'rotate')
            && event.type === 'pointerup' && Math.hypot(prev.vx, prev.vy) > 1) {
            inertia = { kind: prev.mode, vx: prev.vx, vy: prev.vy };
            inertiaFrame = requestAnimationFrame(runInertia);
        }
    };
    mapTouch.addEventListener('pointerup', endPointer);
    mapTouch.addEventListener('pointercancel', endPointer);
    mapTouch.addEventListener('contextmenu', (event) => event.preventDefault());

    // ---- タッチ: 1 本指で移動、2 本指でピンチ (拡大縮小)・ひねり (回転)・ずらし (移動) ----
    let touchLast = null; // { x, y } (1 本指) または pinchState と同じ形 (2 本指)
    let touchVel = { x: 0, y: 0 };
    const touchState = (touches) => {
        if (touches.length >= 2) {
            const a = touches[0], b = touches[1];
            return {
                n: 2,
                dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
                angle: Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX),
                mx: (a.clientX + b.clientX) / 2, my: (a.clientY + b.clientY) / 2,
            };
        }
        return { n: 1, mx: touches[0].clientX, my: touches[0].clientY };
    };
    mapTouch.addEventListener('touchstart', (event) => {
        event.preventDefault();
        stopInertia();
        startMapInteraction();
        touchLast = touchState(event.touches);
        touchVel = { x: 0, y: 0 };
    }, { passive: false });
    mapTouch.addEventListener('touchmove', (event) => {
        event.preventDefault();
        const view = currentView();
        if (!view || !touchLast || !event.touches.length) return;
        const next = touchState(event.touches);
        const k = cssToCanvas();
        if (next.n !== touchLast.n) { touchLast = next; return; } // 指の数が変わった瞬間は跳ばないように基準だけ取り直す
        const dx = (next.mx - touchLast.mx) * k, dy = (next.my - touchLast.my) * k;
        if (next.n === 2) {
            const [px, py] = canvasPoint(next.mx, next.my);
            if (touchLast.dist > 0) view.zoomAt(next.dist / touchLast.dist, px, py);
            let dAngle = next.angle - touchLast.angle;
            if (dAngle > Math.PI) dAngle -= Math.PI * 2;
            if (dAngle < -Math.PI) dAngle += Math.PI * 2;
            if (Math.abs(dAngle) > 0.001) view.rotateAt(dAngle, px, py);
        }
        view.panBy(dx, dy);
        touchVel = next.n === 1 ? { x: dx, y: dy } : { x: 0, y: 0 };
        touchLast = next;
        dirty = true;
    }, { passive: false });
    const touchEnd = (event) => {
        event.preventDefault();
        if (event.touches.length) { touchLast = touchState(event.touches); return; }
        touchLast = null;
        if (event.type === 'touchend' && Math.hypot(touchVel.x, touchVel.y) > 1) {
            inertia = { kind: 'pan', vx: touchVel.x, vy: touchVel.y };
            inertiaFrame = requestAnimationFrame(runInertia);
        }
    };
    mapTouch.addEventListener('touchend', touchEnd, { passive: false });
    mapTouch.addEventListener('touchcancel', touchEnd, { passive: false });
    // iPhone の Safari が 2 本指の操作をページの拡大に使わないように
    ['gesturestart', 'gesturechange', 'gestureend'].forEach(type => mapTouch.addEventListener(type, (event) => event.preventDefault(), { passive: false }));

    mapTouch.addEventListener('wheel', (event) => {
        const view = currentView();
        if (!view) return;
        event.preventDefault();
        stopInertia();
        startMapInteraction();
        const [px, py] = canvasPoint(event.clientX, event.clientY);
        view.zoomAt(Math.pow(0.95, -event.deltaY / 40), px, py);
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
    // 保存する画像は画面の大きさによらず 1080x1920。その大きさでページを作り直して描く
    function renderPageImage(index) {
        const off = document.createElement('canvas');
        const saved = [H, SAFE_T, SAFE_B];
        setLayout(EXPORT_H, 0, 0);
        try {
            off.width = W;
            off.height = H;
            const page = pages[index].factory(recapData);
            if (page.view && pages[index].view) copyViewState(pages[index].view, page.view);
            page.draw(off.getContext('2d'), PAGE_MS, { forExport: true });
        } finally {
            setLayout(...saved);
        }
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

    // ---------- 画面の大きさ ----------
    let recapData = null;
    let resizeTimer = 0;
    const FACTORIES = [makePage1, makePage2, makePage3];

    function copyViewState(from, to) {
        // 触っていなければ、新しい大きさで決めた初期の向きのままにする
        if (!from.interacted) return;
        ['yaw', 'pitch', 'zoom', 'lon', 'lat', 'interacted'].forEach(key => { to[key] = from[key]; });
    }

    // ページを今の大きさで作り直す (地図の向きは引き継ぐ)
    function buildPages() {
        const old = pages;
        pages = FACTORIES.map(factory => {
            const page = factory(recapData);
            if (page) page.factory = factory;
            return page;
        }).filter(Boolean);
        pages.forEach((page, i) => {
            if (page.view && old[i] && old[i].view) copyViewState(old[i].view, page.view);
        });
        if (pageIndex >= pages.length) pageIndex = 0;
        // 地図の画像を先に作っておく (ページを開いた最初のフレームで引っかからないように)
        const scratch = document.createElement('canvas');
        scratch.width = W;
        scratch.height = H;
        const sc = scratch.getContext('2d');
        pages.forEach(page => page.draw(sc, PAGE_MS, { forExport: true }));
    }

    function cssEnv(name) {
        const probe = document.createElement('div');
        probe.style.cssText = `position:fixed;visibility:hidden;height:env(${name}, 0px)`;
        document.body.appendChild(probe);
        const value = probe.getBoundingClientRect().height;
        probe.remove();
        return value;
    }

    // 縦長の画面 (スマホ) では画面いっぱいに描く。横長の画面では 9:16 の枠を画面の高さに合わせる
    // 大きさが変わったら true
    function applyScreenLayout() {
        const vw = window.innerWidth, vh = window.innerHeight;
        const full = vw / vh <= 0.75;
        let height = EXPORT_H, cssW, cssH, safeT = 0, safeB = 0;
        if (full) {
            height = clamp(Math.round(W * vh / vw), EXPORT_H, 2400);
            cssW = Math.min(vw, vh * W / height);
            cssH = cssW * height / W;
            const k = W / cssW;
            safeT = Math.round(cssEnv('safe-area-inset-top') * k);
            safeB = Math.round(cssEnv('safe-area-inset-bottom') * k);
        } else {
            cssH = vh - 20;
            cssW = cssH * W / height;
        }
        storyEl.classList.toggle('full', full);
        storyEl.style.width = `${cssW}px`;
        storyEl.style.height = `${cssH}px`;
        const changed = height !== H || safeT !== SAFE_T || safeB !== SAFE_B || canvas.height !== height;
        setLayout(height, safeT, safeB);
        if (canvas.height !== height) canvas.height = height;
        return changed;
    }

    async function boot() {
        try {
            const [recap, japan] = await Promise.all([
                fetch('data/recap.json').then(r => { if (!r.ok) throw new Error(`recap.json: HTTP ${r.status}`); return r.json(); }),
                fetch('data/japan-prefectures.json').then(r => { if (!r.ok) throw new Error(`japan-prefectures.json: HTTP ${r.status}`); return r.json(); }),
                waitForFonts(),
            ]);
            prepareRegions(japan);
            recapData = recap;
            applyScreenLayout();
            buildPages();
            buildProgressBars();
            window.addEventListener('resize', () => {
                clearTimeout(resizeTimer);
                resizeTimer = setTimeout(() => {
                    if (applyScreenLayout()) {
                        buildPages();
                        placeMapTouch();
                        dirty = true;
                    }
                }, 150);
            });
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
