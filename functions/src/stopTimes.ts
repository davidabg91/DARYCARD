import * as admin from "firebase-admin";
import { holidaysFor } from "./gtfs";
import { indexStops, physicalStop, placeOfStop } from "./stopModel";
import { metres } from "./stopLocator";

/**
 * Часовете на пристигане от пътя на автобусите.
 *
 * Разписанието на сайта има само час на тръгване. Терминалите пазят къде е
 * автобусът през минута (`positions/{терминал}/days/{ден}.points`), така че за
 * всеки курс се вижда: кой автобус тръгна от първата спирка по това време, мина
 * ли по спирките на линията и кога стигна последната. Предложеният час е
 * средата (медианата) от всички дни, в които курсът е видян.
 *
 * Картите сами не стигат — сканирането е качване, не пристигане — но картите,
 * прочетени по време на пътуването, казват за коя линия са хората в него и
 * потвърждават курса.
 *
 * Тук нищо не се записва: таблото показва предложенията и пише само одобрените
 * (src/components/timetables/TimeSuggestions.tsx).
 */

type Data = Record<string, unknown>;
type Pt = { lat: number; lng: number };

export interface TrackDay {
    device: string;
    /** "2026-12-07", по българско време. */
    day: string;
    /** [lat, lng, минути от полунощ], по ред. */
    points: Array<[number, number, number]>;
    /** Прочетените карти: минута и линията на картата. */
    cards: Array<{ m: number; route: string }>;
}

export type TimeStatus = "sure" | "review" | "none" | "nopoint";

export interface TimeSuggestion {
    routeId: string;
    line: string;
    dirId: "A" | "B";
    tripId: string;
    serviceId: string;
    /** Час на тръгване в разписанието. */
    start: string;
    /** Спирките и предложен час за всяка; "" — не се знае. Първата е `start`. */
    stopIds: string[];
    times: string[];
    status: TimeStatus;
    /** В колко дни е видян курсът. */
    days: number;
    /** Типично разминаване на пристигането между дните, в минути. */
    spread: number;
    /** Колко минути след часа излиза автобусът от спирката. */
    late: number;
    /** Карти за тази линия, прочетени по време на тези пътувания. */
    cards: number;
    reasons: string[];
}

/** Толкова близо до спирката автобусът е на нея. */
const AT_STOP_M = 350;
/** Населено място, по-голямо от това, се мери само с основната си спирка (Плевен). */
const BIG_PLACE_M = 2000;
const EARLY_MIN = 4;
const LATE_MIN = 8;
/** Следващият курс от същата спирка: тръгване толкова преди него вече е негово. */
const NEXT_TRIP_MIN = 2;
const MAX_LEG_MIN = 60;
const MAX_TRIP_MIN = 110;
const SURE = { days: 3, spread: 4 };
const LOOKBACK_DAYS = 60;

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const toMin = (v: unknown): number | null => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || "").trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const hhmm = (t: number) => {
    const r = Math.round(t);
    return `${String(Math.floor(r / 60)).padStart(2, "0")}:${String(r % 60).padStart(2, "0")}`;
};

/** Най-близкото място на отсечката a–b до p: разстояние в метри и дял от пътя. */
const alongSegment = (p: Pt, a: Pt, b: Pt): [number, number] => {
    const kx = Math.cos(p.lat * Math.PI / 180) * 111195, ky = 111195;
    const ax = (a.lng - p.lng) * kx, ay = (a.lat - p.lat) * ky;
    const dx = (b.lng - a.lng) * kx, dy = (b.lat - a.lat) * ky;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    return [Math.hypot(ax + t * dx, ay + t * dy), t];
};

/** Кога автобусът е бил на мястото: [пристигнал, тръгнал] в минути. */
const visits = (points: TrackDay["points"], places: Pt[]): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    points.forEach(([lat, lng, m], i) => {
        const here = { lat, lng };
        let hit: number | null = null;
        for (const p of places) {
            if (metres(here, p) <= AT_STOP_M) { hit = m; break; }
            const prev = points[i - 1];
            // Между две точки през минута селото се подминава; дупка над 3 минути не се гадае.
            if (hit === null && prev && m - prev[2] <= 3) {
                const [d, t] = alongSegment(p, { lat: prev[0], lng: prev[1] }, here);
                if (d <= AT_STOP_M) hit = prev[2] + t * (m - prev[2]);
            }
        }
        if (hit === null) return;
        const last = out[out.length - 1];
        if (last && hit - last[1] <= 4) last[1] = Math.max(last[1], hit);
        else out.push([hit, hit]);
    });
    return out;
};

export const computeTimes = (
    stops: Map<string, Data>,
    services: Map<string, Data>,
    timetables: Array<{ id: string; data: Data }>,
    tracks: TrackDay[],
): TimeSuggestion[] => {
    const idx = indexStops(stops);
    const pointOf = (id: string): Pt | null => {
        const s = stops.get(id);
        return s && typeof s.lat === "number" && typeof s.lng === "number" ? { lat: s.lat, lng: s.lng } : null;
    };
    const placesOf = (id: string): Pt[] => {
        const main = pointOf(physicalStop(id, idx));
        const kids = (idx.childrenOf.get(id) || []).map(pointOf).filter((p): p is Pt => !!p);
        if (main && kids.every(k => metres(k, main) <= BIG_PLACE_M)) return kids.length ? kids : [main];
        return main ? [main] : [];
    };

    const years = [...new Set(tracks.map(t => Number(t.day.slice(0, 4))))];
    const holidays = new Set(years.flatMap(y => [...holidaysFor(y)]));
    const runs = (serviceId: string, day: string) => {
        const s = services.get(serviceId);
        if (!s) return false;
        const rule = String(s.holidays || "normal");
        if (rule !== "normal" && holidays.has(day.replace(/-/g, ""))) return rule === "run";
        return (s.days as unknown[] | undefined)?.[(new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7] === true;
    };

    // Минаванията през спирките се смятат веднъж на ден и терминал.
    const cache = new Map<string, Array<[number, number]>>();
    const visitsAt = (n: number, stopId: string) => {
        const key = `${n}|${stopId}`;
        let v = cache.get(key);
        if (!v) { v = visits(tracks[n].points, placesOf(stopId)); cache.set(key, v); }
        return v;
    };

    const out: TimeSuggestion[] = [];
    for (const { id: routeId, data } of timetables) {
        if (Array.isArray(data.servedBy) && data.servedBy.length) continue;
        const line = String(data.name || routeId);
        for (const dir of (Array.isArray(data.directions) ? data.directions as Data[] : [])) {
            const stopIds = Array.isArray(dir.stopIds) ? (dir.stopIds as unknown[]).map(String) : [];
            const trips = Array.isArray(dir.trips) ? dir.trips as Data[] : [];
            if (stopIds.length < 2 || !trips.length) continue;
            const last = stopIds.length - 1;
            const placed = stopIds.map(id => placesOf(id).length > 0);
            const onLine = new Set([line, ...stopIds.slice(0).map(id => String(stops.get(placeOfStop(id, idx))?.name || ""))].map(norm));
            const mine: TimeSuggestion[] = [];
            const durations = new Map<TimeSuggestion, number>();

            for (const trip of trips) {
                const times = Array.isArray(trip.times) ? (trip.times as unknown[]).map(x => String(x ?? "")) : [];
                const S = toMin(times[0]);
                if (S === null || times[last]?.trim()) continue;
                const serviceId = String(trip.serviceId || "");
                const s: TimeSuggestion = {
                    routeId, line, dirId: dir.id === "B" ? "B" : "A", tripId: String(trip.id || ""), serviceId,
                    start: times[0], stopIds, times: stopIds.map((_, i) => (i ? "" : times[0])),
                    status: "none", days: 0, spread: 0, late: 0, cards: 0, reasons: [],
                };
                mine.push(s);
                if (!placed[0] || !placed[last]) {
                    s.status = "nopoint";
                    const missing = stops.get(placed[0] ? stopIds[last] : stopIds[0])?.name;
                    s.reasons.push(`спирка „${String(missing || "")}“ няма точка на картата`);
                    continue;
                }
                const next = Math.min(...trips
                    .filter(t => String(t.serviceId || "") === serviceId)
                    .map(t => toMin((t.times as unknown[] | undefined)?.[0]))
                    .filter((m): m is number => m !== null && m > S), Infinity);
                const until = Math.min(S + LATE_MIN, next - NEXT_TRIP_MIN);

                // Най-близкото до часа пътуване за всеки ден.
                const byDay = new Map<string, { calls: Array<number | null>; n: number }>();
                tracks.forEach((track, n) => {
                    if (!runs(serviceId, track.day)) return;
                    for (const [, dep] of visitsAt(n, stopIds[0])) {
                        if (dep < S - EARLY_MIN || dep > until) continue;
                        const calls: Array<number | null> = [dep];
                        let at = dep, missed = 0;
                        for (let i = 1; i <= last; i++) {
                            const v = placed[i] ? visitsAt(n, stopIds[i]).find(x => x[0] >= at - 0.1 && x[0] - at < MAX_LEG_MIN) : undefined;
                            if (v) at = v[0];
                            else if (placed[i]) missed++;
                            calls.push(v ? v[0] : null);
                        }
                        const arrived = calls[last];
                        if (arrived === null || arrived <= dep + 2 || arrived - dep > MAX_TRIP_MIN) continue;
                        // Автобус, подминал повече от половината села по пътя, е друга линия.
                        if (missed > Math.floor((stopIds.length - 2) / 2)) continue;
                        const had = byDay.get(track.day);
                        if (!had || Math.abs(dep - S - 1) < Math.abs(had.calls[0]! - S - 1)) byDay.set(track.day, { calls, n });
                    }
                });

                const seen = [...byDay.values()];
                if (!seen.length) continue;
                s.days = seen.length;
                const ends = seen.map(x => x.calls[last]!);
                const end = median(ends);
                s.spread = Math.round(median(ends.map(e => Math.abs(e - end))) * 10) / 10;
                s.late = Math.round(median(seen.map(x => x.calls[0]! - S)));
                s.cards = seen.reduce((k, x) => k + tracks[x.n].cards
                    .filter(c => c.m >= x.calls[0]! - 12 && c.m <= x.calls[last]! && onLine.has(norm(c.route))).length, 0);
                durations.set(s, end - S);

                // Междинните спирки — само видените в поне половината дни, и никога назад.
                let prev = S;
                for (let i = 1; i <= last; i++) {
                    if (times[i]?.trim()) { prev = Math.max(prev, toMin(times[i]) ?? prev); continue; }
                    const xs = seen.map(x => x.calls[i]).filter((m): m is number => m !== null);
                    if (i < last && xs.length * 2 < seen.length) continue;
                    const m = Math.round(median(xs));
                    if (i === last) {
                        if (m <= prev) { s.reasons.push("часът излиза преди предишната спирка"); }
                        s.times[i] = hhmm(Math.max(m, prev));
                    } else if (m >= prev && m <= end) { s.times[i] = hhmm(m); prev = m; }
                }
                if (s.days < SURE.days) s.reasons.push(s.days === 1 ? "видян само 1 ден" : `видян само ${s.days} дни`);
                if (s.spread > SURE.spread) s.reasons.push(`дните се разминават с ±${s.spread} мин`);
            }

            // Курс, много по-дълъг от другите по същия път, най-често е хванал
            // следващия автобус или обиколка през друго село.
            const usual = durations.size >= 3 ? median([...durations.values()]) : null;
            if (usual !== null) {
                durations.forEach((d, s) => {
                    if (d > usual * 1.5 && d - usual > 8) s.reasons.push(`${Math.round(d)} мин път, а обичайно са ${Math.round(usual)}`);
                    else if (d < usual * 0.6) s.reasons.push(`само ${Math.round(d)} мин път, а обичайно са ${Math.round(usual)}`);
                });
            }
            mine.filter(s => s.days).forEach(s => { s.status = s.reasons.length ? "review" : "sure"; });

            // Празничните курсове са рядко: взима се същият час от неделя (така ги
            // дава и сайтът), иначе от събота или делник — но тогава за преглед.
            mine.filter(s => s.status === "none" && services.get(s.serviceId)?.holidays === "run").forEach(s => {
                const like = ["sunday", "saturday", "weekday"]
                    .map(id => mine.find(x => x.serviceId === id && x.start === s.start && x.days > 0)).find(Boolean);
                if (!like) return;
                const from = like.serviceId === "sunday" ? "неделния" : like.serviceId === "saturday" ? "съботния" : "делничния";
                Object.assign(s, {
                    times: [...like.times], days: like.days, spread: like.spread, late: like.late, cards: like.cards,
                    status: like.serviceId === "sunday" ? like.status : "review",
                    reasons: [...like.reasons, `по ${from} курс в същия час`],
                });
            });
            out.push(...mine);
        }
    }
    return out;
};

const sofia = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Sofia", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
/** Минути от българската полунощ на дадения ден; null — моментът е от друг ден. */
export const minuteOf = (ms: number, day: string): number | null => {
    const [d, t] = sofia.format(new Date(ms)).split(" ");
    if (d !== day) return null;
    const [h, m, s] = t.split(":").map(Number);
    return h * 60 + m + s / 60;
};

/** "lat,lng,секунди" — както ги пише vehiclePosition.ts. `skew` поправя часовника на терминала. */
export const parseTrack = (raw: unknown, day: string, skew = 0): TrackDay["points"] =>
    (Array.isArray(raw) ? raw : []).flatMap(x => {
        const [lat, lng, sec] = String(x).split(",").map(Number);
        const m = isFinite(lat) && isFinite(lng) && isFinite(sec) ? minuteOf(sec * 1000 + skew, day) : null;
        return m === null ? [] : [[lat, lng, m] as [number, number, number]];
    }).sort((a, b) => a[2] - b[2]);

export interface TimesResult {
    runAt: string;
    /** Дни с поне един път на автобус. */
    days: number;
    terminals: number;
    suggestions: TimeSuggestion[];
}

export const suggestTimes = async (): Promise<TimesResult> => {
    const db = admin.firestore();
    const cutoff = new Date(Date.now() - LOOKBACK_DAYS * 86400000).toISOString().slice(0, 10);
    const id = admin.firestore.FieldPath.documentId();
    const [stopSnap, serviceSnap, ttSnap, posSnap] = await Promise.all([
        db.collection("stops").get(), db.collection("services").get(),
        db.collection("timetables").get(), db.collection("positions").get(),
    ]);

    const tracks: TrackDay[] = [];
    await Promise.all(posSnap.docs.map(async p => {
        const [days, seen] = await Promise.all([
            p.ref.collection("days").where(id, ">=", cutoff).select("points").get(),
            db.collection(`devices/${p.id}/seen`).where(id, ">=", cutoff).select("scans").get(),
        ]);
        // Часовникът на терминала срещу този на сървъра, както в УСТРОЙСТВА.
        const server = Date.parse(String(p.get("serverAt")?.toDate?.().toISOString() || ""));
        const diff = server - Date.parse(String(p.get("reportedAt") || ""));
        const skew = isFinite(diff) && Math.abs(diff) > 60_000 ? diff : 0;
        const cards = seen.docs.flatMap(d => ((d.get("scans") as Array<{ at?: string; route?: string }>) || [])
            .filter(x => x.at).map(x => ({ ms: Date.parse(x.at!) + skew, route: String(x.route || "") })));
        days.docs.forEach(d => {
            const points = parseTrack(d.get("points"), d.id, skew);
            if (points.length < 2) return;
            tracks.push({
                device: p.id, day: d.id, points,
                cards: cards.flatMap(c => { const m = minuteOf(c.ms, d.id); return m === null ? [] : [{ m, route: c.route }]; }),
            });
        });
    }));

    return {
        runAt: new Date().toISOString(),
        days: new Set(tracks.map(t => t.day)).size,
        terminals: new Set(tracks.map(t => t.device)).size,
        suggestions: computeTimes(
            new Map(stopSnap.docs.map(d => [d.id, d.data() as Data])),
            new Map(serviceSnap.docs.map(d => [d.id, d.data() as Data])),
            ttSnap.docs.map(d => ({ id: d.id, data: d.data() as Data })),
            tracks,
        ),
    };
};
