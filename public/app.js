const $ = (id) => document.getElementById(id);

/** Builds an element. Text always goes in as text, so model output can never run as code. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined));
  return node;
}
function s(tag, props = {}, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(props)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

const SCENARIOS = {
  none: ["Nothing breaks", "The normal path: plan, research at the same time, judge, write."],
  blip: ["One call fails", "Worker 2's first call fails. It waits and tries again."],
  model: ["The main model is down", "The main model does not answer Worker 2. After two tries, the backup model takes over."],
  lost: ["One agent is lost", "Worker 2 fails on every try. The team carries on with two of three and says what is missing."],
  bad: ["One agent makes things up", "Worker 2 returns confident sentences without a source. The judge sends them back."],
  misread: ["A source is misread", "Worker 2 names real sources for things they do not say. The judge reads the sources and rejects them."],
  crash: ["The server crashes", "The process stops just before the judge starts. A new one continues from the last checkpoint."],
  majority: ["Two agents are lost", "Only one of three parts is left. The team refuses to answer."],
  unsure: ["The judge is unsure", "The run pauses with a draft. You approve, edit or reject it, and it continues from the checkpoint."],
};
const ROWS = ["Planner", "Worker 1", "Worker 2", "Worker 3", "Judge", "Writer"];
const rowOf = (e) => ({ planner: 0, judge: 4, writer: 5 })[e.agent] ?? e.worker;

// ---- One run on screen ----

let run = null;

function fresh(goal, scenario) {
  return { goal, scenario, tasks: [], calls: [], cuts: [], results: {}, reviews: {}, dropped: {}, marks: [], sources: {}, calls_total: null, ms: null, report: null, draft: null, why: [], recalled: [], learned: [], fatal: null, log: [], end: 0, live: false, id: null, mine: false, deciding: false, problem: "" };
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const who = (e) => ROWS[rowOf(e)];
const modelName = (m) => (m === "backup" ? "the backup model" : "the main model");
// The judge asks the models in the opposite order, so that it does not review its own family's work.
const isSpare = (call) => (call.agent === "judge" ? call.model === "main" : call.model === "backup");

function apply(at, e) {
  const note = (text, bad = false) => run.log.push({ at, text, bad });
  run.end = Math.max(run.end, at);
  if (e.type === "plan") { run.tasks = e.tasks; note(`Planner split the question into: ${e.tasks.map((t) => t.title).join(", ")}.`); }
  if (e.type === "sources") { run.sources[e.worker] = e.titles; note(e.titles.length ? `Worker ${e.worker} found ${e.titles.join(", ")}.` : `Worker ${e.worker} found no pages.`, !e.titles.length); }
  if (e.type === "attempt") {
    if (e.state === "start") run.calls.push({ ...e, row: rowOf(e), from: at, to: null });
    else {
      const call = run.calls.findLast((c) => c.row === rowOf(e) && c.to === null);
      if (call) Object.assign(call, { to: at, state: e.state });
      if (e.state === "error") note(`${who(e)}, try ${e.attempt} with ${modelName(e.model)} failed: ${e.error}`, true);
      else if (e.attempt > 1) note(`${who(e)} succeeded on try ${e.attempt} with ${modelName(e.model)}.`);
    }
  }
  if (e.type === "result") { run.results[e.result.id] = e.result; note(e.result.status === "failed" ? `Worker ${e.result.id} gave up after three tries.` : `Worker ${e.result.id} delivered ${e.result.findings.length} findings${e.result.round > 1 ? " in the second round" : ""}.`, e.result.status === "failed"); }
  if (e.type === "reviews") for (const r of e.reviews) { run.reviews[r.id] = r; run.marks.push({ at, row: r.id, verdict: r.verdict }); note(`Judge on part ${r.id}: ${r.verdict}${r.score ? `, ${r.score} of 5` : ""}. ${r.reason}`, r.verdict !== "accepted"); for (const d of r.dropped ?? []) { (run.dropped[r.id] ??= []).push(d); note(`Judge struck out a finding of part ${r.id}. ${d.why}`, true); } }
  if (e.type === "stats") { run.calls_total = e.calls; run.ms = e.ms; }
  if (e.type === "crash") { run.cuts.push({ at, text: "Crash" }); for (const c of run.calls) if (c.to === null) Object.assign(c, { to: at, state: "error" }); note(`The run crashed: ${e.error}`, true); }
  if (e.type === "resume") { run.cuts.push({ at, text: "Resumed", back: true }); note(`A new process loaded the checkpoint and kept ${e.kept} finished results.`); }
  if (e.type === "memory") { run.recalled = e.facts; note(`${e.facts.length} saved facts from your earlier runs fit this question.`); }
  if (e.type === "learned") { run.learned = e.facts; note(`Saved ${e.facts.length} facts to your memory.`); }
  if (e.type === "draft") { run.draft = e.report; run.why = e.why; note(`The judge was unsure, so the run paused. ${e.why.join(" ")}`); }
  if (e.type === "report") {
    run.report = e.report;
    if (e.report.human) note({ approved: "A person approved the answer.", edited: "A person edited the answer.", rejected: "A person rejected the answer." }[e.report.human], e.report.human === "rejected");
    else note({ complete: "The writer finished the answer.", partial: "The writer finished the answer and named what is missing.", stopped: "Fewer than two results were usable, so no answer was written." }[e.report.outcome], e.report.outcome === "stopped");
  }
  if (e.type === "fatal") { run.fatal = e.error; note(e.error, true); }
}

function status() {
  if (run.fatal) return `The run stopped. ${run.fatal}`;
  if (run.report) return { complete: `Answered in ${seconds(run.end)}, with all three parts`, partial: `Answered in ${seconds(run.end)}, with ${3 - run.report.gaps.length} of 3 parts`, stopped: "Stopped on purpose: too much was missing", rejected: "Rejected by a person" }[run.report.outcome];
  if (run.draft) return run.mine ? "Paused for your decision" : "Paused for a person to decide";
  if (run.cuts.at(-1)?.text === "Crash") return "Crashed. Starting again from the checkpoint";
  const busy = run.calls.filter((c) => c.to === null);
  if (busy.some((c) => c.row === 5)) return "Writing the answer";
  if (busy.some((c) => c.row === 4)) return "The judge is reading";
  if (busy.some((c) => c.row > 0)) return Object.keys(run.reviews).length ? "Doing the rejected part again" : "Three workers are researching";
  return run.tasks.length ? "Handing over the work" : "Planning";
}

function drawTimeline(now) {
  const narrow = innerWidth < 640;
  const [W, left, right, rowH, top] = narrow ? [480, 84, 12, 40, 34] : [1200, 130, 110, 46, 40];
  const end = Math.max(now, run.end, 4000);
  const x = (t) => left + (t / end) * (W - left - right);
  const H = top + ROWS.length * rowH + 34;
  const chart = s("svg", { viewBox: `0 0 ${W} ${H}`, "aria-hidden": "true" });
  const defs = s("defs");
  const hatch = s("pattern", { id: "hatch", width: 7, height: 7, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
  hatch.append(s("rect", { class: "hatch-bg", width: 7, height: 7 }), s("line", { class: "hatch", x1: 0, y1: 0, x2: 0, y2: 7 }));
  defs.append(hatch);
  chart.append(defs);
  ROWS.forEach((name, i) => {
    const y = top + i * rowH;
    chart.append(s("line", { class: "row-line", x1: 0, x2: W, y1: y + rowH, y2: y + rowH }), s("text", { class: "row-name", x: narrow ? 6 : 16, y: y + rowH / 2 + 5 }, name));
  });
  const step = [1000, 2000, 5000, 10000, 20000, 30000].find((v) => end / v <= (narrow ? 5 : 10)) ?? 60000;
  for (let t = 0; t <= end; t += step) chart.append(s("text", { class: "tick", x: x(t), y: H - 12, "text-anchor": "middle" }, `${t / 1000} s`));
  for (const c of run.calls) {
    const kind = c.to === null ? "live" : c.state === "error" ? "error" : isSpare(c) ? "backup" : "";
    chart.append(s("rect", { class: `call ${kind}`, x: x(c.from), y: top + c.row * rowH + 11, width: Math.max(x(c.to ?? Math.max(now, c.from)) - x(c.from), kind === "error" ? 9 : 4), height: rowH - 22 }));
  }
  // Only the last verdict of a row gets a label, so labels never overlap.
  for (const m of run.marks.filter((m, i, all) => !all.slice(i + 1).some((n) => n.row === m.row))) {
    const last = Math.max(...run.calls.filter((c) => c.row === m.row && c.to).map((c) => c.to), 0);
    if (!narrow) chart.append(s("text", { class: `verdict ${m.verdict}`, x: x(last) + 20, y: top + m.row * rowH + rowH / 2 + 5 }, { accepted: "Accepted", rejected: "Rejected", missing: "Missing" }[m.verdict]));
  }
  run.cuts.forEach((c) => chart.append(s("line", { class: `cut ${c.back ? "back" : ""}`, x1: x(c.at), x2: x(c.at), y1: 26, y2: H - 28 }), s("text", { class: `cut-name ${c.back ? "back" : ""}`, x: x(c.at) + (c.back ? 5 : -5), y: 20, "text-anchor": c.back ? "start" : "end" }, c.text)));
  $("timeline").replaceChildren(chart);
}

function taskCard(task) {
  const result = run.results[task.id];
  const review = run.reviews[task.id];
  const verdict = review ? { accepted: `Accepted, ${review.score} of 5. ${review.reason}`, rejected: `Rejected. ${review.reason}`, missing: review.reason }[review.verdict] : null;
  return h("article", { className: `task ${review?.verdict ?? ""}` }, h("h3", {}, task.title), h("p", { className: "q" }, task.question),
    verdict ? h("p", { className: "review" }, verdict) : null,
    run.dropped[task.id] ? h("ul", { className: "dropped" }, run.dropped[task.id].map((d) => h("li", {}, h("s", {}, d.text), h("small", {}, ` Struck out. ${d.why}`)))) : null,
    result?.findings.length ? h("ul", {}, result.findings.filter((f) => !run.dropped[task.id]?.some((d) => d.text === f.text)).map((f) => h("li", {}, f.text, " ", f.sources.map((n, i) => [i ? ", " : "(", h("a", { href: result.sources[n - 1].url, target: "_blank", rel: "noopener" }, result.sources[n - 1].title)]), f.sources.length ? ")" : h("strong", {}, "No source.")))) : result || review ? null : h("p", { className: "none" }, run.sources[task.id]?.length ? `Reading ${run.sources[task.id].join(", ")}` : "Waiting for a result"));
}

const answerText = (r) => r.sentences.flatMap((x) => [x.text, x.sources.length ? h("sup", {}, x.sources.map((n) => h("a", { href: r.sources[n - 1].url, target: "_blank", rel: "noopener", ariaLabel: `Source ${n}` }, String(n)))) : null, " "]);

/** The draft of a paused run. Only the person who started it gets the buttons. */
function reviewBlock() {
  const draft = run.draft;
  const why = h("p", { className: "hint" }, `The judge was unsure. ${run.why.join(" ")}`);
  if (!run.mine || !run.id) return h("div", { className: "review-box" }, h("h2", {}, "Waiting for a decision"), h("p", {}, answerText(draft)), why);
  const box = h("textarea", { id: "edit", rows: 8, maxLength: 3000, value: draft.sentences.map((x) => x.text).join(" ") });
  const button = (action, label, look) => h("button", { type: "button", className: look, disabled: run.deciding, onclick: () => decide(action, box.value) }, label);
  return h("div", { className: "review-box" }, h("h2", {}, "Check this answer"), why, h("p", {}, answerText(draft)),
    h("ol", { className: "links" }, draft.sources.map((x) => h("li", {}, link(x.url, x.title)))),
    h("label", { htmlFor: "edit" }, "To change the answer, edit it here"), box,
    h("div", { className: "choices" }, button("approve", "Approve", "go"), button("edit", "Publish my edit", "other"), button("reject", "Reject", "other")),
    run.problem ? h("p", { className: "gap", role: "alert" }, run.problem) : null);
}

function memoryBlock() {
  const used = run.report?.used ?? run.draft?.used ?? [];
  return [
    run.recalled.length ? h("div", { className: "recalled" }, h("h3", {}, `From your memory: ${run.recalled.length} offered${run.report || run.draft ? `, ${used.length} used` : ""}`),
      h("ul", {}, run.recalled.map((f) => h("li", { className: used.includes(f.text) ? "used" : "" }, used.includes(f.text) ? h("strong", {}, "Used. ") : null, f.text, " ", h("small", {}, "(", link(f.url, f.title), `, from "${f.goal}")`))))) : null,
  ];
}

function reportBlock() {
  const r = run.report;
  if (!r) return run.draft ? [reviewBlock()] : [];
  if (r.outcome === "rejected") return [h("div", { className: "answer stopped" }, h("div", {}, h("h2", {}, "No answer"), h("p", { className: "text" }, "A person read the draft and rejected it.")))];
  if (r.outcome === "stopped") return [h("div", { className: "answer stopped" }, h("div", {}, h("h2", {}, "No answer, on purpose"), h("p", { className: "text" }, `Only ${3 - r.gaps.length} of 3 parts could be used. An answer from so little research could look complete and be wrong, so the team stopped.`), h("p", { className: "gap" }, `Missing: ${r.gaps.join(" ")}`)))];
  return [h("div", { className: "answer" },
    h("div", {}, h("h2", {}, run.goal), h("p", { className: "text" }, answerText(r)),
      r.human ? h("p", { className: "gap" }, r.human === "approved" ? "Approved by a person." : "Edited by a person. Changed sentences have no source numbers.") : null,
      r.gaps.length ? h("p", { className: "gap" }, h("strong", {}, "Not covered: "), r.gaps.join(" ")) : null),
    h("ol", { ariaLabel: "Sources" }, r.sources.map((x) => h("li", {}, h("a", { href: x.url, target: "_blank", rel: "noopener" }, x.title)))))];
}

/** Time, model calls and every page that was read. Runs saved before these were counted show the worker, judge and writer tries. */
function drawStats() {
  const pages = new Map();
  for (const x of [...Object.values(run.results).flatMap((r) => r.sources), ...(run.report?.sources ?? [])]) pages.set(x.url, x.title);
  const facts = [["Time", seconds(run.ms ?? run.end)], ["Model calls", String(run.calls_total ?? run.calls.length)], ["Sources", String(pages.size)]];
  $("stats").hidden = !run.calls.length;
  $("stats").replaceChildren(...facts.map(([name, value]) => h("div", {}, h("dt", {}, name), h("dd", {}, value))));
  const open = $("used").querySelector("details")?.open ?? false;
  $("used").replaceChildren(...(pages.size ? [h("details", { open }, h("summary", {}, "Source links"), h("ul", { className: "links" }, [...pages].map(([url, title]) => h("li", {}, link(url, title)))))] : []));
}

const link = (url, title) => h("a", { href: url, target: "_blank", rel: "noopener" }, title);

function drawAll(now = run.end) {
  drawStats();
  const text = status();
  if ($("status").textContent !== text) $("status").textContent = text;
  drawTimeline(now);
  $("timeline").ariaLabel = `Timeline. ${run.log.map((l) => l.text).join(" ")}`;
  $("log").replaceChildren(...run.log.map((l) => h("li", { className: l.bad ? "bad" : "" }, `${seconds(l.at)}: ${l.text}`)));
  $("tasks").replaceChildren(...run.tasks.map(taskCard));
  $("recalled").replaceChildren(...memoryBlock().filter(Boolean));
  $("report").replaceChildren(...reportBlock());
}

// ---- Memory and decisions ----

async function showMemory() {
  const response = await fetch("/api/memory").catch(() => null);
  if (!response?.ok) return $("memory-body").replaceChildren(h("p", { className: "hint" }, "Your memory could not be loaded."));
  const { facts } = await response.json();
  const open = $("memory-body").querySelector("details")?.open ?? false;
  $("memory-body").replaceChildren(...(facts.length
    ? [h("details", { open }, h("summary", {}, `${facts.length} saved ${facts.length === 1 ? "fact" : "facts"}`), h("ul", { className: "links" }, facts.map((f) => h("li", {}, f.text, " ", h("small", {}, "(", link(f.url, f.title), ")"))))),
      h("button", { type: "button", className: "plain", onclick: async () => { await fetch("/api/memory", { method: "DELETE" }).catch(() => null); showMemory(); } }, "Forget all")]
    : [h("p", { className: "hint" }, "Nothing saved yet. Run a question and its checked facts appear here.")]));
}

async function decide(action, text) {
  const mine = ticket;
  const here = run;
  here.deciding = true;
  here.problem = "";
  for (const b of document.querySelectorAll(".choices button")) b.disabled = true;
  try {
    const response = await fetch(`/api/runs/${here.id}/decision`, { method: "POST", body: JSON.stringify({ action, ...(action === "edit" ? { text } : {}) }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    if (mine !== ticket) return;
    for (const [at, event] of data.events) { current.events.push([at, event]); apply(at, event); }
    drawAll();
    showMemory();
  } catch (error) {
    // Only the message and the buttons change, so the person's edit is not lost.
    here.deciding = false;
    here.problem = error.message;
    for (const b of document.querySelectorAll(".choices button")) b.disabled = false;
    if (mine === ticket) $("about").textContent = error.message;
  }
}

// ---- The evaluation ----

function evalTable({ single, team }) {
  const rows = [["Right answers", (x) => `${x.right} of ${x.asked}`], ["Time per question", (x) => `${x.seconds} s`], ["Model calls per question", (x) => String(x.calls)]];
  return h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, ""), h("th", { scope: "col" }, "One agent"), h("th", { scope: "col" }, "Agent team"))),
    h("tbody", {}, rows.map(([name, value]) => h("tr", {}, h("th", { scope: "row" }, name), h("td", {}, value(single)), h("td", {}, value(team))))));
}

function evalQuestion(data, q, n) {
  const mine = data.rows.filter((r) => r.n === n).sort((a, b) => a.mode.localeCompare(b.mode));
  if (!mine.length) return null;
  const mark = (mode) => { const r = mine.find((x) => x.mode === mode); return r ? (r.right ? "right" : "wrong") : "not asked yet"; };
  return h("details", {}, h("summary", {}, `${n + 1}. ${q.ask}`, h("small", {}, ` One agent: ${mark("single")}. Team: ${mark("team")}.`)),
    h("p", {}, h("strong", {}, "Known answer: "), q.answer),
    mine.map((r) => h("div", { className: r.right ? "try right" : "try wrong" }, h("p", {}, h("strong", {}, `${r.mode === "team" ? "Team" : "One agent"}, ${seconds(r.ms)}, ${r.calls} calls: `), r.answer), h("p", { className: "hint" }, r.sources.flatMap((x, i) => [i ? ", " : "", link(x.url, x.title)])))));
}

async function showEval(method = "GET") {
  let data;
  try {
    const response = await fetch("/api/eval", { method });
    data = await response.json();
    if (!response.ok) throw new Error(data.error);
  } catch (error) {
    $("eval-body").replaceChildren(h("p", { className: "hint" }, `The results could not be loaded. ${error.message}`), h("button", { type: "button", className: "plain", onclick: () => showEval() }, "Try again"));
    return;
  }
  const note = {
    idle: "Not run yet. It takes about 10 minutes and runs on the server, so you can leave the page.",
    running: `Running: ${data.done} of ${data.total} answers so far.`,
    stopped: `Paused at ${data.done} of ${data.total}: today's free model allowance is used up.`,
    done: `Run on ${new Date(data.finished).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}. An answer is right only if it has every part of the known answer.`,
  }[data.status];
  const open = [...$("eval-body").querySelectorAll("details")].map((d) => d.open);
  $("eval-body").replaceChildren(...[h("p", { className: "note" }, note),
    data.status === "idle" || data.status === "stopped" ? h("button", { type: "button", className: "go", onclick: () => showEval("POST") }, data.status === "idle" ? "Run the evaluation" : "Continue the evaluation") : null,
    data.done ? evalTable(data.summary) : null, ...data.questions.map((q, n) => evalQuestion(data, q, n))].filter(Boolean));
  [...$("eval-body").querySelectorAll("details")].forEach((d, i) => (d.open = open[i] ?? false));
  if (data.status === "running") setTimeout(showEval, 10_000);
}

// ---- Playing saved runs and running live ----

let ticket = 0; // A new run or replay cancels the one before it.
let saved = {};
let current = null; // The events on screen, for "Play again".
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;

function buttons(id) {
  $("replay").hidden = !current?.events.length;
  $("share").hidden = !id;
  $("share").textContent = "Copy link";
}

function show(data, about, id = null) {
  ticket++;
  current = { ...data, id };
  run = fresh(data.goal, data.scenario);
  Object.assign(run, { id, mine: Boolean(data.mine) });
  for (const [at, event] of data.events) apply(at, event);
  $("about").textContent = about;
  buttons(id);
  drawAll();
}

async function play(data) {
  const mine = ++ticket;
  run = fresh(data.goal, data.scenario);
  Object.assign(run, { id: data.id, mine: Boolean(data.mine) });
  const start = performance.now();
  let next = 0;
  const speed = calm ? Infinity : 1.5;
  while (next < data.events.length) {
    const now = (performance.now() - start) * speed;
    let changed = false;
    while (next < data.events.length && data.events[next][0] <= now) { apply(...data.events[next++]); changed = true; }
    if (mine !== ticket) return;
    if (changed) drawAll(now);
    else drawTimeline(now);
    await new Promise(requestAnimationFrame);
  }
  if (mine === ticket) drawAll();
}

async function live(goal, scenario) {
  const mine = ++ticket;
  run = fresh(goal, scenario);
  run.mine = true;
  current = { goal, scenario, events: [], mine: true };
  $("about").textContent = "Running live.";
  $("start").disabled = true;
  buttons(null);
  drawAll(0);
  if ($("run").getBoundingClientRect().top > innerHeight * 0.6) $("run").scrollIntoView();
  const start = performance.now();
  let offset = 0;
  let running = true;
  (function tick() { if (running && mine === ticket) { drawTimeline(performance.now() - start - offset); requestAnimationFrame(tick); } })();
  try {
    const response = await fetch("/api/runs", { method: "POST", body: JSON.stringify({ goal, scenario }) });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? "Something went wrong. Please try again.");
    const id = response.headers.get("x-run-id");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (rest + value).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        const [at, event] = JSON.parse(line);
        offset = performance.now() - start - at; // The server's clock is the one that counts.
        current.events.push([at, event]);
        if (mine === ticket) apply(at, event);
      }
      if (mine === ticket) drawAll();
    }
    if (!run.report && !run.draft && !run.fatal && mine === ticket) throw new Error("The connection closed before the team finished.");
    if (mine === ticket) {
      current.id = run.id = id;
      $("about").textContent = "This run was live. Its link works for a week.";
      buttons(id);
      // A paused run stays reachable after a reload.
      if (run.draft && !run.report) history.replaceState(null, "", `/?run=${id}`);
      drawAll();
    }
    showMemory();
  } catch (error) {
    if (mine === ticket) { run.fatal = error.message; if (!run.calls.length) { $("status").textContent = "The run did not start"; $("about").textContent = error.message; } else drawAll(); }
  } finally {
    running = false;
    $("start").disabled = false;
  }
}

function choose(scenario) {
  $("hint").textContent = SCENARIOS[scenario][1];
  if (saved[scenario]) return show(saved[scenario], "A saved run of this failure. Press Run it live for a new one.");
  ticket++;
  current = null;
  run = fresh($("goal").value, scenario);
  drawAll();
  buttons(null);
  $("status").textContent = "Ready";
  $("about").textContent = "There is no saved run of this yet. Press Run it live to see it.";
}

$("scenarios").append(...Object.entries(SCENARIOS).map(([key, [name]]) => h("label", {}, h("input", { type: "radio", name: "scenario", value: key, checked: key === "lost", onchange: () => choose(key) }), name)));
$("hint").textContent = SCENARIOS.lost[1];
$("form").addEventListener("submit", (e) => { e.preventDefault(); live($("goal").value.trim(), new FormData(e.target).get("scenario")); });
$("replay").addEventListener("click", () => play(current));
$("share").addEventListener("click", async () => {
  const link = `${location.origin}/?run=${current.id}`;
  try { await navigator.clipboard.writeText(link); $("share").textContent = "Copied"; } catch { prompt("Copy this link", link); }
});
addEventListener("resize", () => run && drawTimeline(run.end));
showEval();
// Asked first, so that the visitor has an id before anything else.
await showMemory();

const shared = new URLSearchParams(location.search).get("run");
saved = await fetch("/data/runs.json").then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
if (shared) {
  try {
    const response = await fetch(`/api/runs/${encodeURIComponent(shared)}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    $("goal").value = data.goal;
    document.querySelector(`input[value="${CSS.escape(data.scenario)}"]`).checked = true;
    $("hint").textContent = SCENARIOS[data.scenario][1];
    show(data, `A shared run from ${new Date(data.at).toLocaleDateString("en-GB", { day: "numeric", month: "long" })}.`, shared);
  } catch (error) { $("status").textContent = "This run could not be opened"; $("about").textContent = error.message; }
} else if (saved.lost) choose("lost");
else { $("status").textContent = "Ready"; $("about").textContent = "Choose what should go wrong, then press Run it live."; }
