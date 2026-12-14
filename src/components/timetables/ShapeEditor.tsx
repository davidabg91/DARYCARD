import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Loader2, Save, Trash2, Undo2, X } from 'lucide-react';
import { FAR_M, STEP_M, densify, metres, lengthKm, nearest, replacePiece, roadThrough, simplify, type Pt, type Shape } from '../../utils/shapeEdit';

/**
 * Поправяне на трасе върху картата.
 *
 * Влачи се самата линия: парчето между двата съседни хващача минава през новото
 * място по пътя. Спирките на линията са хващачи, които не се местят — за тях е
 * „Спирки“. Спирка, която трасето подминава, се вкарва с един бутон.
 */

export interface ShapeStop { id: string; name: string; at: Pt | null }

interface Props {
    title: string;
    points: Pt[];
    stops: ShapeStop[];
    onSave: (points: Pt[]) => Promise<void>;
    onClose: () => void;
}


const dot = (color: string, size: number) => L.divIcon({
    className: '',
    html: `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${color};border:3px solid #fff;box-shadow:0 1px 5px rgba(0,0,0,.6);box-sizing:border-box"></div>`,
    iconSize: [size, size], iconAnchor: [size / 2, size / 2],
});

const btn: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: '0.4rem', padding: '0.5rem 0.9rem', borderRadius: '9px',
    cursor: 'pointer', background: 'rgba(255,255,255,0.06)', border: '1px solid var(--surface-border)',
    color: '#fff', fontSize: '0.84rem', fontWeight: 700,
};

const ShapeEditor: React.FC<Props> = ({ title, points, stops, onSave, onClose }) => {
    const [shape, setShape] = useState<Shape>(() => ({ line: densify(points), grips: [] }));
    const [history, setHistory] = useState<Shape[]>([]);
    const [picked, setPicked] = useState<number | null>(null);
    const [straight, setStraight] = useState(false);
    const [busy, setBusy] = useState(false);
    const [saving, setSaving] = useState(false);
    const [leaving, setLeaving] = useState(false);
    const [error, setError] = useState('');

    const { line, grips } = shape;
    const onLine = useMemo(() => stops.map(s => ({ ...s, ...(s.at ? nearest(line, s.at) : { index: 0, dist: 0 }) })), [stops, line]);
    const missed = onLine.filter(s => s.at && s.dist > FAR_M);
    const unplaced = stops.filter(s => !s.at);

    const host = useRef<HTMLDivElement>(null);
    const map = useRef<L.Map | null>(null);
    const layer = useRef<L.LayerGroup | null>(null);

    /**
     * Парчето, което ще се смени: до съседните неподвижни точки (краищата, спирките
     * по линията, другите хващачи), но не по-далеч от `reach` метра по линията —
     * малка поправка не бива да пренарежда километри, построени от GPS.
     */
    const around = (index: number, self?: number, reach = Infinity): [number, number] => {
        const span = Math.ceil(reach / STEP_M);
        const fixed = [0, line.length - 1, ...onLine.filter(s => s.at && s.dist <= FAR_M).map(s => s.index), ...grips.filter(g => g !== self)];
        return [
            Math.max(0, index - span, ...fixed.filter(i => i < index)),
            Math.min(line.length - 1, index + span, ...fixed.filter(i => i > index)),
        ];
    };

    const commit = (next: Shape) => {
        setHistory(h => [...h.slice(-49), shape]);
        setShape(next);
        setPicked(null);
    };

    /** Прекарва парчето a–b през точките между тях; `grip` — къде остава хващач. */
    const reroute = async (a: number, b: number, through: Pt[], grip: boolean) => {
        setError('');
        const via = [line[a], ...through, line[b]];
        if (straight) {
            commit(replacePiece(shape, a, b, via, grip ? through[0] : undefined));
            return;
        }
        setBusy(true);
        const road = await roadThrough(via);
        setBusy(false);
        if (!road) {
            setError('Пътят не се намери. Опитайте пак след малко, преместете точката на път или включете „Права линия“.');
            setShape(s => ({ ...s }));
            return;
        }
        // Неподвижните краища остават точно където са, за да няма скок в линията.
        const piece = [line[a], ...road.line, line[b]];
        commit(replacePiece(shape, a, b, piece, grip ? road.snapped[1] : undefined));
    };

    /** Колкото по-далеч е новото място, толкова по-дълго парче се сменя. */
    const reachFor = (dist: number) => Math.max(1500, dist * 4);

    const moveTo = (index: number, to: Pt, self?: number) => {
        const reach = reachFor(metres(line[index], to));
        if (index === 0 || index === line.length - 1) {
            // Краят: сменя се пътят до съседната неподвижна точка.
            const [a, b] = around(index, self, reach);
            const via = index === 0 ? [to, line[b]] : [line[a], to];
            void (async () => {
                setError('');
                let piece: Pt[] = via;
                if (!straight) {
                    setBusy(true);
                    const road = await roadThrough(via);
                    setBusy(false);
                    if (!road) {
                        setError('Пътят не се намери. Опитайте пак след малко или включете „Права линия“.');
                        setShape(s => ({ ...s }));
                        return;
                    }
                    piece = index === 0 ? [...road.line, line[b]] : [line[a], ...road.line];
                }
                commit(index === 0 ? replacePiece(shape, 0, b, piece) : replacePiece(shape, a, index, piece));
            })();
            return;
        }
        const [a, b] = around(index, self, reach);
        void reroute(a, b, [to], true);
    };

    const throughStop = (id: string) => {
        const k = onLine.findIndex(s => s.id === id);
        const stop = onLine[k];
        if (!stop?.at) return;
        if (k === 0 || k === onLine.length - 1) { moveTo(k === 0 ? 0 : line.length - 1, stop.at); return; }
        // Между съседните спирки по разписание, ако трасето ги минава в този ред.
        const before = onLine.slice(0, k).filter(s => s.at && s.dist <= FAR_M).pop()?.index ?? 0;
        const after = onLine.slice(k + 1).find(s => s.at && s.dist <= FAR_M)?.index ?? line.length - 1;
        const spot = before < after ? nearest(line, stop.at, before, after) : stop;
        const inside = Math.max(1, Math.min(line.length - 2, spot.index));
        const [a, b] = around(inside, undefined, reachFor(spot.dist));
        void reroute(a, b, [stop.at], false);
    };

    /** Маха хващача и пуска парчето по най-краткия път между съседите му. */
    const dropGrip = (index: number) => {
        const [a, b] = around(index, index);
        void reroute(a, b, [], false);
    };

    // Слушателите на картата живеят по-дълго от едно рисуване.
    const act = useRef({ moveTo, busy });
    useEffect(() => { act.current = { moveTo, busy }; });

    useEffect(() => {
        if (!host.current || map.current) return;
        const m = L.map(host.current);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }).addTo(m);
        const all = [...points, ...stops.flatMap(s => (s.at ? [s.at] : []))];
        m.fitBounds(L.latLngBounds(all.map(p => [p.lat, p.lng])), { padding: [30, 30], animate: false });
        layer.current = L.layerGroup().addTo(m);
        map.current = m;
        // Редовете над и под картата се появяват и изчезват и я преоразмеряват.
        const sized = new ResizeObserver(() => m.invalidateSize({ animate: false }));
        sized.observe(host.current);
        return () => { sized.disconnect(); m.remove(); map.current = null; layer.current = null; };
        // Картата се прави веднъж; съдържанието ѝ се рисува отдолу.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        const m = map.current, g = layer.current;
        if (!m || !g) return;
        g.clearLayers();
        const coords = line.map(p => [p.lat, p.lng] as [number, number]);
        L.polyline(coords, { color: '#fff', weight: 9, opacity: 0.85, interactive: false }).addTo(g);
        L.polyline(coords, { color: '#d50057', weight: 5, interactive: false }).addTo(g);

        // Влачене на самата линия: широка невидима лента, за да се хваща и с пръст.
        const grab = L.polyline(coords, { color: '#000', weight: 26, opacity: 0, className: 'shape-grab' }).addTo(g);
        let ghost: L.Marker | null = null, stopDrag: (() => void) | null = null;
        const start = (ll: L.LatLng, touch: boolean) => {
            if (act.current.busy) return;
            const index = nearest(line, ll).index;
            m.dragging.disable();
            ghost = L.marker(ll, { icon: dot('#d50057', 22), interactive: false }).addTo(g);
            const from = m.latLngToContainerPoint(ll);
            let last = ll;
            const move = (e: MouseEvent | TouchEvent) => {
                const p = 'touches' in e ? e.touches[0] : e;
                if (!p) return;
                last = m.mouseEventToLatLng(p as unknown as MouseEvent);
                ghost?.setLatLng(last);
                if (e.cancelable) e.preventDefault();
            };
            const done = () => {
                stopDrag?.();
                // Само докосване, без влачене — нищо не се мени.
                if (m.latLngToContainerPoint(last).distanceTo(from) < 8) return;
                act.current.moveTo(index, { lat: last.lat, lng: last.lng });
            };
            const [mv, up] = touch ? ['touchmove', 'touchend'] as const : ['mousemove', 'mouseup'] as const;
            stopDrag = () => {
                document.removeEventListener(mv, move as EventListener);
                document.removeEventListener(up, done);
                m.dragging.enable();
                ghost?.remove();
                ghost = null; stopDrag = null;
            };
            document.addEventListener(mv, move as EventListener, { passive: false });
            document.addEventListener(up, done);
        };
        grab.on('mousedown', e => { L.DomEvent.stop(e.originalEvent); start(e.latlng, false); });
        const path = grab.getElement() as SVGElement | undefined;
        const onTouch = (e: TouchEvent) => {
            if (e.touches.length !== 1) return;
            e.preventDefault(); e.stopPropagation();
            start(m.mouseEventToLatLng(e.touches[0] as unknown as MouseEvent), true);
        };
        path?.addEventListener('touchstart', onTouch, { passive: false });
        if (path) path.style.cursor = 'grab';

        const handle = (index: number, icon: L.DivIcon, tip: string, self?: number) => {
            const mk = L.marker([line[index].lat, line[index].lng], { icon, draggable: true, zIndexOffset: 500 }).bindTooltip(tip).addTo(g);
            mk.on('dragend', () => {
                const p = mk.getLatLng();
                if (act.current.busy) { mk.setLatLng([line[index].lat, line[index].lng]); return; }
                act.current.moveTo(index, { lat: p.lat, lng: p.lng }, self);
            });
            if (self !== undefined) mk.on('click', () => setPicked(self));
        };
        handle(0, dot('#00c853', 20), 'Начало на трасето');
        handle(line.length - 1, dot('#212121', 20), 'Край на трасето');
        grips.forEach(i => { if (i > 0 && i < line.length - 1) handle(i, dot(i === picked ? '#ffab00' : '#d50057', i === picked ? 22 : 16), 'Ваша точка: влачете или натиснете, за да я махнете', i); });

        onLine.forEach(s => {
            if (!s.at) return;
            L.circleMarker([s.at.lat, s.at.lng], {
                radius: 7, color: '#fff', weight: 2, fillColor: s.dist > FAR_M ? '#ff1744' : '#00ADB5', fillOpacity: 1, interactive: false,
            }).bindTooltip(s.name, { permanent: true, direction: 'top', offset: [0, -6] }).addTo(g);
        });
        return () => { stopDrag?.(); path?.removeEventListener('touchstart', onTouch); };
    }, [line, grips, picked, onLine, shape]);

    const save = async () => {
        setSaving(true);
        setError('');
        try {
            await onSave(simplify(line));
        } catch (e) {
            setError(`Не се записа: ${(e as Error).message}`);
            setSaving(false);
        }
    };
    const close = () => (history.length && !leaving ? setLeaving(true) : onClose());
    const idle = !busy && !saving;

    return (
        <div role="dialog" aria-modal="true" aria-label={title} style={{
            position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.78)', display: 'flex', justifyContent: 'center', padding: '0.75rem',
        }}>
            <div style={{
                width: '100%', maxWidth: '1200px', background: '#1b2128', border: '1px solid var(--surface-border)', borderRadius: '18px',
                padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.7rem', minHeight: 0,
            }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.7rem' }}>
                    <h3 style={{ margin: 0, flex: 1, fontSize: '1.05rem', color: '#fff' }}>{title} · {lengthKm(line)} км</h3>
                    <button onClick={close} aria-label="Затвори" style={btn}><X size={16} /></button>
                </div>
                <div style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                    Хванете линията и я издърпайте върху пътя, по който минава автобусът. Сменя се само близкото парче, останалото си остава.
                </div>
                {missed.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center', fontSize: '0.84rem', color: '#ffab00' }}>
                        Трасето подминава:
                        {missed.map(s => (
                            <button key={s.id} disabled={!idle} onClick={() => throughStop(s.id)} style={{ ...btn, padding: '0.35rem 0.7rem', opacity: idle ? 1 : 0.5 }}>
                                Мини през {s.name} ({s.dist >= 1000 ? `${(s.dist / 1000).toFixed(1)} км` : `${Math.round(s.dist)} м`})
                            </button>
                        ))}
                    </div>
                )}
                {unplaced.length > 0 && (
                    <div style={{ fontSize: '0.84rem', color: '#ffab00' }}>Без място на картата: {unplaced.map(s => s.name).join(', ')}. Сложете ги от „Спирки“.</div>
                )}
                <div style={{ position: 'relative', flex: 1, minHeight: '220px' }}>
                    <div ref={host} style={{ position: 'absolute', inset: 0, borderRadius: '12px', overflow: 'hidden', background: '#1b2128' }} />
                    {busy && (
                        <div style={{
                            position: 'absolute', top: 10, left: '50%', transform: 'translateX(-50%)', zIndex: 1000, background: '#1b2128', color: '#fff',
                            padding: '0.45rem 0.9rem', borderRadius: '9px', fontSize: '0.84rem', display: 'flex', gap: '0.4rem', alignItems: 'center',
                        }}><Loader2 size={14} /> Търся пътя…</div>
                    )}
                </div>
                {error && <div role="alert" style={{ color: '#ff5252', fontWeight: 700, fontSize: '0.84rem' }}>{error}</div>}
                {leaving ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center', color: '#fff', fontSize: '0.88rem' }}>
                        <span style={{ flex: 1 }}>Промените не са записани.</span>
                        <button onClick={() => setLeaving(false)} style={btn}>Продължи да поправяш</button>
                        <button onClick={onClose} style={{ ...btn, color: '#ff5252' }}>Затвори без запис</button>
                    </div>
                ) : (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center' }}>
                        <button disabled={!idle || !history.length} onClick={() => { setShape(history[history.length - 1]); setHistory(h => h.slice(0, -1)); setPicked(null); }}
                            style={{ ...btn, opacity: idle && history.length ? 1 : 0.45 }}><Undo2 size={15} /> Върни назад</button>
                        {picked !== null && (
                            <button disabled={!idle} onClick={() => dropGrip(picked)} style={{ ...btn, color: '#ff8a80' }}><Trash2 size={15} /> Махни точката</button>
                        )}
                        <label style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', color: 'var(--text-secondary)', fontSize: '0.84rem', flex: 1, minWidth: '200px' }}>
                            <input type="checkbox" checked={straight} onChange={e => setStraight(e.target.checked)} /> Права линия (ако пътя го няма на картата)
                        </label>
                        <button disabled={!idle || !history.length} onClick={save} style={{ ...btn, background: 'var(--primary-color)', opacity: idle && history.length ? 1 : 0.45 }}>
                            <Save size={15} /> {saving ? 'Записвам…' : 'Запази трасето'}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
};

export default ShapeEditor;
