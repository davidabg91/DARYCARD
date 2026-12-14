import React, { useMemo, useState } from 'react';
import { runTransaction } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { Check, ChevronDown, ChevronUp, Clock, Loader2, RefreshCw, X } from 'lucide-react';
import app, { db } from '../../firebase';
import {
    normalizeTime, readTimetable, timetableRef, toMinutes,
    type Service, type Stop, type Timetable,
} from '../../utils/timetable';
import { applySuggestions, stillOpen, suggestionKey, type TimeSuggestion } from '../../utils/timeSuggestions';

/**
 * Часовете на пристигане от GPS.
 *
 * Функцията `suggestTimesNow` гледа кога автобусите наистина стигат крайната
 * спирка (functions/src/stopTimes.ts) и предлага час за всеки курс, който още
 * няма такъв. Нищо не влиза в разписанието без одобрение: сигурните се приемат
 * наведнъж, останалите — един по един, с възможност часът да се поправи.
 */

interface Result {
    runAt: string;
    days: number;
    terminals: number;
    suggestions: TimeSuggestion[];
}

interface Props {
    stops: Stop[];
    services: Service[];
    timetables: Record<string, Timetable>;
    who: string;
}

const plainBtn: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: '0.4rem',
    padding: '0.45rem 0.9rem', borderRadius: '9px', cursor: 'pointer',
    background: 'rgba(255,255,255,0.06)', border: '1px solid var(--surface-border)',
    color: '#fff', fontSize: '0.82rem', fontWeight: 700,
};
const okBtn: React.CSSProperties = {
    ...plainBtn, background: 'rgba(0,200,83,0.12)', border: '1px solid rgba(0,200,83,0.35)', color: '#00c853',
};
const muted: React.CSSProperties = { fontSize: '0.82rem', color: 'var(--text-secondary)', lineHeight: 1.55 };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const TimeSuggestions: React.FC<Props> = ({ stops, services, timetables, who }) => {
    const [result, setResult] = useState<Result | null>(null);
    const [running, setRunning] = useState(false);
    const [saving, setSaving] = useState(false);
    const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
    const [open, setOpen] = useState<string | null>(null);
    const [edited, setEdited] = useState<Record<string, string>>({});
    const [skipped, setSkipped] = useState<Set<string>>(new Set());

    const stopName = useMemo(() => new Map(stops.map(s => [s.id, s.name])), [stops]);
    const serviceName = useMemo(() => new Map(services.map(s => [s.id, s.name])), [services]);

    const run = async () => {
        setRunning(true);
        setMessage(null);
        try {
            const r = await httpsCallable<object, Result>(getFunctions(app), 'suggestTimesNow', { timeout: 320_000 })({});
            setResult(r.data);
            setEdited({});
            setSkipped(new Set());
        } catch (e) {
            setMessage({ text: (e as { message?: string }).message || 'Пресмятането не успя.', ok: false });
        } finally {
            setRunning(false);
        }
    };

    // Одобреното изчезва само: курсът вече има краен час в разписанието.
    const current = useMemo(
        () => (result?.suggestions || []).filter(s => stillOpen(s, timetables[s.routeId])),
        [result, timetables]);
    const sure = current.filter(s => s.status === 'sure' && !skipped.has(suggestionKey(s)));
    const review = current.filter(s => s.status === 'review' && !skipped.has(suggestionKey(s)));
    const unseen = current.filter(s => s.status === 'none' || s.status === 'nopoint');

    const groups = useMemo(() => {
        const out = new Map<string, TimeSuggestion[]>();
        current.forEach(s => out.set(s.routeId, [...(out.get(s.routeId) || []), s]));
        return [...out.entries()].sort((a, b) => a[1][0].line.localeCompare(b[1][0].line, 'bg'));
    }, [current]);

    /** Часът, както е поправен в полето; null — не е час. */
    const withEdit = (s: TimeSuggestion): TimeSuggestion | null => {
        const typed = edited[suggestionKey(s)];
        if (typed === undefined) return s;
        const end = normalizeTime(typed);
        const m = toMinutes(end);
        if (m === null || m <= (toMinutes(s.start) ?? 0)) return null;
        return { ...s, times: s.times.map((t, i) => (i === s.times.length - 1 ? end : t)) };
    };

    const accept = async (picked: TimeSuggestion[]) => {
        const list = picked.map(withEdit);
        if (list.some(s => !s)) {
            setMessage({ text: 'Часът на пристигане трябва да е час след тръгването, напр. 07:36.', ok: false });
            return;
        }
        setSaving(true);
        setMessage(null);
        const byLine = new Map<string, TimeSuggestion[]>();
        (list as TimeSuggestion[]).forEach(s => byLine.set(s.routeId, [...(byLine.get(s.routeId) || []), s]));
        let applied = 0;
        const failed: string[] = [];
        for (const [routeId, mine] of byLine) {
            try {
                // Чете се пак в самия запис, за да не затрие току-що въведеното от друг.
                applied += await runTransaction(db, async tx => {
                    const snap = await tx.get(timetableRef(routeId));
                    if (!snap.exists()) return 0;
                    const r = applySuggestions(readTimetable(routeId, snap.data()), mine);
                    if (r.applied) {
                        tx.update(timetableRef(routeId), {
                            directions: r.directions, updatedAt: new Date().toISOString(), updatedBy: who,
                        });
                    }
                    return r.applied;
                });
            } catch (e) {
                console.error('Часовете не се записаха:', routeId, e);
                failed.push(mine[0].line);
            }
        }
        setSaving(false);
        const left = picked.length - applied;
        setMessage(failed.length
            ? { text: `Записани: ${applied}. Не се записаха линиите: ${failed.join(', ')}. Опитайте пак.`, ok: false }
            : left
                ? { text: `Записани: ${applied}. ${plural(left, 'курс е пропуснат', 'курса са пропуснати')}, защото разписанието вече има друг час за тях.`, ok: applied > 0 }
                : { text: `${plural(applied, 'курс получи', 'курса получиха')} час на пристигане.`, ok: true });
    };

    const acceptSure = () => {
        if (!window.confirm(`Да се впишат ли часовете на ${plural(sure.length, 'сигурен курс', 'сигурни курса')} в разписанието? Въведените на ръка часове не се променят.`)) return;
        void accept(sure);
    };

    return (
        <section style={{
            background: 'rgba(0,173,181,0.06)', border: '1px solid rgba(0,173,181,0.3)',
            borderRadius: '20px', padding: '1.5rem', marginBottom: '2rem',
        }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.7rem', flexWrap: 'wrap' }}>
                <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '0.5rem', flex: 1, minWidth: '220px' }}>
                    <Clock size={19} color="var(--primary-color)" /> Часове на пристигане от GPS
                </h3>
                <button onClick={run} disabled={running || saving} style={{ ...plainBtn, opacity: running ? 0.6 : 1 }}>
                    {running ? <Loader2 size={14} /> : <RefreshCw size={14} />}
                    {running ? 'Пресмятам, до минута…' : result ? 'Пресметни пак' : 'Предложи часове от GPS'}
                </button>
            </div>
            <p style={{ ...muted, margin: '0.5rem 0 0' }}>
                Кога автобусите наистина стигат крайната спирка, по пътя на терминалите от последните 60 дни.
                Нищо не се вписва без одобрение. Това са реалните часове — ако в утвърденото маршрутно
                разписание пише друго, въведете него.
            </p>

            {message && (
                <div style={{ ...muted, marginTop: '0.7rem', fontWeight: 700, color: message.ok ? '#00c853' : '#ff5252' }}>{message.text}</div>
            )}

            {result && (
                <>
                    <div style={{ ...muted, marginTop: '0.8rem' }}>
                        От {plural(result.days, 'ден', 'дни')} и {plural(result.terminals, 'терминал', 'терминала')}:{' '}
                        <strong style={{ color: '#00c853' }}>{sure.length} сигурни</strong> ·{' '}
                        <strong style={{ color: '#ffab00' }}>{review.length} за преглед</strong> ·{' '}
                        {unseen.length} без предложение
                    </div>
                    {sure.length > 0 && (
                        <button onClick={acceptSure} disabled={saving} style={{ ...okBtn, marginTop: '0.7rem', opacity: saving ? 0.6 : 1 }}>
                            <Check size={14} /> {saving ? 'Записвам…' : `Одобри сигурните (${sure.length})`}
                        </button>
                    )}

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '1rem' }}>
                        {groups.map(([routeId, all]) => {
                            const live = all.filter(s => !skipped.has(suggestionKey(s)));
                            const mineSure = live.filter(s => s.status === 'sure');
                            const mineReview = live.filter(s => s.status === 'review');
                            const none = live.filter(s => s.status === 'none' || s.status === 'nopoint');
                            if (!live.length) return null;
                            const isOpen = open === routeId;
                            return (
                                <div key={routeId} style={{ borderRadius: '12px', background: 'rgba(0,0,0,0.22)', border: '1px solid rgba(255,255,255,0.06)' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap', padding: '0.7rem 0.9rem' }}>
                                        <button
                                            onClick={() => setOpen(isOpen ? null : routeId)}
                                            aria-expanded={isOpen}
                                            style={{ flex: 1, minWidth: '200px', display: 'flex', alignItems: 'center', gap: '0.5rem', background: 'none', border: 'none', color: '#fff', cursor: 'pointer', padding: 0, textAlign: 'left' }}
                                        >
                                            {isOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                                            <span>
                                                <strong>{all[0].line}</strong>
                                                <span style={{ ...muted, display: 'block' }}>
                                                    {mineSure.length} сигурни · {mineReview.length} за преглед · {none.length} без предложение
                                                </span>
                                            </span>
                                        </button>
                                        {mineSure.length > 0 && (
                                            <button onClick={() => accept(mineSure)} disabled={saving} style={okBtn}>
                                                <Check size={14} /> Сигурните ({mineSure.length})
                                            </button>
                                        )}
                                    </div>
                                    {isOpen && (['A', 'B'] as const).map(dirId => {
                                        const rows = [...mineReview, ...mineSure].filter(s => s.dirId === dirId);
                                        const missing = none.filter(s => s.dirId === dirId);
                                        const any = rows[0] || missing[0];
                                        if (!any) return null;
                                        const name = (i: number) => stopName.get(any.stopIds[i]) || '?';
                                        return (
                                            <div key={dirId} style={{ padding: '0 0.9rem 0.9rem' }}>
                                                <div style={{ fontWeight: 800, fontSize: '0.86rem', margin: '0.3rem 0 0.5rem' }}>
                                                    {name(0)} → {name(any.stopIds.length - 1)}
                                                </div>
                                                {rows.map(s => {
                                                    const key = suggestionKey(s);
                                                    const last = s.times.length - 1;
                                                    const ok = s.status === 'sure';
                                                    const mid = s.stopIds.slice(1, last)
                                                        .map((id, i) => (s.times[i + 1] ? `${stopName.get(id) || '?'} ${s.times[i + 1]}` : ''))
                                                        .filter(Boolean).join(' · ');
                                                    return (
                                                        <div key={key} style={{
                                                            display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap',
                                                            padding: '0.5rem 0', borderTop: '1px solid rgba(255,255,255,0.06)',
                                                        }}>
                                                            <span style={{ width: '64px', ...muted }}>{serviceName.get(s.serviceId) || s.serviceId}</span>
                                                            <strong>{s.start} →</strong>
                                                            <input
                                                                value={edited[key] ?? s.times[last]}
                                                                onChange={e => setEdited(v => ({ ...v, [key]: e.target.value }))}
                                                                aria-label={`Пристигане на курса в ${s.start}`}
                                                                style={{
                                                                    width: '72px', padding: '0.35rem 0.5rem', borderRadius: '8px', fontWeight: 800, color: '#fff',
                                                                    background: 'rgba(0,0,0,0.28)', border: `1px solid ${ok ? 'rgba(0,200,83,0.35)' : 'rgba(255,171,0,0.45)'}`,
                                                                }}
                                                            />
                                                            <div style={{ flex: 1, minWidth: '210px', ...muted }}>
                                                                {plural(s.days, 'ден', 'дни')} · ±{s.spread} мин · {plural(s.cards, 'карта', 'карти')} за линията
                                                                {s.reasons.length > 0 && <div style={{ color: ok ? undefined : '#ffab00' }}>{s.reasons.join(' · ')}</div>}
                                                                {mid && <div>{mid}</div>}
                                                            </div>
                                                            <button onClick={() => accept([s])} disabled={saving} style={okBtn}><Check size={14} /> Одобри</button>
                                                            <button
                                                                onClick={() => setSkipped(v => new Set(v).add(key))}
                                                                style={plainBtn} title="Скрива предложението до следващото пресмятане"
                                                            ><X size={14} /> Пропусни</button>
                                                        </div>
                                                    );
                                                })}
                                                {missing.length > 0 && (
                                                    <div style={{ ...muted, borderTop: '1px solid rgba(255,255,255,0.06)', paddingTop: '0.5rem' }}>
                                                        {missing.some(s => s.status === 'nopoint')
                                                            ? `Не може да се пресметне: ${missing.find(s => s.status === 'nopoint')!.reasons[0]}. Курсове: `
                                                            : 'Не е видян автобус за: '}
                                                        {missing.map(s => `${s.start} (${(serviceName.get(s.serviceId) || s.serviceId).toLowerCase()})`).join(', ')}
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            );
                        })}
                    </div>
                    {groups.length === 0 && <p style={{ ...muted, marginBottom: 0 }}>Всички курсове вече имат час на крайната спирка.</p>}
                </>
            )}
        </section>
    );
};

export default TimeSuggestions;
