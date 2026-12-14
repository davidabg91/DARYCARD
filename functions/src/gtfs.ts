import * as admin from "firebase-admin";
import { indexStops, physicalStop, placeOfStop } from "./stopModel";
import { offLine, unpackLine } from "./shapeGeometry";
import { strToU8, zipSync } from "fflate";

/**
 * DARY's timetable as a GTFS feed — the file Наредба Н-7 asks every operator
 * to publish to the Национална точка за достъп.
 *
 * Built on request from what was entered under Разписания in /admin: the stops,
 * the patterns of days and a timetable per line, and the fares (`fares`, kept
 * in step with ROUTE_METADATA by the Разписания tab). Nothing is stored; the
 * file is always what the data says now. Ported from TransitFlow, for one
 * company.
 *
 *   gtfs/darycard.zip    the feed
 *   gtfs/darycard.json   what went into it and what was left out, and why
 *
 * What GTFS would refuse is left out rather than shipped broken — a stop with no
 * point on the map, a run whose times go backwards — and named in the report,
 * so the company can see what it still has to fix.
 */

const TIMEZONE = "Europe/Sofia";

/** The operator: company details from /#/legal, contacts from the footer of the home page. */
const AGENCY = {
    id: "darycard",
    name: "„ДАРИ КОМЕРС - НА“ ООД",
    url: "https://darycommerce.com",
    phone: "+359898481433",
    email: "dary.commerce@gmail.com",
};

type Data = Record<string, unknown>;

interface Problem { level: "error" | "warning"; message: string }

export interface GtfsReport {
    feed: string;
    generatedAt: string;
    feedStart: string;
    feedEnd: string;
    counts: { routes: number; stops: number; trips: number; stopTimes: number; services: number; fareProducts: number; shapes: number };
    problems: Problem[];
    /** Lines whose runs are driven and published under another line. */
    served: Array<{ name: string; by: string[] }>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Official holidays — mirrors src/utils/holidays.ts in the app. Kept as a copy
// because the functions are built and deployed on their own; change both.
// ─────────────────────────────────────────────────────────────────────────────

const ymd = (d: Date) =>
    `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
const plus = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);
const weekend = (d: Date) => d.getUTCDay() === 0 || d.getUTCDay() === 6;

const orthodoxEaster = (year: number) => {
    const a = year % 4, b = year % 7, c = year % 19;
    const d = (19 * c + 15) % 30;
    const e = (2 * a + 4 * b - d + 34) % 7;
    const month = Math.floor((d + e + 114) / 31);
    const dd = ((d + e + 114) % 31) + 1;
    return day(year, month, dd + 13);
};

export const holidaysFor = (year: number): Set<string> => {
    const taken = new Set<string>();
    const easter = orthodoxEaster(year);
    [-2, -1, 0, 1].forEach(n => taken.add(ymd(plus(easter, n))));
    const fixed = [[1, 1], [3, 3], [5, 1], [5, 6], [5, 24], [9, 6], [9, 22]].map(([m, d]) => day(year, m, d));
    const christmas = [24, 25, 26].map(d => day(year, 12, d));
    [...fixed, ...christmas].forEach(d => taken.add(ymd(d)));
    const nextFree = (from: Date) => { let d = from; while (weekend(d) || taken.has(ymd(d))) d = plus(d, 1); return d; };
    fixed.forEach(d => { if (weekend(d)) taken.add(ymd(nextFree(plus(d, 1)))); });
    let from = day(year, 12, 27);
    christmas.filter(weekend).forEach(() => { const d = nextFree(from); taken.add(ymd(d)); from = plus(d, 1); });
    return taken;
};

// ─────────────────────────────────────────────────────────────────────────────

const csvCell = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (header: string[], rows: unknown[][]) =>
    [header, ...rows].map(r => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

const toMinutes = (v: unknown): number | null => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || "").trim());
    if (!m || Number(m[2]) > 59 || Number(m[1]) > 47) return null;
    return Number(m[1]) * 60 + Number(m[2]);
};
const gtfsTime = (minutes: number) =>
    `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`;

/** Today's date in Bulgaria, whatever the server's clock zone. */
const todayInSofia = () => {
    const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" })
        .format(new Date()).split("-").map(Number);
    return day(y, m, d);
};

export async function buildGtfs(): Promise<{ files: Record<string, string>; report: GtfsReport }> {
    const db = admin.firestore();
    const [stopsSnap, servicesSnap, ttSnap, faresSnap, shapesSnap] = await Promise.all([
        db.collection("stops").get(),
        db.collection("services").get(),
        db.collection("timetables").get(),
        db.collection("fares").get(),
        db.collection("shapes").get(),
    ]);
    // Трасетата — от lineShapes.ts.
    const shapes = new Map(shapesSnap.docs.map(d => [d.id, d.get("removed") === true ? [] : unpackLine(d.get("points"))]));
    const shapeRows: unknown[][] = [];
    const usedShapes = new Set<string>();

    const problems: Problem[] = [];
    const err = (message: string) => problems.push({ level: "error", message });
    const warn = (message: string) => problems.push({ level: "warning", message });

    // ── Feed period: a year from today ───────────────────────────────────────
    const start = todayInSofia();
    const end = plus(start, 364);
    const holidays = new Set<string>([...holidaysFor(start.getUTCFullYear()), ...holidaysFor(end.getUTCFullYear())]);

    // ── Inputs ───────────────────────────────────────────────────────────────
    const stops = new Map(stopsSnap.docs.map(d => [d.id, d.data() as Data]));
    // Населено място със спирки под себе си: курсът спира на основната, освен ако
    // разписанието не сочи друга от тях (виж stopModel.ts).
    const stopIndex = indexStops(stops);
    const services = new Map(servicesSnap.docs.map(d => [d.id, d.data() as Data]));
    const served: GtfsReport["served"] = [];
    // A line driven by another (Градина on the Бъркач bus) is not a route of
    // its own: publishing it would put the same bus in the file twice.
    const routes = ttSnap.docs
        .map(d => ({ id: d.id, data: d.data() as Data }))
        .filter(r => {
            const by = Array.isArray(r.data.servedBy) ? (r.data.servedBy as unknown[]).map(String) : [];
            if (by.length) served.push({ name: String(r.data.name || r.id), by });
            return !by.length;
        })
        .sort((x, y) => String(x.data.name || x.id).localeCompare(String(y.data.name || y.id), "bg"));
    const timetables = new Map(ttSnap.docs.map(d => [d.id, d.data() as Data]));

    const hasPoint = (s: Data | undefined) => !!s && typeof s.lat === "number" && typeof s.lng === "number";
    const stopName = (id: string) => String(stops.get(id)?.name || id);

    const routeRows: unknown[][] = [];
    const tripRows: unknown[][] = [];
    const stopTimeRows: unknown[][] = [];
    const usedStops = new Set<string>();
    const usedServices = new Set<string>();
    const unplacedWarned = new Set<string>();
    let latestUpdate = "";

    for (const route of routes) {
        const name = String(route.data.name || route.id);
        const tt = timetables.get(route.id);
        const dirs = Array.isArray(tt?.directions) ? tt!.directions as Data[] : [];
        if (tt?.updatedAt && String(tt.updatedAt) > latestUpdate) latestUpdate = String(tt.updatedAt);

        let routeTrips = 0;
        for (const dir of dirs) {
            const dirId = dir.id === "B" ? 1 : 0;
            const listed = Array.isArray(dir.stopIds) ? (dir.stopIds as unknown[]).map(String) : [];
            const trips = Array.isArray(dir.trips) ? dir.trips as Data[] : [];
            if (listed.length < 2) {
                if (trips.length) err(`${name}: посока ${dirId ? "„Връщане“" : "„Отиване“"} има курсове, но по-малко от две спирки.`);
                continue;
            }
            listed.forEach(id => {
                if (!stops.has(id)) err(`${name}: в разписанието има изтрита спирка.`);
            });
            const stopIds = listed.map(id => (stops.has(id) ? physicalStop(id, stopIndex) : id));
            stopIds.forEach(id => {
                if (stops.has(id) && !hasPoint(stops.get(id)) && !unplacedWarned.has(id)) {
                    unplacedWarned.add(id);
                    err(`Спирка „${stopName(id)}“ не е посочена на картата — курсовете минават без нея.`);
                }
            });

            // Counted per line and direction rather than named run by run: a line
            // just carried over from the website has dozens of runs with only a
            // departure time, and one line of report says it better than forty.
            const skipped = { noService: 0, backwards: 0, tooFew: 0, offShape: 0 };
            const shapeId = `${route.id}_${dirId ? "B" : "A"}`;
            const shape = shapes.get(shapeId) || [];
            // Трасе, което не минава през спирка на курса, не е неговото.
            const onShape = new Map(stopIds.map(id => {
                const s = stops.get(id);
                return [id, shape.length > 1 && hasPoint(s)
                    && offLine({ lat: s!.lat as number, lng: s!.lng as number }, shape) <= 200] as const;
            }));
            const dirLabel = `${name}, ${dirId ? "връщане" : "отиване"}`;
            trips.forEach((trip, n) => {
                const serviceId = String(trip.serviceId || "");
                if (!services.has(serviceId)) { skipped.noService++; return; }
                const times = Array.isArray(trip.times) ? trip.times as unknown[] : [];
                const calls: Array<{ stopId: string; minutes: number }> = [];
                let backwards = false;
                stopIds.forEach((stopId, i) => {
                    const m = toMinutes(times[i]);
                    if (m === null || !hasPoint(stops.get(stopId))) return;
                    if (calls.length && m < calls[calls.length - 1].minutes) backwards = true;
                    calls.push({ stopId, minutes: m });
                });
                if (backwards) { skipped.backwards++; return; }
                if (calls.length < 2) { skipped.tooFew++; return; }

                const follows = calls.every(c => onShape.get(c.stopId));
                if (!follows) skipped.offShape++;
                const tripId = `${route.id}_${dirId}_${String(trip.id || n)}`;
                tripRows.push([route.id, serviceId, tripId, stopName(calls[calls.length - 1].stopId), dirId, follows ? shapeId : ""]);
                if (follows && !usedShapes.has(shapeId)) {
                    usedShapes.add(shapeId);
                    shape.forEach((p, k) => shapeRows.push([shapeId, p.lat.toFixed(5), p.lng.toFixed(5), k + 1]));
                }
                calls.forEach((c, seq) => {
                    usedStops.add(c.stopId);
                    stopTimeRows.push([tripId, gtfsTime(c.minutes), gtfsTime(c.minutes), c.stopId, seq + 1]);
                });
                usedServices.add(serviceId);
                routeTrips++;
            });
            if (skipped.noService) err(`${dirLabel}: ${skipped.noService} курса без избрани дни на движение — пропуснати.`);
            if (skipped.backwards) err(`${dirLabel}: ${skipped.backwards} курса с часове, които вървят назад — пропуснати.`);
            if (skipped.tooFew) err(`${dirLabel}: ${skipped.tooFew} от ${trips.length} курса нямат час поне на две спирки с точка на картата (обикновено липсва часът на крайната спирка) — пропуснати.`);
            if (skipped.offShape) warn(`${dirLabel}: ${skipped.offShape} курса без трасе${shape.length ? " — построеното не минава през всичките им спирки" : ""}.`);
        }

        if (!routeTrips) { warn(`${name}: няма разписание — линията не е включена.`); continue; }
        routeRows.push([route.id, AGENCY.id, "", name, 3]);
    }

    // ── Days of operation ────────────────────────────────────────────────────
    const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
    const calendarRows: unknown[][] = [];
    const calendarDateRows: unknown[][] = [];
    for (const id of usedServices) {
        const s = services.get(id)!;
        const days = Array.isArray(s.days) ? (s.days as unknown[]).map(x => x === true) : [];
        calendarRows.push([id, ...DAYS.map((_, i) => (days[i] ? 1 : 0)), ymd(start), ymd(end)]);
        const rule = String(s.holidays || "normal");
        if (rule === "normal") continue;
        for (let d = start; d <= end; d = plus(d, 1)) {
            if (!holidays.has(ymd(d))) continue;
            const inPattern = days[(d.getUTCDay() + 6) % 7] === true;
            if (rule === "skip" && inPattern) calendarDateRows.push([id, ymd(d), 2]);
            if (rule === "run" && !inPattern) calendarDateRows.push([id, ymd(d), 1]);
        }
    }

    // ── Fares ────────────────────────────────────────────────────────────────
    // In DARY the price is set by where you travel from and to, not by which
    // bus you board: Плевен → Дисевица costs less than Плевен → Бъркач on the
    // same bus. So every stop is its own fare zone (v1) and its own area (v2),
    // and each priced line from ROUTE_METADATA is a fare between its first and
    // last stop, both ways.
    //   v1 — fare_attributes / fare_rules: the single ticket, origin → destination.
    //   v2 — rider_categories, fare_media, fare_products, areas, stop_areas,
    //        fare_leg_rules: the single ticket and the monthly card for each
    //        kind of passenger (ученик, пенсионер, …).
    // Fares whose stops are not in the file yet (no point on the map, no run)
    // are left out and counted in the report.
    const RIDERS: Array<[string, string]> = [
        ["regular", "Редовен пътник"], ["student", "Ученик"], ["pensioner", "Пенсионер"],
        ["teacher", "Учител"], ["disabled", "Лице с увреждане"],
    ];
    const fareAttrRows: unknown[][] = [];
    const fareRuleRows: unknown[][] = [];
    const productRows: unknown[][] = [];
    const legRuleRows: unknown[][] = [];
    const usedRiders = new Set<string>();
    const usedMedia = new Set<string>();
    const fareAreas = new Set<string>();
    let faresLeftOut = 0;
    // Тарифите са между населени места — зоната на всяка спирка е нейното място.
    const usedPlaces = new Set([...usedStops].map(id => placeOfStop(id, stopIndex)));
    for (const f of faresSnap.docs.map(d => ({ ...(d.data() as Data), id: d.id }) as Data & { id: string })) {
        const from = String(f.fromStopId || ""), to = String(f.toStopId || "");
        if (!usedPlaces.has(from) || !usedPlaces.has(to) || from === to) { faresLeftOut++; continue; }
        fareAreas.add(from); fareAreas.add(to);
        const label = `${f.fromName || stopName(from)} – ${f.toName || stopName(to)}`;
        const legs = (productId: string) => {
            legRuleRows.push([`L_${f.id}`, from, to, productId]);
            legRuleRows.push([`L_${f.id}`, to, from, productId]);
        };
        if (typeof f.single === "number" && f.single > 0) {
            const id = `S_${f.id}`;
            fareAttrRows.push([id, f.single.toFixed(2), "EUR", 0, 0, AGENCY.id]);
            fareRuleRows.push([id, from, to], [id, to, from]);
            // No rider category: the same ticket for everyone, paid to the driver.
            productRows.push([id, `Единичен билет ${label}`, "", "cash", f.single.toFixed(2), "EUR"]);
            usedMedia.add("cash");
            legs(id);
        }
        const passes = (f.passes || {}) as Record<string, unknown>;
        for (const [rider, riderName] of RIDERS) {
            const amount = passes[rider];
            if (typeof amount !== "number" || amount <= 0) continue;
            const id = `P_${f.id}_${rider}`;
            productRows.push([id, `Месечна карта (календарен месец) ${label} — ${riderName}`, rider, "card", amount.toFixed(2), "EUR"]);
            usedRiders.add(rider);
            usedMedia.add("card");
            legs(id);
        }
    }
    if (faresLeftOut) warn(`${faresLeftOut} тарифи не са включени, защото спирките им още не са в данните (без точка на картата или без курс).`);

    // Физическите спирки (location_type 0), а над тези в населено място със
    // спирки — самото място като станция (location_type 1). Зоната е мястото.
    const stopRows: unknown[][] = [];
    const stations = new Set<string>();
    for (const id of usedStops) {
        const s = stops.get(id)!;
        const place = placeOfStop(id, stopIndex);
        const parent = place !== id ? place : "";
        if (parent) stations.add(parent);
        stopRows.push([id, String(s.code || ""), String(s.name || ""), (s.lat as number).toFixed(6), (s.lng as number).toFixed(6), place, 0, parent]);
    }
    for (const id of stations) {
        const p = stops.get(id)!;
        // Точката на станцията е тази на основната ѝ спирка (мястото я пази).
        const at = hasPoint(p) ? p : stops.get(physicalStop(id, stopIndex))!;
        stopRows.push([id, String(p.code || ""), String(p.name || ""), (at.lat as number).toFixed(6), (at.lng as number).toFixed(6), "", 1, ""]);
    }

    if (!tripRows.length) err("Няма нито един курс, готов за публикуване.");

    const files: Record<string, string> = {
        "agency.txt": csv(
            ["agency_id", "agency_name", "agency_url", "agency_timezone", "agency_lang", "agency_phone", "agency_email"],
            [[AGENCY.id, AGENCY.name, AGENCY.url, TIMEZONE, "bg", AGENCY.phone, AGENCY.email]]
        ),
        "stops.txt": csv(["stop_id", "stop_code", "stop_name", "stop_lat", "stop_lon", "zone_id", "location_type", "parent_station"], stopRows),
        "routes.txt": csv(["route_id", "agency_id", "route_short_name", "route_long_name", "route_type"], routeRows),
        "trips.txt": csv(["route_id", "service_id", "trip_id", "trip_headsign", "direction_id", "shape_id"], tripRows),
        "stop_times.txt": csv(["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"], stopTimeRows),
        "calendar.txt": csv(["service_id", ...DAYS, "start_date", "end_date"], calendarRows),
        "feed_info.txt": csv(
            ["feed_publisher_name", "feed_publisher_url", "feed_lang", "feed_start_date", "feed_end_date", "feed_version", "feed_contact_email"],
            [[AGENCY.name, AGENCY.url, "bg", ymd(start), ymd(end), latestUpdate || new Date().toISOString(), AGENCY.email]]
        ),
    };
    if (shapeRows.length) files["shapes.txt"] = csv(["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"], shapeRows);
    if (calendarDateRows.length) files["calendar_dates.txt"] = csv(["service_id", "date", "exception_type"], calendarDateRows);
    if (fareAttrRows.length) {
        files["fare_attributes.txt"] = csv(["fare_id", "price", "currency_type", "payment_method", "transfers", "agency_id"], fareAttrRows);
        files["fare_rules.txt"] = csv(["fare_id", "origin_id", "destination_id"], fareRuleRows);
    }
    if (productRows.length) {
        files["rider_categories.txt"] = csv(
            ["rider_category_id", "rider_category_name", "is_default_fare_category", "eligibility_url"],
            RIDERS.filter(([id]) => usedRiders.has(id)).map(([id, name]) => [id, name, id === "regular" ? 1 : 0, AGENCY.url])
        );
        files["fare_media.txt"] = csv(["fare_media_id", "fare_media_name", "fare_media_type"], [
            ["cash", "В брой при шофьора", 0],
            ["card", "Карта DARY", 2],
        ].filter(([id]) => usedMedia.has(String(id))));
        files["fare_products.txt"] = csv(
            ["fare_product_id", "fare_product_name", "rider_category_id", "fare_media_id", "amount", "currency"], productRows);
        files["areas.txt"] = csv(["area_id", "area_name"], [...fareAreas].map(id => [id, stopName(id)]));
        files["stop_areas.txt"] = csv(["area_id", "stop_id"],
            [...usedStops].map(id => [placeOfStop(id, stopIndex), id]).filter(([area]) => fareAreas.has(area)));
        files["fare_leg_rules.txt"] = csv(["leg_group_id", "from_area_id", "to_area_id", "fare_product_id"], legRuleRows);
    }

    return {
        files,
        report: {
            feed: AGENCY.id,
            generatedAt: new Date().toISOString(),
            feedStart: ymd(start),
            feedEnd: ymd(end),
            counts: {
                routes: routeRows.length, stops: usedStops.size, trips: tripRows.length,
                stopTimes: stopTimeRows.length, services: calendarRows.length,
                fareProducts: productRows.length, shapes: usedShapes.size,
            },
            problems,
            served,
        },
    };
}

export const zipGtfs = (files: Record<string, string>) =>
    zipSync(Object.fromEntries(Object.entries(files).map(([name, body]) => [name, strToU8(body)])), { level: 6 });
