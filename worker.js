const API_PATH = "/api/eclipse/anime";
const PAGE_SIZE = 30;
const PROVIDER_PAGE_SIZE = 100;
const MAX_PROVIDER_PAGES_PER_REQUEST = 6;
const CACHE_TTL_MS = 15 * 60 * 1000;

let dubIndexCache = null;
const tenraiPageCache = new Map();
const tmdbAnimeCache = new Map();
const TENRAI_PAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const TMDB_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TMDB_UNKNOWN_CACHE_TTL_MS = 15 * 60 * 1000;



const DEFAULT_EXCLUDED_GENRES = new Set([
  "documentary", "talk show", "podcast", "news", "musical", "reality"
]);
const DEFAULT_EXCLUDED_TAGS = new Set(["hentai", "yuri", "yaoi"]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=60, stale-while-revalidate=300",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type"
    }
  });
}

function normalizedSet(values) {
  return new Set((Array.isArray(values) ? values : [])
    .map(v => String(v).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .trim().toLowerCase())
    .filter(Boolean));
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

  const malIDs = new Set([
    ...(english.dubbed || []),
    ...(spanish.dubbed || [])
  ].map(Number));
  const malToAniList = new Map();
  for (const line of mappingsText.split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      const malID = Number(row.mal_id);
      const aniListID = Number(row.anilist_id);
      if (malIDs.has(malID) && Number.isInteger(aniListID) && aniListID > 0) {
        malToAniList.set(malID, aniListID);
      }
    } catch { /* Ignore malformed mapping rows, never fail the whole index. */ }
  }

  const value = { malIDs, malToAniList };
  dubIndexCache = { loadedAt: Date.now(), value };
  return value;
}

function matchesFilters(media, filters) {
  const genres = normalizedSet(media.genres);
  const tags = normalizedSet((media.tags || []).map(t => t.name));
  const includeGenres = normalizedSet(filters.includeGenres);
  const excludeGenres = normalizedSet(filters.excludeGenres);
  const includeTags = normalizedSet(filters.includeTags);
  const excludeTags = normalizedSet(filters.excludeTags);

  // Genre and theme selections are one combined OR group. A title may
  // qualify through either an AniList genre or an AniList tag/theme.
  const includeValues = new Set([...includeGenres, ...includeTags]);
  if (includeValues.size &&
      ![...includeValues].some(value => genres.has(value) || tags.has(value))) return false;

  if ([...excludeGenres].some(x => genres.has(x))) return false;
  if ([...excludeTags].some(x => tags.has(x))) return false;

  if (filters.harem === "include" && !tags.has("harem") && !genres.has("harem")) return false;
  if (filters.harem === "exclude" && (tags.has("harem") || genres.has("harem"))) return false;
  if (filters.isekai === "include" && !tags.has("isekai") && !genres.has("isekai")) return false;
  if (filters.isekai === "exclude" && (tags.has("isekai") || genres.has("isekai"))) return false;

  if (filters.hideHentai !== false && (tags.has("hentai") || genres.has("hentai"))) return false;
  if (filters.hideYuri !== false && (tags.has("yuri") || genres.has("yuri"))) return false;
  if (filters.hideYaoi !== false && (tags.has("yaoi") || genres.has("yaoi"))) return false;
  if (filters.hideUnwantedCategories !== false &&
      [...DEFAULT_EXCLUDED_GENRES].some(x => genres.has(x) || tags.has(x))) return false;
  if (filters.hideHentai !== false && media.isAdult === true) return false;

  if (filters.hideSpecialsAndOVAs !== false &&
      ["SPECIAL", "OVA", "ONA"].includes(media.format)) return false;

  const minScore = Number.isFinite(Number(filters.minimumScore))
    ? Number(filters.minimumScore) : 60;
  if (media.averageScore == null || media.averageScore < minScore) return false;

  const year = media.startDate?.year;
  const minYear = Math.max(1994, Number(filters.minimumYear) || 1994);
  if (!year || year < minYear) return false;
  if (filters.maximumYear && year > Number(filters.maximumYear)) return false;

  if (filters.minimumRuntime !== false &&
      (!Number.isFinite(media.duration) || media.duration < 20)) return false;

  if (filters.hideUnreleased !== false && media.status === "NOT_YET_RELEASED") return false;

  if (Array.isArray(filters.formats) && filters.formats.length &&
      !filters.formats.includes(media.format)) return false;
  if (Array.isArray(filters.statuses) && filters.statuses.length &&
      !filters.statuses.includes(media.status)) return false;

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
  const tags = [
    ...(Array.isArray(item.themes) ? item.themes : []),
    ...(Array.isArray(item.demographics) ? item.demographics : [])
  ].map(entry => ({ name: entry.name, rank: 100 }));
  const genres = (Array.isArray(item.genres) ? item.genres : []).map(entry => entry.name);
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
    malRating: item.rating || null
  };
}

function tenraiSort(sort) {
  switch (sort) {
    case "SCORE_DESC": return ["score", "desc"];
    case "START_DATE_DESC": return ["start_date", "desc"];
    case "TITLE_ROMAJI": return ["title", "asc"];
    default: return ["members", "desc"];
  }
}

async function fetchTenraiPage(page, filters, sort) {
  const url = new URL("https://api.tenrai.org/v1/anime");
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
  if (filters.hideSpecialsAndOVAs !== false) {
    url.searchParams.set("type_exclude", "ova,special,ona,music,cm,pv,tv_special");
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


function normalizeAnimeTitle(value) {
  return String(value || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(the|a|an)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim().replace(/\s+/g, " ");
}

function titleSimilarity(left, right) {
  const a = normalizeAnimeTitle(left);
  const b = normalizeAnimeTitle(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const aa = new Set(a.split(" "));
  const bb = new Set(b.split(" "));
  const overlap = [...aa].filter(token => bb.has(token)).length;
  return overlap / Math.max(aa.size, bb.size);
}

async function tmdbRequest(path, params, env) {
  if (!env.TMDB_API_KEY) throw new Error("TMDB_API_KEY Worker secret is missing.");
  const url = new URL("https://api.themoviedb.org/3" + path);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  url.searchParams.set("api_key", env.TMDB_API_KEY);
  const response = await fetch(url, {
    headers: { "accept": "application/json" },
    signal: AbortSignal.timeout(9000)
  });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 500);
    throw new Error("TMDB " + path + " failed (" + response.status + "): " + (body || response.statusText));
  }
  return response.json();
}

function certificationAge(certification, region) {
  const value = String(certification || "").toUpperCase().trim()
    .replace(/\+/g, "PLUS").replace(/[^A-Z0-9]/g, "");
  if (!value) return null;
  const maps = {
    US: { G: 0, TVY: 0, TVG: 0, PG: 0, TVPG: 0, PG13: 13, TV14: 14, R: 17, TVMA: 17, NC17: 18, X: 18 },
    GB: { U: 0, PG: 0, "12": 12, "12A": 12, "15": 15, "18": 18, R18: 18 },
    BG: { A: 0, B: 0, C: 12, CPLUS: 14, D: 16, DPLUS: 16, X: 18 },
    DE: { "0": 0, "6": 6, "12": 12, "16": 16, "18": 18 },
    FR: { U: 0, "10": 10, "12": 12, "16": 16, "18": 18 },
    ES: { APTA: 0, "7": 7, "12": 12, "16": 16, "18": 18, X: 18 },
    CA: { G: 0, PG: 0, "14A": 14, "18A": 18, R: 18, A: 18 },
    JP: { G: 0, PG12: 12, R15PLUS: 15, R18PLUS: 18 },
    AU: { G: 0, PG: 0, M: 15, MA15: 15, MA15PLUS: 15, R18PLUS: 18, X18PLUS: 18 },
    KR: { ALL: 0, "12": 12, "15": 15, "19": 19 },
    BR: { L: 0, "10": 10, "12": 12, "14": 14, "16": 16, "18": 18 },
    IN: { U: 0, UA: 12, UA13PLUS: 13, UA16PLUS: 16, A: 18, S: 18 }
  };
  if (maps[region] && Object.prototype.hasOwnProperty.call(maps[region], value)) {
    return maps[region][value];
  }
  if (["ALLAGES", "EVERYONE", "E", "L"].includes(value)) return 0;
  if (value.startsWith("PG13") || value.startsWith("R13")) return 13;
  if (value.startsWith("TV14")) return 14;
  if (value.startsWith("TVMA") || value.startsWith("R17")) return 17;
  if (value.startsWith("R18") || value.startsWith("NC17") || value.startsWith("RX")) return 18;
  const age = value.match(/(?:^|PG|TV)(\d{1,2})(?:PLUS|A)?$/);
  if (age) return Math.min(21, Number(age[1]));
  return null;
}

function chooseTMDBCertification(groups) {
  const preferred = ["BG", "GB", "DE", "FR", "ES", "IT", "NL", "SE", "NO", "DK", "FI", "PL", "IE", "PT", "AT", "BE", "CH", "CZ", "GR", "RO", "HU", "US", "CA", "AU", "JP"];
  const byRegion = new Map();
  for (const group of groups || []) {
    const region = String(group.region || group.iso_3166_1 || "").toUpperCase();
    const rawValues = group.certifications || group.release_dates || group.ratings || (group.rating ? [group.rating] : []);
    const values = rawValues.map(entry => typeof entry === "string" ? entry :
      (entry.certification || entry.rating || "")).filter(Boolean);
    if (!region || !values.length) continue;
    const known = values.map(value => ({ value, age: certificationAge(value, region) }))
      .filter(item => item.age !== null);
    if (known.length) byRegion.set(region, known.sort((a,b) => b.age-a.age)[0]);
  }
  for (const region of preferred) {
    const value = byRegion.get(region);
    if (value) return { region, certification: value.value, age: value.age };
  }
  const fallback = [...byRegion.entries()].sort((a,b) => b[1].age-a[1].age || a[0].localeCompare(b[0]))[0];
  return fallback ? { region: fallback[0], certification: fallback[1].value, age: fallback[1].age } : null;
}

function hasUnofficialProductionSignals(media, details) {
  const companies = (details.production_companies || []).map(value => value.name).filter(Boolean);
  if (!companies.length) return true; // no verified production record
  const text = [
    media.title?.english, media.title?.romaji,
    details.overview, ...companies
  ].join(" ").toLowerCase();
  const blocked = [
    "fan made", "fanmade", "fan film", "fan production", "fan project",
    "unofficial", "independent web animation", "independent anime",
    "youtube original", "youtube series", "youtuber", "creator made",
    "content creator", "creator studio", "fan studio", "studio71",
    "jellysmack", "rooster teeth", "dhar mann", "mrbeast", "smosh",
    "the try guys", "watcher entertainment", "markiplier", "jacksepticeye",
    "logan paul", "jake paul", "sidemen", "sssniperwolf", "dude perfect",
    "mythical entertainment", "jubilee media"
  ];
  return blocked.some(term => text.includes(term));
}

async function resolveTMDBAnime(media, env) {
  const cacheKey = String(media.idMal);
  const cached = tmdbAnimeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const mediaType = media.format === "MOVIE" ? "movie" : "tv";
  const titles = [...new Set([
    media.title?.english, media.title?.romaji, media.title?.native
  ].filter(Boolean))];
  const year = Number(media.startDate?.year) || undefined;
  let match = null;
  let bestScore = 0;

  for (const title of titles) {
    const path = mediaType === "movie" ? "/search/movie" : "/search/tv";
    const payload = await tmdbRequest(path, {
      query: title,
      include_adult: false,
      language: "en-US",
      page: 1,
      ...(mediaType === "movie" ? { year } : { first_air_date_year: year })
    }, env);
    for (const candidate of payload.results || []) {
      const names = mediaType === "movie"
        ? [candidate.title, candidate.original_title]
        : [candidate.name, candidate.original_name];
      const score = Math.max(...names.map(name => titleSimilarity(title, name)), 0);
      const date = mediaType === "movie" ? candidate.release_date : candidate.first_air_date;
      const candidateYear = Number(String(date || "").slice(0, 4)) || null;
      const yearPenalty = year && candidateYear ? Math.abs(year - candidateYear) : 0;
      const adjusted = score - Math.min(0.25, yearPenalty * 0.04);
      if (adjusted > bestScore) {
        bestScore = adjusted;
        match = candidate;
      }
    }
    if (bestScore >= 0.999) break;
  }

  // Never attach a certification from a merely similar title.
  if (!match || bestScore < 0.82) {
    const value = { matched: false, age: null, reason: "tmdb_title_unmatched" };
    tmdbAnimeCache.set(cacheKey, { value, expiresAt: Date.now() + TMDB_UNKNOWN_CACHE_TTL_MS });
    return value;
  }

  const details = mediaType === "movie"
    ? await tmdbRequest("/movie/" + match.id, { append_to_response: "release_dates" }, env)
    : await tmdbRequest("/tv/" + match.id, { append_to_response: "content_ratings" }, env);
  const certificationGroups = mediaType === "movie"
    ? details.release_dates?.results || []
    : details.content_ratings?.results || [];
  const certification = chooseTMDBCertification(certificationGroups);
  const value = certification
    ? { matched: true, tmdbId: match.id, mediaType, title: mediaType === "movie" ? match.title : match.name,
        certification: certification.certification, region: certification.region, age: certification.age,
        overview: details.overview || match.overview || "",
        posterPath: details.poster_path || match.poster_path || null,
        backdropPath: details.backdrop_path || match.backdrop_path || null,
        originalLanguage: details.original_language || match.original_language || "ja",
        originCountry: details.origin_country || ["JP"],
        genreIds: details.genres?.map(value => value.id) || match.genre_ids || [],
        voteAverage: Number(details.vote_average ?? match.vote_average ?? 0),
        voteCount: Number(details.vote_count ?? match.vote_count ?? 0),
        popularity: Number(details.popularity ?? match.popularity ?? media.popularity ?? 0),
        productionCompanies: (details.production_companies || []).map(value => value.name).filter(Boolean),
        productionVerified: !hasUnofficialProductionSignals(media, details)
      }
    : { matched: true, tmdbId: match.id, mediaType, age: null, reason: "tmdb_certification_missing" };
  tmdbAnimeCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + (certification ? TMDB_CACHE_TTL_MS : TMDB_UNKNOWN_CACHE_TTL_MS)
  });
  return value;
}

async function mapWithConcurrency(items, concurrency, callback) {
  const output = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try { output[index] = await callback(items[index], index); }
      catch (error) { output[index] = { error: String(error?.message || error) }; }
    }
  });
  await Promise.all(workers);
  return output;
}

function toTMDBSearchResult(media, verdict) {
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
    production_metadata_checked: true
  };
}

async function handleAnimeSearch(request, env) {
  let filters;
  try { filters = await request.json(); }
  catch { return json({ error: "Request body must be valid JSON." }, 400); }

  const page = Math.max(1, Math.min(20000, Number(filters.providerPage) || 1));
  let offset = Math.max(0, Math.min(PROVIDER_PAGE_SIZE - 1, Number(filters.providerOffset) || 0));
  const sortName = ["SCORE_DESC", "POPULARITY_DESC", "START_DATE_DESC", "TITLE_ROMAJI"]
    .includes(filters.sort) ? filters.sort : "POPULARITY_DESC";
  const sort = tenraiSort(sortName);
  const startedAt = Date.now();

  try {
    const dubIndex = await loadDubIndex(env);
    const accepted = [];
    let providerPage = page;
    let hasNextPage = true;
    let pagesScanned = 0;
    let candidatesChecked = 0;
    let certificationRejected = 0;
    const maxCandidatesPerPage = 80;

    while (accepted.length < PAGE_SIZE && hasNextPage &&
           pagesScanned < MAX_PROVIDER_PAGES_PER_REQUEST) {
      if (pagesScanned > 0) await new Promise(resolve => setTimeout(resolve, 500));
      const payload = await fetchTenraiPage(providerPage, filters, sort);
      const providerItems = Array.isArray(payload.data) ? payload.data : [];
      hasNextPage = Boolean(payload.pagination?.has_next_page);
      const startOffset = providerPage === page ? offset : 0;
      const candidates = [];
      let nextOffset = startOffset;

      for (let itemIndex = startOffset; itemIndex < providerItems.length; itemIndex++) {
        nextOffset = itemIndex + 1;
        const media = fromTenraiAnime(providerItems[itemIndex], dubIndex.malToAniList);
        if (!media || !dubIndex.malIDs.has(Number(media.idMal)) || !matchesFilters(media, filters)) continue;
        candidates.push({ media, itemIndex });
        if (candidates.length >= maxCandidatesPerPage) break;
      }

      const verdicts = await mapWithConcurrency(candidates, 16, async candidate => {
        return resolveTMDBAnime(candidate.media, env);
      });
      candidatesChecked += candidates.length;

      for (let i = 0; i < candidates.length; i++) {
        const verdict = verdicts[i];
        // Strict 13+ gate: a matched title, a known TMDB certification and
        // a minimum age of 13 are all mandatory. Unknowns fail closed.
        if (!verdict || verdict.error || !verdict.matched ||
            !Number.isFinite(verdict.age) || verdict.age < 13 ||
            verdict.productionVerified !== true) {
          certificationRejected += 1;
          continue;
        }
        accepted.push(toTMDBSearchResult(candidates[i].media, verdict));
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
      providerPage += 1;
      offset = 0;
    }

    return json({
      source: "MyDubList + Tenrai + TMDB certifications",
      attribution: "Dub qualification data © MyDubList - https://mydublist.com - (CC BY 4.0); metadata supplied by Tenrai (unofficial MyAnimeList catalogue API); age certifications supplied by TMDB.",
      results: accepted.slice(0, PAGE_SIZE),
      pageSize: PAGE_SIZE,
      providerPage,
      providerOffset: offset,
      hasMore: hasNextPage || offset > 0,
      pagesScanned,
      candidatesChecked,
      certificationRejected,
      productionRejected: candidatesChecked - accepted.length - certificationRejected,
      ageRatingPolicy: "TMDB certification age >= 13; All Ages, below-13, unmatched and unrated titles are excluded.",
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
    if (url.pathname === API_PATH && request.method === "OPTIONS") return json({});
    if (url.pathname === API_PATH && request.method === "POST") return handleAnimeSearch(request, env);
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    return env.ASSETS.fetch(request);
  }
};
