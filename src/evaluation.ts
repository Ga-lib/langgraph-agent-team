/** Questions with known answers, asked to one agent and to the team. */

export const EVAL_VERSION = "1";

export type Mode = "single" | "team";

export interface Question {
  ask: string;
  /** The known answer, for readers. */
  answer: string;
  /** An answer is right only when every pattern is found in it. */
  needs: string[];
}

export const QUESTIONS: Question[] = [
  { ask: "In what year did the Concorde make its last commercial flight?", answer: "2003", needs: ["2003"] },
  { ask: "Who wrote the novel Frankenstein, and in what year was it first published?", answer: "Mary Shelley, 1818", needs: ["shelley", "1818"] },
  { ask: "Who discovered penicillin, and in what year?", answer: "Alexander Fleming, 1928", needs: ["fleming", "1928"] },
  { ask: "Which company made the first commercial microprocessor, and what was the chip called?", answer: "Intel, 4004", needs: ["intel", "4004"] },
  { ask: "Who was the first woman to win a Nobel Prize, and in which field?", answer: "Marie Curie, physics", needs: ["curie", "physics"] },
  { ask: "In what year did Bangladesh declare independence, and from which country?", answer: "1971, Pakistan", needs: ["1971", "pakistan"] },
  { ask: "Which two countries jointly developed the Concorde?", answer: "Britain and France", needs: ["brit|united kingdom|\\buk\\b", "franc|french"] },
  { ask: "What is the largest planet in the Solar System, and what is its largest moon?", answer: "Jupiter, Ganymede", needs: ["jupiter", "ganymede"] },
  { ask: "Which scientist proposed continental drift, and in what year did he first present it?", answer: "Alfred Wegener, 1912", needs: ["wegener", "1912"] },
  { ask: "Who invented the World Wide Web, and at which organisation did he work then?", answer: "Tim Berners-Lee, CERN", needs: ["berners", "cern"] },
  { ask: "In what year was the Chernobyl disaster, and which reactor number exploded?", answer: "1986, reactor 4", needs: ["1986", "(reactor|unit)[ -]*(no\\.? *|number )?(4|four)\\b|fourth|(4|four)(th)? reactor|no\\. ?4"] },
  { ask: "What is the deepest known point in the ocean, and in which trench is it?", answer: "Challenger Deep, Mariana Trench", needs: ["challenger", "marian"] },
  { ask: "Which treaty ended the First World War with Germany, and in what year was it signed?", answer: "Treaty of Versailles, 1919", needs: ["versailles", "1919"] },
  { ask: "Who painted the ceiling of the Sistine Chapel, and which pope asked for it?", answer: "Michelangelo, Julius II", needs: ["michelangelo", "julius ii\\b|julius the second"] },
  { ask: "On which ship did Charles Darwin sail around the world, and who was its captain?", answer: "HMS Beagle, Robert FitzRoy", needs: ["beagle", "fitz ?roy"] },
  { ask: "Which country gave the Statue of Liberty, and whose company built its inner iron frame?", answer: "France, Gustave Eiffel", needs: ["franc|french", "eiffel"] },
  { ask: "How many people have walked on the Moon, and who was the last of them to leave it?", answer: "12, Eugene Cernan", needs: ["\\b(12|twelve)\\b", "cernan"] },
  { ask: "Which metal has the chemical symbol W, and why is that letter used?", answer: "Tungsten, from the name wolfram", needs: ["tungsten", "wolfram"] },
  { ask: "What kind of motion made the Tacoma Narrows Bridge collapse, and in what year?", answer: "Aeroelastic flutter, 1940", needs: ["flutter|twist|torsion", "1940"] },
  { ask: "Who was the first person to reach the South Pole, and in what year?", answer: "Roald Amundsen, 1911", needs: ["amundsen", "1911"] },
];

export const isRight = (question: Question, answer: string) => question.needs.every((pattern) => new RegExp(pattern, "i").test(answer));

/** Every question in both ways. The order alternates, so neither side always goes first. */
export const PLAN: { n: number; mode: Mode }[] = QUESTIONS.flatMap((_, n) => (n % 2 ? (["team", "single"] as const) : (["single", "team"] as const)).map((mode) => ({ n, mode })));

export interface Row {
  n: number;
  mode: Mode;
  right: boolean;
  ms: number;
  calls: number;
  answer: string;
  sources: { title: string; url: string }[];
}

export function summarise(rows: Row[]) {
  const side = (mode: Mode) => {
    const mine = rows.filter((r) => r.mode === mode);
    const mean = (pick: (r: Row) => number) => (mine.length ? mine.reduce((sum, r) => sum + pick(r), 0) / mine.length : 0);
    return { asked: mine.length, right: mine.filter((r) => r.right).length, seconds: Math.round(mean((r) => r.ms) / 100) / 10, calls: Math.round(mean((r) => r.calls) * 10) / 10 };
  };
  return { single: side("single"), team: side("team") };
}
