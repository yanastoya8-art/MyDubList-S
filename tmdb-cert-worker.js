const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const UNKNOWN_CACHE_TTL_MS = 15 * 60 * 1000;
const cache = new Map();
const aniMapCache = new Map();
let aniMapGlobalIndex = null;
let aniMapGlobalIndexPromise = null;

function normalizeTitle(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/\b(the|a|an)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}
function similarity(left, right) {
  const a = normalizeTitle(left), b = normalizeTitle(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const aa = new Set(a.split(" ")), bb = new Set(b.split(" "));
  return [...aa].filter(x => bb.has(x)).length / Math.max(aa.size, bb.size);
}
async function tmdb(path, params, env) {
  if (!env.TMDB_API_KEY) throw new Error("TMDB_API_KEY secret is missing on certification worker.");
  const url = new URL("https://api.themoviedb.org/3" + path);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  url.searchParams.set("api_key", env.TMDB_API_KEY);
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(3500),
    cf: { cacheEverything: true, cacheTtl: 86400 }
  });
  if (!response.ok) throw new Error("TMDB " + path + " HTTP " + response.status);
  return response.json();
}
function ageFor(certification, region) {
  const v = String(certification || "").toUpperCase().trim()
    .replace(/\+/g, "PLUS").replace(/[^A-Z0-9]/g, "");
  if (!v) return null;
  const map = {
    US: { G:0, TVY:0, TVG:0, PG:0, TVPG:0, PG13:13, TV14:14, R:17, TVMA:17, NC17:18, X:18 },
    GB: { U:0, PG:0, "12":12, "12A":12, "15":15, "18":18, R18:18 },
    BG: { A:0, B:0, C:12, CPLUS:14, D:16, DPLUS:16, X:18 },
    DE: { "0":0, "6":6, "12":12, "16":16, "18":18 },
    FR: { U:0, "10":10, "12":12, "16":16, "18":18 },
    ES: { APTA:0, "7":7, "12":12, "16":16, "18":18, X:18 },
    CA: { G:0, PG:0, "14A":14, "18A":18, R:18, A:18 },
    JP: { G:0, PG12:12, R15PLUS:15, R18PLUS:18 },
    AU: { G:0, PG:0, M:15, MA15:15, MA15PLUS:15, R18PLUS:18, X18PLUS:18 },
    KR: { ALL:0, "12":12, "15":15, "19":19 },
    BR: { L:0, "10":10, "12":12, "14":14, "16":16, "18":18 },
    IN: { U:0, UA:12, UA13PLUS:13, UA16PLUS:16, A:18, S:18 }
  };
  if (map[region] && Object.prototype.hasOwnProperty.call(map[region], v)) return map[region][v];
  if (["ALLAGES","EVERYONE","E","L"].includes(v)) return 0;
  if (v.startsWith("PG13") || v.startsWith("R13")) return 13;
  if (v.startsWith("TV14")) return 14;
  if (v.startsWith("TVMA") || v.startsWith("R17")) return 17;
  if (v.startsWith("R18") || v.startsWith("NC17") || v.startsWith("RX")) return 18;
  const match = v.match(/(?:^|PG|TV)(\d{1,2})(?:PLUS|A)?$/);
  return match ? Math.min(21, Number(match[1])) : null;
}
function chooseRating(groups) {
  // Bulgaria is preferred; then other European classifications. Unknown
  // codes are ignored and an entirely unrated title is rejected.
  const preferred = ["BG","GB","DE","FR","ES","IT","NL","SE","NO","DK","FI","PL","IE","PT","AT","BE","CH","CZ","GR","RO","HU","US","CA","AU","JP"];
  const byRegion = new Map();
  for (const group of groups || []) {
    const region = String(group.iso_3166_1 || "").toUpperCase();
    const raw = group.release_dates || (group.rating ? [group.rating] : []);
    const values = raw.map(v => typeof v === "string" ? v : (v.certification || v.rating || "")).filter(Boolean);
    const valid = values.map(value => ({ value, age: ageFor(value, region) }))
      .filter(x => x.age !== null).sort((a,b) => b.age-a.age);
    if (region && valid.length) byRegion.set(region, valid[0]);
  }
  for (const region of preferred) if (byRegion.has(region)) {
    const item = byRegion.get(region);
    return { region, certification:item.value, age:item.age };
  }
  const fallback = [...byRegion.entries()].sort((a,b) => b[1].age-a[1].age || a[0].localeCompare(b[0]))[0];
  return fallback ? { region:fallback[0], certification:fallback[1].value, age:fallback[1].age } : null;
}
function unofficial(media, details) {
  const companies = (details.production_companies || []).map(x => x.name).filter(Boolean);
  if (!companies.length) return true;
  const text = [media.title?.english, media.title?.romaji, details.overview, ...companies].join(" ").toLowerCase();
  return [
    "fan made","fanmade","fan film","fan production","fan project","unofficial",
    "independent web animation","independent anime","youtube original","youtube series",
    "youtuber","creator made","content creator","creator studio","fan studio",
    "studio71","jellysmack","rooster teeth","dhar mann","mrbeast","smosh",
    "the try guys","watcher entertainment","markiplier","jacksepticeye","logan paul",
    "jake paul","sidemen","sssniperwolf","dude perfect","mythical entertainment","jubilee media"
  ].some(term => text.includes(term));
}
async function loadAniMapGlobalIndex() {
  if (aniMapGlobalIndex) return aniMapGlobalIndex;
  if (aniMapGlobalIndexPromise) return aniMapGlobalIndexPromise;
  aniMapGlobalIndexPromise = (async () => {
    const response = await fetch("https://animap.id/api/map/anilist", {
      headers: { accept:"application/json", "user-agent":"Eclipse-MyDubList/1.0" },
      signal: AbortSignal.timeout(1500),
      cf: { cacheEverything:true, cacheTtl:86400 }
    });
    if (!response.ok) throw new Error("AniMap global index HTTP " + response.status);
    const payload = await response.json();
    const rows = Array.isArray(payload) ? payload : (Array.isArray(payload.data) ? payload.data : []);
    if (!rows.length || rows.length > 100000) throw new Error("AniMap global index shape/size invalid.");
    const index = new Map();
    for (const row of rows) {
      const rawAniListIDs = Array.isArray(row.anilist_id) ? row.anilist_id : [row.anilist_id || row.anilistId];
      const rawMALIDs = Array.isArray(row.mal_id) ? row.mal_id : [row.mal_id || row.malId];
      const tmdbRefs = Array.isArray(row.tmdb_id) ? row.tmdb_id : [];
      const tvdbIDs = Array.isArray(row.tvdb_id) ? row.tvdb_id : [];
      for (const rawID of rawAniListIDs) {
        const id = Number(rawID);
        if (!Number.isInteger(id) || id <= 0) continue;
        const mappings = tmdbRefs.map(ref => {
          const tmdbID = Number(ref.id || ref.tmdb_id || ref.tmdbId);
          const type = String(ref.type || ref.media_type || "").toLowerCase();
          if (!Number.isInteger(tmdbID) || tmdbID <= 0) return null;
          return {
            anilistId:id,
            malId:Number(rawMALIDs[0]) || null,
            tmdbShowId:type === "tv" ? tmdbID : null,
            tmdbMovieId:type === "movie" ? tmdbID : null,
            tmdbSeason:null,
            tvdbId:Number(tvdbIDs[0]) || null,
            tvdbSeason:null,
            tvdbEpisodeOffset:null,
            mediaType:type || null
          };
        }).filter(Boolean);
        if (mappings.length) index.set(id, mappings);
      }
    }
    aniMapGlobalIndex = index;
    return index;
  })().finally(() => { aniMapGlobalIndexPromise = null; });
  return aniMapGlobalIndexPromise;
}
async function resolveAniMap(media) {
  const id = Number(media.id);
  if (!Number.isInteger(id) || id <= 0) return [];
  const cached = aniMapCache.get(id);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const index = await loadAniMapGlobalIndex();
  const mappings = index.get(id) || [];
  aniMapCache.set(id,{value:mappings,expiresAt:Date.now()+CACHE_TTL_MS});
  return mappings;
}
async function searchTMDBTitle(media, env) {
  const movie = media.format === "MOVIE";
  const titles = [...new Set([media.title?.english, media.title?.romaji, media.title?.native].filter(Boolean))];
  const year = Number(media.startDate?.year) || undefined;
  let match = null, best = 0;
  for (const title of titles) {
    const payload = await tmdb(movie ? "/search/movie" : "/search/tv", {
      query:title, include_adult:false, language:"en-US", page:1,
      ...(movie ? { year } : { first_air_date_year:year })
    }, env);
    for (const candidate of payload.results || []) {
      const names = movie ? [candidate.title,candidate.original_title] : [candidate.name,candidate.original_name];
      const score = Math.max(...names.map(name => similarity(title,name)),0);
      const date = movie ? candidate.release_date : candidate.first_air_date;
      const candidateYear = Number(String(date || "").slice(0,4)) || null;
      const adjusted = score - (year && candidateYear ? Math.min(.25,Math.abs(year-candidateYear)*.04) : 0);
      if (adjusted > best) { best=adjusted; match=candidate; }
    }
    if (best >= .90) break;
  }
  return { match, best };
}
async function resolve(media, env) {
  const key = String(media.idMal);
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  let aniMapMappings = [];
  try { aniMapMappings = await resolveAniMap(media); } catch { /* title fallback below */ }

  const isMovieFormat = media.format === "MOVIE";
  const mappedMovie = aniMapMappings.find(row => row.tmdbMovieId);
  const mappedShow = aniMapMappings.find(row => row.tmdbShowId);
  const mapped = isMovieFormat ? (mappedMovie || mappedShow) : (mappedShow || mappedMovie);
  const mediaType = isMovieFormat
    ? (mappedMovie ? "movie" : mappedShow ? "tv" : "movie")
    : (mappedShow ? "tv" : mappedMovie ? "movie" : "tv");
  const mappedId = mediaType === "movie" ? mapped?.tmdbMovieId : mapped?.tmdbShowId;
  let match = mappedId
    ? { id:mappedId, title:media.title?.english || media.title?.romaji, name:media.title?.english || media.title?.romaji }
    : null;
  let best = mappedId ? 1 : 0;

  if (!match) {
    const fallback = await searchTMDBTitle(media,env).catch(() => ({match:null,best:0}));
    match = fallback.match;
    best = fallback.best;
  }
  if (!match || best < .82) {
    const value = { idMal:media.idMal, matched:false, age:null, reason:"tmdb_title_unmatched", aniMapMappings };
    cache.set(key,{value,expiresAt:Date.now()+UNKNOWN_CACHE_TTL_MS});
    return value;
  }

  const effectiveMovie = mediaType === "movie";
  const details = await tmdb(effectiveMovie ? "/movie/"+match.id : "/tv/"+match.id, {
    append_to_response: effectiveMovie ? "release_dates" : "content_ratings"
  },env);
  const groups = effectiveMovie ? details.release_dates?.results || [] : details.content_ratings?.results || [];
  const rating = chooseRating(groups);
  const companies = (details.production_companies || []).map(x => x.name).filter(Boolean);
  const value = rating ? {
    idMal:media.idMal, matched:true, tmdbId:match.id, mediaType,
    title:effectiveMovie ? match.title : match.name,
    aniMapMappings,
    canonicalMappingSource:mapped ? "AniMap" : "TMDB title match",
    certification:rating.certification, region:rating.region, age:rating.age,
    overview:details.overview || match.overview || "",
    posterPath:details.poster_path || match.poster_path || null,
    backdropPath:details.backdrop_path || match.backdrop_path || null,
    originalLanguage:details.original_language || match.original_language || "ja",
    originCountry:details.origin_country || ["JP"],
    genreIds:details.genres?.map(x=>x.id) || match.genre_ids || [],
    voteAverage:Number(details.vote_average ?? match.vote_average ?? 0),
    voteCount:Number(details.vote_count ?? match.vote_count ?? 0),
    popularity:Number(details.popularity ?? match.popularity ?? media.popularity ?? 0),
    productionCompanies:companies,
    productionVerified:!unofficial(media,details)
  } : {
    idMal:media.idMal, matched:true, tmdbId:match.id, mediaType,
    age:null, reason:"tmdb_certification_missing", aniMapMappings
  };
  cache.set(key,{value,expiresAt:Date.now()+(rating?CACHE_TTL_MS:UNKNOWN_CACHE_TTL_MS)});
  return value;
}
async function mapLimit(items, limit, callback) {
  const out = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{
    while(true) {
      const i = cursor++;
      if(i >= items.length) return;
      try { out[i] = await callback(items[i]); }
      catch(e) { out[i] = {idMal:items[i].idMal,error:String(e?.message||e)}; }
    }
  }));
  return out;
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null,{status:204,headers:{
      "access-control-allow-origin":"*","access-control-allow-methods":"POST, OPTIONS",
      "access-control-allow-headers":"content-type"
    }});
    if (url.pathname !== "/batch" || request.method !== "POST") return Response.json({error:"Not found"},{status:404});
    let body;
    try { body = await request.json(); } catch { return Response.json({error:"Invalid JSON"},{status:400}); }
    if (!Array.isArray(body.items) || body.items.length > 60) return Response.json({error:"Batch must contain 1-60 anime."},{status:400});
    const results = await mapLimit(body.items,30,item=>resolve(item,env));
    return Response.json({results},{headers:{"cache-control":"no-store"}});
  }
};