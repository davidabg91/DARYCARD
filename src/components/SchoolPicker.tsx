// Избор на училище с търсене — за издаване на нова ученическа карта.
//
// Преди беше падащо меню с 30 имена и „Друго (въведи ръчно)“ най-долу. Сега се
// пише част от името и списъкът се стеснява; ако училището го няма, се добавя
// оттук и веднага излиза при всички (custom_schools, виж utils/customSchools).

import React, { useEffect, useId, useRef, useState } from 'react';
import { CheckCircle, GraduationCap, Plus, Search } from 'lucide-react';
import { MUNICIPALITIES, MUNICIPALITY_CUSTOM } from '../data/municipalities';
import { addSchool } from '../utils/customSchools';
import { findSchools, sameSchool, searchWords, similarSchools } from '../utils/schoolSearch';

interface Props {
    schools: string[];
    municipalityOf: Record<string, string>;
    /** Избраното училище или ''. */
    value: string;
    /** Общината идва заедно с училището; '' при изчистване. */
    onChange: (school: string, municipality: string) => void;
    addedBy?: string;
}

const ACCENT = '#00c2cb';
const field: React.CSSProperties = {
    width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '0.9rem', borderRadius: '10px', background: 'rgba(0,0,0,0.3)',
    border: '1px solid rgba(255,255,255,0.2)', color: '#fff', colorScheme: 'dark', fontSize: '1rem', outline: 'none',
};

/** Името с оцветени намерени букви. */
const Marked: React.FC<{ name: string; words: string[] }> = ({ name, words }) => {
    const low = name.toLowerCase();
    const on = new Array<boolean>(name.length).fill(false);
    words.forEach(w => {
        const at = low.indexOf(w);
        if (at >= 0) on.fill(true, at, at + w.length);
    });
    return <>{[...name].map((ch, i) => on[i] ? <b key={i} style={{ color: '#00e676', fontWeight: 900 }}>{ch}</b> : ch)}</>;
};

const SchoolPicker: React.FC<Props> = ({ schools, municipalityOf, value, onChange, addedBy }) => {
    const listId = useId();
    const rootRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const [text, setText] = useState('');
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(-1);
    const [adding, setAdding] = useState(false);
    const [newName, setNewName] = useState('');
    const [newMuni, setNewMuni] = useState('');
    const [newMuniText, setNewMuniText] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [justAdded, setJustAdded] = useState('');

    useEffect(() => {
        if (!open) return;
        const closeOutside = (e: MouseEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
        document.addEventListener('mousedown', closeOutside);
        return () => document.removeEventListener('mousedown', closeOutside);
    }, [open]);

    const words = searchWords(text);
    const found = findSchools(schools, text);
    const close = found.length ? [] : similarSchools(schools, text);
    const shown = found.length ? found : close;

    const pick = (name: string, municipality = municipalityOf[name] || '') => {
        onChange(name, municipality);
        setText('');
        setOpen(false);
        setActive(-1);
        setAdding(false);
        setError('');
    };
    const startAdding = () => {
        // Списъкът е с главни букви — новото влиза по същия начин.
        setNewName(text.trim().replace(/\s+/g, ' ').toUpperCase());
        setNewMuni('');
        setNewMuniText('');
        setError('');
        setAdding(true);
        setOpen(false);
    };
    const move = (step: number) => {
        if (!shown.length) return;
        const next = active < 0 ? (step > 0 ? 0 : shown.length - 1) : (active + step + shown.length) % shown.length;
        setActive(next);
        listRef.current?.children[next]?.scrollIntoView({ block: 'nearest' });
    };
    const onKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setOpen(true);
            move(e.key === 'ArrowDown' ? 1 : -1);
        } else if (e.key === 'Escape') {
            setOpen(false);
        } else if (e.key === 'Enter') {
            // Enter избира училище, не праща цялата форма.
            e.preventDefault();
            if (active >= 0 && shown[active]) pick(shown[active]);
            else if (text.trim() && found.length === 1) pick(found[0]);
        }
    };

    const muni = (newMuni === MUNICIPALITY_CUSTOM ? newMuniText : newMuni).trim();
    const existing = adding ? schools.find(s => sameSchool(s, newName)) : undefined;
    const exactHits = adding && newName.trim() && !existing ? findSchools(schools, newName) : [];
    const lookalikes = (exactHits.length || !adding || existing ? exactHits : similarSchools(schools, newName)).slice(0, 4);
    const ready = !!newName.trim() && !!muni;

    const save = async () => {
        if (existing) { pick(existing); return; }
        if (!ready || busy) return;
        setBusy(true);
        setError('');
        try {
            const saved = await addSchool(newName, muni, addedBy);
            setJustAdded(saved.name);
            pick(saved.name, saved.municipality);
        } catch (err) {
            console.error('addSchool', err);
            setError('Училището не се записа. Провери интернета и опитай пак.');
        } finally {
            setBusy(false);
        }
    };
    const saveOnEnter = (e: React.KeyboardEvent) => {
        if (e.key === 'Enter') { e.preventDefault(); void save(); }
    };

    if (value) {
        const notes = [municipalityOf[value] && `Община ${municipalityOf[value]}`, justAdded === value && 'добавено в системата'].filter(Boolean);
        return (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', padding: '0.8rem 0.9rem', borderRadius: '12px', background: 'rgba(0,230,118,0.1)', border: '2px solid rgba(0,230,118,0.55)' }}>
                <CheckCircle size={24} color="#00e676" style={{ flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 800, overflowWrap: 'anywhere' }}>{value}</div>
                    {notes.length > 0 && <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{notes.join(' · ')}</div>}
                </div>
                <button
                    type="button"
                    onClick={() => { onChange('', ''); setOpen(true); setTimeout(() => inputRef.current?.focus(), 0); }}
                    style={{ flexShrink: 0, padding: '0.55rem 0.9rem', borderRadius: '9px', background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.25)', color: '#fff', fontWeight: 700, fontSize: '0.85rem', cursor: 'pointer' }}
                >
                    Смени
                </button>
            </div>
        );
    }

    if (adding) {
        const suggestions = existing ? [existing] : lookalikes;
        return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', padding: '0.9rem', borderRadius: '12px', background: 'rgba(0,230,118,0.06)', border: '2px solid rgba(0,230,118,0.45)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 900, color: '#00e676' }}><Plus size={20} strokeWidth={3} /> Ново училище</div>
                <label style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                    Име на училището
                    <input
                        autoFocus type="text" maxLength={120} value={newName} onChange={e => setNewName(e.target.value)} onKeyDown={saveOnEnter}
                        placeholder="напр. СУ „ИВАН ВАЗОВ“" style={{ ...field, marginTop: '0.3rem', fontWeight: 700 }}
                    />
                </label>
                {suggestions.length > 0 && (
                    <div style={{ fontSize: '0.82rem', color: '#ffab00', fontWeight: 700 }}>
                        {existing ? 'Това училище вече го има. Избери го:' : 'Да не е някое от тези? Вече ги има:'}
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', marginTop: '0.4rem' }}>
                            {suggestions.map(s => (
                                <button key={s} type="button" onClick={() => pick(s)} style={{ padding: '0.5rem 0.7rem', borderRadius: '8px', background: 'rgba(255,171,0,0.12)', border: '1px solid rgba(255,171,0,0.45)', color: '#fff', fontWeight: 700, fontSize: '0.82rem', cursor: 'pointer', textAlign: 'left', maxWidth: '100%' }}>{s}</button>
                            ))}
                        </div>
                    </div>
                )}
                {!existing && (
                    <label style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                        В коя община е?
                        <select value={newMuni} onChange={e => setNewMuni(e.target.value)} style={{ ...field, marginTop: '0.3rem', background: '#222831' }}>
                            <option value="">— избери община —</option>
                            {MUNICIPALITIES.map(m => <option key={m} value={m}>{m}</option>)}
                            <option value={MUNICIPALITY_CUSTOM}>Друга община…</option>
                        </select>
                    </label>
                )}
                {!existing && newMuni === MUNICIPALITY_CUSTOM && (
                    <input type="text" maxLength={80} aria-label="Име на общината" placeholder="Име на общината" value={newMuniText} onChange={e => setNewMuniText(e.target.value)} onKeyDown={saveOnEnter} style={field} />
                )}
                {error && <div role="alert" style={{ color: '#ff6b6b', fontSize: '0.85rem', fontWeight: 700 }}>{error}</div>}
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                    {!existing && (
                        <button
                            type="button" onClick={save} disabled={!ready || busy}
                            style={{ flex: 1, padding: '0.85rem', borderRadius: '10px', border: 'none', fontWeight: 900, background: ready ? '#00e676' : 'rgba(255,255,255,0.1)', color: ready ? '#00351c' : 'var(--text-secondary)', cursor: ready && !busy ? 'pointer' : 'default', opacity: busy ? 0.5 : 1 }}
                        >
                            {busy ? 'Записване…' : !newName.trim() ? 'Напиши името' : !muni ? 'Избери община' : 'ДОБАВИ УЧИЛИЩЕТО'}
                        </button>
                    )}
                    <button
                        type="button" disabled={busy} onClick={() => { setAdding(false); setOpen(true); }}
                        style={{ flex: existing ? 1 : undefined, padding: '0.85rem 1rem', borderRadius: '10px', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.2)', color: '#fff', fontWeight: 700, cursor: 'pointer' }}
                    >
                        Назад
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div ref={rootRef}>
            <div style={{ position: 'relative' }}>
                <Search size={20} color={ACCENT} style={{ position: 'absolute', left: '0.85rem', top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }} />
                <input
                    ref={inputRef} type="text" role="combobox" aria-label="Търси училище" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
                    aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined} autoComplete="off" spellCheck={false}
                    placeholder="Започни да пишеш…" value={text}
                    onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onKeyDown={onKeyDown}
                    onChange={e => { setText(e.target.value); setActive(-1); setOpen(true); }}
                    style={{ ...field, paddingLeft: '2.7rem', border: `2px solid ${ACCENT}`, fontWeight: 700 }}
                />
            </div>
            {open && (
                <div style={{ marginTop: '0.4rem', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.18)', background: '#1c222b', overflow: 'hidden' }}>
                    {words.length > 0 && !found.length && (
                        <div style={{ padding: '0.7rem 0.9rem', fontSize: '0.85rem', color: '#ffab00', fontWeight: 700, overflowWrap: 'anywhere' }}>
                            {close.length ? 'Няма точно такова. Може би е:' : `Няма училище с „${text.trim()}“`}
                        </div>
                    )}
                    <div ref={listRef} id={listId} role="listbox" aria-label="Училища" style={{ maxHeight: '250px', overflowY: 'auto' }}>
                        {shown.map((s, i) => (
                            <button
                                key={s} id={`${listId}-${i}`} type="button" role="option" aria-selected={i === active} tabIndex={-1} onClick={() => pick(s)}
                                style={{
                                    display: 'flex', alignItems: 'center', gap: '0.7rem', width: '100%', textAlign: 'left', padding: '0.7rem 0.9rem', color: '#fff', cursor: 'pointer',
                                    background: i === active ? 'rgba(0,173,181,0.3)' : 'transparent', border: 'none', borderBottom: '1px solid rgba(255,255,255,0.07)',
                                }}
                            >
                                <GraduationCap size={18} color={ACCENT} style={{ flexShrink: 0 }} />
                                <span style={{ flex: 1, minWidth: 0, fontSize: '0.95rem', fontWeight: 600, overflowWrap: 'anywhere' }}>
                                    <Marked name={s} words={words} />
                                    {municipalityOf[s] && <span style={{ display: 'block', fontSize: '0.75rem', fontWeight: 400, color: 'var(--text-secondary)' }}>Община {municipalityOf[s]}</span>}
                                </span>
                            </button>
                        ))}
                    </div>
                    <button
                        type="button" onClick={startAdding}
                        style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', width: '100%', textAlign: 'left', padding: '0.85rem 0.9rem', border: 'none', borderTop: '1px solid rgba(0,230,118,0.35)', background: found.length ? 'rgba(0,230,118,0.08)' : 'rgba(0,230,118,0.2)', color: '#00e676', fontWeight: 800, fontSize: '0.92rem', cursor: 'pointer' }}
                    >
                        <Plus size={20} strokeWidth={3} style={{ flexShrink: 0 }} />
                        <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{text.trim() ? `Добави „${text.trim()}“ като ново училище` : 'Няма го в списъка? Добави ново училище'}</span>
                    </button>
                </div>
            )}
        </div>
    );
};

export default SchoolPicker;
