// Търсене на училище по част от името.
//
// Имената в списъка са съкратени и с кавички („ПГ Т „ЦВ ЛАЗАРОВ““), а
// служителят пише както му идва: „цв. лазаров“, „соу вазов“, „средно училище
// вазов“. Затова се сравнява само по букви и цифри, а видът училище се свежда
// до съкращението от списъка.

const plain = (s: string): string =>
    s.toLowerCase().replace(/[^a-zа-яѝ0-9]+/g, ' ').trim();

const SHORT_FORMS: [string, string][] = [
    ['средно общообразователно училище', 'су'],
    ['средно училище', 'су'],
    ['основно училище', 'оу'],
    ['начално училище', 'ну'],
    ['професионална гимназия', 'пг'],
    ['математическа гимназия', 'мг'],
    ['соу', 'су'],
];
const FILLER = new Set(['по', 'на', 'за', 'и', 'в', 'с', 'гр', 'град', 'село']);

/** Думите от написаното, по които се търси. */
export const searchWords = (text: string): string[] => {
    let q = ` ${plain(text)} `;
    for (const [long, short] of SHORT_FORMS) q = q.replace(` ${long} `, ` ${short} `);
    const words = q.trim().split(' ').filter(Boolean);
    const strong = words.filter(w => !FILLER.has(w));
    // Докато е написана само една буква („в“), тя е начало на дума, не съюз.
    return strong.length ? strong : words;
};

/** Училищата, които съдържат всички написани думи. Празно търсене = всички. */
export const findSchools = (schools: string[], text: string): string[] => {
    const words = searchWords(text);
    if (!words.length) return schools;
    const joined = words.join('');
    const hits = schools.filter(s => {
        const name = plain(s);
        return words.every(w => name.includes(w)) || (joined.length > 2 && name.replace(/ /g, '').includes(joined));
    });
    // Първо тези, в които написаното е в началото на дума: „ив“ → „ИВ. ВАЗОВ“.
    const starts = (s: string) => words.every(w => ` ${plain(s)}`.includes(` ${w}`));
    return [...hits.filter(starts), ...hits.filter(s => !starts(s))];
};

/** Близки по началото на отделна дума („туристическа“ → „ТУРИЗЪМ“) — когато цялото написано не съвпада с нищо. */
export const similarSchools = (schools: string[], text: string): string[] => {
    const words = searchWords(text).filter(w => w.length >= 4).map(w => w.slice(0, 4));
    if (!words.length) return [];
    return schools
        .map(s => ({ s, n: words.filter(w => ` ${plain(s)}`.includes(` ${w}`)).length }))
        .filter(x => x.n > 0)
        .sort((a, b) => b.n - a.n)
        .slice(0, 5)
        .map(x => x.s);
};

/** Едно и също име, без значение от кавички, точки и главни букви. */
export const sameSchool = (a: string, b: string): boolean => !!plain(b) && plain(a) === plain(b);
