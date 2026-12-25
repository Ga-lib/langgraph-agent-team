/** The workers' research tool: finds Wikipedia pages and returns the paragraphs that fit the question. */
import { within } from "./models.ts";

export interface Source {
  title: string;
  url: string;
  text: string;
}

const API = "https://en.wikipedia.org/w/api.php";
const HEADERS = { "user-agent": "Quorum/1.0 (https://github.com/Ga-lib/langgraph-agent-team; educational demo)" };

async function get(params: Record<string, string>, fetcher: typeof fetch): Promise<unknown> {
  const url = `${API}?${new URLSearchParams({ format: "json", formatversion: "2", origin: "*", ...params })}`;
  const response = await within(8000, fetcher(url, { headers: HEADERS }), "Wikipedia");
  if (!response.ok) throw new Error(`Wikipedia answered with ${response.status}.`);
  return response.json();
}

const words = (text: string) => new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).map((w) => w.replace(/(ing|ed|es|s)$/, "")));

/**
 * Keeps the introduction and the paragraphs that fit the question best, in page order.
 * A shared word counts for more when few paragraphs contain it, so "boom" beats "aircraft" on a page about aircraft.
 */
export function relevantText(page: string, question: string, limit = 2400): string {
  const wanted = words(question);
  const paragraphs = page.split(/\n+/).filter((p) => p.length > 80 && !p.startsWith("==")).map((text, index) => ({ text, index, words: words(text) }));
  const weight = new Map([...wanted].map((w) => [w, Math.log((paragraphs.length + 1) / (paragraphs.filter((p) => p.words.has(w)).length + 0.5))]));
  const ranked = paragraphs
    .map((p) => ({ ...p, score: [...weight].reduce((sum, [w, value]) => sum + (p.words.has(w) ? value : 0), 0) }))
    .sort((a, b) => b.score - a.score);
  const intro = paragraphs[0];
  const kept = intro ? [{ index: 0, text: intro.text.slice(0, 500) }] : [];
  let size = kept[0]?.text.length ?? 0;
  for (const p of ranked) {
    if (size >= limit || p.score <= 0) break;
    if (p.index === 0) continue;
    kept.push({ index: p.index, text: p.text.slice(0, limit - size) });
    size += p.text.length;
  }
  return kept.sort((x, y) => x.index - y.index).map((p) => p.text).join("\n");
}

export async function research(search: string, question: string, fetcher: typeof fetch = fetch): Promise<Source[]> {
  const found = (await get({ action: "query", list: "search", srsearch: search.slice(0, 200), srlimit: "3", srprop: "" }, fetcher)) as { query?: { search?: { title: string }[] } };
  const titles = (found.query?.search ?? []).map((s) => s.title);
  const pages = await Promise.all(
    titles.map(async (title): Promise<Source | null> => {
      const data = (await get({ action: "query", prop: "extracts", explaintext: "1", redirects: "1", titles: title }, fetcher)) as { query?: { pages?: { title: string; extract?: string }[] } };
      const page = data.query?.pages?.[0];
      if (!page?.extract) return null;
      return { title: page.title, url: `https://en.wikipedia.org/wiki/${encodeURIComponent(page.title.replaceAll(" ", "_"))}`, text: relevantText(page.extract, question) };
    }),
  );
  return pages.filter((p): p is Source => p !== null && p.text !== "");
}
