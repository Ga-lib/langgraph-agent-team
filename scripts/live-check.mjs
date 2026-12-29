// Runs failure scenarios on the live site and checks that the team recovers as promised.
// Usage: node scripts/live-check.mjs https://quorum.xahangalib19.workers.dev lost,crash
const [base, chosen = "lost"] = process.argv.slice(2);
const goals = { none: "Why did the Concorde stop flying?", blip: "How did the Great Barrier Reef form?", model: "Why did the Titanic sink so quickly?", lost: "Why did the Concorde stop flying?", bad: "Why was the Suez Canal so important?", misread: "Why did the Concorde stop flying?", crash: "How did coffee spread around the world?", majority: "Why did the Roman Empire fall?", unsure: "Who built the Concorde?" };
const expected = { none: ["complete"], blip: ["complete"], model: ["complete"], lost: ["partial"], bad: ["complete"], misread: ["complete"], crash: ["complete"], majority: ["stopped"], unsure: ["complete"] };
// Each visitor is told apart by a cookie, so memory carries from one run here to the next.
let cookie = "";
let failed = 0;

for (const [i, scenario] of chosen.split(",").entries()) {
  if (i) await new Promise((r) => setTimeout(r, 13_000)); // The site allows five runs per minute.
  const response = await fetch(`${base}/api/runs`, { method: "POST", headers: { cookie }, body: JSON.stringify({ goal: goals[scenario], scenario }) });
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  const events = (await response.text()).trim().split("\n").map((l) => JSON.parse(l));
  // A paused run is approved here, as a person would on the page.
  if (events.some(([, e]) => e.type === "draft")) {
    console.log("paused:", events.find(([, e]) => e.type === "draft")[1].why.join(" "));
    const decided = await fetch(`${base}/api/runs/${response.headers.get("x-run-id")}/decision`, { method: "POST", headers: { cookie }, body: JSON.stringify({ action: "approve" }) });
    if (!decided.ok) throw new Error(`${decided.status} ${await decided.text()}`);
    events.push(...(await decided.json()).events);
  }
  const all = (type) => events.map(([, e]) => e).filter((e) => e.type === type);
  const report = all("report")[0]?.report;
  const tries = all("attempt").filter((a) => a.state !== "start").map((a) => `${a.agent}${a.worker ?? ""} ${a.model} ${a.state}${a.error ? ` (${a.error})` : ""}`);
  console.log(`\n== ${scenario}: ${report?.outcome ?? "no report"} after ${(events.at(-1)[0] / 1000).toFixed(1)} s. ${response.headers.get("x-run-id")}`);
  for (const s of all("stats")) console.log(`time ${(s.ms / 1000).toFixed(1)} s, ${s.calls} model calls`);
  console.log(tries.join("\n"));
  for (const e of all("memory")) console.log(`memory offered: ${e.facts.length}, used: ${report?.used?.length ?? 0}`);
  for (const r of all("reviews")) for (const v of r.reviews) {
    console.log(`round ${v.round} part ${v.id}: ${v.verdict} ${v.score} ${v.reason}`);
    for (const d of v.dropped ?? []) console.log(`  struck out: ${d.text} (${d.why})`);
  }
  for (const e of [...all("crash"), ...all("resume"), ...all("fatal")]) console.log(JSON.stringify(e));
  console.log(report?.sentences.map((s) => `${s.text} [${s.sources}]`).join(" "), report?.gaps.length ? `\nMissing: ${report.gaps.join(" ")}` : "");
  console.log(`::group::Events\nRUN ${JSON.stringify({ scenario, goal: goals[scenario], at: new Date().toISOString(), events })}\n::endgroup::`);
  if (!expected[scenario].includes(report?.outcome)) failed++;
}
if (failed) { console.log(`${failed} runs did not end as expected.`); process.exitCode = 1; }
