// @ref llp/0006-agent-native-cli-surface.rfc.md §Shared instruction files
// These lines delimit the CLI-owned block and the slot for the project's package skills.
export const BLOCK_START = '<!-- BEGIN EXPO AGENT CLI MANAGED BLOCK -->';
export const SKILLS_START = '<!-- BEGIN EXPO PACKAGE SKILLS -->';
export const EMPTY_SKILLS = 'No package skills are available.';
export const SKILLS_END = '<!-- END EXPO PACKAGE SKILLS -->';
export const BLOCK_END = '<!-- END EXPO AGENT CLI MANAGED BLOCK -->';

export const TEMPLATE_MARKERS = [BLOCK_START, SKILLS_START, EMPTY_SKILLS, SKILLS_END, BLOCK_END];
