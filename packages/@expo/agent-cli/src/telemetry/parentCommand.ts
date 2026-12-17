// @ref llp/0028-command-telemetry.rfc.md
let parentCommand: string | undefined;

/** The Expo CLI, EAS CLI, or Agent CLI command that started this process. */
export function getParentCommand(): string | undefined {
  return parentCommand;
}

/** Makes child processes report `command` as their parent command. */
export function markAsParentCommand(command: string): string | undefined {
  // Expo CLI and EAS CLI use the same variable name and `<cli> <command>` value. Do not change them.
  parentCommand = process.env.__EXPO_PARENT_COMMAND || undefined;
  process.env.__EXPO_PARENT_COMMAND = command;
  return parentCommand;
}
