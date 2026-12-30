# Quorum

[![Quorum checks](https://github.com/Ga-lib/langgraph-agent-team/actions/workflows/checks.yml/badge.svg)](https://github.com/Ga-lib/langgraph-agent-team/actions/workflows/checks.yml)

A multi-agent pipeline in LangGraph. One agent plans, three research at the same time and one judges their work. It remembers checked facts for each visitor and asks a person when the judge is unsure. You can break an agent on purpose and watch the team recover.

**Live:** <https://quorum.xahangalib19.workers.dev> (no sign-up)

<img src="docs/screenshot.png" width="360" alt="Phone screen of a live run: 28.7 seconds, 9 model calls, 6 sources and a timeline of the agents">

## What happens when an agent fails

| You break | What the team does | Result |
| --- | --- | --- |
| One call | Waits, then asks the same model again | Full answer |
| The main model | After two failed calls, a backup model from another family takes over | Full answer |
| One agent | Turns the failure into a normal result, so the other two agents' work is kept | Answer that names the missing part |
| One agent's honesty | The judge rejects findings without a source. Only that part is done again, once | Corrected answer |
| A source (misread) | The judge reads the cited text and strikes out what it does not say. Only that part is done again, once | Corrected answer |
| The server | A new process loads the last LangGraph checkpoint and repeats nothing | Full answer |
| The judge's certainty | Pauses at the checkpoint until a person approves, edits or rejects the draft | The person decides |
| Two agents | Stops, because one third of the research is not enough | No answer, and the reason |

Failures are thrown at the same points where real ones happen ([`src/faults.ts`](src/faults.ts)), so the recovery code cannot tell the difference. Real failures go down the same path. In testing, a model sometimes returned broken JSON and the retry fixed it.

## Memory

After a run, one checked fact from each accepted part is saved. A later question that shares words with a saved fact is offered up to four of them, and the page shows which ones the writer used, with their source.

- Each visitor has a separate store, found by a random id in an `HttpOnly` cookie. There are no accounts and nothing else about the visitor is kept.
- Someone who opens your shared run link does not see which facts came from your memory or were saved to it. The answer itself is shared, including anything the writer took from a saved fact.
- A store keeps the newest 30 facts and is deleted 30 days after its last new fact. **Forget all** on the page deletes it at once.
- Choosing what to recall is done in code, so it costs no model call.

## When the judge is unsure

The run pauses with a draft when an accepted part was borderline (3 of 5), the judge said it was not sure, or it skipped a finding. LangGraph stops before the `approve` step, so the state waits in the checkpoint. **Approve** publishes the draft, **edit** publishes your text (changed sentences lose their source numbers) and **reject** publishes nothing. Nothing is researched or written again, and only the person who started the run can decide, once. Answers that were edited or rejected are not saved to memory.

To see it at will, choose **The judge is unsure** before a run.

## One agent or a team?

20 questions with known answers, run on the live site on 30 December 2026. Both sides used the same main model and the same Wikipedia search.

| | One agent | Agent team |
| --- | --- | --- |
| Right answers | 20 of 20 | 20 of 20 |
| Time per question | **5.2 s** | 20.8 s |
| Model calls per question | **2.3** | 6.3 |

**A draw on accuracy, and the single agent was four times faster.** These questions are simple facts, and one agent with one search is enough for them. The team splits a question into three parts, which adds calls and time without a better score here.

- Times are averages. A few slow answers raise them: the middle values are 3.0 s for one agent and 18.9 s for the team.
- An answer counts as right when it contains the key words. This is lenient, and two answers that passed are weak. The single agent did not say outright which planet is largest, and the team wrote that Bangladesh declared independence from "East Pakistan" instead of Pakistan.
- An earlier run on 29 December gave the team 17 of 20. Two of its misses came from a bug in the source check, which is now fixed. The third named the companies that built the Concorde instead of the countries.
- 20 questions is a small set, and each was asked once.

The test says nothing about broad "why" questions or about recovery from failures, which is what the team is built for.

The live results are at [`/api/eval`](https://quorum.xahangalib19.workers.dev/api/eval), and the questions are in [`src/evaluation.ts`](src/evaluation.ts).

## The graph

```mermaid
flowchart LR
  S((Question)) --> P[plan]
  P -->|Send| W1[worker 1]
  P -->|Send| W2[worker 2]
  P -->|Send| W3[worker 3]
  WIKI[(Wikipedia)] -.-> W1 & W2 & W3
  W1 --> C[number check<br>in code]
  W2 --> C
  W3 --> C
  C --> J[judge reads<br>the cited text]
  J -->|weak work, once| W2
  J -->|two or more accepted| R[write]
  J -->|fewer than two| X[stop]
  M[(visitor's memory)] -.-> R
  R -->|judge unsure| H[approve<br>waits for a person]
  R -->|sure| D((Answer))
  H --> D
```

- **Parallel work** uses LangGraph's `Send`. The workers write to the same list, and a reducer joins their results.
- **Workers never throw for a normal failure.** In LangGraph, one error in a parallel step fails the whole step. Returning the failure as data keeps the other two results.
- **Checkpoints** go into the run's own SQLite database through a small custom saver ([`src/checkpoints.ts`](src/checkpoints.ts)). After a crash, the graph is built again and continues from there.
- **The judge uses a different model family** from the workers and reads the text that each finding cites. Findings that the text does not support are struck out, and the writer never sees them.
- **Code checks first.** A missing source, or a number that is not in the cited text, is caught before a model is asked.
- **Every run shows** its time, its number of model calls and links to its sources.
- **Research is real.** Each worker searches Wikipedia, picks the paragraphs that fit its question and must name a source for each finding.

| File | Purpose |
| --- | --- |
| `src/team.ts` | The graph, the agents and the recovery steps |
| `src/check.ts` | The number check |
| `src/memory.ts` | Choosing which saved facts fit a question |
| `src/single.ts`, `src/evaluation.ts` | The single agent, the questions and the scoring |
| `src/faults.ts` | The failures you can switch on |
| `src/checkpoints.ts` | LangGraph checkpoints in SQLite |
| `src/wikipedia.ts` | The research tool |
| `src/run.ts` | One Durable Object per run: streams and saves events |
| `public/` | Interface in plain HTML, CSS and JavaScript |

## Run it

```bash
npm install
npm test           # every failure scenario with stand-in models, free and offline
npm run dev        # needs a free Cloudflare account for the models
npm run deploy
```

It runs on the free Cloudflare Workers plan with Gemma 4 and GPT-OSS. The site starts at most 20 live runs per day. Saved runs always play.

## Limits

- The judge is a small model and can be wrong both ways. It has struck out findings that were fine, and it can let a wrong one pass.
- The judge checks findings, not the final sentences. The writer can still word a fact badly.
- On the last try, a finding that the judge did not check is dropped, so a part can be lost.
- Live runs take about 20 to 60 seconds. A model call that is slower than its time limit is tried again.
- The free plan has a daily model allowance. The site starts at most 20 live runs per day.
- The crash is an exception inside the graph and not a killed machine. The recovery is the same: a new graph and the saved checkpoint.
- Wikipedia is the only source, and only in English.
- Memory matches words, not meaning, so it can offer a fact that does not help or miss one that would.
- Memory belongs to one browser. Clearing cookies loses it.
- A paused run waits for up to a week and is then deleted.
- The evaluation runs without memory and without pauses.

## License

Code: [MIT](LICENSE). Research text comes from Wikipedia, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
