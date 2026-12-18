# Eclipse anime filtering endpoint

This fork adds a Cloudflare Worker endpoint at `POST /api/eclipse/anime`.

It combines MyDubList's English OR Spanish dubbed-title datasets with the MAL-to-AniList crosswalk, queries Tenrai for MyAnimeList metadata and maps MAL IDs to AniList IDs using the MyDubList crosswalk, and applies Eclipse's catalogue filters before returning a 30-title page.

## Request example

```json
{
  "providerPage": 1,
  "sort": "POPULARITY_DESC",
  "minimumYear": 1994,
  "minimumScore": 60,
  "minimumRuntime": true,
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

The endpoint returns a Tenrai provider-page cursor. Tenrai pages are scanned in order and each response is converted into the AniList-shaped object expected by Eclipse, retaining the AniList ID needed by AniMap. Provider pages are not the same as filtered result pages: the app should continue from `providerPage` until it has enough filtered results.

## Filters and boundaries

- English OR Spanish MyDubList dub qualification is required. The endpoint uses MAL IDs from the MyDubList dub datasets and the MAL-to-AniList crosswalk; missing crosswalk entries are omitted so AniMap receives a valid AniList ID.
- Minimum release year is clamped to 1994.
- Minimum score defaults to 60/100.
- Minimum episode duration is 20 minutes when enabled.
- Hentai, Yuri and Yaoi are excluded by default.
- Documentary, talk show, podcast, news, musical and reality categories are excluded when Tenrai/MAL metadata exposes them.
- Specials, OVAs and ONAs are excluded by default.
- Format, status, date range, genre/tag inclusion/exclusion and sorting are supported.
- Results are anime-only and returned in batches of 30.

TMDB age certification and unofficial-production checks remain in Eclipse because they require TMDB's country-specific certification and production-company metadata. Eclipse must still apply its TMDB PG-13+ age gate, main-season runtime validation, and unofficial-production checks before displaying final results.

## Secrets

No environment variables or API secrets are required by this endpoint. Tenrai's public catalogue API is queried without credentials and MyDubList datasets are read from this repository's static assets. Do not put private credentials in this repository or in the iOS app.

## Deployment

Deploy with Wrangler after committing this fork. Static MyDubList assets remain served from the same origin; only `/api/eclipse/*` is handled by the Worker.
