/** What a visitor's earlier runs found. Choosing what to reuse is done in code, so it costs no model call. */

/** A sentence that the judge accepted, with the page that says it. */
export interface Fact {
  text: string;
  title: string;
  url: string;
  /** The question it was found for. */
  goal: string;
}

export const MEMORY_SIZE = 30;
export const RECALLED = 4;

const COMMON = new Set("about after also and are because been before being between both but can could did does for from had has have how into its itself many more most much not only other over same should some such than that the their them then there these they this those through under very was were what when where which while who whom why will with would your".split(" "));

const words = (value: string) => new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 2 && !COMMON.has(w)).map((w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w)));

/** The saved facts that share words with the new question, best first. */
export function relevantFacts(goal: string, facts: Fact[], limit = RECALLED): Fact[] {
  const asked = words(goal);
  return facts
    .map((fact) => ({ fact, shared: [...words(`${fact.goal} ${fact.text}`)].filter((w) => asked.has(w)).length }))
    .filter((x) => x.shared > 0)
    .sort((a, b) => b.shared - a.shared)
    .slice(0, limit)
    .map((x) => x.fact);
}
