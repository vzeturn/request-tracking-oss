/**
 * Structured output for gateway keys (key 3, the Kiro proxy). The gateway ignores `output_config` and answers prose, but
 * it honours a forced tool call (probed 2026-11-23 on haiku, sonnet and opus, also with adaptive thinking). So a
 * json_schema call is sent as a forced call of one tool whose input schema is the answer schema, and the tool input
 * comes back as the JSON text the SDK's parse step expects. A call that cannot be carried this way stays on direct keys.
 */

/** Name of the stand-in tool; the model is forced to call it. */
export const STRUCTURED_TOOL = 'emit_structured_answer';

interface JsonSchemaFormat { type: 'json_schema'; schema: unknown }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The request body rewritten as a forced tool call, or null when the call cannot be carried (no schema, streaming,
 * unreadable body, a tool_choice other than auto/any): such a call keeps `output_config` and goes to a direct key.
 * A call with real tools of its own (the acceptance check and ops agent loops, RT-1182) gets the stand-in tool beside
 * them with tool_choice "any": the model calls a real tool to go on, or the stand-in to give its final answer.
 */
export function toForcedTool(body: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObject(json) || !isObject(json.output_config)) return null;
  const format = json.output_config.format as Partial<JsonSchemaFormat> | undefined;
  if (!isObject(format) || format.type !== 'json_schema' || !isObject(format.schema)) return null;
  if (json.stream === true) return null;
  if (json.tools !== undefined && !Array.isArray(json.tools)) return null;
  const own = Array.isArray(json.tools) ? json.tools : [];
  const choice = isObject(json.tool_choice) ? json.tool_choice.type : undefined;
  if (json.tool_choice !== undefined && choice !== 'auto' && choice !== 'any') return null;
  const { output_config: _dropped, ...rest } = json;
  const standIn = { name: STRUCTURED_TOOL, description: 'Return the final answer. Call this tool exactly once with the complete answer.', input_schema: format.schema };
  return JSON.stringify({
    ...rest,
    tools: [...own, standIn],
    tool_choice: own.length > 0 ? { type: 'any' } : { type: 'tool', name: STRUCTURED_TOOL },
  });
}

/**
 * The gateway's answer with the forced tool call turned into one text block holding the tool input as JSON, as a
 * json_schema answer would have it; null when the answer has no complete tool call (cut off, prose, unreadable).
 * An answer that calls only the call's own tools (a loop turn) goes back as it is; when it mixes them with the
 * stand-in, the stand-in call is dropped so the loop runs the real tools first and asks again.
 */
export function fromForcedTool(text: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(json) || !Array.isArray(json.content) || json.stop_reason === 'max_tokens') return null;
  const uses = json.content.filter((b): b is Record<string, unknown> => isObject(b) && b.type === 'tool_use');
  const call = uses.find((b) => b.name === STRUCTURED_TOOL);
  const others = uses.filter((b) => b.name !== STRUCTURED_TOOL);
  if (others.length > 0) {
    if (json.stop_reason === 'max_tokens') return null;
    return JSON.stringify({ ...json, content: json.content.filter((b) => !(isObject(b) && b.type === 'tool_use' && b.name === STRUCTURED_TOOL)), stop_reason: 'tool_use' });
  }
  if (!call || !isObject(call.input)) return null;
  // The SDK reads the first text block as the answer: the model's prose beside the tool call is dropped, thinking stays.
  const content = [...json.content.filter((b) => isObject(b) && (b.type === 'thinking' || b.type === 'redacted_thinking')), { type: 'text', text: JSON.stringify(call.input) }];
  return JSON.stringify({ ...json, content, stop_reason: 'end_turn' });
}

/** The model a gateway call runs on: Kiro's haiku (4.5) is too weak for the hub's prompts, so it answers with sonnet. */
export const GATEWAY_STRONG_MODEL = 'claude-sonnet-5-5';

/** The body with a haiku model swapped for GATEWAY_STRONG_MODEL; any other body (or unreadable one) comes back as is. */
export function upgradeModel(body: string): string {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return body;
  }
  if (!isObject(json) || typeof json.model !== 'string' || !/haiku/i.test(json.model)) return body;
  return JSON.stringify({ ...json, model: GATEWAY_STRONG_MODEL });
}
