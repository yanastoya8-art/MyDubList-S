const API_PATH = "/api/eclipse/anime";
const PAGE_SIZE = 30;
const PROVIDER_PAGE_SIZE = 50;
const MAX_PROVIDER_PAGES_PER_REQUEST = 6;
const CACHE_TTL_MS = 15 * 60 * 1000;

let dubIndexCache = null;

const QUERY = `
query EclipseAnimeFilter($page: Int!, $perPage: Int!, $sort: [MediaSort]) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { currentPage hasNextPage }
    media(type: ANIME, sort: $sort) {
      id
      idMal
      title { romaji english native }
      format
      status
      averageScore
      startDate { year month day }
      episodes
      duration
      genres
      tags { name rank }
      isAdult
      popularity
    }
  }
}`;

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
  const aniListIDs = new Set();
  for (const line of mappingsText.split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (malIDs.has(Number(row.mal_id)) && Number.isInteger(Number(row.anilist_id))) {
        aniListIDs.add(Number(row.anilist_id));
      }
    } catch { /* Ignore malformed mapping rows, never fail the whole index. */ }
  }

  const value = { malIDs, aniListIDs };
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

async function handleAnimeSearch(request, env) {
  let filters;
  try { filters = await request.json(); }
  catch { return json({ error: "Request body must be valid JSON." }, 400); }

  const page = Math.max(1, Math.min(10000, Number(filters.providerPage) || 1));
  let offset = Math.max(0, Math.min(PROVIDER_PAGE_SIZE - 1, Number(filters.providerOffset) || 0));
  const sort = ["SCORE_DESC", "POPULARITY_DESC", "START_DATE_DESC", "TITLE_ROMAJI"]
    .includes(filters.sort) ? filters.sort : "POPULARITY_DESC";

  try {
    const dubIndex = await loadDubIndex(env);
    const accepted = [];
    let providerPage = page;
    let hasNextPage = true;
    let pagesScanned = 0;

    while (accepted.length < PAGE_SIZE && hasNextPage &&
           pagesScanned < MAX_PROVIDER_PAGES_PER_REQUEST) {
      const response = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept": "application/json",
          "user-agent": "Eclipse-MyDubList/1.0 (https://github.com/yanastoya8-art/MyDubList-S)"
        },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({
          query: QUERY,
          variables: { page: providerPage, perPage: PROVIDER_PAGE_SIZE, sort: [sort] }
        })
      });
      if (!response.ok) {
        const upstreamBody = (await response.text()).slice(0, 1200);
        return json({
          error: "AniList request failed.",
          providerStatus: response.status,
          providerMessage: upstreamBody || response.statusText
        }, 502);
      }
      const payload = await response.json();
      if (payload.errors?.length) return json({ error: "AniList query failed.", details: payload.errors }, 502);

      const connection = payload.data?.Page;
      if (!connection) return json({ error: "AniList returned an empty response." }, 502);
      hasNextPage = Boolean(connection.pageInfo?.hasNextPage);
      const providerItems = connection.media || [];
      let nextOffset = 0;
      for (let itemIndex = providerPage === page ? offset : 0; itemIndex < providerItems.length; itemIndex++) {
        const media = providerItems[itemIndex];
        const malID = Number(media.idMal);
        const isDubbed = dubIndex.aniListIDs.has(Number(media.id)) ||
          (Number.isInteger(malID) && dubIndex.malIDs.has(malID));
        if (isDubbed && matchesFilters(media, filters)) accepted.push(media);
        nextOffset = itemIndex + 1;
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
      source: "MyDubList + AniList",
      attribution: "Dub data © MyDubList - https://mydublist.com - (CC BY 4.0); modified for Eclipse.",
      results: accepted.slice(0, PAGE_SIZE),
      pageSize: PAGE_SIZE,
      providerPage: providerPage,
      providerOffset: offset,
      hasMore: hasNextPage || offset > 0,
      pagesScanned,
      totalIsApproximate: true,
      clientSideChecksRequired: [
        "TMDB anime age certification (TMDB is authoritative; keep AniList adult fallback)",
        "Unofficial/fan-made production metadata from TMDB production companies",
        "Exact main-season episode runtime if AniList duration is missing or differs"
      ]
    });
  } catch (error) {
    return json({ error: "Anime filter service failed.", message: String(error?.message || error) }, 500);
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
