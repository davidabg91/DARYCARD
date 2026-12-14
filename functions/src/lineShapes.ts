import * as admin from "firebase-admin";
import { indexStops, physicalStop } from "./stopModel";
import { offLine, packLine, simplify, type Pt } from "./shapeGeometry";
import { metres } from "./stopLocator";
import { MAX_LEG_MIN, MAX_TRIP_MIN, loadTracks, median, placeFinder, visits, type TrackDay } from "./stopTimes";

/**
 * Трасетата на линиите — „геометрия и топология“ по Наредба Н-7, shapes.txt.
 *
 * За всяка посока се взима едно истинско пътуване от следите на терминалите:
 * минало през най-много от спирките и с обичайната дължина. Точките му са през
 * минута, затова се напасват към пътищата с OSRM (същия, с който се рисува
 * пътят на терминала в УСТРОЙСТВА — виж src/utils/roadMatch.ts). Посока без
 * видяно пътуване се кара по пътя през спирките си.
 *
 * Записва се в `shapes/{линия}_{A|B}` (чете го само функцията gtfs) и обобщение
 * в `settings/shapes` за таблото. Поправеното на ръка (`source: manual`) и
 * изтритото (`removed`) в РАЗПИСАНИЯ не се пипат, докато там не се поиска
 * връщане към GPS (`rebuild`).
 */

type Data = Record<string, unknown>;

const OSRM = "https://router.project-osrm.org";
const CHUNK = 10;
/** По-близки точки само объркват напасването (виж roadMatch.ts). */
const THIN_M = 600;
const RADIUS_M = 40;
/** Дупка в следата над толкова минути — пътуването не става за образец. */
const MAX_GAP_MIN = 2.5;
/** Над толкова встрани точката се връща в напасването. */
const GOOD_OFF_M = 80;
/** Толкова може да се отклони трасето от мястото, където автобусът е бил. */
const MAX_OFF_M = 150;

export interface ShapeInfo {
    routeId: string; line: string; dirId: "A" | "B";
    /** track — по истинско пътуване; route — по пътя между спирките; manual — поправено на ръка. */
    source: "track" | "route" | "manual";
    km: number;
    /** Пътуванията, от които е избрано. */
    runs: number;
    /** Спирките на над 150 м от трасето. */
    far: string[];
}

const length = (pts: Pt[]) => pts.reduce((n, p, i) => (i ? n + metres(pts[i - 1], p) : 0), 0);

/** Публичният сървър иска най-много една заявка в секунда. */
let nextAt = 0;
const ask = async <T>(path: string): Promise<T | null> => {
    const wait = nextAt - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    nextAt = Date.now() + 1100;
    try {
        const r = await fetch(`${OSRM}${path}`, { headers: { "User-Agent": "DaryCard line shapes" }, signal: AbortSignal.timeout(15_000) });
        return r.ok ? await r.json() as T : null;
    } catch (e) {
        console.warn("OSRM failed", e);
        return null;
    }
};
type Geo = { geometry: { coordinates: Array<[number, number]> } };
const toPts = (g: Geo) => g.geometry.coordinates.map(([lng, lat]) => ({ lat, lng }));
const param = (pts: Pt[]) => pts.map(p => `${p.lng},${p.lat}`).join(";");

const routeThrough = async (pts: Pt[]): Promise<Pt[] | null> => {
    const j = await ask<{ code: string; routes?: Geo[] }>(`/route/v1/driving/${param(pts)}?overview=full&geometries=geojson&continue_straight=true`);
    return j?.code === "Ok" && j.routes?.length ? toPts(j.routes[0]) : null;
};

/** Точките по пътя, по който са карани; null — OSRM не се справя. */
const matchOnce = async (pts: Pt[], keep: Set<number>): Promise<Pt[] | null> => {
    const thin: Pt[] = [];
    pts.forEach((p, i) => {
        if (!thin.length || keep.has(i) || metres(thin[thin.length - 1], p) >= THIN_M) thin.push(p);
        else if (i === pts.length - 1) { if (thin.length > 1) thin[thin.length - 1] = p; else thin.push(p); }
    });
    const pieces: Pt[][] = [];
    for (let i = 0; i < thin.length - 1; i += CHUNK - 1) {
        const piece = thin.slice(i, i + CHUNK);
        const j = await ask<{ code: string; matchings?: Geo[] }>(
            `/match/v1/driving/${param(piece)}?overview=full&geometries=geojson&gaps=ignore&radiuses=${piece.map(() => RADIUS_M).join(";")}`);
        if (j?.code !== "Ok" || !j.matchings?.length) return null;
        pieces.push(...j.matchings.map(toPts));
    }
    // Където напасването се е скъсало, двата края се свързват по пътя.
    const out: Pt[] = [];
    for (const piece of pieces) {
        const last = out[out.length - 1];
        if (last && metres(last, piece[0]) > 60) {
            const between = await routeThrough([last, piece[0]]);
            if (between && length(between) < metres(last, piece[0]) * 2 + 300) out.push(...between);
        }
        out.push(...piece);
    }
    return out;
};

/**
 * Прореждането изпуска по някой завой в града и пътят минава по съседна улица.
 * Точките, останали встрани, се връщат и се напасва пак.
 */
const matchRoad = async (pts: Pt[]): Promise<Pt[] | null> => {
    const keep = new Set<number>();
    let best: Pt[] | null = null, bestOff = Infinity;
    for (let round = 0; round < 4; round++) {
        const road = await matchOnce(pts, keep);
        if (!road) break;
        const off = pts.map(p => offLine(p, road));
        const worst = Math.max(...off);
        if (worst < bestOff) { best = road; bestOff = worst; }
        if (worst <= GOOD_OFF_M) break;
        // Най-отклонената точка от всяка поредица встрани.
        const before = keep.size;
        for (let i = 0; i < off.length; i++) {
            if (off[i] <= GOOD_OFF_M) continue;
            let top = i;
            while (i < off.length && off[i] > GOOD_OFF_M) { if (off[i] > off[top]) top = i; i++; }
            keep.add(top);
        }
        if (keep.size === before) break;
    }
    return best;
};

/** Довежда края на трасето до самата спирка, когато следата започва малко след нея. */
const reachStop = async (line: Pt[], stop: Pt, atStart: boolean): Promise<Pt[]> => {
    const end = atStart ? line[0] : line[line.length - 1];
    const gap = metres(end, stop);
    if (offLine(stop, line) <= 40 || gap > 1000) return line;
    const bit = await routeThrough(atStart ? [stop, end] : [end, stop]);
    if (!bit || length(bit) > gap * 2.5 + 200) return line;
    return atStart ? [...bit, ...line] : [...line, ...bit];
};

interface Run { points: Pt[]; missed: number; km: number }

/** Пътуванията по спирките на посоката, от първата до последната. */
export const runsOf = (stopIds: string[], physical: Array<Pt | null>, placesOf: (id: string) => Pt[], tracks: TrackDay[],
    visitsAt: (n: number, id: string) => Array<[number, number]>): Run[] => {
    const last = stopIds.length - 1;
    const runs: Run[] = [];
    if (!physical[0] || !physical[last]) return runs;
    tracks.forEach((track, n) => {
        for (const [came, dep] of visitsAt(n, stopIds[0])) {
            let at = dep, missed = 0, end: [number, number] | null = null;
            for (let i = 1; i <= last; i++) {
                if (!placesOf(stopIds[i]).length) continue;
                const v = visitsAt(n, stopIds[i]).find(x => x[0] >= at - 0.1 && x[0] - at < MAX_LEG_MIN);
                if (v) { at = v[0]; if (i === last) end = v; } else missed++;
            }
            if (!end || at <= dep + 2 || at - dep > MAX_TRIP_MIN || missed > Math.floor((last - 1) / 2)) continue;
            // От мястото най-близо до първата спирка до мястото най-близо до последната.
            const span = track.points.filter(p => p[2] >= came - 0.01 && p[2] <= Math.min(end![1], end![0] + 4) + 0.01);
            const near = (stop: Pt, from: number, to: number, lastOne: boolean) => {
                let best = -1, d = Infinity;
                span.forEach((p, i) => {
                    if (p[2] < from - 0.01 || p[2] > to + 0.01) return;
                    const m = metres({ lat: p[0], lng: p[1] }, stop);
                    if (m < d - 1 || (lastOne && m < d + 15)) { d = Math.min(d, m); best = i; }
                });
                return best;
            };
            const a = Math.max(0, near(physical[0]!, came, dep, true));
            const z = near(physical[last]!, end[0], end[1], false);
            const pts = span.slice(a, z < a ? undefined : z + 1);
            if (pts.length < 3 || pts.some((p, i) => i > 0 && p[2] - pts[i - 1][2] > MAX_GAP_MIN)) continue;
            const points = pts.map(p => ({ lat: p[0], lng: p[1] }));
            runs.push({ points, missed, km: length(points) / 1000 });
        }
    });
    return runs;
};

/** Най-пълните пътувания с обичайната дължина първи — без обиколките и връщанията. */
export const bestRuns = (runs: Run[]): Run[] => {
    if (!runs.length) return [];
    const least = Math.min(...runs.map(r => r.missed));
    const full = runs.filter(r => r.missed === least);
    const usual = median(full.map(r => r.km));
    return full.sort((a, b) => Math.abs(a.km - usual) - Math.abs(b.km - usual) || b.points.length - a.points.length);
};

export interface ShapesSummary {
    runAt: string;
    lines: ShapeInfo[];
    /** Посоките, за които няма как да се построи. */
    skipped: string[];
    /** Останали за следващото извикване — функцията не може да работи повече от 9 минути. */
    left: number;
}

/** Спирките и местата им: сменят ли се, трасето се строи наново. */
const stopsKey = (stopIds: string[], physical: Array<Pt | null>) =>
    stopIds.map((id, i) => `${id}@${physical[i] ? `${physical[i]!.lat.toFixed(4)},${physical[i]!.lng.toFixed(4)}` : ""}`).join(">");

export const computeShapes = async (
    stops: Map<string, Data>,
    timetables: Array<{ id: string; data: Data }>,
    tracks: TrackDay[],
    onShape: (info: ShapeInfo, points: Pt[], key: string) => Promise<unknown>,
    /** Вече построените: "линия_посока" → спирките, за които са. Същите не се строят пак. */
    built: Map<string, string> = new Map(),
    /** Поправените на ръка и изтритите — не се строят, каквито и да са спирките. */
    kept: Set<string> = new Set(),
    stopAt = Infinity,
): Promise<ShapesSummary> => {
    const idx = indexStops(stops);
    const placesOf = placeFinder(stops, idx);
    const cache = new Map<string, Array<[number, number]>>();
    const visitsAt = (n: number, id: string) => {
        const key = `${n}|${id}`;
        let v = cache.get(key);
        if (!v) { v = visits(tracks[n].points, placesOf(id)); cache.set(key, v); }
        return v;
    };
    const lines: ShapeInfo[] = [], skipped: string[] = [];
    let left = 0;
    for (const { id: routeId, data } of timetables) {
        if (Array.isArray(data.servedBy) && data.servedBy.length) continue;
        for (const dir of (Array.isArray(data.directions) ? data.directions as Data[] : [])) {
            const stopIds = Array.isArray(dir.stopIds) ? (dir.stopIds as unknown[]).map(String) : [];
            if (stopIds.length < 2 || !Array.isArray(dir.trips) || !dir.trips.length) continue;
            const dirId = dir.id === "B" ? "B" as const : "A" as const;
            const line = String(data.name || routeId);
            const physical = stopIds.map(id => {
                const s = stops.get(physicalStop(id, idx));
                return s && typeof s.lat === "number" && typeof s.lng === "number" ? { lat: s.lat, lng: s.lng } : null;
            });
            if (kept.has(`${routeId}_${dirId}`)) continue;
            const key = stopsKey(stopIds, physical);
            if (built.get(`${routeId}_${dirId}`) === key) continue;
            if (Date.now() > stopAt) { left++; continue; }
            const runs = runsOf(stopIds, physical, placesOf, tracks, visitsAt);

            const placed = physical.filter((p): p is Pt => !!p);
            const ends = !!physical[0] && !!physical[physical.length - 1];
            const direct = placed.length >= 2 && ends ? await routeThrough(placed) : null;
            let points: Pt[] | null = null;
            let source: ShapeInfo["source"] = "track";
            for (const run of bestRuns(runs).slice(0, 4)) {
                // Почти двойно по-дълго от пътя през спирките: автобусът е ходил другаде
                // (обикновено защото спирка е поставена на грешно място).
                if (direct && run.km * 1000 > length(direct) * 1.7) continue;
                const road = await matchRoad(run.points);
                // Напасването се приема само ако минава, откъдето е минал автобусът.
                if (road && run.points.every(p => offLine(p, road) <= MAX_OFF_M)
                    && length(road) / 1000 < run.km * 1.35 + 0.5) {
                    points = await reachStop(road, physical[0]!, true);
                    points = await reachStop(points, physical[physical.length - 1]!, false);
                    break;
                }
            }
            if (!points) {
                source = "route";
                points = direct;
            }
            if (!points || points.length < 2) { skipped.push(`${line}, ${dirId === "B" ? "връщане" : "отиване"}`); continue; }
            const shape = simplify(points);
            const info: ShapeInfo = {
                routeId, line, dirId, source, km: Math.round(length(shape) / 100) / 10, runs: runs.length,
                far: stopIds.flatMap((id, i) => (physical[i] && offLine(physical[i]!, shape) > MAX_OFF_M ? [String(stops.get(id)?.name || id)] : [])),
            };
            await onShape(info, shape, key);
            lines.push(info);
        }
    }
    return { runAt: new Date().toISOString(), lines, skipped, left };
};

/** Решено от човек: поправено на ръка или изтрито, без да е поискано връщане. */
const byHand = (d: admin.firestore.DocumentSnapshot) =>
    d.exists && d.get("rebuild") !== true && (d.get("source") === "manual" || d.get("removed") === true);

/** Строи липсващите и остарелите трасета; `all` — всичките наново, без ръчните. */
export const buildShapes = async (all = false, budgetMs = 420_000): Promise<ShapesSummary> => {
    const started = Date.now();
    const db = admin.firestore();
    const [stopSnap, ttSnap, shapeSnap] = await Promise.all([
        db.collection("stops").get(), db.collection("timetables").get(), db.collection("shapes").get(),
    ]);
    const fresh = await computeShapes(
        new Map(stopSnap.docs.map(d => [d.id, d.data() as Data])),
        ttSnap.docs.map(d => ({ id: d.id, data: d.data() as Data })),
        await loadTracks(db),
        (info, pts, key) => db.runTransaction(async tx => {
            // Строенето трае минути — през това време трасето може да е поправено.
            const ref = db.doc(`shapes/${info.routeId}_${info.dirId}`);
            if (byHand(await tx.get(ref))) return;
            tx.set(ref, { ...info, key, points: packLine(pts), updatedAt: new Date().toISOString() });
        }),
        new Map(all ? [] : shapeSnap.docs.filter(d => d.get("rebuild") !== true).map(d => [d.id, String(d.get("key") || "")])),
        new Set(shapeSnap.docs.filter(byHand).map(d => d.id)),
        started + budgetMs,
    );
    // Обобщението е за всички, не само за построените сега.
    const now = await db.collection("shapes").select("routeId", "line", "dirId", "source", "km", "runs", "far", "removed").get();
    const summary: ShapesSummary = { ...fresh, lines: now.docs.filter(d => d.get("removed") !== true).map(d => d.data() as ShapeInfo) };
    await db.doc("settings/shapes").set(summary);
    return summary;
};
