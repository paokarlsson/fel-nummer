// Speltest med riktiga agenter: personerna körs med fallets egna promptar via `claude -p`,
// och spelaren är en egen Claude som bara ser det en spelare ser. Klockan är simulerad.
// Kör: LLM_PLAY=detektiv npx vitest run --config vitest.sim.config.ts tests/sim/llm-play.sim.ts
// Utdata i OUT (standard test-results):
//   llm-<persona>-<tag>.md      läsbar logg (sms, spelarens tankar, dolda scener)
//   events-<persona>-<tag>.jsonl varje steg: alla AI-anrop med prompt och svar, sms, motorns beslut, riggens beslut
//   results.jsonl               mätvärden per varv (läses av review.sim.ts)
import { it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import type { CaseFile, ChatId } from '../../src/engine/types';
import { newGame, type Message } from '../../src/engine/state';
import { Engine } from '../../src/engine/engine';
import { clock, parseAt, shortWeekday, weekday } from '../../src/engine/time';
import type { LlmProvider, LlmRequest, LlmResponse } from '../../src/llm/provider';
import { createHash } from 'node:crypto';
import { cli } from './cli';
import { World, type RigConfig } from './world';

/** CASE=<sökväg> spelar ett annat fall, t.ex. ett som fallgeneratorn har simulerat fram (tests/sim/forge.sim.ts). */
const c = JSON.parse(readFileSync(process.env.CASE ?? 'public/cases/lottoganget/case.json', 'utf8')) as CaseFile;
const PERSONA = process.env.LLM_PLAY ?? 'detektiv';
const AGENT_MODEL = process.env.AGENT_MODEL ?? 'haiku';
const PLAYER_MODEL = process.env.PLAYER_MODEL ?? 'sonnet';
const OUT = process.env.OUT ?? 'test-results';
/** RIG=1 slår på det dolda lagret (tests/sim/world.ts). */
const RIG = process.env.RIG === '1';
const CFG = JSON.parse(readFileSync(process.env.RIG_CONFIG ?? 'tests/sim/rig.config.json', 'utf8')) as RigConfig;
// Ett genererat fall vet själv när kroppen hittades; polisen förhör två timmar senare.
if (c.truth.found) {
  const f = parseAt(c.truth.found) + 120;
  Object.assign(CFG, { bodyFound: c.truth.found, interviewsFrom: `${Math.floor(f / 1440)} ${clock(f)}` });
}
const SCENE_MODEL = process.env.SCENE_MODEL ?? CFG.sceneModel;
/** STOP="D HH:MM": avbryt vid den speltiden (för korta prov av riggen). */
const STOP = process.env.STOP ? parseAt(process.env.STOP) : Infinity;
const TAG = process.env.TAG ?? (RIG ? `rig${CFG.version}` : 'bas') + (c.id === 'lottoganget' ? '' : `-${c.id}`);
mkdirSync(OUT, { recursive: true });
const file = `${OUT}/llm-${PERSONA}-${TAG}.md`;
const eventsFile = `${OUT}/events-${PERSONA}-${TAG}.jsonl`;
writeFileSync(eventsFile, '');
/** Strukturerad logg: en rad per steg. Systemprompter sparas en gång per innehåll (hash). */
const systems = new Set<string>();
function ev(type: string, data: Record<string, unknown> = {}) {
  appendFileSync(eventsFile, JSON.stringify({ type, t: s?.t ?? 0, tid: s ? stamp(s.t) : '', wall: Date.now(), ...data }) + '\n');
}
function sysRef(system: string) {
  const h = createHash('sha1').update(system).digest('hex').slice(0, 10);
  if (!systems.has(h)) {
    systems.add(h);
    ev('systemprompt', { hash: h, text: system });
  }
  return h;
}
writeFileSync(file, `# Speltest: ${PERSONA} (${TAG})\n\nPersoner: ${AGENT_MODEL}, spelare: ${PLAYER_MODEL}${RIG ? `, dolda scener: ${SCENE_MODEL}` : ''}\n\n`);
const out = (s: string) => appendFileSync(file, s + '\n');

const PERSONAS: Record<string, string> = {
  detektiv:
    `Du är nyfiken och aktiv. Du säger tidigt att du har fått numret nyligen och inte är ${c.player.previousOwner}. Du ställer frågor, sparar kontakter, och vidarebefordrar sms mellan personerna för att se hur de reagerar.`,
  forsiktig:
    'Du är försiktig och skriver sällan: högst ett kort sms per gång, och ofta inget alls. Du läser allt noga. Du svarar bara när det verkar viktigt, och vidarebefordrar bara när du är säker på att det hjälper. Du skriver inte till polisen förrän du har något konkret.',
  bluff:
    `Du låtsas vara ${c.player.previousOwner} så länge det går, för att se vad folk avslöjar när de tror att de skriver till hen. När någon har hittats död byter du taktik och säger att du har numret nu, men du ljuger gärna om vad du vet för att pressa folk.`,
};

class CliProvider implements LlmProvider {
  id = 'cli';
  calls = 0;
  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.calls++;
    const t0 = Date.now();
    const prompt = req.prompt + '\n\nSvara ENDAST med ett JSON-objekt, utan kodblock.';
    try {
      const r = await cli(AGENT_MODEL, req.system ?? '', prompt);
      ev('llm.agent', { vem: req.meta?.charId, situation: req.meta?.situation, modell: AGENT_MODEL, system: sysRef(req.system ?? ''), prompt, svar: r.text, ms: Date.now() - t0, in: r.input, ut: r.output });
      return { text: r.text, usage: { input: r.input, output: r.output } };
    } catch (err) {
      ev('llm.fel', { vem: req.meta?.charId, situation: req.meta?.situation, fel: String(err).slice(0, 300), ms: Date.now() - t0 });
      throw err;
    }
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
  onActions: RIG
    ? (who, acts, situation) => {
        ev('handlingar', { vem: who, situation, handlingar: acts });
        world?.onActions(who, acts, situation);
      }
    : undefined,
});
const world: World | undefined = RIG
  ? new World(c, s, e, {
      call: async (sys, p) => (await cli(SCENE_MODEL, sys, p)).text,
      out: (l) => out(l),
      ev: (type, data) => ev(`rigg.${type}`, data),
      cfg: CFG,
    })
  : undefined;
let policeSeen = 0;
const earlyTips: string[] = [];
function policeTips() {
  if (!world) return;
  for (const m of s.chats[e.tipTo] ?? []) {
    if (m.id <= policeSeen || m.from !== 'player') continue;
    policeSeen = m.id;
    world.onPolice(m.text ?? '', m.fwdFrom);
  }
}

// Ledtrådarna som spelet bygger på. Räknas som nådda när de står i ett sms till spelaren.
const CLUES: Record<string, (from: string, text: string) => boolean> = c.id !== 'lottoganget'
  ? Object.fromEntries((c.endings.evidence ?? []).map((x) => [x.label, (f: string, t: string) => (!x.from || f === x.from) && new RegExp(x.pattern, 'i').test(t)]))
  : {
  'grå bil vid grinden': (f, t) => f === 'matte' && /grå/i.test(t),
  'Cecilias förlåt': (f, t) => f === 'cecilia' && /förlåt/i.test(t),
  'Cecilia vill radera': (f, t) => f === 'cecilia' && /radera/i.test(t),
  'kassan är tom': (_f, t) => /kassan.{0,40}(tom|saknas|borta)|400 ?000/i.test(t),
  'diesel': (_f, t) => /diesel/i.test(t),
  'kvinna på bryggan': (_f, t) => /kvinna/i.test(t),
  'jaktradion': (f, t) => f === 'polis' || /jaktradio/i.test(t),
  'Rogges poker': (_f, t) => /poker/i.test(t),
  'Matte och Jenny': (f, t) => (f === 'matte' && /jenny/i.test(t) && /hos|ihop|förhållande|var med/i.test(t)) || (f === 'jenny' && /matte/i.test(t) && /hos mig|ihop|förhållande/i.test(t)),
};
function cluesReached() {
  const got = new Set<string>();
  for (const m of Object.values(s.chats).flat()) {
    if (m.from === 'player' || m.from === 'system') continue;
    const txt = `${m.text ?? ''} ${m.news?.head ?? ''} ${m.alt ?? ''}`;
    for (const [k, f] of Object.entries(CLUES)) if (f(m.from, txt)) got.add(k);
  }
  return [...got];
}

const stamp = (t: number) => `${shortWeekday(c.startDay, t)} ${clock(t)}`;
const title = (id: ChatId) => (id in s.groups ? `gruppen "${s.groups[id].name}"` : e.label(id) + (s.contacts[id] ? ` (${e.numberOf(id)})` : ''));
const body = (m: Message) =>
  [
    m.fwdFrom ? `[vidarebefordrat från ${m.fwdFrom}]` : '',
    m.news ? `[länk: ${m.news.paper} – "${m.news.head}"${m.news.sub ? ' – ' + m.news.sub : ''}]` : '',
    m.image ? `[bild: ${m.alt ?? 'bild'}]` : '',
    m.text ?? '',
    m.deleted ? '(raderades av avsändaren efter några sekunder; du hann läsa det, men det går inte att vidarebefordra)' : '',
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
    ev('sms', { id: m.id, chatt: chat, från: m.from, text: m.text, fwdFrom: m.fwdFrom, nyhet: m.news?.head, bild: m.alt, raderat: m.deleted, smsTid: stamp(m.t) });
  }
  for (const l of s.log.slice(logged)) {
    ev(`motor.${l.kind}`, { vem: l.who, text: l.text, logTid: stamp(l.t) });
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
Ditt mål: förstå vad som pågår runt numret. Det behöver inte ha hänt något brott. Om det blir ett polisärende frågar polisen dig till slut vem du tror är skyldig.
Din spelstil: ${PERSONAS[PERSONA]}

Du kan:
- skicka sms: {"typ":"sms","till":"<adress>","text":"..."} (adress = numret, eller grupp:<id>)
- vidarebefordra ett mottaget sms: {"typ":"vidarebefordra","id":<sms-nummer>,"till":"<adress>"}
- spara ett nummer som kontakt (bara nya eller ändrade namn): {"typ":"spara","nummer":"<nummer>","namn":"<namn>"}
- peka ut någon: {"typ":"peka_ut","nummer":"<nummer>","stugan":true|false}. Före slutet blir det ett tips till polisen, och spelet fortsätter. Ditt slutliga svar ger du när polisen ber om det. Tipsa inte om samma person två gånger utan något nytt: vidarebefordra hellre de sms som styrker misstanken.
Polisen behöver bevis för ett gripande: vidarebefordra sms som visar vad som hände, eller berätta vad du har sett.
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
      : 'Det har kommit nya sms. Vad gör du? Gör högst 3 saker, som en människa som skriver i sin telefon.',
  ].join('\n');
  let raw = '';
  const t0 = Date.now();
  try {
    raw = (await cli(PLAYER_MODEL, PLAYER_SYSTEM, prompt)).text;
    ev('llm.spelare', { modell: PLAYER_MODEL, system: sysRef(PLAYER_SYSTEM), prompt, svar: raw, ms: Date.now() - t0, tvingad: forced });
  } catch (err) {
    ev('llm.fel', { vem: 'spelare', fel: String(err).slice(0, 300) });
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
  ev('spelare.tankar', { text: r.tankar });
  for (const h of (r.handlingar ?? []).slice(0, 3)) {
    ev('spelare.handling', h);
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
      if (found?.[1].deleted) {
        ev('spelare.nekad', { orsak: 'raderat sms går inte att vidarebefordra', id: h.id });
        out(`  - ⛔ _försökte vidarebefordra ett raderat sms_`);
      } else if (chat && found) {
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
      if (id && c.endings.accusable.includes(id) && !s.endReached && !forced) {
        if (!e.tip(id)) {
          ev('spelare.nekad', { orsak: 'samma tips inom en timme', om: id });
          continue;
        }
        earlyTips.push(`${stamp(s.t)} ${id}`);
        out(`\n### Tidigt utpekande blev ett tips till polisen: ${e.char(id)?.name}\n`);
        continue;
      }
      if (id && c.endings.accusable.includes(id)) {
        const stugan = h.stugan && s.t >= parseAt(c.endings.choices[0]?.availableFrom ?? '99 00:00');
        const res = e.accuse(id, stugan ? c.endings.choices[0]?.id : undefined);
        ev('utpekad', { ...res });
        out(`\n## Pekade ut ${e.char(id)?.fullName} ${stugan ? '(efter stugan)' : ''}: ${res.right ? (res.strong ? 'RÄTT' : 'RÄTT MEN FÖR LITE BEVIS') : 'FEL'} (bevis: ${res.evidence?.join(', ') || 'inga'})\n`);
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
    for (let i = 0; i < 100000 && !s.ended && s.t < STOP; i++) {
      await e.idle();
      if (world?.pending) {
        await world.runDue();
        await e.idle();
      }
      flushGame();
      const incoming = Object.values(s.chats)
        .flat()
        .filter((m) => m.id > seenForPlayer && m.from !== 'player' && m.from !== 'system');
      if (incoming.length) {
        seenForPlayer = s.nextId - 1;
        const before = Object.values(s.chats).flat().filter((m) => m.from === 'player').length;
        now += 20_000; // spelaren läser
        await playerTurn();
        // ...och skriver: varje sms tar en stund att formulera.
        now += 12_000 * (Object.values(s.chats).flat().filter((m) => m.from === 'player').length - before);
        policeTips();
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
    if (!s.ended && s.t < STOP) await playerTurn(true);
    flushGame();
    const st = Object.entries(s.agents)
      .map(([id, a]) => `${id}: stress ${a.stress}, förstår ${a.revealed ? 'ja' : 'nej'}, turer ${Object.values(a.used).reduce((x, y) => x + y, 0)}`)
      .join('\n- ');
    const accusedAt = s.ended ? stamp(s.t) : '-';
    const clues = cluesReached();
    const evidence = s.ended?.evidence ?? e.evidenceGiven();
    out(
      `\n## Mätvärden\n- Tidiga tips: ${earlyTips.join(', ') || '-'}\n- Utpekad: ${s.ended?.accused ?? '-'} (${s.ended?.right ? (s.ended.strong ? 'rätt' : 'rätt men för lite bevis') : 'fel'}) ${accusedAt}\n- Bevis till polisen: ${evidence.join(', ') || '-'}\n- Ledtrådar i telefonen (${clues.length}/${Object.keys(CLUES).length}): ${clues.join(', ')}${world ? `\n- Dolda scener: ${world.stats.scenes}, stoppade av spärr: ${world.stats.guarded}, över budget: ${world.stats.dropped}, spår till spelaren: ${world.stats.traces}, anrop: ${world.stats.calls}` : ''}`,
    );
    appendFileSync(
      `${OUT}/results.jsonl`,
      JSON.stringify({ persona: PERSONA, tag: TAG, config: RIG ? CFG : null, earlyTips, accused: s.ended?.accused, right: s.ended?.right, strong: s.ended?.strong, evidence, at: accusedAt, t: s.t, minutes: Math.round(now / 60000), clues, agentCalls: provider.calls, playerSms: Object.values(s.chats).flat().filter((m) => m.from === 'player').length, policeReplies: (s.chats[e.tipTo] ?? []).filter((m) => m.from === e.tipTo).length, world: world?.stats, wallMinutes: Math.round((Date.now() - started) / 60000) }) + '\n',
    );
    out(
      `\n## Sammanfattning\n- Speltid för en människa (simulerad): ${(now / 60000).toFixed(0)} min\n- Agentanrop: ${provider.calls}, tokens in/ut: ${s.usage.inputTokens}/${s.usage.outputTokens}\n- Körtid: ${((Date.now() - started) / 60000).toFixed(1)} min\n- ${st}\n- Spärrar som slog till: ${s.log.filter((l) => l.kind === 'guard').length}\n- Resultat: ${s.ended ? (s.ended.right ? 'rätt' : 'fel') + ' (' + s.ended.accused + ')' : 'ingen utpekad'}`,
    );
  },
  4 * 60 * 60 * 1000,
);
