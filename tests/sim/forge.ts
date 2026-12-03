// Fallgenerator. En rollista utan mördare simuleras fram i världsmotorn (world.ts): en spelledare väljer
// scener tills någon har dött och hittats, eller tiden är ute. Det som hände fryses till sanning och
// kompileras till ett spelbart fall (samma format som case.json). Vem som dör, vem som är ansvarig, vem
// som såg vad och vilka sms som hamnar hos spelaren (de som gick till det gamla numret) kommer ur simuleringen.
import { readFileSync } from 'node:fs';
import type { CaseCharacter, CaseEvent, CaseFile, Evidence } from '../../src/engine/types';
import { parseAt } from '../../src/engine/time';
import { validateCase } from '../../src/engine/validate';
import { clamp, list, type Ask } from './llm';
import { FICTION, at, World, type Setting } from './world';

export interface Cast extends Setting {
  id: string;
  title: string;
  teaser: string;
  language: string;
  /** Det som startar allt, och som ingen person rår över (t.ex. en lottovinst). */
  premiseEvents: CaseEvent[];
  /** deadline: har ingen dött då förkastas världen. stop: då slutar simuleringen. */
  sim: { deadline: string; stop: string };
}

/** Läser en rollista: ett befintligt fall utan sitt mord. Det som någon vet efter "cut" stryks, och det filen själv anger läggs ovanpå. */
export function loadCast(file: string): Cast {
  const o = JSON.parse(readFileSync(file, 'utf8'));
  const { truth: _t, endings: _e, events, ...base } = JSON.parse(readFileSync(o.case, 'utf8')) as CaseFile;
  const early = <T extends { at: string }>(xs: T[] = []) => xs.filter((x) => parseAt(x.at) <= parseAt(o.cut));
  return {
    ...base,
    ...o,
    premiseEvents: events.filter((e) => o.premise.includes(e.at)),
    characters: base.characters.map(({ aliveUntil: _a, later: _l, mockLines: _m, guards: _g, ...x }) => ({ ...x, knows: early(x.knows), ...o.characters[x.id] })),
    services: base.services.map((x) => ({ ...x, knows: early(x.knows), ...o.services[x.id] })),
  };
}

interface Plan {
  platser?: Record<string, string>;
  scener?: { om_minuter: number; typ: string; deltagare: string[]; plats?: string; upplägg: string }[];
  nästa_steg_minuter?: number;
  anteckning?: string;
}

/** Spelledaren väljer vad som händer härnäst, utifrån personernas kort och det som just har hänt. */
function direct(w: World, c: Cast, ask: Ask) {
  const own = w.name(w.owner);
  const phase = w.death
    ? `${w.name(w.death.victim)} är död (${w.stamp(w.death.t)}), men ingen har hittat kroppen än. Spela upp efterspelet realistiskt: den som var inblandad försöker skydda sig (städa, ljuga, skapa alibi, sms:a som om inget hänt), andra märker att ${w.name(w.death.victim)} inte svarar. Låt någon hitta kroppen när det är rimligt, senast ${w.stamp(parseAt(c.sim.stop))} (typ "fynd").`
    : `Ingen har dött än. Öka trycket på konflikter som redan finns i personernas kort, och låt dem krocka. Före ${w.stamp(parseAt(c.sim.deadline))} ska en konfrontation kunna gå så långt att någon dör, men du bestämmer inte vem, vem som orsakar det eller hur: du sätter bara upp möten där konflikter krockar, gärna där det kan gå illa (vatten, höjder, mörker, alkohol). Om det blir fysiskt avgör slumpen följden. Har ingen dött, fortsätt låta trycket växa.`;
  const system = `${FICTION}
Du är spelledaren i en dold simulering av några dagar på en liten ort. Du väljer vad som händer härnäst: vilka som träffas, ringer eller sms:ar, och var alla befinner sig. Du hittar inte på händelser som ingen person har skäl till: varje scen ska följa av någons mål, rädsla eller av något som just hänt.
Regler:
- Personer sover enligt sitt schema, är på jobbet, hemma eller ute. Ange en plats för alla som lever.
- Max 3 scener per steg. Scentyper: "möte" (fysiskt, 2–3 personer), "samtal" (telefon, 2 personer), "sms" (en skickar till en annan), "ensam" (en person gör något själv, t.ex. kör någonstans, letar, städar), "fynd" (någon hittar kroppen).
- Sms och samtal till ${own} från den som bara har hens GAMLA nummer når inte fram: de hamnar hos en okänd som har numret nu. Det är en viktig del av världen, låt det hända naturligt.
- Ingen läser tankar: personerna vet bara det som står i deras eget minne.
- Låt det vara vardagligt och trovärdigt. Inga seriemördare, inga planerade avrättningar. Döden kommer ur ett gräl, en knuff, panik.
Läge just nu: ${phase}
SVARA med JSON: {"platser": {"<id>": "<plats>"}, "scener": [{"om_minuter": <0–180>, "typ": "...", "deltagare": ["<id som tar initiativet>", "<id>", ...], "plats": "...", "upplägg": "vad som leder fram till scenen och vad personerna vill, inte hur det slutar"}], "nästa_steg_minuter": <30–240>, "anteckning": "kort, din bedömning av läget"}`;
  const prompt = [
    `Värld: ${c.world}`,
    `Nu: ${w.stamp()} (${at(w.t)}).`,
    `Fasta händelser (ingen kan veta något om dem innan de har hänt): ${c.premiseEvents.map((e) => `${w.stamp(parseAt(e.at))} ${e.from}: ${e.text ?? e.news?.head ?? ''}`).join(' | ')}`,
    '',
    'PERSONER',
    ...c.characters.filter((x) => w.alive(x.id)).map((x) => `${w.card(x.id, 25)}\nSchema: vaknar ${x.schedule?.wake}, sover ${x.schedule?.sleep}.${x.id === w.owner ? '' : ` Nummer till ${own}: ${w.onlyOld(x.id) ? 'bara det GAMLA' : 'det nya'}.`}\n`),
    'SENASTE I VÄRLDEN',
    w.recent() || '(inget än)',
  ].join('\n');
  return ask<Plan>('spelledare', system, prompt);
}

/** Kör världen tills någon har dött och hittats, eller tiden är ute. */
export async function simulate(w: World, c: Cast, ask: Ask): Promise<'klar' | 'ingen död'> {
  const stop = parseAt(c.sim.stop);
  // Världen börjar när premissen har inträffat: personernas kort utgår från den.
  w.t = Math.max(w.t, ...c.premiseEvents.slice(0, 1).map((e) => parseAt(e.at) + 1));
  for (let step = 0; step < 40 && !w.found && w.t <= stop; step++) {
    if (!w.death && w.t > parseAt(c.sim.deadline)) break;
    const plan = await direct(w, c, ask);
    for (const [id, p] of Object.entries(plan.platser ?? {})) if (id in w.where && w.alive(id)) w.where[id] = String(p);
    w.add({ t: w.t, kind: 'plan', who: [], text: plan.anteckning ?? '', data: { ...plan } });
    const start = w.t;
    const scenes = (plan.scener ?? []).slice(0, 3).sort((a, b) => (a.om_minuter ?? 0) - (b.om_minuter ?? 0));
    for (const sc of scenes) await w.play({ at: Math.max(w.t, start + clamp(Number(sc.om_minuter) || 0, 0, 180)), typ: String(sc.typ), who: list(sc.deltagare), plats: sc.plats, upplägg: String(sc.upplägg ?? '') });
    w.t = Math.max(w.t, start + clamp(Number(plan.nästa_steg_minuter) || 60, 30, 240));
  }
  if (!w.death) return 'ingen död';
  if (!w.found) {
    // Ingen i världen hittade kroppen i tid: då gör en förbipasserande det.
    w.found = { t: Math.max(w.t, stop), by: 'förbipasserande', place: w.death.place };
    w.add({ t: w.found.t, kind: 'fynd', who: [], place: w.death.place, text: `En förbipasserande hittar ${w.name(w.death.victim)} död och larmar polisen.` });
  }
  return 'klar';
}

// ---------- kompilatorn: från frusen värld till spelbart fall ----------

export async function compile(w: World, c: Cast, ask: Ask): Promise<{ cf: CaseFile; dropped: { id: string; why: string }[] }> {
  const d = w.death!;
  const found = w.found!;
  const victim = w.ch(d.victim)!;
  const owner = w.ch(w.owner)!;
  const living = c.characters.filter((x) => x.id !== d.victim);
  const toPlayer = w.log.filter((e) => e.kind === 'sms_till_gamla');
  const texters = [...new Set(toPlayer.map((e) => e.who[0]).filter((id) => id !== d.victim))];
  const memory = (id: string) => w.mem[id].map((m) => `- [${w.stamp(m.t)}, ${m.source}] ${m.text}`).join('\n');

  // Personernas kort efter dödsfallet: skrivs från deras eget minne, inte från sanningen.
  const later: Record<string, { secret: string; cover: string; story: string; goals: string; promptExtra: string }> = {};
  for (const x of living)
    later[x.id] = await ask(
      'kompilator',
      `${FICTION}
Du skriver en persons kort för ett sms-deckarspel, utifrån vad personen själv har varit med om i en simulering. Personen vet BARA det som står i minnet. Skriv i du-form.
- secret: det personen döljer (inklusive sådant som ser misstänkt ut fast hen är oskyldig).
- cover: vad personen säger i stället.
- story: personens bild av det som har hänt och läget nu, efter att ${victim.name} har hittats död.
- goals: vad personen vill nu.
- promptExtra: när och för vem personen skulle kunna berätta det hen vet (förtroende, tryck, rädsla). Inga klockslag, bara villkor.
Spelet går ut på att en okänd person har ${owner.name}s gamla nummer och får sms dit. Den okände står utanför kretsen och är den enda personen kan skriva till utan att det sprids på orten. Låt goals säga vad personen vill av den okände (få veta något, få hjälp, bli trodd, lätta sitt samvete), och låt promptExtra säga vad som får personen att berätta det hen vet för just den okände, inte bara för polisen.
SVARA med JSON: {"secret": "...", "cover": "...", "story": "...", "goals": "...", "promptExtra": "..."}`,
      `${x.fullName}. ${x.bio}\nFörut: hemlighet: ${x.secret} Läge: ${x.story}\n\nMinne:\n${memory(x.id)}`,
    );

  // Bevis, slut och sanning: skrivs från hela loggen och kontrolleras sedan mot vad personerna faktiskt vet.
  const R = await ask<{ evidence: Evidence[]; right: string; wrong: string; weak: string; timeline: string[]; secrets: Record<string, string>; title: string; teaser: string; foundText: string; newsHead: string; newsSub: string }>(
    'kompilator',
    `${FICTION}
Du gör om en simulering till slutet av ett sms-deckarspel. Spelaren har ${owner.name}s gamla nummer och har fått de sms som skickades dit. Spelaren kan bara få veta saker genom att personerna berättar i sms, och kan vidarebefordra sms till polisen.
- evidence: 3–6 bevis som pekar mot den ansvariga. Spelaren har bara kontakt med dem som har skrivit till numret: ${texters.join(', ') || 'ingen'}. Varje bevis ska vara något en av dem faktiskt vet (står i hens minne) och kan berätta i sms, eller ett sms som redan har kommit till spelaren. "from" är personens id (för ett sms till spelaren: avsändarens). "pattern" är ett kort regex (skiftlägesokänsligt, svenska) som matchar ordet eller frasen personen rimligen skulle använda i ett sms om det (t.ex. "diesel|dieselbil"). Inga bevis som bara den ansvariga själv vet, utom sms hen redan har skickat till spelaren.
- right: polisens upplösning när spelaren pekar ut rätt person med bevis (3–4 meningar). wrong: när spelaren pekar ut fel ({name} = den utpekade). weak: rätt person men för lite bevis ({name}).
- timeline: sanningen, 8–14 korta rader med veckodag och klockslag.
- secrets: en mening per person om vad hen döljer.
- title: fallets namn (2–3 ord). teaser: en kort mening som inte avslöjar något om vad som händer, bara att spelaren har fått ett nytt simkort och att någon kanske har haft numret innan. foundText: polisens kunskap när kroppen hittas (1–2 meningar, inga slutsatser). newsHead och newsSub: lokaltidningens rubrik och underrubrik om dödsfallet, utan namn på någon misstänkt.
SVARA med JSON: {"evidence": [{"id": "kort-id", "label": "...", "from": "<id>", "pattern": "..."}], "right": "...", "wrong": "...", "weak": "...", "timeline": [...], "secrets": {...}, "title": "...", "teaser": "...", "foundText": "...", "newsHead": "...", "newsSub": "..."}`,
    `Personer: ${living.map((x) => `${x.id} (${x.name})`).join(', ')}. Offer: ${victim.name}. Ansvarig: ${d.responsible ?? 'ingen'} (${d.how}, inte planerat).\n\nSANNINGSLOGG\n${w.recent(1e9)}\n\nSMS SOM KOM TILL SPELAREN\n${toPlayer.map((e) => `[${w.stamp(e.t)}] ${e.who[0]}: ${e.text}`).join('\n') || '(inga)'}\n\nVAD VAR OCH EN MINNS\n${living.map((x) => `## ${x.id}\n${memory(x.id)}`).join('\n\n')}`,
  );

  const characters = c.characters.map((x) => {
    const ch = { aliases: [], talk: 0.4, dailyBudget: 12, stress: 2, schedule: { wake: '07:00', sleep: '23:30' }, color: '#6b7280', ...x, knows: w.mem[x.id].map((m) => ({ at: at(m.t), text: m.text })), aliveUntil: x.id === d.victim ? at(d.t) : null } as CaseCharacter;
    // Den inblandade bär på det från dödsögonblicket, alla andra från fyndet.
    if (later[x.id]) ch.later = [{ at: at(x.id === d.responsible ? d.t : found.t), ...later[x.id] }];
    return ch;
  });
  const news = c.premiseEvents.find((e) => e.news);
  const endT = (Math.floor(found.t / 1440) + 2) * 1440 + 20 * 60 + 20;
  const events: CaseEvent[] = [
    ...c.premiseEvents,
    ...toPlayer.map((e) => ({ at: at(e.t), from: e.who[0], text: e.text })),
    ...(news ? [{ at: at(found.t + 180), from: news.from, news: { paper: news.news!.paper, head: R.newsHead, sub: R.newsSub } }] : []),
    { at: at(endT), from: 'polis', text: 'Polisen igen. Vi behöver din bedömning nu. Vem tror du gjorde det?', end: true },
  ].sort((a, b) => parseAt(a.at) - parseAt(b.at));
  const evidence = checkEvidence(w, R.evidence ?? [], d.responsible ?? '', texters);
  const accusable = living.map((x) => x.id);
  const cf: CaseFile = {
    id: `${c.id}-sim`,
    version: 1,
    title: R.title || c.title,
    teaser: R.teaser || c.teaser,
    language: c.language,
    startDay: c.startDay,
    start: c.start,
    end: at(endT),
    player: c.player,
    world: c.world,
    characters,
    services: c.services.map((sv) =>
      sv.id === 'polis'
        ? { ...sv, knows: [{ at: at(found.t), text: R.foundText }, { at: at(found.t + 240), text: `Numret ${c.player.number} tillhörde tidigare ${owner.fullName} och har nu en ny ägare. Flera i kretsen runt ${victim.name} har skrivit dit.` }] }
        : sv,
    ),
    events,
    endings: {
      prompt: 'Vem tror du gjorde det?',
      choices: [],
      accusable,
      culprit: d.responsible ?? accusable[0],
      right: R.right,
      wrong: R.wrong,
      weak: R.weak,
      tipTo: 'polis',
      evidence: evidence.kept,
      // Ett gripande kräver det mesta av bevisen: två svaga räcker inte för att peka ut någon.
      minEvidence: Math.min(evidence.kept.length, Math.max(3, Math.ceil(evidence.kept.length * 0.6))),
      lastContact: `Ditt sista sms till {name} gick iväg {time}, medan {name} ännu levde: "{text}"`,
      endOnEvidence: 'Tack. Med det här har vi tillräckligt för att gå vidare. En sista fråga: vem tror du gjorde det?',
    },
    truth: { timeline: R.timeline ?? [], secrets: R.secrets ?? {}, found: at(found.t) },
  };
  return { cf, dropped: evidence.dropped };
}

/** Ett bevis gäller bara om det går att nå i telefonen: källan vet det och skriver till spelaren, eller så står det redan i ett sms dit. */
export function checkEvidence(w: World, ev: Evidence[], culprit: string, texters: string[]) {
  const kept: Evidence[] = [];
  const dropped: { id: string; why: string }[] = [];
  const toPlayer = w.log.filter((e) => e.kind === 'sms_till_gamla');
  /** Ett sms till spelaren kan bara vara ett bevis, annars räcker ett enda sms för ett gripande. */
  const used = new Set<number>();
  for (const x of ev) {
    const from = x.from ? String(x.from) : undefined;
    let why = '';
    try {
      const re = new RegExp(x.pattern, 'i');
      const hits = toPlayer.map((e, i) => ((!from || e.who[0] === from) && re.test(e.text) ? i : -1)).filter((i) => i >= 0);
      const free = hits.find((i) => !used.has(i));
      if (free !== undefined) used.add(free);
      else if (hits.length) why = 'samma sms som ett annat bevis';
      else if (from === culprit) why = 'bara den skyldiga vet';
      else if (!from || !(w.mem[from] ?? []).some((m) => re.test(m.text))) why = 'källan vet inte detta';
      else if (!texters.includes(from)) why = 'källan skriver aldrig till spelaren';
    } catch {
      why = 'ogiltigt mönster';
    }
    if (why) dropped.push({ id: x.id, why });
    else kept.push({ ...x, from });
  }
  return { kept, dropped };
}

// ---------- kvalitetskontroll ----------

export interface Check {
  ok: boolean;
  reasons: string[];
  numbers: Record<string, unknown>;
  critic?: { trovärdighet: number; intresse: number; rättvisa: number; villospår: number; sammanfattning: string; svagheter: string[] };
  score: number;
}

export async function check(w: World, cf: CaseFile, ask: Ask): Promise<Check> {
  const d = w.death;
  const ev = cf.endings.evidence ?? [];
  const sources = [...new Set(ev.map((x) => x.from ?? 'sms'))];
  const sms = cf.events.filter((e) => e.text && w.ch(e.from ?? ''));
  const reasons = [
    ...validateCase(cf).map((e) => 'validering: ' + e),
    !d && 'ingen död',
    d && !d.responsible && 'ingen ansvarig',
    ev.length < 3 && `för få bevis som går att nå i telefonen (${ev.length})`,
    sources.length < 2 && 'bevisen har bara en källa',
    !ev.some((x) => x.from && x.from !== cf.endings.culprit) && 'inget bevis från ett vittne',
    sms.length < 3 && `för få sms till spelaren (${sms.length})`,
  ].filter((x): x is string => !!x);
  const numbers = { bevis: ev.length, källor: sources, smsTillSpelaren: sms.length, dödsTid: d && at(d.t), fynd: w.found && at(w.found.t), ansvarig: d?.responsible, steg: w.log.filter((e) => e.kind === 'plan').length, ...w.stats };
  let critic: Check['critic'];
  try {
    critic = await ask(
      'kritiker',
      `Du bedömer ett simulerat fall till ett sms-deckarspel innan det spelas. Var ärlig och sträng.
Betyg 1–5: trovärdighet (följer allt av personernas motiv, inga konstigheter eller motsägelser i tider och platser), intresse (spänning, vändningar, mänskligt), rättvisa (kan en spelare lista ut det via sms från personerna, flera vägar), villospår (finns det andra rimliga misstänkta).
SVARA med JSON: {"trovärdighet": n, "intresse": n, "rättvisa": n, "villospår": n, "sammanfattning": "2–3 meningar", "svagheter": ["..."]}`,
      `SANNING\n${cf.truth.timeline.join('\n')}\n\nANSVARIG: ${cf.endings.culprit}\n\nBEVIS\n${ev.map((x) => `- ${x.label} (från ${x.from ?? 'sms till spelaren'})`).join('\n')}\n\nSMS TILL SPELAREN\n${sms.map((e) => `[${e.at}] ${e.from}: ${e.text}`).join('\n')}\n\nHEMLIGHETER\n${Object.entries(cf.truth.secrets).map(([k, v]) => `- ${k}: ${v}`).join('\n')}`,
    );
  } catch {
    /* utan kritiker */
  }
  const score = critic ? critic.trovärdighet + critic.intresse + critic.rättvisa + critic.villospår : 0;
  return { ok: !reasons.length, reasons, numbers, critic, score: reasons.length ? score - 10 : score };
}
