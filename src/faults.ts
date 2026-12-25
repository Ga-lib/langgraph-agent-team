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
  crash: "The server crashes",
  majority: "Two agents are lost",
} as const;

export type Scenario = keyof typeof SCENARIOS;

export class SimulatedCrash extends Error {
  override name = "SimulatedCrash";
}

export interface Faults {
  /** Called just before a worker asks a model. Throws when this call should fail. */
  beforeCall(worker: number, model: ModelName, attempt: number): void;
  /** Returns text to use in place of a worker's real findings, or null. Only in the first round. */
  replaceFindings(worker: number, round: number): string[] | null;
  /** Called when the judge starts. Throws once when the process should die. */
  beforeJudge(): void;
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
      if (scenario !== "bad" || worker !== 2 || round > 1) return null;
      return ["Everyone agrees that this is the most important part of the topic.", "Recent studies show an increase of 300 percent, which proves the point completely."];
    },
    beforeJudge() {
      if (scenario === "crash" && !crashed) {
        crashed = true;
        throw new SimulatedCrash("The process stopped (simulated)");
      }
    },
  };
}
