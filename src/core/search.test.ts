import { describe, it, expect } from 'vitest';
import { search } from './search';
import type { QuranText, MorphologyAya } from '../types';

const mockQuranData: QuranText[] = [
  {
    gid: 1,
    uthmani: 'بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ',
    standard: 'بسم الله الرحمن الرحيم',
    sura_id: 1,
    aya_id: 1,
    aya_id_display: '1',
    page_id: 1,
    juz_id: 1,
    standard_full: 'بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيمِ',
    sura_name: 'الفاتحة',
    sura_name_en: 'The Opening',
    sura_name_romanization: 'Al-Fatihah',
  },
  {
    gid: 2,
    uthmani: 'ٱلْحَمْدُ لِلَّهِ رَبِّ ٱلْعَٰلَمِينَ',
    standard: 'الحمد لله رب العالمين',
    sura_id: 1,
    aya_id: 2,
    aya_id_display: '2',
    page_id: 1,
    juz_id: 1,
    standard_full: 'الْحَمْدُ لِلَّهِ رَبِّ الْعَالَمِينَ',
    sura_name: 'الفاتحة',
    sura_name_en: 'The Opening',
    sura_name_romanization: 'Al-Fatihah',
  },
  {
    gid: 3,
    uthmani: 'ٱلرَّحْمَٰنِ ٱلرَّحِيمِ',
    standard: 'الرحمن الرحيم',
    sura_id: 1,
    aya_id: 3,
    aya_id_display: '3',
    page_id: 1,
    juz_id: 1,
    standard_full: 'الرَّحْمَنِ الرَّحِيمِ',
    sura_name: 'الفاتحة',
    sura_name_en: 'The Opening',
    sura_name_romanization: 'Al-Fatihah',
  },
];

const mockQuranDataMap = new Map((mockQuranData as QuranText[]).map((v) => [v.gid, v]));

const mockMorphologyMap = new Map<number, MorphologyAya>([
  [
    1,
    {
      gid: 1,
      lemmas: ['بسم', 'الله', 'الرحمن', 'الرحيم'],
      roots: ['ب س م', 'ا ل ه', 'ر ح م', 'ر ح م'],
    },
  ],
  [
    2,
    {
      gid: 2,
      lemmas: ['الحمد', 'لله', 'رب', 'العالمين'],
      roots: ['ح م د', 'ا ل ه', 'ر ب ب', 'ع ل م'],
    },
  ],
  [3, { gid: 3, lemmas: ['الرحمن', 'الرحيم'], roots: ['ر ح م', 'ر ح م'] }],
]);

const mockWordMap = {
  الله: { lemma: 'الله', root: 'ا ل ه' },
  الرحمن: { lemma: 'الرحمن', root: 'ر ح م' },
  الحمد: { lemma: 'الحمد', root: 'ح م د' },
};

const mockWordMapMap = new Map(Object.entries(mockWordMap));

const mockPhoneticMap = new Map([
  ['bismi', ['بسم']],
  ['allahi', ['الله']],
]);

describe('Search Orchestrator (Integration)', () => {
  it('should find exact matches with Arabic query', () => {
    const result = search('الله', {
      quranData: mockQuranDataMap,
      morphologyMap: mockMorphologyMap,
      wordMap: mockWordMapMap,
    });
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results[0].gid).toBe(1);
    expect(result.results[0].matchType).toBe('exact');
  });

  it('forwards sura_name_en and sura_name_romanization as scope filters', () => {
    const options = { lemma: false, root: false, fuzzy: false } as const;
    const en = search(
      'الله',
      { quranData: mockQuranDataMap, morphologyMap: mockMorphologyMap, wordMap: mockWordMapMap },
      { ...options, sura_name_en: 'The Opening' },
    );
    expect(en.results.length).toBeGreaterThan(0);
    expect(en.results.every((v) => v.sura_name_en === 'The Opening')).toBe(true);

    const rom = search(
      'الله',
      { quranData: mockQuranDataMap, morphologyMap: mockMorphologyMap, wordMap: mockWordMapMap },
      { ...options, sura_name_romanization: 'Al-Fatihah' },
    );
    expect(rom.results.length).toBeGreaterThan(0);
    expect(rom.results.every((v) => v.sura_name_romanization === 'Al-Fatihah')).toBe(true);
  });

  it('should find phonetic matches with Latin query', () => {
    const result = search('bismi allahi', {
      quranData: mockQuranDataMap,
      morphologyMap: mockMorphologyMap,
      wordMap: mockWordMapMap,
      phoneticMap: mockPhoneticMap,
    });
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results[0].gid).toBe(1);
  });

  it('should handle range queries (e.g. 1:1)', () => {
    const result = search('1:1', {
      quranData: mockQuranDataMap,
      morphologyMap: mockMorphologyMap,
      wordMap: mockWordMapMap,
    });
    expect(result.results).toHaveLength(1);
    expect(result.results[0].gid).toBe(1);
    expect(result.results[0].matchType).toBe('range');
  });

  it('intersects coordinate-only ranges with spatial filters', () => {
    const context = {
      quranData: mockQuranDataMap,
      morphologyMap: mockMorphologyMap,
      wordMap: mockWordMapMap,
    };

    const match = search('1:1-3', context, { suraId: 1 });
    expect(match.results.map((v) => v.gid)).toEqual([1, 2, 3]);
    expect(match.counts.range).toBe(3);
    expect(match.results.every((v) => v.matchType === 'range')).toBe(true);

    expect(search('1:1', context, { suraId: 2 }).results).toHaveLength(0);
    expect(search('1:1-3', context, { juzId: 1 }).results).toHaveLength(3);
    expect(search('1:1-3', context, { juzId: 2 }).results).toHaveLength(0);
    expect(search('1:1-3', context, { suraName: 'الفاتحة' }).results).toHaveLength(3);
    expect(search('1:1-3', context, { suraName: 'البقرة' }).results).toHaveLength(0);
  });

  it('scopes a text query to a range prefix', () => {
    const options = { lemma: false, root: false, fuzzy: false } as const;
    const inside = search(
      '1:1-3 العالمين',
      {
        quranData: mockQuranDataMap,
        morphologyMap: mockMorphologyMap,
        wordMap: mockWordMapMap,
      },
      options,
    );
    expect(inside.results.map((v) => v.gid)).toEqual([2]);
    expect(inside.results[0].matchType).toBe('exact');
    expect(inside.counts.total).toBe(1);
    expect(inside.counts.range).toBe(0);

    const outside = search(
      '1:3 العالمين',
      {
        quranData: mockQuranDataMap,
        morphologyMap: mockMorphologyMap,
        wordMap: mockWordMapMap,
      },
      options,
    );
    expect(outside.results).toHaveLength(0);
  });

  it('should perform semantic search when specified', () => {
    const result = search(
      'الرحمن',
      {
        quranData: mockQuranDataMap,
        morphologyMap: mockMorphologyMap,
        wordMap: mockWordMapMap,
      },
      {
        lemma: true,
        root: true,
        semantic: true,
      },
    );
    expect(result.results.length).toBeGreaterThan(0);
  });

  it('should support regex queries', () => {
    const result = search(
      '^الحمد',
      {
        quranData: mockQuranDataMap,
        morphologyMap: mockMorphologyMap,
        wordMap: mockWordMapMap,
      },
      {
        lemma: false,
        root: false,
        isRegex: true,
      },
    );
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results[0].gid).toBe(2);
  });

  it.each([
    { suraName: 'The Opening' },
    { sura_name_en: 'The Opening' },
    { sura_name_romanization: 'Al-Fatihah' },
  ])('scopes regex queries by sura name with %o', (nameFilter) => {
    // A verse from another sura that also matches the pattern, so an ignored filter shows up.
    const otherSuraVerse: QuranText = {
      gid: 6222,
      uthmani: 'قُلۡ هُوَ ٱللَّهُ أَحَدٌ',
      standard: 'قل هو الله أحد',
      sura_id: 112,
      aya_id: 1,
      aya_id_display: '١',
      page_id: 604,
      juz_id: 30,
      standard_full: 'قُلْ هُوَ اللَّهُ أَحَدٌ',
      sura_name: 'الإخلاص',
      sura_name_en: 'Absoluteness',
      sura_name_romanization: 'Al-Ikhlas',
    };
    const quranData = new Map(mockQuranDataMap).set(otherSuraVerse.gid, otherSuraVerse);
    const context = { quranData, morphologyMap: mockMorphologyMap, wordMap: mockWordMapMap };
    const options = { lemma: false, root: false, isRegex: true } as const;

    const unscoped = search('الله', context, options);
    expect(unscoped.results.map((v) => v.gid)).toEqual([1, otherSuraVerse.gid]);

    const scoped = search('الله', context, { ...options, ...nameFilter });
    expect(scoped.results.map((v) => v.gid)).toEqual([1]);
    expect(scoped.counts.regex).toBe(1);
    expect(scoped.pagination.totalResults).toBe(1);
  });

  it('should respect pagination options', () => {
    const limit = 1;
    const result = search(
      'الرحمن',
      {
        quranData: mockQuranDataMap,
        morphologyMap: mockMorphologyMap,
        wordMap: mockWordMapMap,
      },
      undefined,
      {
        page: 1,
        limit,
      },
    );
    expect(result.results.length).toBeLessThanOrEqual(limit);
    expect(result.pagination.limit).toBe(limit);
  });

  it('should keep counts.fuzzy consistent with the actual fuzzy results (refs #102)', () => {
    const result = search('الله', {
      quranData: mockQuranDataMap,
      morphologyMap: mockMorphologyMap,
      wordMap: mockWordMapMap,
    });
    const fuzzyResults = result.results.filter((v) => v.matchType === 'fuzzy');
    const exactResults = result.results.filter((v) => v.matchType === 'exact');
    expect(result.counts.fuzzy).toBe(fuzzyResults.length);
    expect(result.counts.simple).toBe(exactResults.length);
  });
});
