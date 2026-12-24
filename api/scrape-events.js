const Anthropic = require('@anthropic-ai/sdk');

// ── Config ──────────────────────────────────────────────────────────────
const GITHUB_OWNER = 'dwgalland-max';
const GITHUB_REPO = 'cafayate-website';
const EVENTS_PATH = 'data/events.json';
const GITHUB_BRANCH = 'main';

const SEARCH_QUERIES = [
  'Cafayate eventos vino degustación',
  'Cafayate festival música cultura',
  'Cafayate Salta agenda cultural',
  // Nearby Calchaquí Valley towns
  'San Carlos Salta Calchaquí eventos',
  'Animaná Tolombón eventos',
  // Sports + traditional / patron-saint events that the wine queries miss
  'Cafayate carrera deportiva',
  'Cafayate fiesta patronal',
  'Cruce Calchaquí carrera',
  // Instagram-targeted queries. Brave indexes public IG posts but coverage is
  // uneven — many event flyers are image-only with minimal caption text, which
  // limits what's searchable. These queries catch the ones with rich captions.
  'site:instagram.com Cafayate evento',
  'site:instagram.com Cafayate bodega',
  'site:instagram.com Piattelli Cafayate',
  // Wineex is a recurring series that moves between Finca El Recreo and
  // Piattelli — image-only IG flyers mean Brave often misses the dates, so
  // give it a dedicated lane.
  'WINEEX Cafayate Session',
  'WINEEX Piattelli Cafayate',
  // Ticket + aggregator sites that list Cafayate events with real dates.
  'site:passline.com Cafayate',
  'site:allmusicparties.com Cafayate',
];

// Known sources to check directly. fetchPageText tolerates 404/403/timeout and
// returns empty text, so a dead URL costs nothing — err on the side of adding.
const KNOWN_SOURCES = [
  'https://www.cafayate.tur.ar/',
  'https://turismosalta.gov.ar/',
  // Wineex producer page lists every upcoming Session with dates & venues.
  'https://www.passline.com/productora/4038056-cwe-sas',
  // Bodegas that announce events on their own sites.
  'https://www.piattellivineyards.com/',
  'https://www.elesteco.com/',
  // Club LEC / La Estancia hosts cultural + sport events most years.
  'https://www.laestanciadecafayate.com/',
];

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ── Helpers ─────────────────────────────────────────────────────────────

// Web search via Brave Search API. Web-wide by default — no CSE config dance.
// Free tier: 2,000 queries/month, 1 query/sec.
//
// Returns { items, error } so the handler can distinguish:
//   - missing env vars (config issue)
//   - HTTP non-OK (rate limit / quota / auth)
//   - fetch exception (network / timeout)
//   - successful zero-result query (error: null, items: [])
async function searchWeb(query) {
  const apiKey = process.env.BRAVE_SEARCH_API_KEY;
  if (!apiKey) {
    return { items: [], error: { code: 'missing_env', detail: 'BRAVE_SEARCH_API_KEY not set' } };
  }

  // Look back 90 days. Far-future events (a 4-month-out race, a saint's day
  // 6 months out) get pre-coverage when registration opens or organizers
  // start announcing — a 14-day window misses most of that.
  const fmt = d => d.toISOString().split('T')[0];
  const today = new Date();
  const ninetyDaysAgo = new Date(today.getTime() - 90 * 86400000);
  const freshness = `${fmt(ninetyDaysAgo)}to${fmt(today)}`;

  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5&freshness=${freshness}`;

  try {
    const resp = await fetch(url, {
      headers: {
        'Accept': 'application/json',
        'Accept-Encoding': 'gzip',
        'X-Subscription-Token': apiKey,
      },
    });
    if (!resp.ok) {
      let body = '';
      try { body = (await resp.text()).slice(0, 400); } catch (_) {}
      console.warn(`[scrape] search "${query}" -> HTTP ${resp.status}: ${body}`);
      return { items: [], error: { code: `http_${resp.status}`, detail: body } };
    }
    const data = await resp.json();
    const results = (data.web && data.web.results) || [];
    const items = results.map(item => ({
      title: item.title || '',
      snippet: item.description || '',
      link: item.url || '',
    }));
    return { items, error: null };
  } catch (e) {
    console.error(`[scrape] search "${query}" -> fetch exception:`, e.message);
    return { items: [], error: { code: 'fetch_exception', detail: e.message } };
  }
}

async function fetchPageText(url) {
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'CafayateEventBot/1.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) return '';
    const html = await resp.text();
    // Strip HTML tags, scripts, styles — rough but effective
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 8000); // Limit to 8k chars per page
  } catch (e) {
    console.error(`Fetch error for ${url}:`, e.message);
    return '';
  }
}

async function getExistingEvents() {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${EVENTS_PATH}?ref=${GITHUB_BRANCH}`;
  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github.v3+json',
    },
  });
  if (!resp.ok) throw new Error(`GitHub GET failed: ${resp.status}`);
  const data = await resp.json();
  const content = Buffer.from(data.content, 'base64').toString('utf-8');
  return { events: JSON.parse(content), sha: data.sha };
}

async function commitEvents(events, sha, message) {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${EVENTS_PATH}`;
  const content = Buffer.from(JSON.stringify(events, null, 2) + '\n').toString('base64');
  const resp = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message,
      content,
      sha,
      branch: GITHUB_BRANCH,
    }),
  });
  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`GitHub PUT failed: ${resp.status} — ${err}`);
  }
  return resp.json();
}

// Normalize a title for fuzzy comparison:
//  - lowercase, strip accents, unify em/en dashes to plain hyphen
//  - drop year markers (2026, 2027, …)
//  - drop trailing "day N" / "día N" / "noche N" suffixes (only when at the END
//    of the title, so 'WINEEX — Day 1: Welcome' keeps the meaningful 'Welcome'
//    subtitle and stays distinct from 'Day 2: Sunset Party')
//  - collapse whitespace and trim trailing separators
function normalizeTitle(s) {
  if (!s) return '';
  let t = s.toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[–—]/g, '-')
    .trim();
  t = t.replace(/\b20\d{2}\b/g, '');
  t = t.replace(/[\s\-:|]+(day|dia|jornada|noche|night)\s*\d+\s*$/i, '');
  t = t.replace(/\s+/g, ' ').trim();
  t = t.replace(/[\s\-:|]+$/, '');
  return t;
}

function deduplicateEvents(existing, newEvents) {
  // Four checks against existing events:
  //   1. exact (date|title) match
  //   2. specific-venue + same-date (catches different titles for the same
  //      event — e.g. 'Literary Gathering' vs 'The Chest of Letters' at the
  //      same museum on the same day). Skips when the location is just a town
  //      name, since 'Cafayate' alone isn't specific enough.
  //   3. normalized-title within 30 days (catches multi-day events the scraper
  //      surfaces once per day with slightly different titles).
  //   4. same-year token + normalized-title — catches annual festivals the
  //      scraper tries to re-extract at a wrong date (e.g. Serenata a Cafayate
  //      2027 is Feb 25-27, but the scraper hallucinated a Jan 7 "61st edition"
  //      from stale search results). ±30d wasn't enough; here we reject any
  //      new event whose title carries the same 4-digit year as an existing
  //      entry with the same normalized title, regardless of how far apart
  //      the dates are.
  const titleRaw = (e) => (e.title_en || '').toLowerCase().trim();
  const exactKey = (e) => `${e.date}|${titleRaw(e)}`;
  const venueKey = (e) => `${e.date}|${(e.location || '').toLowerCase().trim()}`;
  const isSpecificVenue = (loc) => !!(loc && (loc.includes(',') || loc.length > 14));
  const extractYear = (title) => {
    const m = (title || '').match(/\b(20[2-9]\d)\b/);
    return m ? m[1] : null;
  };

  const existingExact = new Set(existing.map(exactKey));
  const existingVenue = new Set(
    existing.filter(e => isSpecificVenue(e.location)).map(venueKey)
  );
  const existingByNorm = {};
  existing.forEach(e => {
    const t = normalizeTitle(e.title_en);
    if (!t) return;
    if (!existingByNorm[t]) existingByNorm[t] = [];
    existingByNorm[t].push(new Date(e.date).getTime());
  });
  const existingByYearToken = new Set();
  existing.forEach(e => {
    const t = normalizeTitle(e.title_en);
    const y = extractYear(e.title_en);
    if (t && y) existingByYearToken.add(`${y}|${t}`);
  });

  const FUZZY_WINDOW_MS = 30 * 86400000; // ±30 days

  return newEvents.filter(e => {
    if (existingExact.has(exactKey(e))) return false;
    if (isSpecificVenue(e.location) && existingVenue.has(venueKey(e))) return false;

    const t = normalizeTitle(e.title_en);
    const candidate = new Date(e.date).getTime();
    const dates = existingByNorm[t];
    if (dates) {
      for (const d of dates) {
        if (Math.abs(candidate - d) <= FUZZY_WINDOW_MS) return false;
      }
    }

    const y = extractYear(e.title_en);
    if (y && t && existingByYearToken.has(`${y}|${t}`)) return false;

    return true;
  });
}

function cleanOldEvents(events, keepDays = 90) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - keepDays);
  const cutoffStr = cutoff.toISOString().split('T')[0];
  return events.filter((e) => e.date >= cutoffStr);
}

// ── Main extraction with Claude ─────────────────────────────────────────

async function extractEvents(searchResults, pageTexts, existingEvents) {
  const today = new Date().toISOString().split('T')[0];

  const existingSummary = existingEvents
    .map((e) => `- ${e.date}: ${e.title_en} @ ${e.location}`)
    .join('\n');

  const searchContext = searchResults
    .map((r) => `[${r.title}] ${r.snippet} (${r.link})`)
    .join('\n');

  const pagesContext = pageTexts
    .map((p) => `--- Page: ${p.url} ---\n${p.text}`)
    .join('\n\n');

  const prompt = `You are an event extraction assistant for Cafayate, Argentina — a wine tourism town in the Calchaquí Valleys of Salta province.

Today's date: ${today}

EXISTING EVENTS (do NOT duplicate these):
${existingSummary || '(none)'}

Below are Google search results and web page content about events in Cafayate. Extract any NEW events you find that are NOT already in the existing list above.

SEARCH RESULTS:
${searchContext || '(no results)'}

WEB PAGE CONTENT:
${pagesContext || '(no pages fetched)'}

INSTRUCTIONS:
- LOCATION RULE — only extract events whose physical location is one of:
  Cafayate, San Carlos (Salta), Animaná, or Tolombón. These are all towns in
  the Calchaquí Valleys of Salta province, Argentina.
- REJECT (do not extract) events located anywhere else, including but not
  limited to: Salta capital city, Jujuy province (any town), Tucumán province
  (any town, including Amaicha del Valle and San Miguel de Tucumán), Buenos
  Aires, Mendoza, Córdoba, Rosario, or any province other than Salta. An
  event being "wine-related" or "near Cafayate in spirit" does NOT qualify —
  the venue must physically be in one of the four listed towns.
- The following venue names uniquely identify Cafayate even if the town name
  isn't printed in the source: Piattelli Vineyards, El Esteco (Bodega), El
  Porvenir de Cafayate, Yacochuya, Vasija Secreta, Amalaya Wine Bar, Finca
  El Recreo, Finca Las Nubes, Bodega La Vaque, Domingo Hermanos, Nanni,
  Museo de la Vid y el Vino, Plaza 20 de Febrero (Cafayate), Cine Teatro
  Municipal (Cafayate), Club LEC, La Estancia de Cafayate, Bodega Encantada,
  Escenario Payo Solá, Hotel Asturias (Cafayate). Treat events at these
  venues as being in Cafayate even if the source only names the venue.
- If the source text doesn't make the town clear AND the venue isn't one of
  the above, skip it. When in doubt, do not extract.
- Only extract events with enough detail (at least a title, approximate date, and location)
- Events can be: wine tastings, festivals, cultural events, concerts, art exhibitions, food events, markets, sports events, etc.
- If a date is approximate (e.g. "this weekend"), calculate the actual date based on today (${today})
- For recurring events (e.g. "every Saturday"), create ONE entry for the next occurrence only
- Provide descriptions in both Spanish and English
- Category should be one of: wine, music, culture, food, sports, market, festival, other
- DATE VERIFICATION — If the source text explicitly states a day of the week
  for the event (e.g. "el sábado 24", "Saturday May 23", "domingo 4 de octubre",
  "this Thursday"), include that day name in the source_day_of_week field
  using lowercase English: "monday", "tuesday", "wednesday", "thursday",
  "friday", "saturday", "sunday". If the source does NOT mention a day of
  the week, use "" (empty string). Do NOT guess or infer the day from the
  date — only fill this field if the source TEXT explicitly says it. This
  field is used server-side to verify your date math; if your "date" and
  "source_day_of_week" disagree, the event is dropped.
- If no new events are found, return an empty array
- SOURCE QUOTE — for every event you extract, include a verbatim substring
  of at least 30 characters, copied EXACTLY from the search results or page
  content above, that mentions this specific event (its title, date, or venue).
  No paraphrasing, no translation, no invention — copy the characters as they
  appear in the source. This quote will be verified server-side against the
  source text; any event whose quote cannot be matched will be DROPPED. If
  you cannot find a verbatim substring that supports the event, do not
  extract it.

Return ONLY a valid JSON array (no markdown, no explanation) with objects in this exact format:
[
  {
    "title_es": "...",
    "title_en": "...",
    "date": "YYYY-MM-DD",
    "time": "HH:MM",
    "location": "...",
    "description_es": "...",
    "description_en": "...",
    "category": "...",
    "website": "...",
    "source_day_of_week": "",
    "source_quote": "..."
  }
]

If time is unknown, use "". If website is unknown, use "".
Return [] if no new events found.`;

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-5',
    max_tokens: 4096,
    thinking: { type: 'disabled' },
    messages: [{ role: 'user', content: prompt }],
  });

  const text = response.content[0].text.trim();

  // Parse JSON — handle potential markdown wrapping
  let jsonStr = text;
  if (jsonStr.startsWith('```')) {
    jsonStr = jsonStr.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
  }

  try {
    const events = JSON.parse(jsonStr);
    if (!Array.isArray(events)) return [];

    // Build a normalized haystack of all source text (search snippets +
    // fetched pages) so we can verify each event's source_quote actually
    // came from the input. Lowercased, HTML entities stripped, punctuation
    // reduced to spaces, whitespace collapsed; matching is a simple substring
    // check. The forgiveness is deliberate: real quotes can differ from the
    // haystack in encoding or punctuation, but a 30+ char content substring
    // is still very hard to fake.
    const normalize = (s) => (s || '')
      .toLowerCase()
      .replace(/&[a-z]+;/g, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const haystack = normalize(searchContext + ' ' + pagesContext);

    // Day-of-week sanity check: if Claude said the source mentioned a specific
    // day (e.g. "Saturday the 24th"), confirm the assigned date actually falls
    // on that day. Catches LLM date-math errors like "June 24" labelled as a
    // Saturday when it's actually a Wednesday — the failure mode that gave us
    // the phantom Honey Fair entry.
    const DAY_NAMES = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const MIN_QUOTE_CHARS = 30;
    const validated = events.filter(e => {
      if (!e.title_es || !e.title_en || !e.date || !e.location) return false;

      // Source-quote verification: Claude must cite a 30+ char verbatim substring
      // from the input. Server verifies against the normalized haystack. Catches
      // whole-cloth hallucinations like the phantom "Serenata Joven" entry that
      // had no backing source text at all.
      const quote = normalize(e.source_quote);
      if (quote.length < MIN_QUOTE_CHARS) {
        console.warn(`[scrape] DROPPED '${e.title_en}' (${e.date}): source_quote too short (${quote.length} chars, need ${MIN_QUOTE_CHARS})`);
        return false;
      }
      if (!haystack.includes(quote)) {
        console.warn(`[scrape] DROPPED '${e.title_en}' (${e.date}): source_quote not found in search/page content — likely hallucinated`);
        return false;
      }

      const claimedDay = (e.source_day_of_week || '').toLowerCase().trim();
      if (!claimedDay) return true; // no day asserted by source -> nothing to check
      if (!DAY_NAMES.includes(claimedDay)) {
        console.warn(`[scrape] event '${e.title_en}' has unrecognized source_day_of_week '${claimedDay}'; skipping check`);
        return true;
      }
      const actualDayIdx = new Date(e.date + 'T12:00:00Z').getUTCDay();
      const actualDay = DAY_NAMES[actualDayIdx];
      if (actualDay !== claimedDay) {
        console.warn(`[scrape] DROPPED '${e.title_en}' (${e.date}): source said ${claimedDay} but ${e.date} is ${actualDay}`);
        return false;
      }
      return true;
    });

    // Strip verification fields before returning — they're not persisted.
    return validated.map(e => {
      const { source_day_of_week, source_quote, ...rest } = e;
      return rest;
    });
  } catch (e) {
    console.error('Failed to parse Claude response:', e.message);
    console.error('Raw response:', text.slice(0, 500));
    return [];
  }
}

// ── Handler ─────────────────────────────────────────────────────────────

module.exports = async function handler(req, res) {
  // Allow Vercel cron, or manual trigger via CRON_SECRET / NEWSLETTER_ADMIN_KEY
  const isAuthorized =
    req.headers.authorization === `Bearer ${process.env.CRON_SECRET}` ||
    req.headers['x-vercel-cron'] === '1' ||
    (req.method === 'POST' && req.body?.secret === process.env.CRON_SECRET) ||
    (process.env.NEWSLETTER_ADMIN_KEY && req.query.key === process.env.NEWSLETTER_ADMIN_KEY);

  if (!isAuthorized) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const searchConfigured = !!process.env.BRAVE_SEARCH_API_KEY;
    console.log(`[scrape] starting; search API configured: ${searchConfigured}; queries: ${SEARCH_QUERIES.length}`);

    // 1. Get existing events from GitHub
    const { events: existingEvents, sha } = await getExistingEvents();
    console.log(`[scrape] found ${existingEvents.length} existing events`);

    // 2. Web search for recent Calchaquí Valley events (with per-query diagnostics)
    const allResults = [];
    const searchStats = []; // per-query results so failures are visible
    for (let i = 0; i < SEARCH_QUERIES.length; i++) {
      const query = SEARCH_QUERIES[i];
      const { items, error } = await searchWeb(query);
      searchStats.push({
        query,
        items: items.length,
        error: error ? error.code : null,
      });
      allResults.push(...items);
      // Brave free tier is 1 query/sec — wait 1.1s between queries to stay under the limit.
      // Skip the trailing sleep after the last query to save one throttle cycle.
      if (i < SEARCH_QUERIES.length - 1) {
        await new Promise((r) => setTimeout(r, 1100));
      }
    }
    const failedQueries = searchStats.filter(s => s.error);
    console.log(`[scrape] search done: ${allResults.length} total results; ${failedQueries.length}/${SEARCH_QUERIES.length} queries failed`);
    if (failedQueries.length) {
      const errorCodes = [...new Set(failedQueries.map(f => f.error))];
      console.log(`[scrape] error codes seen: ${errorCodes.join(', ')}`);
    }

    // Deduplicate URLs
    const seenUrls = new Set();
    const uniqueResults = allResults.filter((r) => {
      if (seenUrls.has(r.link)) return false;
      seenUrls.add(r.link);
      return true;
    });

    // 3. Fetch top pages for more detail (limit to 8 pages)
    const pagesToFetch = [
      ...uniqueResults.slice(0, 6).map((r) => r.link),
      ...KNOWN_SOURCES,
    ];

    // Fetch pages in parallel — no rate limit gate here, unlike Brave.
    // Sequential was costing ~20s of wall-clock; Promise.all trims it to
    // the slowest single fetch (~3-5s).
    const pageResults = await Promise.all(
      pagesToFetch.map(async (url) => {
        const text = await fetchPageText(url);
        return { url, text };
      })
    );
    const pageTexts = pageResults.filter((p) => p.text.length > 100);
    console.log(`Fetched ${pageTexts.length} pages`);

    // 4. Use Claude to extract events
    const newEvents = await extractEvents(
      uniqueResults,
      pageTexts,
      existingEvents
    );
    console.log(`Claude extracted ${newEvents.length} new events`);

    if (newEvents.length === 0) {
      return res.status(200).json({
        message: 'No new events found',
        existing: existingEvents.length,
        searched: uniqueResults.length,
        search_configured: searchConfigured,
        search_stats: searchStats,
        pages_fetched: pageTexts.length,
      });
    }

    // 5. Deduplicate against existing
    const uniqueNewEvents = deduplicateEvents(existingEvents, newEvents);
    console.log(`${uniqueNewEvents.length} events after dedup`);

    if (uniqueNewEvents.length === 0) {
      return res.status(200).json({
        message: 'All found events already exist',
        existing: existingEvents.length,
        searched: uniqueResults.length,
        search_configured: searchConfigured,
        search_stats: searchStats,
      });
    }

    // 6. Merge, clean old events, sort by date
    const merged = [...existingEvents, ...uniqueNewEvents];
    const cleaned = cleanOldEvents(merged);
    cleaned.sort((a, b) => a.date.localeCompare(b.date));

    // 7. Commit to GitHub
    const titles = uniqueNewEvents.map((e) => e.title_en).join(', ');
    await commitEvents(
      cleaned,
      sha,
      `Auto-add events: ${titles.slice(0, 72)}`
    );
    console.log('Committed updated events.json');

    return res.status(200).json({
      message: `Added ${uniqueNewEvents.length} new event(s)`,
      added: uniqueNewEvents.map((e) => ({
        title: e.title_en,
        date: e.date,
      })),
      total: cleaned.length,
      searched: uniqueResults.length,
      search_configured: searchConfigured,
      search_stats: searchStats,
    });
  } catch (err) {
    console.error('Scrape error:', err);
    return res.status(500).json({ error: err.message });
  }
};
