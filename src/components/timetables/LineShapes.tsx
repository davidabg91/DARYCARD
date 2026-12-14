import React, { useEffect, useMemo, useState } from 'react';
import { collection, doc, onSnapshot, updateDoc } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { ChevronDown, ChevronUp, Loader2, Pencil, RefreshCw, RotateCcw, Trash2, Waypoints } from 'lucide-react';
import app, { db } from '../../firebase';
import { hasPoint, stopsInPlace, type Stop, type Timetable } from '../../utils/timetable';
import { FAR_M, lengthKm, offLine, packLine, unpackLine, type Pt } from '../../utils/shapeEdit';
import ShapeEditor, { type ShapeStop } from './ShapeEditor';

/**
 * Трасетата на линиите за Националната точка за достъп (shapes.txt).
 *
 * Строи ги функцията `buildShapesNow` от истинските пътувания на автобусите
 * (functions/src/lineShapes.ts). Бутонът довършва новите линии и тези със
 * сменени спирки; построените остават. Поправеното на ръка и изтритото тук
 * функцията не пипа, докато не се поиска връщане по GPS (`rebuild`).
 */

interface ShapeDoc {
    id: string;
    routeId: string;
    line: string;
    dirId: 'A' | 'B';
    source: 'track' | 'route' | 'manual';
    km: number;
    runs: number;
    points: string;
    removed?: boolean;
    rebuild?: boolean;
    updatedAt?: string;
}
interface Summary { runAt: string; skipped: string[]; left: number }

const btn: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: '0.4rem',
    padding: '0.45rem 0.9rem', borderRadius: '9px', cursor: 'pointer',
    background: 'rgba(255,255,255,0.06)', border: '1px solid var(--surface-border)',
    color: '#fff', fontSize: '0.82rem', fontWeight: 700,
};
const muted: React.CSSProperties = { fontSize: '0.82rem', color: 'var(--text-secondary)', lineHeight: 1.55 };
const way = (d: 'A' | 'B') => (d === 'A' ? 'отиване' : 'връщане');

interface Props { stops: Stop[]; timetables: Record<string, Timetable>; who: string }

const LineShapes: React.FC<Props> = ({ stops, timetables, who }) => {
    const [shapes, setShapes] = useState<ShapeDoc[]>([]);
    const [summary, setSummary] = useState<Summary | null>(null);
    const [running, setRunning] = useState(false);
    const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
    const [open, setOpen] = useState(false);
    const [editing, setEditing] = useState<string | null>(null);
    /** Редът, на който се пита, и за какво. */
    const [asking, setAsking] = useState<{ id: string; what: 'remove' | 'rebuild' } | null>(null);
    const [saving, setSaving] = useState(false);

    useEffect(() => onSnapshot(collection(db, 'shapes'),
        snap => setShapes(snap.docs.map(d => ({ ...d.data(), id: d.id }) as ShapeDoc)),
        err => {
            console.error('Трасетата не се заредиха:', err);
            setMessage({ text: 'Трасетата не се заредиха. Презаредете страницата.', ok: false });
        }), []);
    useEffect(() => onSnapshot(doc(db, 'settings', 'shapes'),
        snap => setSummary(snap.exists() ? snap.data() as Summary : null),
        err => console.error('Обобщението на трасетата не се зареди:', err)), []);

    const lines = useMemo(() => {
        return shapes.map(s => {
            const ids = timetables[s.routeId]?.directions.find(d => d.id === s.dirId)?.stopIds || [];
            const on: ShapeStop[] = ids.map(id => {
                const place = stops.find(x => x.id === id);
                // Линията, която сочи само селото, спира на основната му спирка.
                const main = stopsInPlace(stops, id)[0];
                const at = main?.primary && hasPoint(main) ? main : place;
                return { id, name: place?.name || id, at: at && hasPoint(at) ? { lat: at.lat!, lng: at.lng! } : null };
            });
            const points = s.removed ? [] : unpackLine(s.points);
            return {
                ...s, pts: points, on,
                far: points.length > 1 ? on.filter(x => x.at && offLine(x.at, points) > FAR_M).map(x => x.name) : [],
            };
        }).sort((a, b) => a.line.localeCompare(b.line, 'bg') || a.dirId.localeCompare(b.dirId));
    }, [shapes, stops, timetables]);

    const run = async () => {
        setRunning(true);
        setMessage(null);
        try {
            const build = httpsCallable<object, Summary>(getFunctions(app), 'buildShapesNow', { timeout: 545_000 });
            // Много нови линии наведнъж не се побират в едно извикване.
            let left = 1;
            for (let i = 0; i < 4 && left > 0; i++) left = (await build({})).data.left;
            setMessage(left > 0
                ? { text: `Остават още ${left} посоки — натиснете пак.`, ok: false }
                : { text: 'Трасетата са обновени.', ok: true });
        } catch (e) {
            setMessage({ text: (e as { message?: string }).message || 'Трасетата не се обновиха.', ok: false });
        } finally {
            setRunning(false);
        }
    };

    const stamp = () => ({ updatedAt: new Date().toISOString(), updatedBy: who });

    const save = async (id: string, points: Pt[]) => {
        await updateDoc(doc(db, 'shapes', id), {
            points: packLine(points), km: lengthKm(points), source: 'manual', removed: false, rebuild: false, ...stamp(),
        });
        setEditing(null);
        setMessage({ text: 'Трасето е записано. „Обнови трасетата“ няма да го промени.', ok: true });
    };

    const confirm = async () => {
        if (!asking) return;
        setSaving(true);
        try {
            await updateDoc(doc(db, 'shapes', asking.id), asking.what === 'remove'
                ? { points: '', km: 0, removed: true, rebuild: false, ...stamp() }
                : { rebuild: true, ...stamp() });
            const again = asking.what === 'rebuild';
            setAsking(null);
            if (again) await run();
            else setMessage({ text: 'Трасето е изтрито и вече не влиза в данните.', ok: true });
        } catch (e) {
            setMessage({ text: `Не стана: ${(e as Error).message}`, ok: false });
        } finally {
            setSaving(false);
        }
    };

    const live = lines.filter(l => !l.removed);
    const count = (s: ShapeDoc['source']) => live.filter(l => l.source === s).length;
    const removed = lines.length - live.length;
    const far = live.filter(l => l.far.length);
    const current = lines.find(l => l.id === editing);

    return (
        <section style={{
            background: 'rgba(255,255,255,0.03)', border: '1px solid var(--surface-border)',
            borderRadius: '20px', padding: '1.5rem', marginBottom: '2rem',
        }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.7rem', flexWrap: 'wrap' }}>
                <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '0.5rem', flex: 1, minWidth: '220px' }}>
                    <Waypoints size={19} color="var(--primary-color)" /> Трасета на линиите
                </h3>
                <button onClick={run} disabled={running} style={{ ...btn, opacity: running ? 0.6 : 1 }}>
                    {running ? <Loader2 size={14} /> : <RefreshCw size={14} />}
                    {running ? 'Строя, може да отнеме минути…' : 'Обнови трасетата'}
                </button>
            </div>
            <p style={{ ...muted, margin: '0.5rem 0 0' }}>
                Пътят, по който минава всяка линия, от истинските пътувания на автобусите. Влиза сам в данните за
                Националната точка за достъп. Натиснете „Обнови“, след като смените или преместите спирки. Поправените
                на ръка и изтритите трасета не се променят.
            </p>
            {message && <div role="status" style={{ ...muted, marginTop: '0.6rem', fontWeight: 700, color: message.ok ? '#00c853' : '#ff5252' }}>{message.text}</div>}
            {lines.length > 0 && (
                <>
                    <div style={{ ...muted, marginTop: '0.6rem' }}>
                        <strong style={{ color: '#00c853' }}>{count('track')} посоки по GPS</strong>
                        {count('manual') > 0 && <> · <strong style={{ color: '#fff' }}>{count('manual')} поправени на ръка</strong></>}
                        {count('route') > 0 && <> · <strong style={{ color: '#ffab00' }}>{count('route')} по картата</strong>, защото няма подходящо пътуване</>}
                        {removed > 0 && <> · {removed} изтрити</>}
                        {!!summary?.skipped?.length && <> · без трасе: {summary.skipped.join('; ')}</>}
                        {summary && <> · обновени {new Date(summary.runAt).toLocaleDateString('bg-BG')}</>}
                    </div>
                    {far.length > 0 && (
                        <div style={{ ...muted, color: '#ffab00', marginTop: '0.4rem' }}>
                            Трасето подминава: {far.map(l => `${l.far.join(', ')} (${l.line}, ${way(l.dirId)})`).join('; ')}.
                            Проверете дали спирката е на място и дали линията наистина спира там, или поправете трасето.
                        </div>
                    )}
                    <button onClick={() => setOpen(v => !v)} aria-expanded={open} style={{ ...btn, marginTop: '0.8rem', background: 'transparent' }}>
                        {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />} Всички трасета — поправи или изтрий
                    </button>
                    {open && (
                        <div style={{ ...muted, marginTop: '0.6rem' }}>
                            {lines.map(l => (
                                <div key={l.id} style={{
                                    display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center',
                                    padding: '0.5rem 0', borderTop: '1px solid var(--surface-border)',
                                }}>
                                    <div style={{ flex: 1, minWidth: '230px' }}>
                                        <strong style={{ color: '#fff' }}>{l.line}</strong>, {way(l.dirId)} —{' '}
                                        {l.removed ? <span style={{ color: '#ff8a80' }}>изтрито</span> : <>
                                            {l.km} км · {l.source === 'manual' ? 'поправено на ръка'
                                                : l.source === 'track' ? `по GPS, избрано от ${l.runs} пътувания` : 'по картата, през спирките'}
                                            {l.far.length > 0 && <span style={{ color: '#ffab00' }}> · подминава {l.far.join(', ')}</span>}
                                        </>}
                                        {l.rebuild && <span style={{ color: '#ffab00' }}> · чака „Обнови трасетата“</span>}
                                    </div>
                                    {asking?.id === l.id ? (
                                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
                                            <span style={{ color: '#fff' }}>{asking.what === 'remove'
                                                ? 'Да изтрия ли трасето? Курсовете остават, но без път на картата.'
                                                : l.removed ? 'Да го построя ли пак от GPS?' : 'Да го построя ли от GPS? Ръчните промени ще се загубят.'}</span>
                                            <button onClick={confirm} disabled={saving || running} style={{ ...btn, color: asking.what === 'remove' ? '#ff5252' : '#fff' }}>
                                                {asking.what === 'remove' ? 'Изтрий' : 'Построй'}
                                            </button>
                                            <button onClick={() => setAsking(null)} disabled={saving} style={btn}>Отказ</button>
                                        </div>
                                    ) : (
                                        <div style={{ display: 'flex', gap: '0.5rem' }}>
                                            {l.pts.length > 1 && <button onClick={() => setEditing(l.id)} style={btn}><Pencil size={14} /> Поправи</button>}
                                            {(l.removed || l.source === 'manual') && (
                                                <button onClick={() => setAsking({ id: l.id, what: 'rebuild' })} disabled={running} style={{ ...btn, opacity: running ? 0.5 : 1 }}><RotateCcw size={14} /> Върни по GPS</button>
                                            )}
                                            {!l.removed && (
                                                <button onClick={() => setAsking({ id: l.id, what: 'remove' })} aria-label={`Изтрий трасето ${l.line}, ${way(l.dirId)}`}
                                                    style={{ ...btn, color: '#ff8a80' }}><Trash2 size={14} /></button>
                                            )}
                                        </div>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </>
            )}
            {current && current.pts.length > 1 && (
                <ShapeEditor key={current.id} title={`${current.line}, ${way(current.dirId)}`} points={current.pts} stops={current.on}
                    onSave={pts => save(current.id, pts)} onClose={() => setEditing(null)} />
            )}
        </section>
    );
};

export default LineShapes;
