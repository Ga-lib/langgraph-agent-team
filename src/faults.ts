/**
 * Failures that a visitor can switch on. They are thrown at the same places where real ones happen,
 * so the recovery code cannot tell the difference. Nothing else in the project knows about them.
 */
import type { ModelName } from "./models.ts";

export const SCENARIOS = {
  none: "Nothing breaks",
  blip: "One call fails",
  model: "The main model is down",
  lost: "One agent is lost",
  bad: "One agent makes things up",
  misread: "One agent misreads a source",
  crash: "The server crashes",
  majority: "Two agents are lost",
  unsure: "The judge is unsure",
} as const;

export type Scenario = keyof typeof SCENARIOS;

export class SimulatedCrash extends Error {
  override name = "SimulatedCrash";
}

export interface Faults {
  /** Called just before a worker asks a model. Throws when this call should fail. */
  beforeCall(worker: number, model: ModelName, attempt: number): void;
  /** Returns findings to use in place of a worker's real ones, or null. Only in the first round. */
  replaceFindings(worker: number, round: number): { text: string; sources: number[] }[] | null;
  /** Called when the judge starts. Throws once when the process should die. */
  beforeJudge(): void;
  /** True when the judge should be treated as unsure about this part. */
  unsure(worker: number): boolean;
}

export function faultsFor(scenario: Scenario): Faults {
  let crashed = false;
  return {
    beforeCall(worker, model, attempt) {
      const second = worker === 2;
      if (scenario === "blip" && second && model === "main" && attempt === 1) throw new Error("503: the model is overloaded (simulated)");
      if (scenario === "model" && second && model === "main") throw new Error("500: the model is down (simulated)");
      if (scenario === "lost" && second) throw new Error("Connection refused (simulated)");
      if (scenario === "majority" && worker >= 2) throw new Error("Connection refused (simulated)");
    },
    replaceFindings(worker, round) {
      if (worker !== 2 || round > 1) return null;
      // Made up, with no source.
      if (scenario === "bad") return ["Everyone agrees that this is the most important part of the topic.", "Recent studies show an increase of 300 percent, which proves the point completely."].map((text) => ({ text, sources: [] }));
      // Names a real source, which says no such thing.
      if (scenario === "misread") return ["The source says that this only ever happened under the sea, where no person could watch it.", "The source says that all of this was finished by the year 1204."].map((text) => ({ text, sources: [1] }));
      return null;
    },
    unsure: (worker) => scenario === "unsure" && worker === 2,
    beforeJudge() {
      if (scenario === "crash" && !crashed) {
        crashed = true;
        throw new SimulatedCrash("The process stopped (simulated)");
      }
    },
  };
}
