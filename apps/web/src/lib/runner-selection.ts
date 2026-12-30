import {
  parseRunnerInput,
  sameRunner,
  type DevicePlatform,
  type RunnerTarget,
} from "@simbox/shared/runners";

export type Selection = { choice: string; custom: string };

/** The runner a form row stands for; keeps a device limit set from the CLI, which the form can't show. */
export function selectedRunner(
  { choice, custom }: Selection,
  platform: DevicePlatform,
  before: RunnerTarget | null,
): RunnerTarget | null {
  if (choice === "inherit") return null;
  const runner = parseRunnerInput(choice === "custom" ? custom : choice, platform);
  return sameRunner(before, runner) ? before : runner;
}
