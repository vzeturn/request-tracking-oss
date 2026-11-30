/** One AskUserQuestion-style option of a decision ask (RT-0864, ADR 0115); validated by decisionAsk.ts. */
export const DECISION_OPTION = {
  type: 'object',
  additionalProperties: false,
  required: ['label'],
  properties: {
    label: { type: 'string', maxLength: 80, description: 'The one-tap answer, Vietnamese, without "(Đề xuất)".' },
    description: { type: 'string', maxLength: 200, description: 'One line: what picking it means.' },
    risk: { type: 'string', enum: ['low', 'medium', 'high', 'Thấp', 'Vừa', 'Cao'], description: 'Risk of this option (default medium).' },
    recommended: { type: 'boolean', description: 'The proposal; at most one. Without any, the first option is the proposal.' },
    value: { type: 'string', enum: ['grant_org', 'grant_project', 'refuse'], description: 'Permission asks only: what picking it does.' },
  },
} as const;
