import { events } from '2g';

declare module '2g' {
  interface EventRegistry {
    'project:fingerprint_failed': { command?: string; error: string };
  }
}

export const event = events('project');
export const debugEvent = events.debug('project');
