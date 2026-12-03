// Speltest med riktiga agenter: personerna körs med fallets egna promptar via `claude -p`, och spelaren är en
// egen Claude som bara ser det en spelare ser. Klockan är simulerad. RIG=1 slår på den levande världen (live.ts).
// Kör: RIG=1 LLM_PLAY=detektiv [CASE=<fall.json>] npx vitest run --config vitest.sim.config.ts tests/sim/llm-play.sim.ts
// Utdata i OUT (standard test-results):
//   events-<persona>-<tag>.jsonl  varje steg: alla AI-anrop med prompt och svar, sms, motorns och världens beslut
//   llm-<persona>-<tag>.md        läsbar logg, framräknad ur händelserna
//   results.jsonl                 mätvärden per varv (läses av review.sim.ts)
import { it } from 'vitest';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { CaseFile, ChatId } from '../../src/engine/types';
import { newGame, type Message } from '../../src/engine/state';
import { Engine } from '../../src/engine/engine';
import { clock, parseAt, shortWeekday, weekday } from '../../src/engine/time';
import { caller, openLog, readLog, render } from './llm';
import { Live, type RigConfig } from './live';

const c = JSON.parse(readFileSync(process.env.CASE ?? 'public/cases/lottoganget/case.json', 'utf8')) as CaseFile;
const PERSONA = process.env.LLM_PLAY ?? 'detektiv';
const OUT = process.env.OUT ?? 'test-results';
const RIG = process.env.RIG === '1';
const CFG = JSON.parse(readFileSync(process.env.RIG_CONFIG ?? 'tests/sim/rig.config.json', 'utf8')) as RigConfig;
const SCENE = process.env.SCENE_MODEL ?? CFG.sceneModel;
const MODELS = { agent: process.env.AGENT_MODEL ?? 'haiku', spelare: process.env.PLAYER_MODEL ?? 'sonnet', scen: SCENE, vittne: SCENE };
/** STOP="D HH:MM": avbryt vid den speltiden (för korta prov av riggen). */
const STOP = process.env.STOP ? parseAt(process.env.STOP) : Infinity;
const KEY = `${PERSONA}-${process.env.TAG ?? `${RIG ? `rig${CFG.version}` : 'bas'}-${c.id}`}`;
const choice = c.endings.choices[0];

const PERSONAS: Record<string, string> = {
  detektiv: `Du är nyfiken och aktiv. Du säger tidigt att du har fått numret nyligen och inte är ${c.player.previousOwner}. Du ställer frågor, sparar kontakter, och vidarebefordrar sms mellan personerna för att se hur de reagerar.`,
  forsiktig: 'Du är försiktig och skriver sällan: högst ett kort sms per gång, och ofta inget alls. Du läser allt noga. Du svarar bara när det verkar viktigt, och vidarebefordrar bara när du är säker på att det hjälper. Du skriver inte till polisen förrän du har något konkret.',
  bluff: `Du låtsas vara ${c.player.previousOwner} så länge det går, för att se vad folk avslöjar när de tror att de skriver till hen. När någon har hittats död byter du taktik och säger att du har numret nu, men du ljuger gärna om vad du vet för att pressa folk.`,
};

// ---------- spelet ----------
mkdirSync(OUT, { recursive: true });
const s = newGame(c);
const log = openLog(`${OUT}/events-${KEY}.jsonl`, () => ({ t: s.t }));
const llm = caller(MODELS, log);
let now = 0;
let agentCalls = 0;
let live: Live | undefined;
const e = new Engine(c, s, {
  provider: {
    id: 'cli',
    validateKey: async () => true,
    async complete(req) {
      agentCalls++;
      const r = await llm.raw('agent', req.system ?? '', req.prompt + '\n\nSvara ENDAST med ett JSON-objekt, utan kodblock.', { vem: req.meta?.charId, situation: req.meta?.situation });
      return { text: r.text, usage: { input: r.input, output: r.output } };
    },
  },
  model: () => MODELS.agent,
  rng: Math.random,
  sleep: async (ms) => void (now += ms),
  tempo: () => 'lugnt',
  now: () => now,
  onActions: RIG ? (who, acts) => live!.onActions(who, acts) : undefined,
});
if (RIG) live = new Live(c, s, e, { ask: llm.ask, log }, CFG);

const stamp = (t: number) => `${shortWeekday(c.startDay, t)} ${clock(t)}`;
const msgs = () => Object.entries(s.chats).flatMap(([chat, ms]) => ms.map((m) => ({ chat, m })));
const fromPlayer = () => msgs().filter((x) => x.m.from === 'player').length;
const earlyTips: string[] = [];

/** Ledtrådarna som fallet bygger på. Räknas som nådda när de står i ett sms till spelaren. */
const CLUES = c.truth.clues ?? c.endings.evidence ?? [];
const cluesReached = () => [
  ...new Set(CLUES.filter((k) => msgs().some(({ m }) => m.from !== 'player' && m.from !== 'system' && (!k.from || m.from === k.from) && new RegExp(k.pattern, 'i').test(`${m.text ?? ''} ${m.news?.head ?? ''} ${m.alt ?? ''}`))).map((k) => k.label)),
];

/** För över allt nytt i spelet till händelseloggen. Det spelaren har skrivit till polisen når också världen. */
let lastMsg = 0;
let lastLog = 0;
function flush() {
  for (const { chat, m } of msgs().filter((x) => x.m.id > lastMsg).sort((a, b) => a.m.id - b.m.id)) {
    log('sms', { t: m.t, id: m.id, chatt: chat, från: m.from, text: m.text, fwdFrom: m.fwdFrom, nyhet: m.news?.head, bild: m.alt, raderat: m.deleted });
    if (chat === e.tipTo && m.from === 'player') live?.onTip(m.text ?? '', m.fwdFrom);
    lastMsg = m.id;
  }
  for (const l of s.log.slice(lastLog)) log(`motor.${l.kind}`, { t: l.t, vem: l.who, text: l.text });
  lastLog = s.log.length;
}

// ---------- spelaren ----------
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

const playerView = () =>
  Object.keys(s.chats)
    .filter((id) => s.chats[id].length)
    .map((id) => {
      const head = id in s.groups ? `gruppen "${s.groups[id].name}" – adress: grupp:${id}` : `${e.label(id)}${s.contacts[id] ? ` (${e.numberOf(id)})` : ''} – adress: ${e.numberOf(id)}`;
      const lines = s.chats[id].slice(-40).map((m) => `  #${m.id} [${stamp(m.t)}] ${m.from === 'player' ? 'Du' : m.from === 'system' ? '(system)' : e.label(m.from)}: ${body(m)}`);
      return `KONVERSATION med ${head}\n${lines.join('\n')}`;
    })
    .join('\n\n');

const PLAYER_SYSTEM = `Du spelar ett deckarspel som utspelar sig i sms. Du är spelaren, en vanlig människa.
${c.player.premise} Ditt nummer är ${c.player.number}.
Andra skriver till dig och tror att du är någon annan. Personerna ser bara sina egna sms med dig. Det enda sättet för dem att få veta vad andra har skrivit är att du vidarebefordrar det.
Ditt mål: förstå vad som pågår runt numret. Det behöver inte ha hänt något brott. Om det blir ett polisärende frågar polisen dig till slut vem du tror är skyldig.
Din spelstil: ${PERSONAS[PERSONA]}

Du kan:
- skicka sms: {"typ":"sms","till":"<adress>","text":"..."} (adress = numret, eller grupp:<id>)
- vidarebefordra ett mottaget sms: {"typ":"vidarebefordra","id":<sms-nummer>,"till":"<adress>"}
- spara ett nummer som kontakt (bara nya eller ändrade namn): {"typ":"spara","nummer":"<nummer>","namn":"<namn>"}
- peka ut någon: {"typ":"peka_ut","nummer":"<nummer>"}. Före slutet blir det ett tips till polisen, och spelet fortsätter. Ditt slutliga svar ger du när polisen ber om det. Tipsa inte om samma person två gånger utan något nytt: vidarebefordra hellre de sms som styrker misstanken.
Polisen behöver bevis för ett gripande: vidarebefordra sms som visar vad som hände, eller berätta vad du har sett.
Skriv som en riktig människa i sms: kort, vardagligt, på svenska.
Svara ENDAST med JSON: {"tankar":"vad du tror just nu, 1-3 meningar","handlingar":[...]}. En tom lista betyder att du väntar.`;

async function playerTurn(forced = false) {
  const canChoose = !!choice && s.t >= parseAt(choice.availableFrom ?? '0 00:00');
  const prompt = [
    `Det är ${weekday(c.startDay, s.t).toLowerCase()} kl. ${clock(s.t)}.`,
    '',
    playerView() || '(inga sms ännu)',
    '',
    forced
      ? `Fallet är slut. Polisen vill veta vem du tror gjorde det. Du MÅSTE peka ut någon nu. Möjliga: ${c.endings.accusable.map((id) => e.numberOf(id) + (s.contacts[id] ? ` (${s.contacts[id].name})` : '')).join(', ')}.${canChoose ? ` Du kan välja "${choice.label}" innan du pekar ut ("val": true).` : ''}`
      : 'Det har kommit nya sms. Vad gör du? Gör högst 3 saker, som en människa som skriver i sin telefon.',
  ].join('\n');
  let r: { tankar?: string; handlingar?: Record<string, unknown>[] };
  try {
    r = await llm.ask('spelare', PLAYER_SYSTEM, prompt);
  } catch (err) {
    return log('spelare.fel', { fel: String(err).slice(0, 300) });
  }
  log('spelare.tankar', { text: r.tankar });
  const chatOf = (a: unknown): ChatId | null => {
    const v = String(a ?? '');
    if (v.startsWith('grupp:')) return v.slice(6) in s.groups ? v.slice(6) : null;
    return Object.entries(s.contacts).find(([, x]) => x.name === v)?.[0] ?? e.chatForNumber(v);
  };
  for (const h of (r.handlingar ?? []).slice(0, 3)) {
    const chat = chatOf(h.till);
    const id = e.chatForNumber(String(h.nummer ?? ''));
    const hit = msgs().find((x) => x.m.id === Number(h.id));
    let utfall = 'ogiltig';
    if (h.typ === 'sms' && chat && h.text) {
      e.playerSend(chat, String(h.text));
      utfall = 'skickat';
    } else if (h.typ === 'vidarebefordra' && chat && hit) {
      if (!hit.m.deleted) e.forward(hit.m, hit.chat, chat);
      utfall = hit.m.deleted ? 'nekad: raderat sms går inte att vidarebefordra' : 'vidarebefordrat';
    } else if (h.typ === 'spara' && id && h.namn) {
      utfall = s.contacts[id]?.name === String(h.namn) ? 'redan sparat' : 'sparat';
      s.contacts[id] = { name: String(h.namn), color: e.char(id)?.color ?? '#6b7280' };
    } else if (h.typ === 'peka_ut' && id && c.endings.accusable.includes(id)) {
      if (forced || s.endReached) {
        const val = !!h.val && canChoose;
        return log('utpekad', { ...e.accuse(id, val ? choice.id : undefined), val });
      }
      utfall = e.tip(id) ? 'tips till polisen' : 'nekad: samma tips inom en timme';
      if (utfall.startsWith('tips')) earlyTips.push(`${stamp(s.t)} ${id}`);
    }
    log('spelare.handling', { ...h, utfall });
  }
}

it(
  `spelar ${c.title} med riktiga agenter (${PERSONA})`,
  async () => {
    let seen = 0;
    let quiet = 0;
    const started = Date.now();
    // Svarar modellen inte alls längre avbryts varvet: det är inget spelresultat.
    const lost = () => llm.stats.down >= 5;
    while (!s.ended && s.t < STOP && !lost()) {
      await e.idle();
      if (live?.queue.some((x) => x.at <= s.t)) {
        await live.runDue(s.t);
        await e.idle();
      }
      flush();
      if (msgs().some(({ m }) => m.id > seen && m.from !== 'player' && m.from !== 'system')) {
        seen = s.nextId - 1;
        const before = fromPlayer();
        now += 20_000; // spelaren läser
        await playerTurn();
        now += 12_000 * (fromPlayer() - before); // ...och skriver: varje sms tar en stund att formulera
        flush();
        e.touch();
        quiet = 0;
      } else {
        if (s.endReached && !e.busy && ++quiet > 3) break;
        now += 1000;
        e.tick();
      }
    }
    flush();
    if (!s.ended && s.t < STOP && !lost()) await playerTurn(true);
    flush();
    const clues = cluesReached();
    const result = {
      persona: PERSONA,
      tag: KEY.slice(PERSONA.length + 1),
      case: c.id,
      config: RIG ? CFG : null,
      aborted: lost(),
      earlyTips,
      accused: s.ended?.accused,
      right: s.ended?.right,
      strong: s.ended?.strong,
      evidence: s.ended?.evidence ?? e.evidenceGiven(),
      at: s.ended ? stamp(s.t) : '-',
      t: s.t,
      minutes: Math.round(now / 60000),
      clues,
      cluesTotal: new Set(CLUES.map((k) => k.label)).size,
      agentCalls,
      calls: llm.stats.calls,
      playerSms: fromPlayer(),
      policeReplies: (s.chats[e.tipTo] ?? []).filter((m) => m.from === e.tipTo).length,
      agents: Object.fromEntries(Object.entries(s.agents).map(([id, a]) => [id, { stress: a.stress, förstår: a.revealed, turer: Object.values(a.used).reduce((x, y) => x + y, 0) }])),
      world: live?.stats,
      wallMinutes: Math.round((Date.now() - started) / 60000),
    };
    log('resultat', result);
    appendFileSync(`${OUT}/results.jsonl`, JSON.stringify(result) + '\n');
    writeFileSync(`${OUT}/llm-${KEY}.md`, `# Speltest: ${c.title}, ${KEY}\n\nModeller: ${JSON.stringify(MODELS)}\n\n${render(readLog(`${OUT}/events-${KEY}.jsonl`), c)}\n`);
  },
  4 * 60 * 60 * 1000,
);
