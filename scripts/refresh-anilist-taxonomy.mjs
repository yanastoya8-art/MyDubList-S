import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const root = process.cwd();
const englishPath = resolve(root, "dubs/confidence/low/dubbed_english.json");
const spanishPath = resolve(root, "dubs/confidence/low/dubbed_spanish.json");
const mappingsPath = resolve(root, "dubs/mappings/mappings_merged.jsonl");
const outputPath = resolve(root, "assets/anilist-taxonomy.json");
const BATCH_SIZE = 30;
const DELAY_MS = Math.max(1000, Number(process.env.ANILIST_BATCH_DELAY_MS) || 1100);

const [english, spanish, mappingsText] = await Promise.all([
  readFile(englishPath, "utf8").then(JSON.parse),
  readFile(spanishPath, "utf8").then(JSON.parse),
  readFile(mappingsPath, "utf8")
]);

const dubbedMALIDs = new Set([
  ...(english.dubbed || []),
  ...(spanish.dubbed || [])
].map(Number).filter(Number.isInteger));

const aniListIDs = new Set();
for (const line of mappingsText.split("\n")) {
  if (!line) continue;
  try {
    const row = JSON.parse(line);
    const malID = Number(row.mal_id);
    const aniListID = Number(row.anilist_id);
    if (dubbedMALIDs.has(malID) && Number.isInteger(aniListID) && aniListID > 0) {
      aniListIDs.add(aniListID);
    }
  } catch {
    // Ignore malformed mapping rows; valid rows remain usable.
  }
}

const ids = [...aniListIDs].sort((a, b) => a - b);
if (!ids.length) throw new Error("No dubbed MAL-to-AniList mappings were found.");

const query = "query ($ids: [Int]) { Page(page: 1, perPage: 30) { media(id_in: $ids, type: ANIME) { id genres isAdult tags { name rank isGeneralSpoiler isMediaSpoiler isAdult } } } }";
const records = {};
let completedBatches = 0;

for (let start = 0; start < ids.length; start += BATCH_SIZE) {
  const batch = ids.slice(start, start + BATCH_SIZE);
  let rows = null;
  let lastError = null;

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept": "application/json",
          "user-agent": "Eclipse-MyDubList-TaxonomyRefresh/1.0"
        },
        body: JSON.stringify({ query, variables: { ids: batch } }),
        signal: AbortSignal.timeout(20000)
      });
      const raw = await response.text();
      if (!response.ok) {
        const error = new Error("AniList HTTP " + response.status + ": " + raw.slice(0, 500));
        if (![429, 500, 502, 503, 504].includes(response.status)) throw error;
        lastError = error;
      } else {
        const payload = JSON.parse(raw);
        if (Array.isArray(payload.errors) && payload.errors.length) {
          throw new Error("AniList GraphQL error: " + String(payload.errors[0]?.message || "unknown error"));
        }
        rows = payload?.data?.Page?.media;
        if (!Array.isArray(rows)) throw new Error("AniList returned an incomplete taxonomy batch.");
        break;
      }
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt === 4) break;
    }
    if (attempt < 4) {
      const backoff = Math.min(30000, 1500 * (2 ** attempt));
      await new Promise(resolveDelay => setTimeout(resolveDelay, backoff));
    }
  }

  if (!rows) throw lastError || new Error("AniList taxonomy batch failed.");
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    records[String(id)] = {
      genres: Array.isArray(row.genres) ? row.genres.filter(x => typeof x === "string") : [],
      tags: Array.isArray(row.tags) ? row.tags.filter(tag => tag && typeof tag.name === "string").map(tag => ({
        name: tag.name,
        rank: Number(tag.rank) || 0,
        isGeneralSpoiler: tag.isGeneralSpoiler === true,
        isMediaSpoiler: tag.isMediaSpoiler === true,
        isAdult: tag.isAdult === true
      })) : [],
      isAdult: row.isAdult === true
    };
  }

  completedBatches++;
  console.log("AniList taxonomy batch " + completedBatches + "/" + Math.ceil(ids.length / BATCH_SIZE) +
    ": received " + rows.length + " rows; total " + Object.keys(records).length + "/" + ids.length);
  if (start + BATCH_SIZE < ids.length) {
    await new Promise(resolveDelay => setTimeout(resolveDelay, DELAY_MS));
  }
}

const recordCount = Object.keys(records).length;
const coverage = recordCount / ids.length;
if (coverage < 0.9) {
  throw new Error("AniList taxonomy coverage is only " + (coverage * 100).toFixed(1) +
    "% (" + recordCount + "/" + ids.length + "); refusing to write an incomplete snapshot.");
}

const snapshot = {
  source: "AniList GraphQL",
  generatedAt: new Date().toISOString(),
  mappedIds: ids.length,
  recordCount,
  records
};

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, JSON.stringify(snapshot));
console.log("Wrote " + outputPath + ": " + recordCount + " records, " +
  (await readFile(outputPath)).byteLength + " bytes.");
