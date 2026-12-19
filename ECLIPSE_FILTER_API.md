# Eclipse anime filtering endpoint

This fork adds a Cloudflare Worker endpoint at `POST /api/eclipse/anime`.

It combines MyDubList's English OR Spanish dubbed-title datasets with the MAL-to-AniList crosswalk, queries Tenrai for MyAnimeList metadata, resolves each candidate against TMDB, and applies the catalogue filters on the Worker before returning up to 30 TMDB-native results.

## Request example

```json
{
  "providerPage": 1,
  "sort": "POPULARITY_DESC",
  "minimumYear": 1994,
  "minimumScore": 60,
  "minimumRuntime": true,
  "minimumAge": 13,
  "hideAllAges": true,
  "hideBelowPG13": true,
  "hideUnreleased": true,
  "hideHentai": true,
  "hideYuri": true,
  "hideYaoi": true,
  "hideSpecialsAndOVAs": true,
  "hideUnwantedCategories": true,
  "harem": "exclude",
  "isekai": "include",
  "includeGenres": ["Action", "Adventure"],
  "excludeGenres": ["Ecchi"],
  "includeTags": [],
  "excludeTags": [],
  "formats": ["TV"],
  "statuses": ["FINISHED", "RELEASING"]
}
```

Genre and tag/theme inclusion share one combined OR group: a title qualifies when it matches at least one selected genre OR tag/theme. Genre and tag exclusions remain independent and reject a title matching any excluded value. `harem` and `isekai` accept `include`, `exclude`, or `any`.

The endpoint returns TMDB-native search-result objects, with an `anime_identity_seed` containing the AniList and MAL IDs. The Worker resolves candidates against TMDB using normalized title and release-year matching, then deduplicates by canonical TMDB media type and ID. If multiple AniList season entries map to the same TMDB show, they are merged into one catalogue card and their AniList IDs are retained in the response. Eclipse's existing AniMap mapping service remains responsible for detailed season/episode placement when a user opens a title; this keeps the expensive episode mapping work out of the browse request. `providerPage` and `providerOffset` are opaque provider cursors; the app stores and replays both on the next request rather than treating them as ordinary page numbers.

## Filters and boundaries

- English OR Spanish MyDubList dub qualification is required. The endpoint uses MAL IDs from the MyDubList dub datasets and the MAL-to-AniList crosswalk; missing crosswalk entries are omitted so AniMap receives a valid AniList ID.
- Minimum release year is clamped to 1994.
- Minimum score defaults to 60/100.
- Minimum episode duration defaults to 20 minutes when enabled; optional minimum/maximum runtime bounds are applied against the main anime entry's episode duration, not specials or OVAs.
- Optional minimum vote count, exact included/excluded years and origin-country selections are also applied on the Worker.
- Hentai, Yuri and Yaoi are excluded by default.
- Documentary, talk show, podcast, news, musical and reality categories are excluded when Tenrai/MAL metadata exposes them.
- SPECIAL and OVA formats are excluded by default when the hide-specials/OVAs option is enabled; ONA remains eligible unless the explicit format selection excludes it.
- Format, status, date range, genre/tag inclusion/exclusion and sorting are supported.
- Results are anime-only and returned in batches of 30.

TMDB is the only age-certification provider for this endpoint. Each candidate must resolve to a high-confidence TMDB title match and a known TMDB certification of at least 13+. The Worker rejects All Ages, PG/under-13, unmatched titles, missing certifications and unknown certifications. TV uses `/tv/{id}/content_ratings`; movies use `/movie/{id}/release_dates`. It prefers Bulgaria and other European certifications before international fallbacks. For Bulgaria, A/B are treated as unrestricted, C as 12+, C+ as 14+, D/D+ as 16+, and X as 18+; therefore C is rejected and C+ passes the strict 13+ threshold. Certification lookups are cached in the certification subworker's memory for 30 days (unknown results for 15 minutes), and TMDB HTTP responses are edge-cached for 24 hours. The API returns TMDB-native IDs and `TMDBSearchResult`-compatible objects with the AniList/MAL identity seed required by AniMap. Age, dub, year, score, runtime, genres/themes, format and release-status filtering are performed server-side.

## Performance validation

The live benchmark exercises the requested filter profile and requires exactly 30 unique results, verified TMDB age >=13 on every result, release year >=1995, score >=60/100, episode runtime >=20 minutes, English OR Spanish MyDubList qualification, the selected genre/theme OR group, and all requested exclusions. Two consecutive successful live runs returned 30/30 results in 1.1s and 1.6s end-to-end (Worker-reported processing about 0.87s); each scanned one Tenrai page and checked 60 candidates. The tests fail if the request takes 5 seconds or longer or if any returned title violates a checked filter.

## Secrets

Tenrai's public catalogue API is queried without credentials. The dedicated `mydublist-tmdb-cert` Cloudflare subworker requires the `TMDB_API_KEY` secret. The deploy workflow provisions it from the GitHub Actions repository secret of the same name using Wrangler's versioned secret command; keep it out of source control and the iOS app. The main catalogue Worker calls the subworker through a service binding. Candidate certification lookups are batched and processed concurrently; the Worker deduplicates results by canonical TMDB media type and ID and returns no more than 30 unique titles. The app does not repeat catalogue eligibility filtering or identity enrichment after the Worker responds; AniMap remains in the existing detail/episode-mapping flow. MyDubList datasets are read from this repository's static assets.

## Deployment

Deployment publishes the TMDB certification subworker first, then the main catalogue Worker with its `TMDB_CERT_SERVICE` service binding. Static MyDubList assets remain served from the main Worker origin; only `/api/eclipse/*` is handled by the main Worker.
