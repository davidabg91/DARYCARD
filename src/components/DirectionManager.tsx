// „Направления“ в прозореца Управление: какво има на картата сега и три ясно
// разделени действия — поднови същото, добави второ, смени старото с друго.
//
// Преди добавянето беше скрито в „Подновяване“ (избираш друг маршрут от същия
// списък), а смяната — зад малка стрелка ⇄. Двете се бъркаха. Тук всяко действие
// има свой цвят, свои стъпки и преглед „преди → след“ точно над бутона за запис.
//
// Компонентът само събира избора; записът в базата остава в AdminPanel
// (`onPay`, `onChange`), със същите проверки като преди.

import React, { useEffect, useRef, useState } from 'react';
import {
    AlertTriangle, ArrowDown, ArrowLeft, ArrowLeftRight, ArrowRight, Bus, Check, ChevronRight, Info, Plus, RefreshCw, Trash2,
} from 'lucide-react';
import PaymentMethodSelector from './PaymentMethodSelector';
import { MIXED_METHOD } from '../data/paymentMethods';
import { cardPrice } from '../data/routeMetadata';
import { paidThroughMonth } from '../utils/paidThrough';

/** Какво е избрал служителят при подновяване или добавяне. */
export interface DirectionPayment {
    route: string;
    /** „ГГГГ-ММ“; за служебна карта се ползва `serviceYear`. */
    month: string;
    serviceYear: number;
    amount: string;
    paymentMethod: string;
    bankAmount: string;
    cashAmount: string;
}

type Mode = 'renew' | 'add' | 'change';

interface Props {
    /** Направленията на картата, първото е основното. */
    directions: string[];
    renewalHistory?: { month: string; route?: string }[];
    cardType?: string;
    isCanceled?: boolean;
    allRoutes: string[];
    serviceYears: number[];
    /** Текущият месец „ГГГГ-ММ“. */
    currentMonth: string;
    isMobile: boolean;
    busy: boolean;
    /** Само администратор премахва направление, без да го сменя. */
    canDelete: boolean;
    /** Връщат true, щом промяната е записана. */
    onPay: (payment: DirectionPayment) => Promise<boolean>;
    onChange: (from: string, to: string) => Promise<boolean>;
    onDelete: (direction: string) => void;
}

const TONE: Record<Mode, { color: string; rgb: string; ink: string }> = {
    renew: { color: '#00c2cb', rgb: '0,173,181', ink: '#00262a' },
    add: { color: '#00e676', rgb: '0,230,118', ink: '#00351c' },
    change: { color: '#ffab00', rgb: '255,171,0', ink: '#2b1d00' },
};
const RED = '#ff6b6b';

const MONTHS = ['януари', 'февруари', 'март', 'април', 'май', 'юни', 'юли', 'август', 'септември', 'октомври', 'ноември', 'декември'];
const monthLabel = (iso: string): string => {
    const [y, m] = iso.split('-').map(Number);
    return MONTHS[m - 1] ? `${MONTHS[m - 1]} ${y}` : iso;
};
const nextMonthOf = (iso: string): string => {
    const [y, m] = iso.split('-').map(Number);
    return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};
const yearMonths = (year: number): string[] =>
    Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);

/** Докога е платено едно направление, с думи. */
const statusOf = (months: string[], current: string): { paid: boolean; text: string } => {
    const through = paidThroughMonth(months.map(month => ({ month })), current);
    const later = months.filter(m => m > (through || current)).sort();
    if (through) {
        return { paid: true, text: `Платено до ${monthLabel(through)}${later.length ? ` (и за ${monthLabel(later[0])})` : ''}` };
    }
    if (later.length) return { paid: false, text: `Неплатено за ${monthLabel(current)}, платено за ${monthLabel(later[0])}` };
    const last = [...months].sort().pop();
    return { paid: false, text: last ? `Неплатено — последно за ${monthLabel(last)}` : 'Неплатено' };
};

interface PreviewRow { name: string; note: string; tag?: 'stays' | 'new' | 'leaves' | 'renewed'; paid?: boolean }

const TAGS = {
    stays: { text: 'ОСТАВА', color: '#cfd6dc', bg: 'rgba(255,255,255,0.1)' },
    new: { text: 'НОВО', color: '#00351c', bg: '#00e676' },
    leaves: { text: 'ОТПАДА', color: '#fff', bg: '#d32f2f' },
    renewed: { text: 'ПОДНОВЕНО', color: '#00262a', bg: '#00c2cb' },
} as const;

const PreviewColumn: React.FC<{ title: string; rows: PreviewRow[] }> = ({ title, rows }) => (
    <div style={{ flex: 1, minWidth: 0, padding: '0.75rem', borderRadius: '12px', background: 'rgba(0,0,0,0.25)', border: '1px solid var(--surface-border)' }}>
        <div style={{ fontSize: '0.75rem', fontWeight: 800, letterSpacing: '1px', color: 'var(--text-secondary)', marginBottom: '0.5rem' }}>{title}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
            {rows.map(r => {
                const tag = r.tag && TAGS[r.tag];
                const leaves = r.tag === 'leaves';
                return (
                    <div key={r.name} style={{ padding: '0.55rem 0.7rem', borderRadius: '9px', background: 'rgba(255,255,255,0.05)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.25rem 0.5rem' }}>
                            <span style={{ fontWeight: 800, marginRight: 'auto', overflowWrap: 'anywhere', textDecoration: leaves ? 'line-through' : undefined, color: leaves ? RED : '#fff' }}>{r.name}</span>
                            {tag && <span style={{ fontSize: '0.65rem', fontWeight: 900, padding: '0.15rem 0.5rem', borderRadius: '50px', background: tag.bg, color: tag.color }}>{tag.text}</span>}
                        </div>
                        <div style={{ fontSize: '0.75rem', marginTop: '0.15rem', color: r.paid ? '#00e676' : RED }}>{r.note}</div>
                    </div>
                );
            })}
        </div>
    </div>
);

const Chip: React.FC<{ children: React.ReactNode; kind: 'old' | 'new' | 'gone' }> = ({ children, kind }) => (
    <span style={{
        padding: '0.2rem 0.45rem', borderRadius: '7px', fontSize: '0.78rem', fontWeight: 800, maxWidth: '100%', boxSizing: 'border-box', overflowWrap: 'anywhere',
        background: kind === 'new' ? 'rgba(0,230,118,0.16)' : kind === 'gone' ? 'rgba(255,82,82,0.14)' : 'rgba(255,255,255,0.1)',
        border: `1px ${kind === 'new' ? 'dashed #00e676' : `solid ${kind === 'gone' ? 'rgba(255,82,82,0.45)' : 'rgba(255,255,255,0.2)'}`}`,
        color: kind === 'new' ? '#00e676' : kind === 'gone' ? RED : '#fff',
        textDecoration: kind === 'gone' ? 'line-through' : undefined,
    }}>{children}</span>
);

/** „+ ново“ или „→ ново“ — знакът не се откъсва от думата на тесен екран. */
const NewChip: React.FC<{ icon: React.ReactNode }> = ({ icon }) => (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', whiteSpace: 'nowrap' }}>{icon}<Chip kind="new">ново</Chip></span>
);

const fieldStyle: React.CSSProperties = {
    width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '0.85rem 0.8rem', background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.2)',
    borderRadius: '10px', color: '#fff', colorScheme: 'dark', fontSize: '1rem', fontWeight: 700,
};

const DirectionManager: React.FC<Props> = ({
    directions, renewalHistory, cardType, isCanceled, allRoutes, serviceYears, currentMonth,
    isMobile, busy, canDelete, onPay, onChange, onDelete,
}) => {
    const isService = cardType === 'Служебна карта';
    const thisYear = Number(currentMonth.slice(0, 4));
    const nextMonth = nextMonthOf(currentMonth);

    const [mode, setMode] = useState<Mode | null>(null);
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');
    const [month, setMonth] = useState('');
    const [serviceYear, setServiceYear] = useState(thisYear);
    const [amount, setAmount] = useState('');
    const [method, setMethod] = useState('В брой');
    const [bank, setBank] = useState('');
    const [cash, setCash] = useState('');

    // Стъпките започват отгоре, а след запис отгоре са и новите направления.
    const rootRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const scroller = rootRef.current?.closest('.modal-scroll');
        if (scroller) scroller.scrollTop = 0;
    }, [mode]);

    // Месеците, платени за едно направление. Стар запис без `route` се брои към
    // първото — както навсякъде другаде.
    const monthsOf = (dir: string): string[] =>
        (renewalHistory || []).filter(rh => (rh.route || directions[0]) === dir).map(rh => rh.month);

    const setPriceFor = (route: string) => {
        const price = route ? cardPrice(route, cardType) : null;
        // Без цена за маршрута сумата се пише на ръка, вместо да остане от предишния.
        const text = price !== null ? price.toFixed(2) : '';
        setAmount(text);
        if (method === MIXED_METHOD) { setBank(text); setCash('0'); }
    };
    const pickFrom = (dir: string) => { setFrom(dir); if (mode !== 'change') setPriceFor(dir); };
    const pickTo = (dir: string) => { setTo(dir); if (mode !== 'change') setPriceFor(dir); };

    const open = (next: Mode) => {
        const only = directions.length === 1 ? directions[0] : '';
        const price = next === 'renew' && only ? cardPrice(only, cardType) : null;
        setFrom(next === 'add' ? '' : only);
        setTo('');
        setMonth('');
        setServiceYear(thisYear);
        setAmount(price !== null ? price.toFixed(2) : '');
        setMethod('В брой');
        setBank('');
        setCash('');
        setMode(next);
    };

    const tone = mode ? TONE[mode] : TONE.renew;
    const free = allRoutes.filter(r => !directions.includes(r));

    // ── Какво ще стане ──────────────────────────────────────────────────────
    const payRoute = mode === 'add' ? to : from;
    const total = isService ? 0 : method === MIXED_METHOD ? (Number(bank) || 0) + (Number(cash) || 0) : Number(amount) || 0;
    const paidMonths = isService ? yearMonths(serviceYear) : month ? [month] : [];
    const alreadyPaid = mode !== 'change' && !!payRoute && paidMonths.length > 0 && paidMonths.every(m => monthsOf(payRoute).includes(m));
    const periodText = isService ? `цялата ${serviceYear} г.` : month ? monthLabel(month) : '';
    // Платеното от този месец нататък тръгва с новото направление.
    const movedMonths = mode === 'change' && from ? [...new Set(monthsOf(from).filter(m => m >= currentMonth))].sort() : [];

    const row = (name: string, months: string[], tag?: PreviewRow['tag'], note?: string): PreviewRow => {
        const s = statusOf(months, currentMonth);
        return { name, tag, note: note || s.text, paid: note ? true : s.paid };
    };
    const before = directions.map(d => row(d, monthsOf(d)));
    const after: PreviewRow[] = mode === 'change'
        ? directions.map(d => d === from ? row(to, movedMonths, 'new') : row(d, monthsOf(d), 'stays'))
        : mode === 'add'
            ? [...directions.map(d => row(d, monthsOf(d), 'stays')), row(to, paidMonths, 'new', `Платено за ${periodText}`)]
            : directions.map(d => d === from ? row(d, [...monthsOf(d), ...paidMonths], 'renewed', `Платено за ${periodText}`) : row(d, monthsOf(d), 'stays'));
    if (mode === 'change') before.forEach(r => { if (r.name === from) r.tag = 'leaves'; });

    const missing = mode === 'change'
        ? (!from ? 'Избери кое направление отпада' : !to ? 'Избери новото направление' : '')
        : !payRoute ? 'Избери направление'
            : isService ? ''
                : !month ? 'Избери месец'
                    : alreadyPaid ? 'Този месец вече е платен'
                        : total <= 0 ? 'Въведи сума' : '';

    const submit = async () => {
        if (!mode || missing || busy) return;
        const ok = mode === 'change'
            ? await onChange(from, to)
            : await onPay({ route: payRoute, month, serviceYear, amount, paymentMethod: method, bankAmount: bank, cashAmount: cash });
        if (ok) setMode(null);
    };

    // ── Части ───────────────────────────────────────────────────────────────
    const stepTitle = (n: number, text: string) => (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', marginBottom: '0.6rem' }}>
            <span style={{ flexShrink: 0, width: '26px', height: '26px', borderRadius: '50%', background: tone.color, color: tone.ink, display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 900, fontSize: '0.85rem' }}>{n}</span>
            <span style={{ fontWeight: 800, fontSize: '1rem' }}>{text}</span>
        </div>
    );

    const currentPicker = () => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {directions.map(dir => {
                const on = from === dir;
                const s = statusOf(monthsOf(dir), currentMonth);
                return (
                    <button key={dir} type="button" aria-pressed={on} onClick={() => pickFrom(dir)} style={{
                        display: 'flex', alignItems: 'center', gap: '0.7rem', textAlign: 'left', padding: '0.75rem 0.9rem', borderRadius: '12px', cursor: 'pointer', color: '#fff',
                        background: on ? `rgba(${tone.rgb},0.16)` : 'rgba(255,255,255,0.04)', border: `2px solid ${on ? tone.color : 'rgba(255,255,255,0.14)'}`,
                    }}>
                        <span style={{ flexShrink: 0, width: '24px', height: '24px', borderRadius: '50%', border: `2px solid ${on ? tone.color : 'rgba(255,255,255,0.4)'}`, background: on ? tone.color : 'transparent', color: tone.ink, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            {on && <Check size={15} strokeWidth={4} />}
                        </span>
                        <span style={{ minWidth: 0 }}>
                            <span style={{ display: 'block', fontWeight: 800, fontSize: '1rem' }}>{dir}</span>
                            <span style={{ display: 'block', fontSize: '0.78rem', color: s.paid ? '#00e676' : RED }}>{s.text}</span>
                        </span>
                    </button>
                );
            })}
        </div>
    );

    const newPicker = (label: string) => (
        <select aria-label={label} value={to} onChange={e => pickTo(e.target.value)} style={{ ...fieldStyle, border: `2px solid ${to ? tone.color : 'rgba(255,255,255,0.25)'}` }}>
            <option value="" style={{ background: '#222' }}>— избери от списъка —</option>
            {free.map(r => <option key={r} value={r} style={{ background: '#222' }}>{r}</option>)}
        </select>
    );

    const periodFields = isService ? (
        <select aria-label="Година" value={serviceYear} onChange={e => setServiceYear(Number(e.target.value))} style={fieldStyle}>
            {serviceYears.map(y => <option key={y} value={y} style={{ background: '#222' }}>{y} г. (януари – декември)</option>)}
        </select>
    ) : (
        <>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
                {[{ m: currentMonth, label: 'Този месец' }, { m: nextMonth, label: 'Следващия' }].map(({ m, label }) => {
                    const on = month === m;
                    return (
                        <button key={m} type="button" aria-pressed={on} onClick={() => setMonth(m)} style={{
                            padding: '0.65rem 0.5rem', borderRadius: '10px', cursor: 'pointer', color: '#fff',
                            background: on ? `rgba(${tone.rgb},0.18)` : 'rgba(255,255,255,0.04)', border: `2px solid ${on ? tone.color : 'rgba(255,255,255,0.14)'}`,
                        }}>
                            <span style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)' }}>{label}</span>
                            <span style={{ display: 'block', fontWeight: 800, fontSize: '0.92rem' }}>{monthLabel(m)}</span>
                        </button>
                    );
                })}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', marginTop: '0.5rem', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                <span style={{ flexShrink: 0 }}>или друг месец</span>
                <input type="month" value={month} onChange={e => setMonth(e.target.value)} style={{ ...fieldStyle, padding: '0.55rem 0.7rem', fontSize: '0.9rem' }} />
            </label>
        </>
    );

    const payFields = !isService && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            {method !== MIXED_METHOD && (
                <div style={{ position: 'relative' }}>
                    <input type="number" min="0" step="0.01" inputMode="decimal" aria-label="Сума в евро" placeholder="0.00" value={amount} onChange={e => setAmount(e.target.value)} style={{ ...fieldStyle, fontSize: '1.3rem', fontWeight: 900, paddingRight: '2.5rem' }} />
                    <span style={{ position: 'absolute', right: '1rem', top: '50%', transform: 'translateY(-50%)', fontWeight: 900, fontSize: '1.2rem', color: 'var(--text-secondary)' }}>€</span>
                </div>
            )}
            <PaymentMethodSelector
                value={method}
                onChange={m => { setMethod(m); if (m === MIXED_METHOD && !bank && !cash) { setBank(amount || ''); setCash('0'); } }}
                bankAmount={bank} cashAmount={cash} onBankAmountChange={setBank} onCashAmountChange={setCash}
                activeColor="#00838f"
            />
        </div>
    );

    const preview = (
        <div>
            <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', alignItems: 'stretch', gap: '0.4rem' }}>
                <PreviewColumn title="ПРЕДИ" rows={before} />
                <span style={{ alignSelf: 'center', color: tone.color, display: 'flex' }}>{isMobile ? <ArrowDown size={24} strokeWidth={3} /> : <ArrowRight size={24} strokeWidth={3} />}</span>
                <PreviewColumn title="СЛЕД" rows={after} />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', marginTop: '0.6rem', padding: '0.75rem 0.9rem', borderRadius: '12px', background: `rgba(${tone.rgb},0.1)`, border: `1px solid rgba(${tone.rgb},0.4)` }}>
                <span style={{ fontWeight: 700, fontSize: '0.9rem', lineHeight: 1.35 }}>
                    Клиентът плаща сега
                    <span style={{ display: 'block', fontSize: '0.76rem', fontWeight: 500, color: 'var(--text-secondary)' }}>
                        {mode === 'change'
                            ? (movedMonths.length ? 'Платеното вече минава към новото направление.' : 'Няма платени месеци за прехвърляне. След смяната избери „Поднови“.')
                            : isService ? 'Служебната карта е безплатна.' : `${method} · за ${periodText}`}
                    </span>
                </span>
                <span style={{ fontWeight: 900, fontSize: '1.35rem', whiteSpace: 'nowrap' }}>{(mode === 'change' ? 0 : total).toFixed(2)} €</span>
            </div>
            {mode === 'change' && (
                <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem', fontSize: '0.78rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                    <Info size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <span>Миналите месеци остават записани към „{from}“.</span>
                </div>
            )}
            {mode !== 'change' && isCanceled && (
                <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem', fontSize: '0.78rem', color: '#ffab00', lineHeight: 1.45 }}>
                    <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <span>Картата е анулирана. След записа пак ще важи.</span>
                </div>
            )}
        </div>
    );

    const choiceStyle = (m: Mode): React.CSSProperties => ({
        display: 'flex', gap: '0.75rem', minWidth: 0, textAlign: 'left', padding: isMobile ? '0.75rem' : '1rem', borderRadius: '16px', cursor: 'pointer', color: '#fff',
        background: `rgba(${TONE[m].rgb},0.1)`, border: `2px solid rgba(${TONE[m].rgb},0.55)`,
    });
    const choiceIcon = (m: Mode, icon: React.ReactNode) => (
        <span style={{ flexShrink: 0, width: '46px', height: '46px', borderRadius: '14px', background: TONE[m].color, color: TONE[m].ink, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{icon}</span>
    );
    const choiceTitle = (m: Mode, title: string) => (
        <span style={{ display: 'block', fontWeight: 900, fontSize: isMobile ? '0.98rem' : '1.1rem', lineHeight: 1.2, color: TONE[m].color }}>{title}</span>
    );
    // Добавянето и смяната стоят едно до друго — точно те се бъркаха.
    const tile = (m: Mode, icon: React.ReactNode, title: string, fate: string, text: string, diagram: React.ReactNode) => (
        <button type="button" onClick={() => open(m)} style={{ ...choiceStyle(m), flexDirection: 'column' }}>
            {choiceIcon(m, icon)}
            <span style={{ display: 'block', minWidth: 0, width: '100%' }}>
                {choiceTitle(m, title)}
                <span style={{ display: 'block', fontSize: '0.92rem', fontWeight: 800, lineHeight: 1.35, marginTop: '0.35rem' }}>{fate}</span>
                <span style={{ display: 'block', fontSize: '0.82rem', lineHeight: 1.4, color: 'var(--text-secondary)' }}>{text}</span>
            </span>
            <span style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.25rem', marginTop: 'auto', maxWidth: '100%' }}>{diagram}</span>
        </button>
    );

    const only = directions.length === 1;

    return (
        <div ref={rootRef} style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
            {!mode && (
                <>
                    <div>
                        <h4 style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', margin: '0 0 0.75rem', fontSize: '1.05rem' }}>
                            <Bus size={19} color="#00c2cb" /> {only ? 'Направление на картата' : `На картата има ${directions.length} направления`}
                        </h4>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                            {directions.map(dir => {
                                const s = statusOf(monthsOf(dir), currentMonth);
                                return (
                                    <div key={dir} style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', padding: '0.75rem 0.9rem', borderRadius: '12px', background: 'rgba(255,255,255,0.04)', borderLeft: `5px solid ${s.paid ? '#00e676' : RED}` }}>
                                        <div style={{ marginRight: 'auto', minWidth: 0 }}>
                                            <div style={{ fontWeight: 800, fontSize: '1.1rem' }}>{dir}</div>
                                            <div style={{ fontSize: '0.82rem', fontWeight: 600, color: s.paid ? '#00e676' : RED }}>{s.paid ? '✓' : '✗'} {s.text}</div>
                                        </div>
                                        {canDelete && !only && (
                                            <button type="button" onClick={() => onDelete(dir)} title="Премахни направлението" aria-label={`Премахни направление ${dir}`} style={{ background: 'rgba(255,82,82,0.1)', border: '1px solid rgba(255,82,82,0.3)', color: '#ff5252', borderRadius: '8px', padding: '0.5rem', cursor: 'pointer', display: 'flex', flexShrink: 0 }}>
                                                <Trash2 size={15} />
                                            </button>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>

                    <div>
                        <h4 style={{ margin: '0 0 0.75rem', fontSize: '1.05rem' }}>Какво искаш да направиш?</h4>
                        <button type="button" onClick={() => open('renew')} style={{ ...choiceStyle('renew'), alignItems: 'center', width: '100%', marginBottom: '0.75rem' }}>
                            {choiceIcon('renew', <RefreshCw size={24} strokeWidth={2.5} />)}
                            <span style={{ flex: 1, minWidth: 0 }}>
                                {choiceTitle('renew', 'ПОДНОВИ')}
                                <span style={{ display: 'block', fontSize: '0.85rem', lineHeight: 1.35, marginTop: '0.2rem' }}>{isService ? 'Същото направление, за цяла година' : 'Същото направление, нов месец'}</span>
                            </span>
                            <ChevronRight size={22} style={{ flexShrink: 0, color: TONE.renew.color }} />
                        </button>
                        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '0.75rem' }}>
                            {tile('add', <Plus size={28} strokeWidth={3} />, 'ДОБАВИ НОВО', 'Старото остава',
                                isService ? 'Картата важи и за второ направление' : 'Клиентът плаща и за второ направление',
                                <><Chip kind="old">{only ? directions[0] : 'старите'}</Chip><NewChip icon={<Plus size={14} strokeWidth={3} />} /></>)}
                            {tile('change', <ArrowLeftRight size={24} strokeWidth={2.5} />, 'СМЕНИ СТАРОТО', 'Старото отпада',
                                isService ? 'На негово място идва новото' : 'Идва новото, не се плаща втори път',
                                <><Chip kind="gone">{only ? directions[0] : 'старо'}</Chip><NewChip icon={<ArrowRight size={14} strokeWidth={3} />} /></>)}
                        </div>
                    </div>
                </>
            )}

            {mode && (
                <div style={{ borderRadius: '16px', border: `2px solid rgba(${tone.rgb},0.55)`, background: `rgba(${tone.rgb},0.04)`, overflow: 'hidden' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', padding: '0.7rem 0.9rem', background: tone.color, color: tone.ink }}>
                        <button type="button" onClick={() => setMode(null)} disabled={busy} style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', background: 'rgba(0,0,0,0.18)', border: 'none', color: tone.ink, borderRadius: '9px', padding: '0.5rem 0.7rem', fontWeight: 800, fontSize: '0.82rem', cursor: 'pointer', flexShrink: 0 }}>
                            <ArrowLeft size={16} strokeWidth={3} /> Назад
                        </button>
                        <span style={{ fontWeight: 900, fontSize: isMobile ? '0.95rem' : '1.1rem', lineHeight: 1.2 }}>
                            {mode === 'renew' ? 'ПОДНОВЯВАНЕ' : mode === 'add' ? 'ДОБАВЯНЕ НА НАПРАВЛЕНИЕ' : 'СМЯНА НА НАПРАВЛЕНИЕ'}
                        </span>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.4rem', padding: isMobile ? '1rem 0.9rem' : '1.25rem' }}>
                        {mode === 'change' ? (
                            <>
                                <div>{stepTitle(1, only ? 'Това направление отпада' : 'Кое направление отпада?')}{currentPicker()}</div>
                                {from && <div>{stepTitle(2, 'Кое идва на негово място?')}{newPicker('Ново направление')}</div>}
                                {from && to && <div>{stepTitle(3, 'Провери и запиши')}{preview}</div>}
                            </>
                        ) : (
                            <>
                                <div>
                                    {stepTitle(1, mode === 'add' ? 'Кое направление добавяш?' : only ? 'Направление' : 'Кое направление подновяваш?')}
                                    {mode === 'add' ? newPicker('Направление за добавяне') : currentPicker()}
                                </div>
                                {payRoute && <div>{stepTitle(2, isService ? 'За коя година?' : 'За кой месец?')}{periodFields}</div>}
                                {alreadyPaid && (
                                    <div style={{ display: 'flex', gap: '0.5rem', marginTop: '-0.6rem', padding: '0.7rem 0.8rem', borderRadius: '10px', background: 'rgba(255,171,0,0.12)', border: '1px solid rgba(255,171,0,0.4)', fontSize: '0.85rem', lineHeight: 1.4 }}>
                                        <AlertTriangle size={18} color="#ffab00" style={{ flexShrink: 0 }} />
                                        <span>„{payRoute}“ вече е платено за {periodText}.{isService ? '' : ' Избери друг месец.'}</span>
                                    </div>
                                )}
                                {payRoute && !isService && month && !alreadyPaid && <div>{stepTitle(3, 'Колко и как плаща?')}{payFields}</div>}
                                {payRoute && (isService || (month && !alreadyPaid)) && <div>{stepTitle(isService ? 3 : 4, 'Провери и запиши')}{preview}</div>}
                            </>
                        )}

                        <button type="button" onClick={submit} disabled={!!missing || busy} style={{
                            width: '100%', padding: '1rem', borderRadius: '12px', border: 'none', fontWeight: 900, fontSize: '1rem', lineHeight: 1.3,
                            background: missing ? 'rgba(255,255,255,0.1)' : tone.color, color: missing ? 'var(--text-secondary)' : tone.ink,
                            cursor: missing || busy ? 'default' : 'pointer', opacity: busy ? 0.5 : 1,
                        }}>
                            {busy ? 'Записване…'
                                : missing ? missing
                                    : mode === 'change' ? `СМЕНИ „${from}“ С „${to}“`
                                        : `${mode === 'add' ? 'ДОБАВИ' : 'ПОДНОВИ'} „${payRoute}“${isService ? ` ЗА ${serviceYear} Г.` : ` — ${total.toFixed(2)} €`}`}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
};

export default DirectionManager;
