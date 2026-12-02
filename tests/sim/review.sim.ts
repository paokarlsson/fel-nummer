// Granskning efter en omgång speltest. Läser händelseloggarna, gör automatiska kontroller,
// låter en kritiker (Claude) läsa varje varv, och skriver feedback till nästa version av riggen.
// Allt räknas fram ur händelseloggarna (events-*.jsonl): mätvärden, kontroller och den läsbara loggen.
// Kör: OUT=<mapp med events-*.jsonl> npx vitest run --config vitest.sim.config.ts tests/sim/review.sim.ts
// Utdata: <OUT>/review-<persona>-<tag>.json, <OUT>/omgang.md, och en sammanfattning i tests/sim/FEEDBACK.md
import { it } from 'vitest';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import type { CaseFile } from '../../src/engine/types';
import { clock, dayIndex, minuteOfDay, shortWeekday } from '../../src/engine/time';
import { caller, openLog, readLog, render, type Ev } from './llm';

const OUT = process.env.OUT ?? 'test-results';
const CRITIC = process.env.CRITIC_MODEL ?? 'sonnet';
const FEEDBACK = process.env.FEEDBACK_FILE ?? 'tests/sim/FEEDBACK.md';
const c = JSON.parse(readFileSync(process.env.CASE ?? 'public/cases/lottoganget/case.json', 'utf8')) as CaseFile;
const names = Object.fromEntries(c.characters.map((x) => [x.id, x.name]));
const stamp = (t: number) => `${shortWeekday(c.startDay, t)} ${clock(t)}`;

const llm = caller({ kritiker: CRITIC }, openLog(`${OUT}/review.jsonl`));
interface Finding {
  kontroll: string;
  antal: number;
  exempel: string[];
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-zåäö0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
function similar(a: string, b: string) {
  const A = new Set(norm(a).split(' '));
  const B = new Set(norm(b).split(' '));
  if (!A.size || !B.size) return 0;
  let both = 0;
  for (const w of A) if (B.has(w)) both++;
  return both / Math.max(A.size, B.size);
}

/** Automatiska kontroller på ett varvs händelser. */
function checks(evs: Ev[]): { findings: Finding[]; numbers: Record<string, unknown> } {
  const sms = evs.filter((x) => x.type === 'sms') as (Ev & { t: number; chatt: string; från: string; text?: string })[];
  const findings: Finding[] = [];
  const add = (kontroll: string, exempel: string[]) => findings.push({ kontroll, antal: exempel.length, exempel: exempel.slice(0, 6) });

  // 1. Upprepningar: samma person säger nästan samma sak igen.
  const rep: string[] = [];
  const byChar: Record<string, string[]> = {};
  for (const m of sms) {
    if (!m.text || !names[m.från]) continue;
    const prev = (byChar[m.från] ??= []);
    const hit = prev.find((p) => similar(p, m.text!) >= 0.8 && norm(m.text!).length > 12);
    if (hit) rep.push(`${stamp(m.t)} ${names[m.från]}: "${m.text}" (liknar "${hit}")`);
    prev.push(m.text);
  }
  add('upprepning', rep);

  // 2. Tjat: en person skriver privat igen fast de två senaste sms:en i chatten var hens egna, utan svar.
  const nag: string[] = [];
  const chats: Record<string, typeof sms> = {};
  for (const m of sms) {
    const list = (chats[m.chatt] ??= []);
    const lastTwo = list.slice(-2);
    if (names[m.från] && m.chatt === m.från && lastTwo.length === 2 && lastTwo.every((x) => x.från === m.från) && lastTwo[0].t !== m.t)
      nag.push(`${stamp(m.t)} ${names[m.från]}: "${m.text}"`);
    list.push(m);
  }
  add('tjat utan svar', nag);

  // 3. Döda perioder: mer än sex speltimmar utan inkommande sms medan folk är vakna (08–22).
  const dead: string[] = [];
  const incoming = sms.filter((m) => m.från !== 'player' && m.från !== 'system').map((m) => m.t);
  for (let i = 1; i < incoming.length; i++) {
    const a = incoming[i - 1];
    const b = incoming[i];
    if (dayIndex(a) === dayIndex(b) && b - a > 360 && minuteOfDay(a) >= 8 * 60 && minuteOfDay(b) <= 22 * 60) dead.push(`${stamp(a)}–${clock(b)}`);
  }
  add('död period', dead);

  // 4. Polisen: samma svar flera gånger.
  const pol = sms.filter((m) => m.från === 'polis' && m.text);
  const polRep = pol.filter((m, i) => pol.slice(0, i).some((p) => norm(p.text!) === norm(m.text!))).map((m) => `${stamp(m.t)} "${m.text}"`);
  add('polisen upprepar sig', polRep);

  // 5. Motorn, världen och riggen.
  const count = (type: string, re?: RegExp) => evs.filter((x) => x.type === type && (!re || re.test(String(x.text ?? '')))).length;
  const calls = evs.filter((x) => x.type === 'llm');
  const byRole: Record<string, number> = {};
  for (const x of calls) {
    const k = x.roll === 'agent' ? `agent:${x.situation}` : x.roll;
    byRole[k] = (byRole[k] ?? 0) + 1;
  }
  const world = (kind: string) => evs.filter((x) => x.type === 'värld' && x.kind === kind).length;
  const numbers = {
    anrop: { ...byRole, totalt: calls.length },
    'ms per anrop (median)': median(calls.map((x) => Number(x.ms) || 0)),
    fel: count('llm.fel'),
    'ogiltiga svar': count('motor.abstain', /ogiltigt/),
    spärrar: count('motor.guard'),
    avstod: count('motor.abstain', /avstod/),
    upptagen: count('motor.abstain', /upptagen/),
    'slut på kvot': count('motor.abstain', /kvot/),
    'sms från personer': sms.filter((m) => names[m.från]).length,
    'sms från spelaren': sms.filter((m) => m.från === 'player').length,
    'värld: scener': world('scen'),
    'värld: misslyckade scener': world('misslyckad'),
    'värld: iakttagelser': world('iakttagelse'),
    'värld: missade samtal': world('missat'),
    'rigg: planerade scener': count('rigg.scen.planerad'),
    'rigg: avvisade handlingar': count('rigg.handling.avvisad'),
    'rigg: flyttade scener': count('rigg.scen.flyttad'),
    'rigg: spår till spelaren': count('rigg.spår'),
    'rigg: spår stoppade': count('rigg.spår.stoppat'),
    'rigg: upprepade tips': count('rigg.tips.upprepat'),
  };
  return { findings, numbers };
}

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}

const CRITIC_SYSTEM = `Du granskar ett speltest av ett interaktivt deckaräventyr i sms ("Fel nummer"). Personerna är AI-agenter; spelaren är också en AI som spelar en viss stil.
En dold värld låter personerna ringa och träffa varandra och polisen; det dolda syns i loggen med 🔒, riggens beslut med ⚙️ och spelarens tankar med 💭.
Målet med spelet: spännande, rättvist (allt avgörande ska kunna nås i telefonen), realistiskt (personerna beter sig som riktiga människor), och lagom långt (cirka 90 minuter för en människa).
Bedöm det du ser i loggen, inte det du tror. Citera korta exempel med tid. Skilj på fel i riggen, i fallet (berättelsen), i motorn och hos testspelaren.
Svara ENDAST med JSON:
{"betyg":{"spänning":1-5,"rättvisa":1-5,"realism":1-5,"tempo":1-5,"begriplighet":1-5},
 "bästa_ögonblick":["kort, med tid"],
 "problem":[{"titel":"kort","allvar":1-3,"kategori":"rigg|fall|motor|testspelare","exempel":"citat med tid","förslag":"konkret ändring"}],
 "config_förslag":[{"nyckel":"namn i rig.config.json","värde":"nytt värde","motivering":"kort"}],
 "sammanfattning":"2–3 meningar"}`;

async function critic(md: string, numbers: unknown, findings: Finding[], result: unknown, config: unknown) {
  // Loggen kan vara lång: behåll början, slutet och alla dolda scener och tankar i mitten.
  const max = 70_000;
  let log = md;
  if (log.length > max) {
    const lines = md.split('\n');
    const keep = lines.filter((l, i) => i < 150 || i > lines.length - 250 || /^>|🔒|vidarebefordrat|##/.test(l));
    log = keep.join('\n').slice(0, max);
  }
  const prompt = [
    `INSTÄLLNINGAR (rig.config.json)\n${JSON.stringify(config)}`,
    `\nRESULTAT\n${JSON.stringify(result)}`,
    `\nMÄTVÄRDEN\n${JSON.stringify(numbers)}`,
    `\nAUTOMATISKA KONTROLLER\n${JSON.stringify(findings)}`,
    `\nLOGG\n${log}`,
  ].join('\n');
  return llm.ask<Record<string, unknown>>('kritiker', CRITIC_SYSTEM, prompt).catch((e) => ({ sammanfattning: String(e).slice(0, 500) }));
}

const ROUND_SYSTEM = `Du sammanfattar en omgång speltester av ett sms-deckarspel för den som ska bygga nästa version av testriggen och fallet.
Du får granskningar av flera varv (olika spelstilar), med mätvärden. Väg ihop dem: vad är genomgående, vad är tillfälligt?
Svara ENDAST med JSON:
{"läge":"2–4 meningar om var spelet står nu",
 "prioriterat":[{"titel":"kort","varför":"med belägg från varven","ändring":"konkret, var i koden eller fallet","kategori":"rigg|fall|motor|testspelare"}],
 "config":{"nyckel":"värde"},
 "behåll":["det som fungerar och inte ska ändras"],
 "mät_nästa_gång":["vad nästa omgång ska kontrollera"]}`;

it(
  'granskar en omgång speltest',
  async () => {
    if (!existsSync(OUT)) throw new Error(`Hittar inte ${OUT}`);
    const results = existsSync(`${OUT}/results.jsonl`) ? readLog(`${OUT}/results.jsonl`) : [];
    const runs = readdirSync(OUT).filter((f) => /^events-.+\.jsonl$/.test(f));
    const reviews: Record<string, unknown>[] = [];
    for (const f of runs) {
      const key = f.replace(/^events-|\.jsonl$/g, '');
      const [persona, tag] = [key.split('-')[0], key.split('-').slice(1).join('-')];
      const evs = readLog(`${OUT}/${f}`);
      const result = results.find((r) => r.persona === persona && r.tag === tag) ?? null;
      const { findings, numbers } = checks(evs);
      const crit = await critic(render(evs, c), numbers, findings, result, result?.config);
      const review = { varv: key, persona, tag, resultat: result, mätvärden: numbers, kontroller: findings, kritik: crit };
      reviews.push(review);
      writeFileSync(`${OUT}/review-${key}.json`, JSON.stringify(review, null, 2));
    }
    const brief = reviews.map((r) => ({ varv: r.varv, resultat: r.resultat, mätvärden: r.mätvärden, kontroller: (r.kontroller as Finding[]).map((x) => ({ ...x, exempel: x.exempel.slice(0, 2) })), kritik: r.kritik }));
    const sum = await llm.ask<Record<string, unknown>>('kritiker', ROUND_SYSTEM, JSON.stringify(brief)).catch((e) => ({ läge: String(e).slice(0, 800) }));
    const md = roundMd(reviews, sum, results);
    writeFileSync(`${OUT}/omgang.md`, md);
    writeFileSync(`${OUT}/omgang.json`, JSON.stringify({ reviews, sammanfattning: sum }, null, 2));
    if (!existsSync(FEEDBACK)) writeFileSync(FEEDBACK, FEEDBACK_HEAD);
    appendFileSync(FEEDBACK, md + '\n');
  },
  60 * 60 * 1000,
);

const FEEDBACK_HEAD = `# Feedback från speltesten

Varje omgång speltest (\`tests/sim/llm-play.sim.ts\`) granskas av \`tests/sim/review.sim.ts\`, och sammanfattningen läggs till här.
Läs den senaste omgången innan du ändrar riggen (\`tests/sim/world.ts\`, \`tests/sim/live.ts\`, \`tests/sim/rig.config.json\`), motorn eller fallet.
Fullständiga loggar (alla AI-anrop med prompt och svar) ligger i omgångens mapp och checkas inte in.

`;

function roundMd(reviews: Record<string, any>[], sum: Record<string, any>, results: any[]): string {
  const date = new Date().toISOString().slice(0, 10);
  const tags = [...new Set(reviews.map((r) => r.tag))].join(', ');
  const title = results[0]?.case === c.id ? c.title : '';
  const rows = reviews.map((r) => {
    const x = r.resultat ?? {};
    const b = r.kritik?.betyg ?? {};
    const calls = r.mätvärden?.anrop?.totalt ?? '-';
    return `| ${r.persona} | ${x.accused ?? '-'} ${x.right ? (x.strong ? '✓' : '✓ (svagt)') : '✗'} | ${x.at ?? '-'} | ${x.minutes ?? '-'} | ${calls} | ${(x.evidence ?? []).length} | ${(x.clues ?? []).length}/${x.cluesTotal ?? '?'} | ${(x.earlyTips ?? []).length} | ${b.spänning ?? '-'}/${b.rättvisa ?? '-'}/${b.realism ?? '-'}/${b.tempo ?? '-'} |`;
  });
  return [
    `## Omgång ${date} (${[title, tags].filter(Boolean).join(', ')})`,
    '',
    `Inställningar: \`${JSON.stringify(results[0]?.config ?? null)}\``,
    '',
    '| Spelstil | Utpekad | När | Min | Anrop | Bevis | Ledtrådar | Tips | Spänning/rättvisa/realism/tempo |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows,
    '',
    sum.läge ?? '',
    '',
    '**Prioriterat till nästa version**',
    ...(sum.prioriterat ?? []).map((p: any, i: number) => `${i + 1}. **${p.titel}** (${p.kategori}): ${p.varför} → ${p.ändring}`),
    '',
    `**Föreslagna inställningar:** \`${JSON.stringify(sum.config ?? {})}\``,
    '',
    '**Behåll:** ' + (sum.behåll ?? []).join('; '),
    '',
    '**Mät nästa gång:** ' + (sum.mät_nästa_gång ?? []).join('; '),
    '',
  ].join('\n');
}
