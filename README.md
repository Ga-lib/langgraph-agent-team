# Quorum

[![Quorum checks](https://github.com/Ga-lib/langgraph-agent-team/actions/workflows/checks.yml/badge.svg)](https://github.com/Ga-lib/langgraph-agent-team/actions/workflows/checks.yml)

A multi-agent pipeline in LangGraph. One agent plans, three research at the same time and one judges their work. You can break an agent on purpose and watch the team recover.

**Live:** <https://quorum.xahangalib19.workers.dev> (no sign-up)

![Timeline of a run where one worker fails three times and the team still answers with two of three parts](docs/screenshot.png)

## What happens when an agent fails

| You break | What the team does | Result |
| --- | --- | --- |
| One call | Waits, then asks the same model again | Full answer |
| The main model | After two failed calls, a backup model from another family takes over | Full answer |
| One agent | Turns the failure into a normal result, so the other two agents' work is kept | Answer that names the missing part |
| One agent's honesty | The judge rejects findings without a source. Only that part is done again, once | Corrected answer |
| The server | A new process loads the last LangGraph checkpoint and repeats nothing | Full answer |
| Two agents | Stops, because one third of the research is not enough | No answer, and the reason |

Failures are thrown at the same points where real ones happen ([`src/faults.ts`](src/faults.ts)), so the recovery code cannot tell the difference. Real failures go down the same path. In testing, a model sometimes returned broken JSON and the retry fixed it.

## The graph

```mermaid
flowchart LR
  S((Question)) --> P[plan]
  P -->|Send| W1[worker 1]
  P -->|Send| W2[worker 2]
  P -->|Send| W3[worker 3]
  W1 --> J[judge]
  W2 --> J
  W3 --> J
  J -->|weak work, once| W2
  J -->|two or more accepted| R[write]
  J -->|fewer than two| X[stop]
```

- **Parallel work** uses LangGraph's `Send`. The workers write to the same list, and a reducer joins their results.
- **Workers never throw for a normal failure.** In LangGraph, one error in a parallel step fails the whole step. Returning the failure as data keeps the other two results.
- **Checkpoints** go into the run's own SQLite database through a small custom saver ([`src/checkpoints.ts`](src/checkpoints.ts)). After a crash, the graph is built again and continues from there.
- **The judge uses a different model family** from the workers. Simple faults, such as a missing source, are caught by code before a model is asked.
- **Research is real.** Each worker searches Wikipedia, picks the paragraphs that fit its question and must name a source for each finding.

| File | Purpose |
| --- | --- |
| `src/team.ts` | The graph, the agents and the recovery steps |
| `src/faults.ts` | The failures you can switch on |
| `src/checkpoints.ts` | LangGraph checkpoints in SQLite |
| `src/wikipedia.ts` | The research tool |
| `src/run.ts` | One Durable Object per run: streams and saves events |
| `public/` | Interface in plain HTML, CSS and JavaScript |

## Run it

```bash
npm install
npm test           # all seven scenarios with stand-in models, free and offline
npm run dev        # needs a free Cloudflare account for the models
npm run deploy
```

It runs on the free Cloudflare Workers plan with Gemma 4 and GPT-OSS. The site starts at most 20 live runs per day. Saved runs always play.

## Limits

- The crash is an exception inside the graph and not a killed machine. The recovery is the same: a new graph and the saved checkpoint.
- The judge checks whether findings answer the question and name a source. It does not read the source again, so a misread source can pass.
- Wikipedia is the only source, and only in English.

## License

Code: [MIT](LICENSE). Research text comes from Wikipedia, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
