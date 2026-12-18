const API_PATH = "/api/eclipse/anime";
const PAGE_SIZE = 30;
const PROVIDER_PAGE_SIZE = 100;
const MAX_PROVIDER_PAGES_PER_REQUEST = 6;
const CACHE_TTL_MS = 15 * 60 * 1000;

let dubIndexCache = null;
const tenraiPageCache = new Map();
const TENRAI_PAGE_CACHE_TTL_MS = 5 * 60 * 1000;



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

async function handleAnimeSearch(request, env) {
  let filters;
  try { filters = await request.json(); }
  catch { return json({ error: "Request body must be valid JSON." }, 400); }

  const page = Math.max(1, Math.min(20000, Number(filters.providerPage) || 1));
  let offset = Math.max(0, Math.min(PROVIDER_PAGE_SIZE - 1, Number(filters.providerOffset) || 0));
  const sortName = ["SCORE_DESC", "POPULARITY_DESC", "START_DATE_DESC", "TITLE_ROMAJI"]
    .includes(filters.sort) ? filters.sort : "POPULARITY_DESC";
  const sort = tenraiSort(sortName);

  try {
    const dubIndex = await loadDubIndex(env);
    const accepted = [];
    let providerPage = page;
    let hasNextPage = true;
    let pagesScanned = 0;

    while (accepted.length < PAGE_SIZE && hasNextPage &&
           pagesScanned < MAX_PROVIDER_PAGES_PER_REQUEST) {
      // Tenrai's public tier allows four requests per second per egress IP.
      if (pagesScanned > 0) await new Promise(resolve => setTimeout(resolve, 500));
      const payload = await fetchTenraiPage(providerPage, filters, sort);
      const providerItems = Array.isArray(payload.data) ? payload.data : [];
      hasNextPage = Boolean(payload.pagination?.has_next_page);
      let nextOffset = 0;

      for (let itemIndex = providerPage === page ? offset : 0;
           itemIndex < providerItems.length; itemIndex++) {
        const media = fromTenraiAnime(providerItems[itemIndex], dubIndex.malToAniList);
        nextOffset = itemIndex + 1;
        if (media && dubIndex.malIDs.has(Number(media.idMal)) && matchesFilters(media, filters)) {
          accepted.push(media);
        }
        if (accepted.length >= PAGE_SIZE) break;
      }

      pagesScanned += 1;
      if (accepted.length >= PAGE_SIZE) {
        if (nextOffset >= providerItems.length) {
          providerPage += 1;
          offset = 0;
        } else {
          offset = nextOffset;
        }
        break;
      }
      providerPage += 1;
      offset = 0;
    }

    return json({
      source: "MyDubList + Tenrai (MAL metadata mapped to AniList IDs)",
      attribution: "Dub qualification data © MyDubList - https://mydublist.com - (CC BY 4.0); metadata supplied by Tenrai (unofficial MyAnimeList catalogue API).",
      results: accepted.slice(0, PAGE_SIZE),
      pageSize: PAGE_SIZE,
      providerPage,
      providerOffset: offset,
      hasMore: hasNextPage || offset > 0,
      pagesScanned,
      totalIsApproximate: true,
      clientSideChecksRequired: [
        "TMDB anime age certification (TMDB is authoritative)",
        "Unofficial/fan-made production metadata from TMDB production companies",
        "Exact main-season episode runtime if provider duration is missing or differs"
      ]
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
