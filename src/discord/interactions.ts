import { AppError, csv, type Actor, type Env } from '../env';
import type { Ctx } from '../services/context';
import { markAi, verifySignature } from './api';
import { parseDecisionId } from './decisionCard';
import { handleDecisionPress } from './decisionInteraction';

/**
 * Discord interactions (ADR 0116): Discord is used only for decision cards (RT-0864). This endpoint verifies the
 * signature, answers Discord's PING, and handles a press on a decision card (option button, multi-select, "Khác…" and
 * its modal). Anything else (old request-card buttons, the retired /rt command) gets a short ephemeral answer.
 */

const EPHEMERAL = 64;
const reply = (content: string): Response =>
  Response.json({ type: 4, data: { content: markAi(content).slice(0, 1900), flags: EPHEMERAL, allowed_mentions: { parse: [] } } });

interface DiscordUser { id: string; username?: string; global_name?: string | null }

interface Interaction {
  type: number;
  data?: {
    custom_id?: string; values?: string[];
    components?: Array<{ components: Array<{ custom_id: string; value: string }> }>;
  };
  member?: { user?: DiscordUser };
  user?: DiscordUser;
}

const RETIRED = 'Discord chỉ còn dùng cho thẻ quyết định. Mở Request Tracking trên web để thao tác.';

/** The owner behind a Discord user (DISCORD_OWNER_IDS), or null: only the owner answers decision cards. */
function ownerActor(env: Env, user: DiscordUser): Actor | null {
  if (!csv(env.DISCORD_OWNER_IDS).includes(user.id)) return null;
  return { kind: 'owner', id: `discord:${user.id}`, name: user.global_name || user.username || 'Chủ dự án', source: 'discord' };
}

export async function handleInteraction(env: Env, request: Request, defer: (work: Promise<unknown>) => void): Promise<Response> {
  const raw = await request.text();
  const signature = request.headers.get('X-Signature-Ed25519') ?? '';
  const timestamp = request.headers.get('X-Signature-Timestamp') ?? '';
  if (!env.DISCORD_PUBLIC_KEY || !(await verifySignature(env.DISCORD_PUBLIC_KEY, signature, timestamp, raw))) {
    return new Response('invalid request signature', { status: 401 });
  }
  const interaction = JSON.parse(raw) as Interaction;
  if (interaction.type === 1) return Response.json({ type: 1 });

  const user = interaction.member?.user ?? interaction.user;
  if (!user) return reply('Không xác định được người dùng Discord.');

  // A decision card (RT-0864): option, multi-select, "Khác…" and its modal; the card is edited in place.
  const decision = interaction.type === 3 || interaction.type === 5 ? parseDecisionId(interaction.data?.custom_id ?? '') : null;
  if (!decision) return reply(RETIRED);
  const actor = ownerActor(env, user);
  if (!actor) return reply('Chỉ chủ dự án trả lời câu hỏi quyết định này.');
  const ctx: Ctx = { env, actor, defer };
  try {
    return await handleDecisionPress(ctx, interaction, decision);
  } catch (error) {
    if (error instanceof AppError) {
      const fields = error.fields ? `\n${Object.values(error.fields).join('\n')}` : '';
      return reply(`Không thực hiện được: ${error.message}${fields}`);
    }
    console.error(JSON.stringify({ event: 'discord_interaction_failed', error: String(error) }));
    return reply('Lỗi hệ thống khi xử lý. Xem log của Worker rồi thử lại.');
  }
}
