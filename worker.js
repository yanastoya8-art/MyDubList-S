const API_PATH = "/api/eclipse/anime";
const PAGE_SIZE = 30;
const PROVIDER_PAGE_SIZE = 100;
const MAX_PROVIDER_PAGES_PER_REQUEST = 6;
const CACHE_TTL_MS = 15 * 60 * 1000;

let dubIndexCache = null;
const tenraiPageCache = new Map();
const tmdbAnimeCache = new Map();
const aniListTaxonomyCache = new Map();
let aniListTaxonomySnapshotCache = null;
const ANILIST_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const browseCursorCache = new Map();
const TENRAI_PAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const TMDB_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TMDB_UNKNOWN_CACHE_TTL_MS = 15 * 60 * 1000;



const DEFAULT_EXCLUDED_GENRES = new Set([
  "documentary", "talk show", "podcast", "news", "musical", "music", "reality", "variety show"
]);
const DEFAULT_EXCLUDED_TAGS = new Set(["hentai", "yuri", "yaoi"]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type"
    }
  });
}

function canonicalTaxonomyLabel(value) {
  const raw = String(value || "").trim();
  const key = raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const aliases = {
    "pernatral": "Supernatural",
    "super natural": "Supernatural",
    "sci fi": "Sci-Fi",
    "science fiction": "Sci-Fi",
    "sychological": "Psychological",
    "spense": "Suspense",
    "honen": "Shounen",
    "superpowers": "Super Power",
    "vampires": "Vampire",
    "mythologies": "Mythology"
  };
  return aliases[key] || raw;
}

function taxonomyKey(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .trim().toLowerCase().replace(/&/g, " and ").replace(/[’']/g, "")
    .replace(/[-_/]+/g, " ").replace(/\s+/g, " ")
    .replace(/\bsuperpowers?\b/g, "super power")
    .replace(/\bscience fiction\b|\bsci fi\b/g, "sci fi")
    .replace(/pernatral/g, "supernatural").replace(/sychological/g, "psychological")
    .replace(/spense|thriller/g, "suspense").replace(/honen/g, "shounen")
    .replace(/super natural/g, "supernatural").replace(/vampires?/g, "vampire")
    .replace(/mythologies/g, "mythology");
}
const TAXONOMY_EQUIVALENTS = [
  ["action and adventure", "action", "adventure"],
  ["sci fi and fantasy", "sci fi", "fantasy"],
  ["thriller", "suspense"], ["mahou shoujo", "magical girl"],
  ["shoujo ai", "girls love"], ["shounen ai", "boys love"]
];
function taxonomyMatches(left, right) {
  const a = taxonomyKey(left), b = taxonomyKey(right);
  return a === b || TAXONOMY_EQUIVALENTS.some(group => group.includes(a) && group.includes(b));
}
function taxonomyInputValues(values) {
  if (Array.isArray(values)) return values;
  if (typeof values === "string") return values.split(/[,;|]/).map(value => value.trim()).filter(Boolean);
  return values == null ? [] : [values];
}
function normalizedSet(...collections) {
  return new Set(collections.flatMap(taxonomyInputValues)
    .map(value => typeof value === "string" ? value : (value?.name ?? value?.label ?? value?.value))
    .map(taxonomyKey).filter(Boolean));
}
function taxonomyValues(...collections) {
  return collections.flatMap(taxonomyInputValues)
    .map(value => typeof value === "string" ? value : (value?.name ?? value?.label ?? value?.value))
    .map(taxonomyKey).filter(Boolean);
}
function firstDefinedArray(...values) {
  return values.find(value => value !== undefined && value !== null);
}

async function assetJSON(env, path) {
  const response = await env.ASSETS.fetch(new Request(new URL(path, "https://assets.local")));
  if (!response.ok) throw new Error("Could not load MyDubList asset: " + path);
  return response.json();
}

async function loadDubIndex(env) {
  if (dubIndexCache && Date.now() - dubIndexCache.loadedAt < CACHE_TTL_MS) {
    return dubIndexCache.value;
  }

  const [english, spanish, mappingsText] = await Promise.all([
    assetJSON(env, "/dubs/confidence/low/dubbed_english.json"),
    assetJSON(env, "/dubs/confidence/low/dubbed_spanish.json"),
    env.ASSETS.fetch(new Request(new URL("/dubs/mappings/mappings_merged.jsonl", "https://assets.local")))
      .then(r => {
        if (!r.ok) throw new Error("Could not load MyDubList ID mappings");
        return r.text();
      })
  ]);

  const englishIDs = new Set((english.dubbed || []).map(Number));
  const spanishIDs = new Set((spanish.dubbed || []).map(Number));
  const malIDs = new Set([...englishIDs, ...spanishIDs]);
  const malToAniList = new Map();
  const aniListToMal = new Map();
  for (const line of mappingsText.split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      const malID = Number(row.mal_id);
      const aniListID = Number(row.anilist_id);
      if (malIDs.has(malID) && Number.isInteger(aniListID) && aniListID > 0) {
        malToAniList.set(malID, aniListID);
        if (!aniListToMal.has(aniListID)) aniListToMal.set(aniListID, malID);
      }
    } catch { /* Ignore malformed mapping rows, never fail the whole index. */ }
  }

  const value = { malIDs, englishIDs, spanishIDs, malToAniList, aniListToMal };
  dubIndexCache = { loadedAt: Date.now(), value };
  return value;
}

async function loadAniListTaxonomySnapshot(env) {
  if (aniListTaxonomySnapshotCache) return aniListTaxonomySnapshotCache;
  const snapshot = await assetJSON(env, "/assets/anilist-taxonomy.json");
  if (!snapshot || snapshot.source !== "AniList GraphQL" ||
      !snapshot.records || typeof snapshot.records !== "object" ||
      !Number.isFinite(Number(snapshot.recordCount)) ||
      Object.keys(snapshot.records).length < Number(snapshot.recordCount) * 0.9) {
    throw new Error("AniList taxonomy snapshot is missing or incomplete.");
  }
  aniListTaxonomySnapshotCache = snapshot;
  return snapshot;
}

async function fetchAniListTaxonomy(aniListIDs, env) {
  // Read the authoritative AniList GraphQL snapshot packaged with the Worker.
  // AniList has blocked Cloudflare Worker egress (HTTP 403); making live
  // GraphQL calls from each catalogue request made the entire anime API fail.
  // The repository refresh workflow updates this snapshot daily from AniList.
  const snapshot = await loadAniListTaxonomySnapshot(env);
  const result = new Map();
  for (const rawID of new Set(aniListIDs.map(Number).filter(Number.isInteger))) {
    const id = String(rawID);
    const cached = snapshot.records[id];
    if (!cached) continue;
    const data = {
      genres: taxonomyInputValues(cached.genres).map(canonicalTaxonomyLabel),
      tags: taxonomyInputValues(cached.tags)
        .filter(tag => tag && typeof tag.name === "string")
        .map(tag => ({
          name: canonicalTaxonomyLabel(tag.name),
          rank: Number(tag.rank) || 0,
          isGeneralSpoiler: tag.isGeneralSpoiler === true,
          isMediaSpoiler: tag.isMediaSpoiler === true,
          isAdult: tag.isAdult === true
        })),
      isAdult: cached.isAdult === true
    };
    result.set(rawID, data);
  }
  return result;
}
function matchesFilters(media, filters) {
  // Include/exclude selections must be evaluated against the complete,
  // normalized taxonomy regardless of whether a provider labels an item as
  // a genre, theme, tag, or demographic. Accept both strings and {name} rows.
  const genres = new Set(taxonomyValues(media.genres));
  const tags = new Set(taxonomyValues(media.tags, media.themes, media.demographics));
  const allTaxonomyValues = [...genres, ...tags];
  // Accept the canonical API fields plus common client-side naming variants.
  // Some clients serialize a single selection as comma-separated text rather
  // than an array; normalize both forms before applying the rules.
  const includeGenres = normalizedSet(firstDefinedArray(filters.includeGenres, filters.includedGenres, filters.genreIncludes));
  const excludeGenres = normalizedSet(firstDefinedArray(filters.excludeGenres, filters.excludedGenres, filters.genreExclusions, filters.genresExclude));
  const includeTags = normalizedSet(firstDefinedArray(filters.includeTags, filters.includedTags, filters.themeIncludes, filters.tagIncludes));
  const excludeTags = normalizedSet(firstDefinedArray(filters.excludeTags, filters.excludedTags, filters.themeExclusions, filters.tagExclusions));

  // First require at least one selected inclusion (genre OR theme/tag).
  // This is an eligibility check only: passing it never overrides exclusions.
  const includeValues = new Set([...includeGenres, ...includeTags]);
  const matchesAtLeastOneInclusion = includeValues.size === 0 ||
    [...includeValues].some(selected =>
      allTaxonomyValues.some(actual => taxonomyMatches(selected, actual)));
  if (!matchesAtLeastOneInclusion) return false;

  // Exclusions always take precedence over inclusions. Even if a title
  // matched one or more included genres/themes above, reject it when ANY
  // excluded genre/theme/tag/demographic is present in either metadata set.
  // Example: include "Action", exclude "Harem" => Action + Harem is rejected.
  const excludedValues = new Set([...excludeGenres, ...excludeTags]);
  const matchesAnyExclusion = [...excludedValues].some(excluded =>
    allTaxonomyValues.some(actual => taxonomyMatches(excluded, actual)));
  if (matchesAnyExclusion) return false;

  if (filters.harem === "include" && ![...tags, ...genres].some(value => taxonomyMatches(value, "harem"))) return false;
  if (filters.harem === "exclude" && [...tags, ...genres].some(value => taxonomyMatches(value, "harem"))) return false;
  if (filters.isekai === "include" && ![...tags, ...genres].some(value => taxonomyMatches(value, "isekai"))) return false;
  if (filters.isekai === "exclude" && [...tags, ...genres].some(value => taxonomyMatches(value, "isekai"))) return false;

  if (filters.hideHentai !== false && (tags.has("hentai") || genres.has("hentai"))) return false;
  if (filters.hideYuri !== false && (tags.has("yuri") || genres.has("yuri"))) return false;
  if (filters.hideYaoi !== false && (tags.has("yaoi") || genres.has("yaoi"))) return false;
  if (filters.hideUnwantedCategories !== false &&
      [...DEFAULT_EXCLUDED_GENRES].some(x => genres.has(x) || tags.has(x))) return false;
  if (filters.hideHentai !== false && media.isAdult === true) return false;

  if (filters.hideSpecialsAndOVAs !== false &&
      ["SPECIAL", "OVA"].includes(media.format)) return false;

  const minScore = Number.isFinite(Number(filters.minimumScore))
    ? Number(filters.minimumScore) : 60;
  if (filters.ignoreRating !== true &&
      (media.averageScore == null || media.averageScore < minScore)) return false;

  const year = media.startDate?.year;
  const minYear = Math.max(1994, Number(filters.minimumYear) || 1994);
  if (!year || year < minYear) return false;
  if (filters.maximumYear && year > Number(filters.maximumYear)) return false;
  const includedYears = new Set((Array.isArray(filters.includeYears) ? filters.includeYears : []).map(Number));
  const excludedYears = new Set((Array.isArray(filters.excludeYears) ? filters.excludeYears : []).map(Number));
  if (includedYears.size && !includedYears.has(Number(year))) return false;
  if (excludedYears.has(Number(year))) return false;

  const minimumRuntime = Math.max(0, Number(filters.minimumRuntimeMinutes) || (filters.minimumRuntime !== false ? 20 : 0));
  const maximumRuntime = Math.max(0, Number(filters.maximumRuntimeMinutes) || 0);
  if (minimumRuntime > 0 &&
      (!Number.isFinite(media.duration) || media.duration < minimumRuntime)) return false;
  if (maximumRuntime > 0 &&
      (!Number.isFinite(media.duration) || media.duration > maximumRuntime)) return false;

  const minimumVoteCount = Math.max(0, Number(filters.minimumVoteCount) || 0);
  if (minimumVoteCount > 0 && Number(media.voteCount || 0) < minimumVoteCount) return false;

  if (filters.upcomingOnly === true && media.status !== "NOT_YET_RELEASED") return false;
  if (filters.hideUnreleased !== false && filters.upcomingOnly !== true &&
      media.status === "NOT_YET_RELEASED") return false;

  // Explicit movie exclusion is independent of the formats picker so the
  // app's "exclude anime movies" preference cannot be lost when formats are
  // omitted or sent with stale values.
  const requestedFormats = normalizedSet(filters.formats);
  const formatAliases = { tv: "TV", movie: "MOVIE", movies: "MOVIE", tv_short: "TV_SHORT", tv_special: "SPECIAL", special: "SPECIAL", ova: "OVA", ona: "ONA" };
  const formats = new Set([...requestedFormats].map(value => formatAliases[value] || value.toUpperCase()));

  // Movie exclusion defaults to ON for Eclipse anime browsing. An explicit
  // includeMovies=true is the only way to opt back in; the formats picker is
  // also authoritative when it contains TV formats but no movie format.
  const movieAllowed = filters.includeMovies === true ||
    filters.excludeMovies === false || filters.hideMovies === false;
  const explicitlyExcludeMovies = filters.excludeMovies === true ||
    filters.hideMovies === true || filters.includeMovies === false;
  const tvOnlyFormats = formats.size > 0 &&
    [...formats].some(value => value === "TV" || value === "TV_SHORT") &&
    !formats.has("MOVIE");
  if (media.format === "MOVIE" &&
      (explicitlyExcludeMovies || (!movieAllowed && (tvOnlyFormats || filters.excludeMovies !== false)))) return false;
  if (formats.size && !formats.has(media.format)) return false;
  const requestedStatuses = normalizedSet(filters.statuses);
  if (requestedStatuses.size && !requestedStatuses.has(media.status.toLowerCase())) return false;

  return true;
}

function sortValue(media, sort) {
  switch (sort) {
    case "SCORE_DESC": return Number(media.averageScore || 0);
    case "POPULARITY_DESC": return Number(media.popularity || 0);
    case "TITLE_ROMAJI": return (media.title?.romaji || "").toLowerCase();
    case "START_DATE_DESC": return Number(
      String(media.startDate?.year || 0).padStart(4, "0") +
      String(media.startDate?.month || 0).padStart(2, "0") +
      String(media.startDate?.day || 0).padStart(2, "0"));
    default: return 0;
  }
}

function parseEpisodeDuration(value) {
  if (typeof value !== "string") return null;
  const hours = Number(value.match(/(\d+)\s*hr/i)?.[1] || 0);
  const minutes = Number(value.match(/(\d+)\s*min/i)?.[1] || 0);
  const seconds = Number(value.match(/(\d+)\s*sec/i)?.[1] || 0);
  const total = hours * 60 + minutes + seconds / 60;
  return total > 0 ? Math.round(total) : null;
}

function fromTenraiAnime(item, malToAniList) {
  const malID = Number(item.mal_id);
  const aniListID = malToAniList.get(malID);
  if (!Number.isInteger(aniListID)) return null;

  const type = String(item.type || "").toLowerCase();
  const formatMap = {
    tv: "TV", movie: "MOVIE", ova: "OVA", special: "SPECIAL",
    ona: "ONA", music: "MUSIC", cm: "SPECIAL", pv: "SPECIAL",
    tv_special: "SPECIAL"
  };
  const statusText = String(item.status || "").toLowerCase();
  const status = statusText.includes("not yet") ? "NOT_YET_RELEASED" :
    statusText.includes("currently") ? "RELEASING" : "FINISHED";
  const year = item.aired?.prop?.from?.year || item.year || null;
  const tags = taxonomyValues(item.themes, item.demographics, item.tags)
    .map(name => ({ name: canonicalTaxonomyLabel(name), rank: 100 }));
  const genres = taxonomyValues(item.genres).map(name => canonicalTaxonomyLabel(name));
  const adultRating = /rx|hentai|erotica/i.test(String(item.rating || ""));
  return {
    id: aniListID,
    idMal: malID,
    title: {
      romaji: item.title || "",
      english: item.title_english || null,
      native: item.title_japanese || null
    },
    format: formatMap[type] || type.toUpperCase(),
    status,
    averageScore: Number.isFinite(Number(item.score)) ? Math.round(Number(item.score) * 10) : null,
    startDate: { year },
    episodes: item.episodes ?? null,
    duration: parseEpisodeDuration(item.duration),
    genres,
    tags,
    isAdult: adultRating || genres.some(name => /hentai|erotica/i.test(name)),
    popularity: Number(item.members || 0),
    voteCount: Number(item.scored_by || item.members || 0),
    malRating: item.rating || null
  };
}

function tenraiSort(sort) {
  switch (sort) {
    case "SCORE_DESC": return ["score", "desc"];
    case "START_DATE_DESC": return ["start_date", "desc"];
    case "START_DATE": return ["start_date", "asc"];
    case "TRENDING_DESC": return ["members", "desc"];
    case "POPULARITY_DESC": return ["members", "desc"];
    case "TITLE_ROMAJI": return ["title", "asc"];
    default: return ["members", "desc"];
  }
}

async function fetchTenraiPage(page, filters, sort) {
  const url = new URL("https://api.tenrai.org/v1/anime");
  const searchQuery = String(filters.query || "").trim();
  if (searchQuery) url.searchParams.set("q", searchQuery.slice(0, 300));
  url.searchParams.set("page", String(page));
  url.searchParams.set("limit", String(PROVIDER_PAGE_SIZE));
  url.searchParams.set("order_by", sort[0]);
  url.searchParams.set("sort", sort[1]);

  const score = Number(filters.minimumScore);
  if (Number.isFinite(score) && score > 0) {
    url.searchParams.set("min_score", String(Math.max(1, score / 10)));
  }
  const minYear = Math.max(1994, Number(filters.minimumYear) || 1994);
  url.searchParams.set("start_date", String(minYear));
  // ONA is not an OVA or SPECIAL; keep it eligible when this toggle is enabled.
  if (filters.hideSpecialsAndOVAs !== false) {
    url.searchParams.set("type_exclude", "ova,special,music,cm,pv,tv_special");
  }
  if (filters.hideUnreleased !== false) {
    url.searchParams.set("status_exclude", "upcoming");
  }

  const cacheKey = url.toString();
  const cached = tenraiPageCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const response = await fetch(url, {
    headers: {
      "accept": "application/json",
      "user-agent": "Eclipse-MyDubList/1.0 (https://github.com/yanastoya8-art/MyDubList-S)"
    },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    const retryAfter = response.headers.get("retry-after");
    const body = (await response.text()).slice(0, 1000);
    throw new Error("Tenrai request failed (" + response.status + ")" +
      (retryAfter ? " retry-after=" + retryAfter + "s" : "") + ": " +
      (body || response.statusText));
  }

  const data = await response.json();
  // Share identical catalogue pages across users and filter combinations.
  // Genre/theme include and exclude rules are applied locally after retrieval.
  if (tenraiPageCache.size > 120) {
    const now = Date.now();
    for (const [key, value] of tenraiPageCache) {
      if (value.expiresAt <= now) tenraiPageCache.delete(key);
    }
    while (tenraiPageCache.size > 120) {
      tenraiPageCache.delete(tenraiPageCache.keys().next().value);
    }
  }
  tenraiPageCache.set(cacheKey, {
    expiresAt: Date.now() + TENRAI_PAGE_CACHE_TTL_MS,
    data
  });
  return data;
}


async function resolveTMDBBatch(candidates, env) {
  if (!env.TMDB_CERT_SERVICE) throw new Error("TMDB certification service binding is missing.");
  const chunks = [];
  for (let start = 0; start < candidates.length; start += 12) {
    chunks.push(candidates.slice(start, start + 12));
  }
  const batches = await Promise.all(chunks.map(async chunk => {
    const response = await env.TMDB_CERT_SERVICE.fetch(new Request("https://tmdb-cert.internal/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: chunk.map(value => value.media) })
    }));
    if (!response.ok) throw new Error("TMDB certification subworker HTTP " + response.status);
    const payload = await response.json();
    return Array.isArray(payload.results) ? payload.results : [];
  }));
  return batches.flat();
}
function toTMDBSearchResult(media, verdict, dubLanguages) {
  const isMovie = verdict.mediaType === "movie";
  const title = verdict.title || media.title?.english || media.title?.romaji || "";
  const date = media.startDate?.year ? String(media.startDate.year).padStart(4, "0") + "-01-01" : null;
  return {
    id: verdict.tmdbId,
    media_type: verdict.mediaType,
    title: isMovie ? title : undefined,
    name: isMovie ? undefined : title,
    original_name: isMovie ? undefined : (media.title?.romaji || title),
    original_title: isMovie ? (media.title?.romaji || title) : undefined,
    overview: verdict.overview || "",
    poster_path: verdict.posterPath || null,
    backdrop_path: verdict.backdropPath || null,
    release_date: isMovie ? date : undefined,
    first_air_date: isMovie ? undefined : date,
    vote_average: Number(verdict.voteAverage || 0),
    popularity: Number(verdict.popularity || media.popularity || 0),
    adult: false,
    genre_ids: verdict.genreIds || [],
    original_language: verdict.originalLanguage || "ja",
    origin_country: verdict.originCountry || ["JP"],
    vote_count: Number(verdict.voteCount || 0),
    is_anime_hint: true,
    anime_identity_seed: {
      anilistId: media.id,
      malId: media.idMal,
      format: media.format,
      animeGenres: media.genres || [],
      animeTags: (media.tags || []).map(tag => tag.name)
    },
    age_rating: verdict.certification,
    age_rating_region: verdict.region,
    age_rating_minimum_age: verdict.age,
    tmdb_age_rating_verified: true,
    runtime_minutes: media.duration,
    production_companies: verdict.productionCompanies || [],
    production_metadata_checked: true,
    dub_languages: dubLanguages,
    anime_year: media.startDate?.year ?? null,
    anime_score: media.averageScore ?? null,
    anime_runtime_minutes: media.duration ?? null,
    anime_format: media.format,
    anime_status: media.status,
    anime_season_mappings: verdict.aniMapMappings || [],
    anime_canonical_mapping_source: verdict.canonicalMappingSource || "TMDB title match"
  };
}

async function handleAnimeSearch(request, env) {
  let filters;
  try { filters = await request.json(); }
  catch { return json({ error: "Request body must be valid JSON." }, 400); }

  // Title search is provider-owned: Tenrai performs fuzzy title discovery,
  // then MyDubList applies its dub gate, AniList taxonomy, TMDB identity,
  // certification and production checks before returning display-ready rows.
  if (filters.mode === "search") {
    const query = String(filters.query || "").trim();
    if (!query || query.length > 200) return json({ error: "A title query between 1 and 200 characters is required." }, 400);
    const searchStartedAt = Date.now();
    try {
      const dubIndex = await loadDubIndex(env);
      const sort = tenraiSort("POPULARITY_DESC");
      const acceptedByCanonicalID = new Map();
      // Browse-only genre, score, country and age-rating preferences must
      // never narrow title search. Keep other anime preferences (year,
      // runtime, format/status, unwanted categories, etc.) and the mandatory
      // MyDubList English/Spanish dub qualification.
      const searchFilters = {
        ...filters,
        includeGenres: [], includedGenres: [], genreIncludes: [],
        excludeGenres: [], excludedGenres: [], genreExclusions: [], genresExclude: [],
        includeTags: [], includedTags: [], themeIncludes: [], tagIncludes: [],
        excludeTags: [], excludedTags: [], themeExclusions: [], tagExclusions: [],
        harem: undefined, isekai: undefined,
        ignoreRating: true,
        minimumScore: 0,
        originCountries: [],
        minimumAge: 0
      };
      const payload = await fetchTenraiPage(1, { ...searchFilters, query }, sort);
      const providerItems = Array.isArray(payload.data) ? payload.data : [];
      const mappedAniListIDs = providerItems.map(item =>
        dubIndex.malToAniList.get(Number(item.mal_id))).filter(Number.isInteger);
      const aniListTaxonomy = await fetchAniListTaxonomy(mappedAniListIDs, env);
      const candidates = [];
      for (const item of providerItems) {
        const media = fromTenraiAnime(item, dubIndex.malToAniList);
        if (!media || !dubIndex.malIDs.has(Number(media.idMal))) continue;
        const taxonomy = aniListTaxonomy.get(Number(media.id));
        if (!taxonomy) continue;
        media.genres = taxonomy.genres;
        media.tags = taxonomy.tags;
        media.isAdult = taxonomy.isAdult || media.isAdult;
        if (!matchesFilters(media, searchFilters)) continue;
        candidates.push({ media, itemIndex: candidates.length });
        if (candidates.length >= 40) break;
      }
      const verdicts = await resolveTMDBBatch(candidates, env);
      for (let i = 0; i < candidates.length; i++) {
        const verdict = verdicts[i];
        if (!verdict || verdict.error || !verdict.matched ||
            verdict.productionVerified !== true) continue;
        const malID = Number(candidates[i].media.idMal);
        const dubLanguages = [
          ...(dubIndex.englishIDs.has(malID) ? ["English"] : []),
          ...(dubIndex.spanishIDs.has(malID) ? ["Spanish"] : [])
        ];
        if (!dubLanguages.length) continue;
        const result = toTMDBSearchResult(candidates[i].media, verdict, dubLanguages);
        const key = String(result.media_type) + ":" + String(result.id);
        const existing = acceptedByCanonicalID.get(key);
        if (existing) {
          existing.dub_languages = [...new Set([...(existing.dub_languages || []), ...dubLanguages])];
          existing.anime_related_anilist_ids = [...new Set([
            ...(existing.anime_related_anilist_ids || [existing.anime_identity_seed.anilistId]),
            result.anime_identity_seed.anilistId
          ])];
        } else {
          acceptedByCanonicalID.set(key, result);
        }
      }
      return json({
        source: "MyDubList + Tenrai + TMDB",
        query,
        results: [...acceptedByCanonicalID.values()],
        checked: providerItems.length,
        candidatesChecked: candidates.length,
        elapsedMs: Date.now() - searchStartedAt
      });
    } catch (error) {
      return json({ error: "Anime title search failed.", message: String(error?.message || error) }, 502);
    }
  }

  // Fast search eligibility check: TMDB/AniList supply candidates, while
  // MyDubList remains the authoritative English-or-Spanish dub gate.
  if (filters.mode === "verify") {
    const requested = [...new Set((Array.isArray(filters.aniListIds) ? filters.aniListIds : [])
      .map(Number).filter(value => Number.isInteger(value) && value > 0))].slice(0, 100);
    try {
      const index = await loadDubIndex(env);
      const acceptedAniListIds = requested.filter(id => {
        const malID = Number(index.aniListToMal.get(id) || 0);
        return malID > 0 && (index.englishIDs.has(malID) || index.spanishIDs.has(malID));
      });
      return json({ source: "MyDubList", acceptedAniListIds, checked: requested.length });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "MyDubList verification failed" }, 503);
    }
  }

  const logicalPage = Math.max(1, Math.min(20000, Number(filters.page) || 1));
  const hasExplicitCursor = Number.isFinite(Number(filters.providerPage));
  // Build a deterministic cursor fingerprint from this request's complete
  // effective filter set. Pagination fields are excluded; arrays are sorted
  // so equivalent selections share a cursor, while changed preferences never
  // inherit the previous selection's cursor.
  const cursorFilters = Object.fromEntries(Object.entries(filters)
    .filter(([key]) => !["page", "providerPage", "providerOffset"].includes(key))
    .map(([key, value]) => [key, Array.isArray(value) ? [...value].map(String).sort() : value])
    .sort(([a], [b]) => a.localeCompare(b)));
  const cursorKey = JSON.stringify(cursorFilters);
  const cachedCursor = !hasExplicitCursor && logicalPage > 1
    ? browseCursorCache.get(cursorKey + ":" + logicalPage) : null;
  const savedCursor = cachedCursor && cachedCursor.expiresAt > Date.now() ? cachedCursor : null;
  const page = Math.max(1, Math.min(20000,
    hasExplicitCursor ? Number(filters.providerPage) : (savedCursor?.page || logicalPage)));
  let offset = Math.max(0, Math.min(PROVIDER_PAGE_SIZE - 1,
    hasExplicitCursor ? Number(filters.providerOffset) || 0 : (savedCursor?.offset || 0)));
  const sortName = ["SCORE_DESC", "POPULARITY_DESC", "START_DATE_DESC", "START_DATE", "TRENDING_DESC", "TITLE_ROMAJI"]
    .includes(filters.sort) ? filters.sort : "POPULARITY_DESC";
  const sort = tenraiSort(sortName);
  const startedAt = Date.now();

  try {
    const dubIndex = await loadDubIndex(env);
    const acceptedByCanonicalID = new Map();
    const accepted = [];
    let providerPage = page;
    let hasNextPage = true;
    let pagesScanned = 0;
    let candidatesChecked = 0;
    let certificationRejected = 0;
    let productionRejected = 0;
    const maxCandidatesPerPage = 60;

    while (accepted.length < PAGE_SIZE && hasNextPage &&
           pagesScanned < MAX_PROVIDER_PAGES_PER_REQUEST) {
      const payload = await fetchTenraiPage(providerPage, filters, sort);
      const providerItems = Array.isArray(payload.data) ? payload.data : [];
      hasNextPage = Boolean(payload.pagination?.has_next_page);
      const startOffset = providerPage === page ? offset : 0;
      const mappedAniListIDs = providerItems.slice(startOffset).map(item =>
        dubIndex.malToAniList.get(Number(item.mal_id))).filter(Number.isInteger);
      const aniListTaxonomy = await fetchAniListTaxonomy(mappedAniListIDs, env);
      const candidates = [];
      let nextOffset = startOffset;

      for (let itemIndex = startOffset; itemIndex < providerItems.length; itemIndex++) {
        nextOffset = itemIndex + 1;
        const media = fromTenraiAnime(providerItems[itemIndex], dubIndex.malToAniList);
        if (!media || !dubIndex.malIDs.has(Number(media.idMal))) continue;
        const authoritativeTaxonomy = aniListTaxonomy.get(Number(media.id));
        if (!authoritativeTaxonomy) continue;
        media.genres = authoritativeTaxonomy.genres;
        media.tags = authoritativeTaxonomy.tags;
        media.isAdult = authoritativeTaxonomy.isAdult || media.isAdult;
        if (!matchesFilters(media, filters)) continue;
        candidates.push({ media, itemIndex });
        if (candidates.length >= maxCandidatesPerPage) break;
      }

      const verdicts = await resolveTMDBBatch(candidates, env);
      candidatesChecked += candidates.length;

      for (let i = 0; i < candidates.length; i++) {
        const verdict = verdicts[i];
        // Strict 13+ gate: a matched title, a known TMDB certification and
        // a minimum age of 13 are all mandatory. Unknowns fail closed.
        if (!verdict || verdict.error || !verdict.matched ||
            !Number.isFinite(verdict.age) || verdict.age < Math.max(13, Number(filters.minimumAge) || 13)) {
          certificationRejected += 1;
          continue;
        }
        if (verdict.productionVerified !== true) {
          productionRejected += 1;
          continue;
        }
        const allowedCountries = normalizedSet(filters.originCountries);
        if (allowedCountries.size &&
            !(verdict.originCountry || []).some(country => allowedCountries.has(String(country).toLowerCase()))) {
          continue;
        }
        const malID = Number(candidates[i].media.idMal);
        const dubLanguages = [
          ...(dubIndex.englishIDs.has(malID) ? ["English"] : []),
          ...(dubIndex.spanishIDs.has(malID) ? ["Spanish"] : [])
        ];
        const result = toTMDBSearchResult(candidates[i].media, verdict, dubLanguages);
        const canonicalKey = String(result.media_type) + ":" + String(result.id);
        const existing = acceptedByCanonicalID.get(canonicalKey);
        if (existing) {
          const mappings = new Map();
          for (const mapping of [...(existing.anime_season_mappings || []), ...(result.anime_season_mappings || [])]) {
            const key = [mapping.anilistId, mapping.tmdbShowId, mapping.tmdbMovieId, mapping.tmdbSeason].join(":");
            mappings.set(key, mapping);
          }
          existing.anime_season_mappings = [...mappings.values()];
          existing.anime_related_anilist_ids = [...new Set([
            ...(existing.anime_related_anilist_ids || [existing.anime_identity_seed.anilistId]),
            result.anime_identity_seed.anilistId
          ])];
          existing.dub_languages = [...new Set([...(existing.dub_languages || []), ...dubLanguages])];
        } else {
          acceptedByCanonicalID.set(canonicalKey, result);
          accepted.push(result);
        }
        if (accepted.length >= PAGE_SIZE) {
          nextOffset = candidates[i].itemIndex + 1;
          break;
        }
      }

      pagesScanned += 1;
      if (accepted.length >= PAGE_SIZE) {
        if (nextOffset >= providerItems.length) {
          providerPage += 1;
          offset = 0;
        } else {
          providerPage = providerPage;
          offset = nextOffset;
        }
        break;
      }
      if (candidates.length >= maxCandidatesPerPage && nextOffset < providerItems.length) {
        // Continue through the remaining part of this provider page in the
        // next batch instead of silently skipping the unexamined titles.
        offset = nextOffset;
        hasNextPage = true;
      } else {
        providerPage += 1;
        offset = 0;
      }
    }

    const hasMore = hasNextPage || offset > 0;
    if (hasMore && !hasExplicitCursor) {
      if (browseCursorCache.size > 500) browseCursorCache.clear();
      browseCursorCache.set(cursorKey + ":" + (logicalPage + 1), { page: providerPage, offset, expiresAt: Date.now() + 10 * 60 * 1000 });
    }
    return json({
      source: "MyDubList + Tenrai + TMDB certifications",
      attribution: "Dub qualification data © MyDubList - https://mydublist.com - (CC BY 4.0); metadata supplied by Tenrai (unofficial MyAnimeList catalogue API); age certifications supplied by TMDB.",
      results: accepted.slice(0, PAGE_SIZE),
      pageSize: PAGE_SIZE,
      providerPage,
      providerOffset: offset,
      hasMore,
      pagesScanned,
      candidatesChecked,
      certificationRejected,
      productionRejected,
      deduplicationStrategy: "Canonical TMDB media_type + id; merges AniList season identities into one show result.",
      duplicateSeasonEntriesMerged: [...acceptedByCanonicalID.values()].reduce((total, item) =>
        total + Math.max(0, (item.anime_related_anilist_ids || []).length - 1), 0),
      ageRatingPolicy: "TMDB certification age >= " + Math.max(13, Number(filters.minimumAge) || 13) + "; All Ages, below-threshold, unmatched and unrated titles are excluded.",
      ageRatingProvider: "TMDB",
      elapsedMs: Date.now() - startedAt,
      totalIsApproximate: true
    });
  } catch (error) {
    return json({ error: "Anime filter service failed.", message: String(error?.message || error) }, 502);
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      try {
        const taxonomy = await loadAniListTaxonomySnapshot(env);
        return json({ ok: true, service: "mydublist-eclipse", apiPath: API_PATH,
          tmdbCertificationBinding: Boolean(env.TMDB_CERT_SERVICE),
          taxonomySource: taxonomy.source, taxonomyRecords: taxonomy.recordCount,
          taxonomyGeneratedAt: taxonomy.generatedAt });
      } catch (error) {
        return json({ ok: false, service: "mydublist-eclipse",
          error: String(error?.message || error) }, 503);
      }
    }
    if (url.pathname === API_PATH && request.method === "OPTIONS") return json({});
    if (url.pathname === API_PATH && request.method === "POST") return handleAnimeSearch(request, env);
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    return env.ASSETS.fetch(request);
  }
};
