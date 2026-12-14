import { toMinutes, type Timetable } from './timetable';

/**
 * Предложен час на пристигане за един курс — сметката е в
 * functions/src/stopTimes.ts, тук само се показва и се вписва одобреното.
 */
export interface TimeSuggestion {
    routeId: string;
    line: string;
    dirId: 'A' | 'B';
    tripId: string;
    serviceId: string;
    start: string;
    stopIds: string[];
    times: string[];
    status: 'sure' | 'review' | 'none' | 'nopoint';
    days: number;
    spread: number;
    late: number;
    cards: number;
    reasons: string[];
}

export const suggestionKey = (s: TimeSuggestion) => `${s.routeId}|${s.dirId}|${s.tripId}`;

/** Курсът още го има, същият е и крайният му час е празен. */
export const stillOpen = (s: TimeSuggestion, tt: Timetable | undefined) => {
    const dir = tt?.directions.find(d => d.id === s.dirId);
    const trip = dir?.trips.find(t => t.id === s.tripId);
    return !!dir && !!trip
        && dir.stopIds.join('|') === s.stopIds.join('|')
        && trip.serviceId === s.serviceId
        && trip.times[0] === s.start
        && !trip.times[dir.stopIds.length - 1]?.trim();
};

/**
 * Вписва предложенията в разписанието. Само в празните клетки: въведен на ръка
 * час не се пипа, а междинен час, който би тръгнал назад, се пропуска.
 */
export const applySuggestions = (tt: Timetable, list: TimeSuggestion[]): { directions: Timetable['directions']; applied: number } => {
    const open = new Map(list.filter(s => stillOpen(s, tt)).map(s => [`${s.dirId}|${s.tripId}`, s]));
    let applied = 0;
    const directions = tt.directions.map(d => ({
        ...d,
        trips: d.trips.map(t => {
            const s = open.get(`${d.id}|${t.id}`);
            const last = d.stopIds.length - 1;
            const end = s ? toMinutes(s.times[last] || '') : null;
            if (!s || end === null) return t;
            const typed = t.times.map(x => toMinutes(x));
            // Крайният час не може да е преди вече въведен.
            if (typed.some(m => m !== null && m > end)) return t;
            const times = [...t.times];
            let prev = typed[0] ?? 0;
            for (let i = 1; i < last; i++) {
                if (typed[i] !== null) { prev = typed[i]!; continue; }
                const m = toMinutes(s.times[i] || '');
                const nextTyped = typed.slice(i + 1).find(x => x !== null) ?? end;
                if (m !== null && m >= prev && m <= Math.min(nextTyped, end)) { times[i] = s.times[i]; prev = m; }
            }
            times[last] = s.times[last];
            applied++;
            return { ...t, times };
        }),
    }));
    return { directions, applied };
};
