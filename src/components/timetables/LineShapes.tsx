import React, { useEffect, useState } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { ChevronDown, ChevronUp, Loader2, RefreshCw, Waypoints } from 'lucide-react';
import app, { db } from '../../firebase';

/**
 * Трасетата на линиите за Националната точка за достъп (shapes.txt).
 *
 * Строи ги функцията `buildShapesNow` от истинските пътувания на автобусите
 * (functions/src/lineShapes.ts). Бутонът довършва новите линии и тези със
 * сменени спирки; построените остават.
 */

interface ShapeInfo {
    routeId: string;
    line: string;
    dirId: 'A' | 'B';
    source: 'track' | 'route';
    km: number;
    runs: number;
    far: string[];
}
interface Summary { runAt: string; lines: ShapeInfo[]; skipped: string[]; left: number }

const btn: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: '0.4rem',
    padding: '0.45rem 0.9rem', borderRadius: '9px', cursor: 'pointer',
    background: 'rgba(255,255,255,0.06)', border: '1px solid var(--surface-border)',
    color: '#fff', fontSize: '0.82rem', fontWeight: 700,
};
const muted: React.CSSProperties = { fontSize: '0.82rem', color: 'var(--text-secondary)', lineHeight: 1.55 };

const LineShapes: React.FC = () => {
    const [summary, setSummary] = useState<Summary | null>(null);
    const [running, setRunning] = useState(false);
    const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
    const [open, setOpen] = useState(false);

    useEffect(() => onSnapshot(doc(db, 'settings', 'shapes'),
        snap => setSummary(snap.exists() ? snap.data() as Summary : null),
        err => console.error('Трасетата не се заредиха:', err)), []);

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

    const lines = [...(summary?.lines || [])].sort((a, b) => a.line.localeCompare(b.line, 'bg') || a.dirId.localeCompare(b.dirId));
    const guessed = lines.filter(l => l.source === 'route');
    const far = lines.filter(l => l.far.length);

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
                Националната точка за достъп. Натиснете „Обнови“, след като смените или преместите спирки.
            </p>
            {message && <div style={{ ...muted, marginTop: '0.6rem', fontWeight: 700, color: message.ok ? '#00c853' : '#ff5252' }}>{message.text}</div>}
            {summary && (
                <>
                    <div style={{ ...muted, marginTop: '0.6rem' }}>
                        <strong style={{ color: '#00c853' }}>{lines.length - guessed.length} посоки по GPS</strong>
                        {guessed.length > 0 && <> · <strong style={{ color: '#ffab00' }}>{guessed.length} по картата</strong>, защото няма подходящо пътуване</>}
                        {summary.skipped.length > 0 && <> · без трасе: {summary.skipped.join('; ')}</>}
                        {' '}· обновени {new Date(summary.runAt).toLocaleDateString('bg-BG')}
                    </div>
                    {far.length > 0 && (
                        <div style={{ ...muted, color: '#ffab00', marginTop: '0.4rem' }}>
                            Автобусът обичайно подминава: {far.map(l => `${l.far.join(', ')} (${l.line}, ${l.dirId === 'A' ? 'отиване' : 'връщане'})`).join('; ')}.
                            Проверете дали спирката е на място и дали линията наистина спира там.
                        </div>
                    )}
                    <button onClick={() => setOpen(v => !v)} aria-expanded={open} style={{ ...btn, marginTop: '0.8rem', background: 'transparent' }}>
                        {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />} Всички трасета
                    </button>
                    {open && (
                        <ul style={{ ...muted, margin: '0.6rem 0 0', paddingLeft: '1.2rem' }}>
                            {lines.map(l => (
                                <li key={`${l.routeId}_${l.dirId}`}>
                                    <strong style={{ color: '#fff' }}>{l.line}</strong>, {l.dirId === 'A' ? 'отиване' : 'връщане'} — {l.km} км ·{' '}
                                    {l.source === 'track' ? `по GPS, избрано от ${l.runs} пътувания` : 'по картата, през спирките'}
                                </li>
                            ))}
                        </ul>
                    )}
                </>
            )}
        </section>
    );
};

export default LineShapes;
