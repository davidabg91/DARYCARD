// Училища, добавени от служителите, се пазят в колекция custom_schools и
// оттам нататък излизат в списъците до вградените от src/data/schools.ts — заедно с общината, с която са въведени.
//
//   custom_schools/{ключ}   { name, municipality, addedAt, addedBy }
//
// Ключът е името с главни букви и без излишни интервали, затова „пгрто“ и
// „ПГРТО “ са едно и също училище. Служител може само да добавя; поправка и
// изтриване остават за админ (виж firestore.rules).

import { useEffect, useMemo, useState } from 'react';
import { collection, doc, getDocs, setDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { SCHOOLS, SCHOOL_MUNICIPALITY } from '../data/schools';

const COLLECTION = 'custom_schools';

const normalize = (name: string) => name.trim().replace(/\s+/g, ' ').toUpperCase();
// Firestore не приема „/“ в ид, а encodeURIComponent го кодира.
const keyOf = (name: string) => encodeURIComponent(normalize(name));

interface CustomSchool { name: string; municipality: string }

// Един прочит за цялата сесия, споделен между формите.
let cache: Promise<CustomSchool[]> | null = null;
const loadCustomSchools = (): Promise<CustomSchool[]> => {
    if (!cache) {
        cache = getDocs(collection(db, COLLECTION))
            .then(snap => snap.docs.map(d => d.data() as CustomSchool).filter(s => s.name))
            .catch(err => { console.error('custom_schools', err); cache = null; return []; });
    }
    return cache;
};

// Отворените форми научават за току-що добавено училище веднага.
const listeners = new Set<(list: CustomSchool[]) => void>();
const announce = (list: CustomSchool[]) => {
    cache = Promise.resolve(list);
    listeners.forEach(fn => fn(list));
};

/**
 * Вградените училища плюс запомнените, по азбучен ред, и общината на всяко.
 * `enabled` е за екрани, които отварят и нелогнати (шофьор, пътник) — те нямат
 * право да четат списъка и не им трябва.
 */
export function useSchools(enabled = true) {
    const [custom, setCustom] = useState<CustomSchool[]>([]);
    useEffect(() => {
        if (!enabled) return;
        let alive = true;
        loadCustomSchools().then(list => { if (alive) setCustom(list); });
        listeners.add(setCustom);
        return () => { alive = false; listeners.delete(setCustom); };
    }, [enabled]);

    return useMemo(() => {
        const municipalityOf: Record<string, string> = { ...SCHOOL_MUNICIPALITY };
        const known = new Set(SCHOOLS.map(normalize));
        for (const s of custom) {
            if (known.has(normalize(s.name))) continue;
            known.add(normalize(s.name));
            municipalityOf[s.name] = s.municipality || '';
        }
        const schools = Object.keys(municipalityOf).sort((a, b) => a.localeCompare(b, 'bg'));
        return { schools, municipalityOf };
    }, [custom]);
}

/** Без връзка записът чака в устройството и заминава после — не държим служителя. */
const SAVE_WAIT_MS = 6000;

/**
 * Добавя училище в системата и връща как е записано. Ако вече го има (вградено
 * или добавено от друг), връща съществуващото, без да пише втори път. Хвърля
 * грешка, ако записът е отказан.
 */
export async function addSchool(name: string, municipality: string, addedBy?: string): Promise<CustomSchool> {
    const clean = name.trim().replace(/\s+/g, ' ');
    if (!clean) throw new Error('Липсва име на училище.');
    const n = normalize(clean);
    const builtIn = SCHOOLS.find(s => normalize(s) === n);
    if (builtIn) return { name: builtIn, municipality: SCHOOL_MUNICIPALITY[builtIn] };
    const known = await loadCustomSchools();
    const same = known.find(s => normalize(s.name) === n);
    if (same) return same;

    const entry = { name: clean, municipality: municipality.trim() };
    try {
        await Promise.race([
            setDoc(doc(db, COLLECTION, keyOf(clean)), {
                ...entry,
                addedAt: new Date().toISOString(),
                addedBy: addedBy || ''
            }),
            new Promise(resolve => setTimeout(resolve, SAVE_WAIT_MS)),
        ]);
    } catch (err) {
        // Най-често някой друг го е записал междувременно — правилата не
        // позволяват презапис от служител. Тогава взимаме неговия запис.
        cache = null;
        const fresh = await loadCustomSchools();
        const theirs = fresh.find(s => normalize(s.name) === n);
        if (!theirs) throw err;
        announce(fresh);
        return theirs;
    }
    announce([...known, entry]);
    return entry;
}

/** Като addSchool, но грешка тук не бива да проваля записа на клиента. */
export async function rememberSchool(name: string, municipality: string, addedBy?: string) {
    if (!name.trim()) return;
    try {
        await addSchool(name, municipality, addedBy);
    } catch (err) {
        console.error('rememberSchool', err);
    }
}
