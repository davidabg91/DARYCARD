/**
 * Поправяне на трасе: линията е гъста поредица от точки, а „хващачите“ са
 * номера на точки в нея. Местенето на хващач сменя само парчето между двата
 * му съседа — останалото остава, както е построено от GPS.
 *
 * Записът е същият като на functions/src/shapeGeometry.ts.
 */

export interface Pt { lat: number; lng: number }

/** По-далечна спирка се брои за подмината; над 200 м сървърът не дава трасето на курса. */
export const FAR_M = 150;

export const metres = (a: Pt, b: Pt) => {
    const kx = Math.cos(a.lat * Math.PI / 180) * 111195;
    return Math.hypot((b.lng - a.lng) * kx, (b.lat - a.lat) * 111195);
};

export const lengthKm = (line: Pt[]) =>
    Math.round(line.reduce((n, p, i) => (i ? n + metres(line[i - 1], p) : 0), 0) / 100) / 10;

export const unpackLine = (raw: unknown): Pt[] => String(raw || '').split(' ').flatMap(x => {
    const [lat, lng] = x.split(',').map(Number);
    return x && isFinite(lat) && isFinite(lng) ? [{ lat, lng }] : [];
});
export const packLine = (line: Pt[]) => line.map(p => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(' ');

/** Най-голямото разстояние между две точки, докато се поправя. */
export const STEP_M = 25;

/** Точка поне на всеки 25 м, за да може линията да се хване навсякъде. */
export const densify = (line: Pt[], step = STEP_M): Pt[] => line.flatMap((p, i) => {
    if (!i) return [p];
    const a = line[i - 1], n = Math.ceil(metres(a, p) / step) || 1;
    return Array.from({ length: n }, (_, k) => ({
        lat: a.lat + (p.lat - a.lat) * (k + 1) / n, lng: a.lng + (p.lng - a.lng) * (k + 1) / n,
    }));
});

const offSegment = (p: Pt, a: Pt, b: Pt) => {
    const kx = Math.cos(p.lat * Math.PI / 180) * 111195, ky = 111195;
    const ax = (a.lng - p.lng) * kx, ay = (a.lat - p.lat) * ky;
    const dx = (b.lng - a.lng) * kx, dy = (b.lat - a.lat) * ky;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    return Math.hypot(ax + t * dx, ay + t * dy);
};

/** Douglas–Peucker: за запис, без излишните точки. */
export const simplify = (line: Pt[], tol = 4): Pt[] => {
    if (line.length < 3) return line;
    const keep = new Uint8Array(line.length);
    keep[0] = keep[line.length - 1] = 1;
    const stack: Array<[number, number]> = [[0, line.length - 1]];
    while (stack.length) {
        const [a, b] = stack.pop()!;
        let worst = tol, at = -1;
        for (let i = a + 1; i < b; i++) {
            const d = offSegment(line[i], line[a], line[b]);
            if (d > worst) { worst = d; at = i; }
        }
        if (at > 0) { keep[at] = 1; stack.push([a, at], [at, b]); }
    }
    return line.filter((_, i) => keep[i]);
};

/** На колко метра от линията е точката. */
export const offLine = (p: Pt, line: Pt[]) =>
    line.reduce((best, b, i) => (i ? Math.min(best, offSegment(p, line[i - 1], b)) : best), Infinity);

/** Най-близката точка от линията: номер и разстояние в метри. */
export const nearest = (line: Pt[], p: Pt, from = 0, to = line.length - 1) => {
    let index = from, dist = Infinity;
    for (let i = from; i <= to; i++) {
        const d = metres(p, line[i]);
        if (d < dist) { dist = d; index = i; }
    }
    return { index, dist };
};

export interface Shape {
    line: Pt[];
    /** Номерата на сложените от човека хващачи. Краищата и спирките се смятат отделно. */
    grips: number[];
}

/** Сменя парчето от a до b (включително) с ново и мести номерата след него. */
export const replacePiece = (s: Shape, a: number, b: number, piece: Pt[], gripAt?: Pt): Shape => {
    const fresh = densify(piece);
    const shift = fresh.length - (b - a + 1);
    const grips = s.grips.flatMap(g => (g <= a ? [g] : g >= b ? [g + shift] : []));
    if (gripAt) grips.push(a + nearest(fresh, gripAt).index);
    return {
        line: [...s.line.slice(0, a), ...fresh, ...s.line.slice(b + 1)],
        grips: [...new Set(grips)].sort((x, y) => x - y),
    };
};

const OSRM = 'https://router.project-osrm.org';
let nextAt = 0;

/** Пътят с кола през точките; null — няма такъв или сървърът не отговаря. */
export const roadThrough = async (pts: Pt[]): Promise<{ line: Pt[]; snapped: Pt[] } | null> => {
    // Публичният сървър иска най-много една заявка в секунда.
    const wait = nextAt - Date.now();
    nextAt = Math.max(nextAt, Date.now()) + 1000;
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    try {
        const coords = pts.map(p => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
        const r = await fetch(`${OSRM}/route/v1/driving/${coords}?overview=full&geometries=geojson&continue_straight=false`,
            { signal: AbortSignal.timeout(15_000) });
        if (!r.ok) return null;
        const j = await r.json() as {
            code: string; waypoints: Array<{ location: [number, number] }>;
            routes?: Array<{ geometry: { coordinates: Array<[number, number]> } }>;
        };
        if (j.code !== 'Ok' || !j.routes?.length) return null;
        const at = ([lng, lat]: [number, number]) => ({ lat, lng });
        return { line: j.routes[0].geometry.coordinates.map(at), snapped: j.waypoints.map(w => at(w.location)) };
    } catch {
        return null;
    }
};
