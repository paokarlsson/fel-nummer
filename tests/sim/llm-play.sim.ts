// Speltest med riktiga agenter: personerna körs med fallets egna promptar via `claude -p`,
// och spelaren är en egen Claude som bara ser det en spelare ser. Klockan är simulerad.
// Kör: LLM_PLAY=detektiv npx vitest run --config vitest.sim.config.ts tests/sim/llm-play.sim.ts
// Utdata: test-results/llm-<persona>.md
import { it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import type { CaseFile, ChatId } from '../../src/engine/types';
import { newGame, type Message } from '../../src/engine/state';
import { Engine } from '../../src/engine/engine';
import { clock, parseAt, shortWeekday, weekday } from '../../src/engine/time';
import type { LlmProvider, LlmRequest, LlmResponse } from '../../src/llm/provider';

const c = JSON.parse(readFileSync('public/cases/lottoganget/case.json', 'utf8')) as CaseFile;
const PERSONA = process.env.LLM_PLAY ?? 'detektiv';
const AGENT_MODEL = process.env.AGENT_MODEL ?? 'haiku';
const PLAYER_MODEL = process.env.PLAYER_MODEL ?? 'sonnet';
const OUT = process.env.OUT ?? 'test-results';
const CWD = process.env.CLI_CWD ?? '/tmp';
mkdirSync(OUT, { recursive: true });
const file = `${OUT}/llm-${PERSONA}.md`;
writeFileSync(file, `# Speltest: ${PERSONA}\n\nPersoner: ${AGENT_MODEL}, spelare: ${PLAYER_MODEL}\n\n`);
const out = (s: string) => appendFileSync(file, s + '\n');

const PERSONAS: Record<string, string> = {
  detektiv:
    'Du är nyfiken och aktiv. Du säger tidigt att du har fått numret nyligen och inte är Kenta. Du ställer frågor, sparar kontakter, och vidarebefordrar sms mellan personerna för att se hur de reagerar.',
  forsiktig:
    'Du är försiktig och skriver sällan: högst ett kort sms per gång, och ofta inget alls. Du läser allt noga. Du svarar bara när det verkar viktigt, och vidarebefordrar bara när du är säker på att det hjälper. Du skriver inte till polisen förrän du har något konkret.',
  bluff:
    'Du låtsas vara Kenta så länge det går, för att se vad folk avslöjar när de tror att de skriver till honom. Efter att Kenta har hittats död byter du taktik och säger att du har numret nu, men du ljuger gärna om vad du vet för att pressa folk.',
};

// ---------- claude -p ----------
async function cli(model: string, system: string, prompt: string): Promise<{ text: string; input: number; output: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await new Promise((resolve, reject) => {
        const p = spawn(
          'claude',
          ['-p', '--model', model, '--tools', '', '--system-prompt', system, '--output-format', 'json', '--no-session-persistence'],
          { cwd: CWD, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        let so = '';
        let se = '';
        p.stdout.on('data', (d) => (so += d));
        p.stderr.on('data', (d) => (se += d));
        const timer = setTimeout(() => p.kill(), 120_000);
        p.on('close', () => {
          clearTimeout(timer);
          try {
            const j = JSON.parse(so);
            if (j.is_error) return reject(new Error(String(j.result)));
            resolve({ text: String(j.result ?? ''), input: j.usage?.input_tokens ?? 0, output: j.usage?.output_tokens ?? 0 });
          } catch {
            reject(new Error(`claude -p: ${se || so}`.slice(0, 300)));
          }
        });
        p.stdin.end(prompt);
      });
    } catch (e) {
      if (attempt === 2) throw e;
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
    }
  }
  throw new Error('unreachable');
}

class CliProvider implements LlmProvider {
  id = 'cli';
  calls = 0;
  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.calls++;
    const r = await cli(AGENT_MODEL, req.system ?? '', req.prompt + '\n\nSvara ENDAST med ett JSON-objekt, utan kodblock.');
    return { text: r.text, usage: { input: r.input, output: r.output } };
  }
  async validateKey() {
    return true;
  }
}

// ---------- spelet ----------
const s = newGame(c);
let now = 0;
const provider = new CliProvider();
const e = new Engine(c, s, {
  provider,
  model: () => AGENT_MODEL,
  rng: Math.random,
  sleep: async (ms) => {
    now += ms;
  },
  tempo: () => 'lugnt',
  now: () => now,
});

const stamp = (t: number) => `${shortWeekday(c.startDay, t)} ${clock(t)}`;
const title = (id: ChatId) => (id in s.groups ? `gruppen "${s.groups[id].name}"` : e.label(id) + (s.contacts[id] ? ` (${e.numberOf(id)})` : ''));
const body = (m: Message) =>
  [
    m.fwdFrom ? `[vidarebefordrat från ${m.fwdFrom}]` : '',
    m.news ? `[länk: ${m.news.paper} – "${m.news.head}"${m.news.sub ? ' – ' + m.news.sub : ''}]` : '',
    m.image ? `[bild: ${m.alt ?? 'bild'}]` : '',
    m.text ?? '',
    m.deleted ? '(raderades av avsändaren efter några sekunder, men du hann läsa det)' : '',
  ]
    .filter(Boolean)
    .join(' ');

// Logga allt som händer i spelet, i ordning.
let logged = 0;
let lastMsgId = 0;
function flushGame() {
  const all: { chat: ChatId; m: Message }[] = [];
  for (const [chat, msgs] of Object.entries(s.chats)) for (const m of msgs) if (m.id > lastMsgId) all.push({ chat, m });
  all.sort((a, b) => a.m.id - b.m.id);
  for (const { chat, m } of all) {
    const who = m.from === 'player' ? '**DU**' : m.from === 'system' ? '_system_' : (e.char(m.from)?.name ?? m.from);
    const where = chat in s.groups ? ` i ${s.groups[chat].name}` : m.from === 'player' ? ` → ${e.char(chat)?.name ?? chat}` : '';
    out(`- \`${stamp(m.t)}\` ${who}${where}: ${body(m).replace(/\n/g, ' / ')}`);
    lastMsgId = Math.max(lastMsgId, m.id);
  }
  for (const l of s.log.slice(logged)) {
    if (l.kind === 'abstain' || l.kind === 'guard' || l.kind === 'error' || (l.kind === 'info' && /förstår|chansen/.test(l.text)))
      out(`  - _${stamp(l.t)} ${l.who}: ${l.kind} – ${l.text}_`);
  }
  logged = s.log.length;
}

function playerView(): string {
  const chats = Object.keys(s.chats)
    .filter((id) => s.chats[id].length)
    .map((id) => {
      const msgs = s.chats[id].slice(-40);
      const lines = msgs.map((m) => `  #${m.id} [${stamp(m.t)}] ${m.from === 'player' ? 'Du' : m.from === 'system' ? '(system)' : e.label(m.from)}: ${body(m)}`);
      const key = id in s.groups ? `grupp:${id}` : e.numberOf(id);
      return `KONVERSATION med ${title(id)} – adress: ${key}\n${lines.join('\n')}`;
    });
  return chats.join('\n\n');
}

const PLAYER_SYSTEM = `Du spelar ett deckarspel som utspelar sig i sms. Du är spelaren, en vanlig människa.
${c.player.premise} Ditt nummer är ${c.player.number}.
Andra skriver till dig och tror att du är någon annan. Personerna ser bara sina egna sms med dig. Det enda sättet för dem att få veta vad andra har skrivit är att du vidarebefordrar det.
Ditt mål: ta reda på vad som har hänt och till slut peka ut rätt person när polisen frågar.
Din spelstil: ${PERSONAS[PERSONA]}

Du kan:
- skicka sms: {"typ":"sms","till":"<adress>","text":"..."} (adress = numret, eller grupp:<id>)
- vidarebefordra ett mottaget sms: {"typ":"vidarebefordra","id":<sms-nummer>,"till":"<adress>"}
- spara ett nummer som kontakt (bara nya eller ändrade namn): {"typ":"spara","nummer":"<nummer>","namn":"<namn>"}
- peka ut någon (avslutar spelet): {"typ":"peka_ut","nummer":"<nummer>","stugan":true|false}
Skriv som en riktig människa i sms: kort, vardagligt, på svenska.
Svara ENDAST med JSON: {"tankar":"vad du tror just nu, 1-3 meningar","handlingar":[...]}. En tom lista betyder att du väntar.`;

async function playerTurn(forced = false) {
  const prompt = [
    `Det är ${weekday(c.startDay, s.t).toLowerCase()} kl. ${clock(s.t)}.`,
    '',
    playerView() || '(inga sms ännu)',
    '',
    forced
      ? `Fallet är slut. Polisen vill veta vem du tror gjorde det. Du MÅSTE peka ut någon nu. Möjliga: ${c.endings.accusable.map((id) => e.numberOf(id) + (s.contacts[id] ? ` (${s.contacts[id].name})` : '')).join(', ')}. ${s.t >= parseAt(c.endings.choices[0]?.availableFrom ?? '9 00:00') ? 'Du kan välja att åka till stugan först (stugan: true).' : ''}`
      : 'Det har kommit nya sms. Vad gör du? Gör högst 4 saker.',
  ].join('\n');
  let raw = '';
  try {
    raw = (await cli(PLAYER_MODEL, PLAYER_SYSTEM, prompt)).text;
  } catch (err) {
    out(`> _spelaren: fel ${String(err).slice(0, 200)}_`);
    return;
  }
  const m = raw.match(/\{[\s\S]*\}/);
  let r: { tankar?: string; handlingar?: Record<string, unknown>[] } = {};
  try {
    r = JSON.parse(m?.[0] ?? '{}');
  } catch {
    out(`> _spelaren svarade inte med JSON: ${raw.slice(0, 200)}_`);
    return;
  }
  out(`\n> 💭 \`${stamp(s.t)}\` ${r.tankar ?? ''}\n`);
  for (const h of r.handlingar ?? []) {
    const to = (a: unknown): ChatId | null => {
      const v = String(a ?? '');
      if (v.startsWith('grupp:')) return v.slice(6) in s.groups ? v.slice(6) : null;
      const byName = Object.entries(s.contacts).find(([, x]) => x.name === v)?.[0];
      return byName ?? e.chatForNumber(v);
    };
    if (h.typ === 'sms') {
      const chat = to(h.till);
      if (chat && h.text) e.playerSend(chat, String(h.text));
    } else if (h.typ === 'vidarebefordra') {
      const chat = to(h.till);
      const found = Object.entries(s.chats).flatMap(([cid, ms]) => ms.map((x) => [cid, x] as const)).find(([, x]) => x.id === Number(h.id));
      if (chat && found) {
        e.forward(found[1], found[0], chat);
        out(`  - ⇒ _vidarebefordrade #${h.id} till ${title(chat)}_`);
      }
    } else if (h.typ === 'spara') {
      const id = e.chatForNumber(String(h.nummer));
      if (id && h.namn && s.contacts[id]?.name !== String(h.namn)) {
        s.contacts[id] = { name: String(h.namn), color: e.char(id)?.color ?? '#6b7280' };
        out(`  - 📇 _sparade ${h.nummer} som "${h.namn}"_`);
      }
    } else if (h.typ === 'peka_ut') {
      const id = e.chatForNumber(String(h.nummer));
      if (id && c.endings.accusable.includes(id)) {
        const res = e.accuse(id, h.stugan ? c.endings.choices[0]?.id : undefined);
        out(`\n## Pekade ut ${e.char(id)?.fullName} ${h.stugan ? '(efter stugan)' : ''}: ${res.right ? 'RÄTT' : 'FEL'}\n`);
        return;
      }
    }
  }
}

it(
  `spelar Lottogänget med riktiga agenter (${PERSONA})`,
  async () => {
    let seenForPlayer = 0;
    const started = Date.now();
    let quietTurns = 0;
    for (let i = 0; i < 100000 && !s.ended; i++) {
      await e.idle();
      flushGame();
      const incoming = Object.values(s.chats)
        .flat()
        .filter((m) => m.id > seenForPlayer && m.from !== 'player' && m.from !== 'system');
      if (incoming.length) {
        seenForPlayer = s.nextId - 1;
        now += 20_000; // spelaren läser och skriver
        await playerTurn();
        e.touch();
        quietTurns = 0;
        continue;
      }
      if (s.endReached && !e.busy) {
        if (++quietTurns > 3) break;
      }
      now += 1000;
      e.tick();
    }
    flushGame();
    if (!s.ended) await playerTurn(true);
    flushGame();
    const st = Object.entries(s.agents)
      .map(([id, a]) => `${id}: stress ${a.stress}, förstår ${a.revealed ? 'ja' : 'nej'}, turer ${Object.values(a.used).reduce((x, y) => x + y, 0)}`)
      .join('\n- ');
    out(
      `\n## Sammanfattning\n- Speltid för en människa (simulerad): ${(now / 60000).toFixed(0)} min\n- Agentanrop: ${provider.calls}, tokens in/ut: ${s.usage.inputTokens}/${s.usage.outputTokens}\n- Körtid: ${((Date.now() - started) / 60000).toFixed(1)} min\n- ${st}\n- Spärrar som slog till: ${s.log.filter((l) => l.kind === 'guard').length}\n- Resultat: ${s.ended ? (s.ended.right ? 'rätt' : 'fel') + ' (' + s.ended.accused + ')' : 'ingen utpekad'}`,
    );
  },
  4 * 60 * 60 * 1000,
);
