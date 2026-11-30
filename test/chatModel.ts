import type { ChatModelTurn } from '../src/ai/chat';
import type { IntakeDraftData } from '../src/ai/intake';

/** A model turn written the single-draft way; the fakes of the chat tests answer with it. */
export type LegacyTurn = Omit<ChatModelTurn, 'drafts'> & { draft: IntakeDraftData; ready: boolean };

export const EMPTY_DRAFT: IntakeDraftData = {
  project_id: '', type: null, title: '', priority: 'normal', severity: null, desired_date: '', description: '',
  business_reason: '', current_behavior: '', expected_behavior: '', steps_to_reproduce: '', acceptance_criteria: '',
  location: '', environment: '', affected_scope: '',
};

/** The same turn in the shape the model returns since RT-1690: a list of drafts, each with its own ready mark. */
export function oneDraft(turn: LegacyTurn): ChatModelTurn {
  const { draft, ready, ...rest } = turn;
  return { ...rest, drafts: [{ ...draft, ready }] };
}
