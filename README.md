# MyDubList

MyDubList is an open-source project that builds and maintains a **multi‑language** database of anime **dubs**.
The JSON datasets are licensed under **CC BY 4.0** (only requiring attribution) so anyone-from hobby scripts to large closed-source apps-can use it.


## Database search website

[Click here to search](https://mydublist.com)

![MyDubList Search](https://raw.githubusercontent.com/Joelis57/MyDubList/main/images/mydublist.com.jpg)

## Eclipse anime filter tester

[**Open the Eclipse Anime Filter Tester**](https://mydublist-eclipse.yana-stoya8.workers.dev/index.html)

Use this live tester to inspect the Eclipse anime catalogue filters and send test requests to the deployed server-side API. It displays returned anime, request duration, and the raw API response. The age-certification gate is mandatory: titles rated All Ages, below PG-13, or with unknown certification are rejected.

The tester calls the deployed Cloudflare Worker and is intended for testing the Eclipse catalogue endpoint, not for general MyDubList browsing.

## Browser extension (works on MyAnimeList, AniList and aniSearch)

![MyDubList extension showcase](https://raw.githubusercontent.com/Joelis57/MyDubList/main/images/extension-showcase.gif)

[![Install for Chrome](https://img.shields.io/badge/Install-Chrome%20Web%20Store-4285F4?logo=google-chrome&logoColor=white)](https://chrome.google.com/webstore/detail/mydublist/hdpppphfhlhmehghmndopednfpbimkco)
[![Install for Firefox](https://img.shields.io/badge/Install-Firefox%20Add--ons-FF7139?logo=firefox-browser&logoColor=white)](https://addons.mozilla.org/en-US/firefox/addon/mydublist)

## Sources

The dataset aggregates information from multiple sources, including:

- **MyAnimeList** (official API) and **Jikan** (community API)
- **AniList** (official API)
- **Anime News Network** (official API)
- **AnimeSchedule** (official API)
- **aniSearch** (custom API for MyDubList)
- **Kitsu** (official API)
- **HiAnime** (legacy snapshot; the site has shut down)
- Curated community lists (e.g., *Kenny Stryker’s English dubs list* on MAL forums)
- Manual overrides by MyDubList



