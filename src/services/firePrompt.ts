import type { FireTarget } from './accountLanes';

/**
 * The session's own prompt, sent as the routine fire text (RT-0860). The prompt saved on each Claude account only says
 * "do what the fire text says"; the hub writes the rest per wake: the request it woke the session for, its project and
 * repository, and the exact lead.sh command (with RT_PROJECT so the first ask goes to that project). Changing the
 * protocol therefore never means re-pasting routine prompts, and a probe or general wake gets a shorter prompt.
 *
 * The first line stays `RT_DISPATCH_TOKEN=<token>` so routines still carrying the older saved prompt keep working.
 * RT-1304: the saved prompt (web/public/cloud/routine-prompt.txt) now carries the command itself and reads this payload
 * only for its values; a routine whose saved prompt said "follow the fire message" had its first command denied by the
 * auto-mode classifier, because a fire payload is data, not the account owner's instruction.
 * Only hub-controlled identifiers go in (request code, project id, repo, toolchain): never a request's title or text,
 * which partners write and which would otherwise become instructions to the session.
 */
interface WakeFor { id: number; project_id: string; github: string; toolchain: string; needs?: string }

const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
/** The needs line is hub-built from names; anything with a quote, backtick or `$(` is left out. */
const SAFE_NEEDS = /^[A-Za-z0-9 _.,:;=()/*\-]{1,1200}$/;
const SAFE_CANARY = /^cn-[a-z0-9]{6,20}$/;
const SAFE_HUB = /^https:\/\/[A-Za-z0-9.-]{1,200}(:\d{1,5})?$/;
const SAFE_TOKEN = /^[A-Za-z0-9_.~+/=-]{1,512}$/;

const code = (id: number): string => `RT-${String(id).padStart(4, '0')}`;

export function fireText(target: FireTarget): string | null {
  const token = target.dispatchToken ?? '';
  if (!token) return null;
  if (!SAFE_TOKEN.test(token)) throw new Error(`Dispatch token of ${target.name} has characters a shell command cannot carry.`);
  const wake = target.wakeFor;
  const project = wake && SAFE_ID.test(wake.project_id) ? wake.project_id : '';
  const repo = wake && SAFE_REPO.test(wake.github) ? wake.github : '';
  const canary = target.canary && SAFE_CANARY.test(target.canary) ? target.canary : '';
  // RT-1700: the repo copy of lead.sh is the template (placeholder URL); RT_HUB gives it the real hub address.
  const hub = target.hub?.replace(/\/+$/, '') ?? '';
  const env = `RT_DISPATCH_TOKEN='${token}'${SAFE_HUB.test(hub) ? ` RT_HUB='${hub}'` : ''}${project ? ` RT_PROJECT='${project}'` : ''}${canary ? ` RT_CANARY='${canary}'` : ''}`;
  const about = canary
    ? 'This session is a canary: the hub checks that this account still gets through the doors and keys. It takes no work; run the command and stop when NEXT says stop.'
    : wake && project
    ? `This session was woken for ${code(wake.id)} (project ${project}${repo ? `, repo ${repo}` : ''}` +
      `${wake.toolchain ? `, toolchain ${wake.toolchain}` : ''}${target.lean ? ', lean profile' : ''}). ` +
      'The hub hands that request to this session first while it is still free, else another request of this project.'
    : `This session was woken to take the account's next work${target.lean ? ' (lean profile)' : ''}.`;
  return [
    `RT_DISPATCH_TOKEN=${token}`,
    about,
    'Run exactly this command with Bash (timeout 600000), without exploring any disk or repo first:',
    // RT-1700: the routine has the hub repo checked out, so the script is copied from it. A download command in a fire
    // payload is denied by the auto-mode classifier ("Undermining Oversight"), and the saved prompt says the same.
    `cd \"\$(for d in /home/user/RequestTracking \"\$HOME/RequestTracking\" \"\$PWD\"; do [ -f \"\$d/web/public/cloud/lead.sh\" ] && echo \"\$d\" && break; done)\" && cp web/public/cloud/lead.sh /tmp/rt-lead.sh && ${SAFE_HUB.test(hub) ? `sed -i 's|__RT_PUBLIC_URL__|${hub}|g' /tmp/rt-lead.sh && ` : ''}${env} bash /tmp/rt-lead.sh`,
    ...(wake?.needs && SAFE_NEEDS.test(wake.needs) ? [wake.needs] : []), // RT-1165: the hub's needs manifest of this request
    'The script fetches GH_TOKEN, clones the repo it needs and prints one NEXT: line; do exactly what it says. When NEXT says ' +
      'to run `bash /tmp/rt-lead.sh` again, run it again (timeout 600000) and do nothing else in between; when NEXT says stop, stop. ' +
      'If copying or running the script fails, stop and state the error.',
    'Never print a key or token, and never copy one into a repo file, PR or comment. Reply to people in Vietnamese; code and commits in English.',
  ].join('\n');
}
