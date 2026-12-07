import { defineHook } from 'workflow';

export const approvalHook = defineHook<{ draftId: string; simulateLostResponse: boolean }>();
export const reconciliationHook = defineHook<{ draftId: string; round: number }>();

export function reconciliationToken(base: string, round: number) {
  return `${base}:${round}`;
}
