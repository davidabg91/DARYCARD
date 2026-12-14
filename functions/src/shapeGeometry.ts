/** Сметки с линии на картата — за спирките по следите и за трасетата. */

export type Pt = { lat: number; lng: number };

/** Най-близкото място на отсечката a–b до p: разстояние в метри и дял от пътя. */
export const alongSegment = (p: Pt, a: Pt, b: Pt): [number, number] => {
    const kx = Math.cos(p.lat * Math.PI / 180) * 111195, ky = 111195;
    const ax = (a.lng - p.lng) * kx, ay = (a.lat - p.lat) * ky;
    const dx = (b.lng - a.lng) * kx, dy = (b.lat - a.lat) * ky;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    return [Math.hypot(ax + t * dx, ay + t * dy), t];
};

/** На колко метра от линията е точката. */
export const offLine = (p: Pt, line: Pt[]) => line.reduce((best, b, i) =>
    (i ? Math.min(best, alongSegment(p, line[i - 1], b)[0]) : best), Infinity);

/** Douglas–Peucker: маха точките, които не променят линията с повече от `tol` метра. */
export const simplify = (pts: Pt[], tol = 4): Pt[] => {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack: Array<[number, number]> = [[0, pts.length - 1]];
    while (stack.length) {
        const [a, b] = stack.pop()!;
        let worst = tol, at = -1;
        for (let i = a + 1; i < b; i++) {
            const d = alongSegment(pts[i], pts[a], pts[b])[0];
            if (d > worst) { worst = d; at = i; }
        }
        if (at > 0) { keep[at] = 1; stack.push([a, at], [at, b]); }
    }
    return pts.filter((_, i) => keep[i]);
};

export const packLine = (pts: Pt[]) => pts.map(p => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(" ");
export const unpackLine = (raw: unknown): Pt[] => String(raw || "").split(" ").flatMap(x => {
    const [lat, lng] = x.split(",").map(Number);
    return x && isFinite(lat) && isFinite(lng) ? [{ lat, lng }] : [];
});
