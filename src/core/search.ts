import Fuse from 'fuse.js';
import { LRUCache } from '../utils/lru-cache';
import { normalizeArabic, isArabic } from '../utils/normalization';
import { parseRangeQuery, parseRangeScopedQuery, filterVersesByRange } from '../utils/range-parser';
import { getPhoneticFuse } from '../utils/phonetic';
import { InvalidPaginationError, MissingDependenciesError, InvalidQueryError } from '../errors';

import { validateRegex, performRegexSearch } from './layers/regex-search';
import { filterVerses, simpleSearch, simpleSearchOr } from './layers/simple-search';
import { createArabicFuseSearch } from './layers/fuse-search';
import { performAdvancedLinguisticSearch } from './layers/linguistic-search';
import { performSemanticSearch } from './layers/semantic-search';
import { performSubjectSearch } from './layers/subject-search';
import { searchManyImpl } from './layers/search-many';
import { computeScore } from '../utils/scoring';
import { buildSearchCounts } from '../utils/search-counts';

import type {
  AdvancedSearchOptions,
  SearchResponse,
  SearchCounts,
  PaginationOptions,
  VerseInput,
  ScoredVerse,
  VerseWithFuseMatches,
  BooleanQuery,
  SearchContext,
  MultiTermOptions,
  MultiTermResponse,
} from '../types';
import {
  clearBooleanOperators,
  hasBooleanOperators,
  parseBooleanQuery,
  performBooleanSearch,
} from './layers/boolean-search';

/**
 * Performs a comprehensive search across the Quran.
 * Combines simple text search with linguistic (lemma/root) analysis and fuzzy fallback.
 * Results are scored, deduplicated, and sorted by relevance.
 * @param query - The user's input string.
 * @param context - The verse dataset, morphology map, word map, and optional indexes.
 * @param options - Toggles for different search modes.
 * @param pagination - Page number and results per page.
 * @param fuseIndex - Optional pre-built fuzzy index.
 * @param cache - Optional LRU cache for performance.
 * @returns Paginated results with metadata and match counts.
 * @example
 * result = search("الحمد لله", context, options, { page: 1, limit: 10 }, undefined, searchCache)
 */
export function search<TVerse extends VerseInput>(
  query: string,
  context: SearchContext<TVerse>,
  options?: AdvancedSearchOptions,
  pagination?: PaginationOptions,
  fuseIndex?: Fuse<TVerse>,
  cache?: LRUCache<string, SearchResponse<TVerse>>,
): SearchResponse<TVerse>;
/**
 * Searches for multiple terms independently and merges results by verse `gid`.
 * Each term runs through the full `search()` pipeline separately (no OR-query rewriting),
 * so lemma/root/semantic matching still operates on one term at a time as intended.
 * @param query - Independent search terms, e.g. ["muhammad", "yunus", "ibrahim"].
 * @param context - The same search context accepted by the string overload.
 * @param options - Toggles for different search modes, forwarded to each term's search.
 * @param multiTermOptions - Pagination plus a `rankBy` mode (`score` | `coverage` | `frequency`).
 * @param fuseIndex - Optional pre-built fuzzy index, forwarded to each term's search.
 * @param cache - Optional LRU cache, forwarded to each term's search.
 * @returns Paginated, merged results with metadata and match counts.
 * @example
 * result = search(["محمد", "يونس"], context, options, { page: 1, limit: 10, rankBy: 'coverage' })
 */
export function search<TVerse extends VerseInput>(
  query: string[],
  context: SearchContext<TVerse>,
  options?: AdvancedSearchOptions,
  multiTermOptions?: MultiTermOptions,
  fuseIndex?: Fuse<TVerse>,
  cache?: LRUCache<string, SearchResponse<TVerse>>,
): MultiTermResponse<TVerse>;
export function search<TVerse extends VerseInput>(
  query: string | string[],
  context: SearchContext<TVerse>,
  options: AdvancedSearchOptions = { lemma: true, root: true },
  multiTermOptions: MultiTermOptions = {},
  fuseIndex?: Fuse<TVerse>,
  cache?: LRUCache<string, SearchResponse<TVerse>>,
): SearchResponse<TVerse> | MultiTermResponse<TVerse> {
  if (Array.isArray(query)) {
    return searchManyImpl(search, query, context, options, multiTermOptions, fuseIndex, cache);
  }

  const pagination: PaginationOptions = multiTermOptions;

  const { quranData, morphologyMap, wordMap, invertedIndex, semanticMap, subjectMap, phoneticMap } =
    context;

  // Validate required dependencies
  if (!quranData || !(quranData instanceof Map) || quranData.size === 0) {
    throw new MissingDependenciesError(['quranData']);
  }
  if (!morphologyMap) {
    throw new MissingDependenciesError(['morphologyMap']);
  }
  if (!wordMap) {
    throw new MissingDependenciesError(['wordMap']);
  }

  // Validate pagination parameters
  const page = pagination.page ?? 1;
  const limit = pagination.limit ?? 20;

  if (page < 1 || !Number.isInteger(page)) {
    throw new InvalidPaginationError(page, limit);
  }
  if (limit < 1 || !Number.isInteger(limit)) {
    throw new InvalidPaginationError(page, limit);
  }

  // Validate query is not empty after normalization
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    throw new InvalidQueryError(query, 'Query cannot be empty');
  }

  // 1. Range query shortcut
  const parsedRange = parseRangeQuery(query);
  if (parsedRange) {
    const quranDataArray = Array.from(quranData.values());
    const rangeMatches = filterVersesByRange(quranDataArray, parsedRange);
    // Spatial filters intersect the range: `2:255` + `suraId: 1` returns 0.
    // Forward the documented name aliases as well so they scope the range the same way.
    const suraNameFilter =
      options.suraName ?? options.sura_name_en ?? options.sura_name_romanization;
    const scopedMatches = filterVerses(rangeMatches, options.suraId, options.juzId, suraNameFilter);
    const totalResults = scopedMatches.length;
    const totalPages = Math.ceil(totalResults / limit);
    const offset = (page - 1) * limit;

    const results: ScoredVerse<TVerse>[] = scopedMatches
      .slice(offset, offset + limit)
      .map((verse) => ({
        ...verse,
        matchScore: 1,
        matchType: 'range' as const,
        matchedTokens: [],
      }));

    return {
      results,
      counts: {
        simple: 0,
        lemma: 0,
        root: 0,
        fuzzy: 0,
        semantic: 0,
        subject: 0,
        regex: 0,
        range: totalResults,
        total: totalResults,
      },
      pagination: { totalResults, totalPages, currentPage: page, limit },
    };
  }

  // 2. Range-scoped text query, e.g. `1:1-4 العالمين`
  // Run the normal search pipeline over only the verses inside the range, so every
  // linguistic layer (lemma/root/fuzzy/semantic/subject/regex) is constrained too.
  const scopedRange = parseRangeScopedQuery(query);
  if (scopedRange) {
    const scopedCacheKey = cache ? JSON.stringify({ query, options, pagination }) : '';
    if (cache) {
      const cached = cache.get(scopedCacheKey);
      if (cached) return cached;
    }

    const scopedVerses = filterVersesByRange(Array.from(quranData.values()), scopedRange.range);
    if (scopedVerses.length === 0) {
      return {
        results: [],
        counts: buildSearchCounts([]),
        pagination: { totalResults: 0, totalPages: 0, currentPage: page, limit },
      };
    }

    const scopedContext: SearchContext<TVerse> = {
      ...context,
      quranData: new Map(scopedVerses.map((verse) => [verse.gid, verse])),
    };
    const scopedResponse = search(scopedRange.query, scopedContext, options, pagination, fuseIndex);
    cache?.set(scopedCacheKey, scopedResponse);
    return scopedResponse;
  }

  // 3. Regex query shortcut
  if (options.isRegex) {
    const compiledRegex = validateRegex(query); // throws InvalidRegexError on bad input
    // Forward the documented name aliases so they scope regex results too.
    const suraNameFilter =
      options.suraName ?? options.sura_name_en ?? options.sura_name_romanization;
    const filtered = filterVerses(quranData, options.suraId, options.juzId, suraNameFilter);
    const regexMatches = performRegexSearch(compiledRegex, filtered);
    const totalResults = regexMatches.length;
    const totalPages = Math.ceil(totalResults / limit);
    const offset = (page - 1) * limit;

    return {
      results: regexMatches.slice(offset, offset + limit),
      counts: {
        simple: 0,
        lemma: 0,
        root: 0,
        fuzzy: 0,
        semantic: 0,
        subject: 0,
        regex: totalResults,
        range: 0,
        total: totalResults,
      },
      pagination: { totalResults, totalPages, currentPage: page, limit },
    };
  }

  // Cache lookup
  const cacheKey = cache ? JSON.stringify({ query, options, pagination }) : '';
  if (cache) {
    const cached = cache.get(cacheKey);
    if (cached) return cached;
  }

  const fuzzyEnabled = options.fuzzy !== false;

  // 4. Boolean operator detection and parsing
  // If the query contains boolean operators (+, -, |), parse them into structured form
  // and clean the query for normal search processing
  const booleanQuery: BooleanQuery | null = hasBooleanOperators(query)
    ? parseBooleanQuery(query)
    : null;

  // Remove boolean operators from query to extract clean search terms
  // Example: "+الله | الرحمن -الرحيم" → "الله الرحمن الرحيم"
  const operatorFreeQuery = clearBooleanOperators(query);

  // 5. Setup phase: Tokenize and handle phonetic translation
  const tokens = operatorFreeQuery.split(/\s+/);
  const processedTokens = tokens.map((token) => {
    // If it's a non-Arabic word, look it up via phonetic or translation maps
    if (token && !isArabic(token)) {
      const cleanToken = token.toLowerCase().trim();

      // TODO: Add Transliteration or direct English-to-Arabic Translation (e.g. "Peace" -> "سلام") here.
      // This is the correct place to intercept non-Arabic tokens before they fall back to purely phonetic matching.
      // Example implementation concept:
      // let translation = translationMap.get(cleanToken);
      // if (translation) return translation;

      let arabicPossibilities = phoneticMap?.get(cleanToken);

      // Fallback: Fuzzy phonetic match if exact match fails
      if (!arabicPossibilities && fuzzyEnabled) {
        const phoneticFuse = getPhoneticFuse();
        const fuzzyPhoneticMatches = phoneticFuse.search(cleanToken);
        if (fuzzyPhoneticMatches.length > 0 && (fuzzyPhoneticMatches[0].score ?? 1) < 0.3) {
          arabicPossibilities = phoneticMap?.get(fuzzyPhoneticMatches[0].item);
        }
      }

      // For now, we take the first match.
      return arabicPossibilities ? arabicPossibilities[0] : '';
    }
    return token;
  });

  const translatedQuery = processedTokens.filter(Boolean).join(' ');
  const arabicOnly = translatedQuery.replace(/[^\u0621-\u064A\s]/g, '').trim();
  const cleanQuery = normalizeArabic(arabicOnly);

  const hasEnglishWords = operatorFreeQuery
    .split(/\s+/)
    .some((token) => !isArabic(token) && token.trim().length > 0);

  if (
    !cleanQuery &&
    !(options.semantic && hasEnglishWords) &&
    !(options.subject && hasEnglishWords)
  ) {
    return {
      results: [],
      counts: {
        simple: 0,
        lemma: 0,
        root: 0,
        fuzzy: 0,
        range: 0,
        total: 0,
        semantic: 0,
        subject: 0,
        regex: 0,
      },
      pagination: {
        totalResults: 0,
        totalPages: 0,
        currentPage: page,
        limit,
      },
    };
  }

  const fuseInstance = fuzzyEnabled
    ? fuseIndex || createArabicFuseSearch(Array.from(quranData.values()), ['standard', 'uthmani'])
    : null;

  // 6. Executing Search Layers
  // Use OR logic for boolean queries to get union of all terms, then filter with boolean logic
  // Use AND logic for normal queries to get intersection (phrase matching)
  const simpleMatches = booleanQuery
    ? simpleSearchOr(quranData, cleanQuery, 'standard', invertedIndex?.wordIndex)
    : simpleSearch(quranData, cleanQuery, 'standard', invertedIndex?.wordIndex);

  const advancedMatches = performAdvancedLinguisticSearch(
    cleanQuery,
    quranData,
    options,
    fuseInstance,
    wordMap,
    morphologyMap,
    invertedIndex?.lemmaIndex,
    invertedIndex?.rootIndex,
  );

  const semanticMatches = performSemanticSearch(
    cleanQuery,
    quranData,
    options,
    semanticMap,
    operatorFreeQuery,
    invertedIndex,
  );

  const subjectMatches = performSubjectSearch(
    cleanQuery,
    quranData,
    options,
    subjectMap,
    operatorFreeQuery,
    invertedIndex,
    wordMap,
    morphologyMap,
  );

  // 7. Boolean filtering (if boolean operators were present in query)

  // Combine all four search layers (simple, advanced,semantic, and subject) into a single array
  const combinedMatches = [
    ...simpleMatches,
    ...advancedMatches,
    ...semanticMatches,
    ...subjectMatches,
  ];

  // Create a Map to store unique verses using the verse ID (gid) as the key
  const verseMap = new Map<number, TVerse>();

  // Loop through all the combined verses one by one in order
  for (const verse of combinedMatches) {
    // Check if this verse ID is NOT already stored in the map
    if (!verseMap.has(verse.gid)) {
      // If it's not there, store it (this ensures "First-Match Wins" policy)
      verseMap.set(verse.gid, verse);
    }
  }

  // Convert the unique Map values back into a standard array of verse objects
  const versesArrOfObj = Array.from(verseMap.values());

  // Pass the clean, deduplicated verses array to filter them by sura or juz options.
  // `suraName` accepts Arabic, English, or romanized names; the two explicit
  // name fields are forwarded as aliases so they behave as documented.
  const suraNameFilter = options.suraName ?? options.sura_name_en ?? options.sura_name_romanization;
  const allMatches = filterVerses(versesArrOfObj, options.suraId, options.juzId, suraNameFilter);

  // Then, if boolean query exists, filter combined results based on boolean logic
  // This allows queries like "+الله -الرحمن الرحيم | العليم" to:
  // 1. Search for all terms (الله, الرحمن, الرحيم, العليم) using all search layers
  // 2. Filter results to keep only verses matching the boolean conditions
  const booleanMatches = booleanQuery ? performBooleanSearch(booleanQuery, allMatches) : allMatches;

  // 8. Scored deduplication and ranking
  const gidSet = new Set<number>();
  const combined: ScoredVerse<TVerse>[] = [];
  const mapEntry = wordMap.get(cleanQuery);

  for (const verse of booleanMatches) {
    if (!gidSet.has(verse.gid)) {
      gidSet.add(verse.gid);

      // If it's a pre-scored match (semantic/subject), preserve it
      if (
        'matchType' in verse &&
        (verse['matchType'] === 'semantic' || verse['matchType'] === 'subject')
      ) {
        combined.push(verse as ScoredVerse<TVerse>);
        continue;
      }

      // Pass fuseMatches if available
      const fuseMatches =
        'fuseMatches' in verse ? (verse as VerseWithFuseMatches<TVerse>).fuseMatches : undefined;
      combined.push(
        computeScore(verse, cleanQuery, morphologyMap, wordMap, options, mapEntry, fuseMatches),
      );
    }
  }

  // Sort by relevance
  combined.sort((a, b) => b.matchScore - a.matchScore);

  // 9. Pagination & Metadata
  const offset = (page - 1) * limit;

  const results = combined.slice(offset, offset + limit);
  const totalResults = combined.length;
  const totalPages = Math.ceil(totalResults / limit);

  const counts: SearchCounts = buildSearchCounts(combined);

  const response: SearchResponse<TVerse> = {
    results,
    counts,
    pagination: {
      totalResults,
      totalPages,
      currentPage: page,
      limit,
    },
  };

  if (cache) {
    cache.set(cacheKey, response);
  }

  return response;
}
