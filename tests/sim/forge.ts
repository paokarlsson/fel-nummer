// Fallgenerator. En rollista utan mördare simuleras fram i det dolda: en spelledare väljer scener,
// scenerna spelas av en modell med personernas egna kort, och vittnen avgörs av var folk befinner sig.
// Det som hände fryses till sanning och kompileras till ett spelbart fall (samma format som case.json).
// Inget i utfallet är skrivet i förväg: vem som dör, vem som är skyldig, vem som såg vad och vilka sms
// som hamnar hos spelaren (de som skickas till offrets gamla nummer) kommer ur simuleringen.
import type { CaseCharacter, CaseEvent, CaseFile, CaseService, Evidence, KnowsEntry } from '../../src/engine/types';
import { clock, parseAt, shortWeekday } from '../../src/engine/time';
import { validateCase } from '../../src/engine/validate';

export interface Cast {
  id: string;
  title: string;
  teaser: string;
  language: string;
  startDay: string;
  start: string;
  world: string;
  player: CaseFile['player'];
  /** Den vars gamla nummer spelaren har fått. Vem som dör avgörs av simuleringen. */
  victim: string;
  services: CaseService[];
  premiseEvents: CaseEvent[];
  characters: (Partial<CaseCharacter> & Pick<CaseCharacter, 'id' | 'name' | 'fullName' | 'number' | 'bio' | 'style' | 'secret' | 'story' | 'goals'>)[];
}

export interface Fact {
  t: number;
  text: string;
  /** Varifrån personen vet det: själv, scen, sms, iakttagelse. */
  source: string;
}

export interface WorldEntry {
  n: number;
  t: number;
  end?: number;
  kind: 'plan' | 'scen' | 'sms' | 'sms_till_gamla' | 'missat' | 'iakttagelse' | 'våld' | 'död' | 'fynd' | 'misslyckad';
  who: string[];
  place?: string;
  text: string;
  data?: unknown;
}

export interface ForgeOptions {
  /** Anropar en modell: (roll, system, prompt) -> text. Roll: spelledare | scen | vittne | kompilator | kritiker. */
  llm: (role: string, system: string, prompt: string) => Promise<string>;
  log: (type: string, data: Record<string, unknown>) => void;
  /** Senaste tid då ett dödsfall måste ha skett, annars förkastas världen. */
  deadline?: string;
  /** Senaste tid då simuleringen slutar. */
  stop?: string;
  maxSteps?: number;
  rng?: () => number;
}

interface SceneReply {
  varaktighet_minuter?: number;
  förlopp?: string;
  repliker?: unknown;
  sms?: { från: string; till: string; text: string }[];
  minnen?: Record<string, unknown>;
  platser_efter?: Record<string, string>;
  observerbart?: unknown;
  spår?: unknown;
  våld?: { från: string; mot: string; vad: string; risk: number }[];
}

const fmt = (t: number) => `${Math.floor(t / 1440)} ${clock(t)}`;

/** Plockar ut första JSON-objektet ur ett svar (tål text och kodblock runt omkring). */
export function json<T>(raw: string): T {
  const s = raw.indexOf('{');
  const e = raw.lastIndexOf('}');
  if (s < 0 || e < s) throw new Error('inget JSON i svaret: ' + raw.slice(0, 200));
  return JSON.parse(raw.slice(s, e + 1)) as T;
}

async function ask<T>(o: ForgeOptions, role: string, system: string, prompt: string): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    const raw = await o.llm(role, system, prompt + (i ? '\n\nDitt förra svar gick inte att tolka. Svara ENDAST med ett giltigt JSON-objekt.' : ''));
    try {
      const v = json<T>(raw);
      o.log('llm', { roll: role, prompt, svar: raw });
      return v;
    } catch (e) {
      last = e;
      o.log('llm.ogiltigt', { roll: role, svar: raw.slice(0, 2000) });
    }
  }
  throw last;
}

const FICTION = 'Det här är en fiktiv värld för ett deckarspel. Personerna är påhittade. Du skriver trovärdig, vardaglig fiktion på svenska.';

export class Forge {
  t: number;
  log: WorldEntry[] = [];
  mem: Record<string, Fact[]> = {};
  where: Record<string, string> = {};
  alive: Record<string, boolean> = {};
  death?: { t: number; victim: string; how: string; responsible: string | null; intentional: boolean; place: string; scene: number };
  found?: { t: number; by: string; place: string };
  private n = 0;
  stats = { steps: 0, scenes: 0, witnessCalls: 0, smsToOld: 0, missed: 0, failedScenes: 0, violence: 0 };
  private rng: () => number;

  constructor(
    public cast: Cast,
    private o: ForgeOptions,
  ) {
    this.t = parseAt(cast.start);
    this.rng = o.rng ?? Math.random;
    for (const ch of cast.characters) {
      this.mem[ch.id] = (ch.knows ?? []).map((k) => ({ t: parseAt(k.at), text: k.text, source: 'själv' }));
      this.alive[ch.id] = true;
      this.where[ch.id] = 'hemma';
    }
  }

  private ch(id: string) {
    return this.cast.characters.find((x) => x.id === id);
  }
  private add(e: Omit<WorldEntry, 'n'>) {
    const x = { n: ++this.n, ...e };
    this.log.push(x);
    this.o.log('värld', x as unknown as Record<string, unknown>);
    return x;
  }
  private remember(id: string, text: string, source: string, t = this.t) {
    if (!this.mem[id] || !text) return;
    this.mem[id].push({ t, text, source });
  }
  private stamp(t: number) {
    return `${shortWeekday(this.cast.startDay, t)} ${clock(t)}`;
  }
  /** Har personen bara offrets gamla nummer (som nu är spelarens)? */
  private onlyOld(id: string, to: string) {
    return this.ch(id)?.phoneBook?.[to] === this.cast.player.number;
  }

  private card(id: string, full = true) {
    const x = this.ch(id)!;
    const m = this.mem[id].slice(-30).map((f) => `  - [${this.stamp(f.t)}] ${f.text}`);
    return [
      `${x.fullName} (${x.id}). ${x.bio}`,
      full ? `Hemlighet: ${x.secret}` : '',
      full && x.cover ? `Det hen säger utåt: ${x.cover}` : '',
      `Läge: ${x.story}`,
      `Vill: ${x.goals}`,
      x.promptExtra ? `Övrigt: ${x.promptExtra}` : '',
      `Är nu: ${this.where[id]}${this.alive[id] ? '' : ' (DÖD)'}`,
      `Vet och minns:\n${m.join('\n') || '  - inget särskilt'}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  private recent(n = 25) {
    return this.log
      .filter((e) => e.kind !== 'plan')
      .slice(-n)
      .map((e) => `[${this.stamp(e.t)}] ${e.kind}${e.place ? ' @' + e.place : ''} (${e.who.join(', ')}): ${e.text}`)
      .join('\n');
  }

  // ---------- spelledaren ----------

  private async direct() {
    const c = this.cast;
    const phase = this.found
      ? 'Kroppen är hittad. Simuleringen är klar.'
      : this.death
        ? `${this.ch(this.death.victim)!.name} är död (${this.stamp(this.death.t)}), men ingen har hittat kroppen än. Spela upp efterspelet realistiskt: den som var inblandad försöker skydda sig (städa, ljuga, skapa alibi, sms:a offrets nummer som om inget hänt), andra märker att offret inte svarar. Låt någon hitta kroppen när det är rimligt, senast måndag förmiddag (typ "fynd").`
        : `Ingen har dött än. Öka trycket på konflikter som redan finns i personernas kort, och låt dem krocka. Söndag kväll eller natt ska en konfrontation kunna gå så långt att någon dör, men du bestämmer inte vem, vem som orsakar det eller hur: du sätter bara upp möten där konflikter krockar, gärna på platser där det kan gå illa (bryggan, mörker, alkohol). Om det blir fysiskt avgör slumpen följden. Har ingen dött, fortsätt låta trycket växa.`;
    const system = `${FICTION}
Du är spelledaren i en dold simulering av en helg i en liten by. Du väljer vad som händer härnäst: vilka som träffas, ringer eller sms:ar, och var alla befinner sig. Du hittar inte på händelser som ingen person har skäl till: varje scen ska följa av någons mål, rädsla eller av något som just hänt.
Regler:
- Personer sover enligt sitt schema, är på jobbet, hemma eller ute. Ange en plats för alla som lever.
- Max 3 scener per steg. Scentyper: "möte" (fysiskt, 2–3 personer), "samtal" (telefon, 2 personer), "sms" (en skickar till en annan), "ensam" (en person gör något själv, t.ex. kör någonstans, letar, städar), "fynd" (någon hittar kroppen).
- Sms och samtal till ${c.characters.find((x) => x.id === c.victim)!.name} från den som bara har hans GAMLA nummer når honom inte: de hamnar hos en okänd som har numret nu. Det är en viktig del av världen, låt det hända naturligt.
- Ingen läser tankar: personerna vet bara det som står i deras eget minne.
- Låt det vara vardagligt och trovärdigt. Inga seriemördare, inga planerade avrättningar. Döden kommer ur ett gräl, en knuff, panik.
Läge just nu: ${phase}
SVARA med JSON: {"platser": {"<id>": "<plats>"}, "scener": [{"om_minuter": <0–180>, "typ": "...", "deltagare": ["<id>", ...], "plats": "...", "upplägg": "vad som leder fram till scenen och vad personerna vill, inte hur det slutar"}], "nästa_steg_minuter": <30–240>, "anteckning": "kort, din bedömning av läget"}`;
    const prompt = [
      `Värld: ${c.world}`,
      `Nu: ${this.stamp(this.t)} (${fmt(this.t)}).`,
      `Fasta händelser (ingen kan veta något om dem innan de har hänt): ${c.premiseEvents.map((e) => `${this.stamp(parseAt(e.at))} ${e.from}: ${e.text ?? e.news?.head ?? ''}`).join(' | ')}`,
      '',
      'PERSONER',
      ...c.characters.map((x) => this.card(x.id) + `\nSchema: vaknar ${x.schedule?.wake}, sover ${x.schedule?.sleep}. Nummer till ${c.victim}: ${x.phoneBook?.[c.victim] === c.player.number ? 'bara det GAMLA' : 'det nya'}.\n`),
      'SENASTE I VÄRLDEN',
      this.recent() || '(inget än)',
    ].join('\n');
    return ask<{ platser?: Record<string, string>; scener?: { om_minuter: number; typ: string; deltagare: string[]; plats?: string; upplägg: string }[]; nästa_steg_minuter?: number; anteckning?: string }>(this.o, 'spelledare', system, prompt);
  }

  // ---------- scener ----------

  private async scene(sc: { typ: string; deltagare: string[]; plats?: string; upplägg: string }, at: number) {
    const who = [...new Set((sc.deltagare ?? []).map((x) => String(x).toLowerCase()).filter((x) => this.ch(x)))];
    if (!who.length) return;
    const victim = this.cast.victim;
    // Sms/samtal till offrets gamla nummer når inte offret.
    if ((sc.typ === 'sms' || sc.typ === 'samtal') && who.length === 2 && who.includes(victim)) {
      const from = who[0] === victim ? who[1] : who[0];
      if (this.onlyOld(from, victim) || !this.alive[victim]) {
        if (sc.typ === 'samtal') {
          this.stats.missed++;
          this.add({ t: at, kind: 'missat', who: [from], text: `${this.ch(from)!.name} ringde ${this.ch(victim)!.name}s ${this.onlyOld(from, victim) ? 'gamla ' : ''}nummer. Ingen svarade.` });
          this.remember(from, `Du ringde ${this.ch(victim)!.name} men han svarade inte.`, 'själv', at);
          return;
        }
        sc = { ...sc, deltagare: [from, victim], upplägg: sc.upplägg + ` (OBS: ${this.ch(from)!.name} skickar till ${this.onlyOld(from, victim) ? 'det gamla numret' : 'numret'}; ${this.ch(victim)!.name} får det INTE och svarar inte.)` };
        return this.playScene(sc, [from], at, victim);
      }
    }
    if (who.some((x) => !this.alive[x]) && sc.typ !== 'fynd' && sc.typ !== 'ensam') return;
    return this.playScene(sc, who, at);
  }

  private sceneSystem(extra: string) {
    const ids = this.cast.characters.map((x) => x.id).join(', ');
    return `${FICTION}
Du spelar upp en scen i en dold simulering. Varje person agerar BARA utifrån sitt eget kort och minne, mänskligt och i eget intresse: man ljuger, undviker, blir arg, ångrar sig. Ingen vet något som inte står i hens kort. Du bestämmer inte i förväg hur det slutar.
${extra}
Allt konkret som andra skulle kunna märka (ljud, ljus, bilar, rop, plask) skriver du under "observerbart". Fysiska spår som blir kvar skriver du under "spår".
Person-id: ${ids}.
SVARA med JSON: {"varaktighet_minuter": <n>, "förlopp": "3–6 meningar, konkret: vem gör och säger vad", "repliker": ["Namn: ...", ...], "sms": [{"från": "<id>", "till": "<id>", "text": "exakt sms-text i personens stil"}], "minnen": {"<id>": ["vad personen nu vet, tror eller har gjort, i du-form, med detaljer som tider, bilar, platser"]}, "platser_efter": {"<id>": "plats"}, "observerbart": ["..."], "spår": ["..."], "våld": [{"från": "<id>", "mot": "<id>", "vad": "...", "risk": <0–1>}]}`;
  }

  private async playScene(sc: { typ: string; plats?: string; upplägg: string }, who: string[], at: number, unreachable?: string) {
    const system = this.sceneSystem(
      `Blir det fysiskt (knuff, slag, brottning, någon faller eller hamnar i vattnet) anger du det under "våld", med en realistisk risk (0–1) för att det slutar med livshotande skada med tanke på platsen och läget (vatten, mörker, kyla, sten, alkohol, ålder). Du avgör inte om någon dör: det avgörs av slumpen efteråt, som i verkligheten. Skriv förloppet fram till och med det fysiska ögonblicket. Annars är "våld" [].`,
    );
    const prompt = [
      `Tid: ${this.stamp(at)}. Plats: ${sc.plats ?? 'okänd'}. Typ: ${sc.typ}.`,
      `Upplägg (från spelledaren): ${sc.upplägg}`,
      unreachable ? `${this.ch(unreachable)!.name} är INTE med och får inget av det som skickas.` : '',
      '',
      ...who.map((id) => 'PERSON\n' + this.card(id) + `\nStil i sms: ${this.ch(id)!.style}`),
    ].join('\n');
    let r: SceneReply;
    try {
      r = await ask(this.o, 'scen', system, prompt);
    } catch (e) {
      this.stats.failedScenes++;
      this.add({ t: at, kind: 'misslyckad', who, text: String(e).slice(0, 200) });
      return;
    }
    this.stats.scenes++;
    const { end, entry } = await this.apply(r, sc, who, at, unreachable);
    if (sc.typ === 'fynd' && this.death && !this.found) {
      this.found = { t: end, by: who[0], place: this.death.place };
      for (const id of who) this.remember(id, `Du hittade ${this.ch(this.death.victim)!.name} död (${this.death.place}) och ringde polisen.`, 'själv', end);
    }
    // Våld: slumpen avgör följden, inte modellen. Bara offret i fallets premiss kan dö.
    for (const v of Array.isArray(r.våld) ? r.våld : []) {
      const from = String(v.från ?? '').toLowerCase();
      const to = String(v.mot ?? '').toLowerCase();
      if (!this.ch(from) || !this.ch(to) || !who.includes(from) || !who.includes(to)) continue;
      const risk = Math.max(0, Math.min(0.9, Number(v.risk) || 0));
      const roll = this.rng();
      this.stats.violence++;
      // Den som faller kan dö, vem det än är. Ett fall utan någon annan inblandad blir ingen gåta och räknas inte.
      const fatal = !this.death && from !== to && this.alive[to] && roll < risk;
      this.add({ t: end, kind: 'våld', who: [from, to], place: sc.plats, text: `${v.vad} (risk ${risk.toFixed(2)}, slag ${roll.toFixed(2)}${fatal ? ': dödligt' : ''})`, data: { ...v, risk, roll, fatal } });
      if (fatal) await this.aftermath(sc, who, end, from, to, String(v.vad), entry.text);
      break;
    }
    this.t = Math.max(this.t, end);
  }

  /** Följden av ett dödligt ögonblick: modellen beskriver bara vad som händer efteråt. */
  private async aftermath(sc: { typ: string; plats?: string }, who: string[], at: number, from: string, victim: string, what: string, before: string) {
    this.alive[victim] = false;
    this.death = { t: at, victim, how: what, responsible: from, intentional: false, place: sc.plats ?? '', scene: this.n };
    this.add({ t: at, kind: 'död', who: [victim, from], place: sc.plats, text: `${this.ch(victim)!.name} dör: ${what}`, data: this.death });
    const living = who.filter((x) => x !== victim);
    const system = this.sceneSystem(
      `Det fysiska ögonblicket har redan hänt, och följden blev att ${this.ch(victim)!.name} dog. Det var inte planerat. Beskriv bara de närmaste minuterna efteråt för de levande: chock, panik, försök att hjälpa, flykt, att städa undan eller ringa någon. Personerna agerar efter sina kort. "våld" är [].`,
    );
    const prompt = [
      `Tid: ${this.stamp(at)}. Plats: ${sc.plats ?? 'okänd'}.`,
      `Det som hände: ${before}`,
      `Det fysiska ögonblicket: ${what}. ${this.ch(victim)!.name} är död.`,
      '',
      ...living.map((id) => 'PERSON\n' + this.card(id) + `\nStil i sms: ${this.ch(id)!.style}`),
    ].join('\n');
    try {
      const r = await ask<SceneReply>(this.o, 'scen', system, prompt);
      await this.apply(r, { typ: 'efter', plats: sc.plats }, living, at);
    } catch {
      for (const id of living) this.remember(id, `${what}. ${this.ch(victim)!.name} rörde sig inte efteråt.`, 'själv', at);
    }
  }

  /** För in en scens utfall i världen: logg, minnen, platser, sms och vittnen. */
  private async apply(r: SceneReply, sc: { typ: string; plats?: string }, who: string[], at: number, unreachable?: string) {
    const end = at + Math.max(1, Math.min(240, Number(r.varaktighet_minuter) || 15));
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : []);
    const entry = this.add({ t: at, end, kind: sc.typ === 'fynd' ? 'fynd' : 'scen', who, place: sc.plats, text: String(r.förlopp ?? ''), data: { typ: sc.typ, repliker: list(r.repliker), spår: list(r.spår), observerbart: list(r.observerbart) } });
    for (const [id, facts] of Object.entries(r.minnen ?? {})) if (who.includes(id)) for (const f of list(facts)) this.remember(id, f, `scen ${entry.n}`, end);
    for (const [id, p] of Object.entries(r.platser_efter ?? {})) if (this.ch(id) && this.alive[id]) this.where[id] = String(p);
    // Sms: till det gamla numret hamnar de hos spelaren.
    for (const m of Array.isArray(r.sms) ? r.sms : []) {
      const from = String(m.från ?? '').toLowerCase();
      let to = String(m.till ?? '').toLowerCase();
      if (!this.ch(from) || !m.text) continue;
      // I en scen där offret inte nås går allt som inte är till en annan person till offrets nummer.
      if (unreachable && !this.ch(to)) to = unreachable;
      if (to === this.cast.victim && (this.onlyOld(from, to) || unreachable === to || !this.alive[to])) {
        if (this.onlyOld(from, to)) {
          this.stats.smsToOld++;
          this.add({ t: at, kind: 'sms_till_gamla', who: [from], text: String(m.text) });
        } else this.add({ t: at, kind: 'sms', who: [from, to], text: String(m.text), data: { olästa: true } });
        continue;
      }
      if (!this.ch(to)) continue;
      this.add({ t: at, kind: 'sms', who: [from, to], text: String(m.text) });
      if (this.alive[to]) this.remember(to, `Sms från ${this.ch(from)!.name} ${clock(at)}: "${m.text}"`, 'sms', at);
    }
    const obs = list(r.observerbart);
    if (obs.length) await this.witness(obs, who, at, sc.plats ?? '');
    return { end, entry };
  }

  /** Vem i närheten märkte något? Avgörs av var alla är, inte av vad som vore spännande. */
  private async witness(obs: string[], present: string[], at: number, place: string) {
    const others = this.cast.characters.filter((x) => this.alive[x.id] && !present.includes(x.id));
    if (!others.length) return;
    this.stats.witnessCalls++;
    const system = `${FICTION}
Du avgör vad andra personer i byn kan ha märkt av en händelse. Utgå bara från var de befinner sig, vad de gör, avstånd, mörker och om de sover. De flesta märker ingenting. Den som märker något uppfattar det ofullständigt (ljud, en bil, ett ljus), inte vem eller varför, om de inte faktiskt ser det.
SVARA med JSON: {"<id>": "vad personen märkte, i du-form, med klockslag" | null, ...}`;
    const prompt = [
      `Händelse ${this.stamp(at)} vid ${place}. Det som gick att märka:`,
      ...obs.map((x) => '- ' + x),
      '',
      'Andra personer just nu:',
      ...others.map((x) => `- ${x.id} (${x.name}): ${this.where[x.id]}. Sover ${x.schedule?.sleep}–${x.schedule?.wake}.`),
    ].join('\n');
    try {
      const r = await ask<Record<string, string | null>>(this.o, 'vittne', system, prompt);
      for (const [id, txt] of Object.entries(r)) {
        if (!txt || !others.some((x) => x.id === id)) continue;
        this.remember(id, String(txt), 'iakttagelse', at);
        this.add({ t: at, kind: 'iakttagelse', who: [id], place: this.where[id], text: String(txt) });
      }
    } catch {
      /* ingen vittnesbild: ingen märkte något */
    }
  }

  // ---------- simuleringen ----------

  async run(): Promise<'klar' | 'ingen död' | 'ingen fynd'> {
    const deadline = parseAt(this.o.deadline ?? '2 04:00');
    const stop = parseAt(this.o.stop ?? '2 10:00');
    for (let step = 0; step < (this.o.maxSteps ?? 40); step++) {
      if (this.found) return 'klar';
      if (!this.death && this.t > deadline) return 'ingen död';
      if (this.t > stop) break;
      this.stats.steps++;
      const plan = await this.direct();
      for (const [id, p] of Object.entries(plan.platser ?? {})) if (this.ch(id) && this.alive[id]) this.where[id] = String(p);
      this.add({ t: this.t, kind: 'plan', who: [], text: plan.anteckning ?? '', data: plan });
      const start = this.t;
      const scenes = (plan.scener ?? []).slice(0, 3).sort((a, b) => (a.om_minuter ?? 0) - (b.om_minuter ?? 0));
      for (const sc of scenes) await this.scene(sc, Math.max(this.t, start + Math.max(0, Math.min(180, Number(sc.om_minuter) || 0))));
      this.t = Math.max(this.t, start + Math.max(30, Math.min(240, Number(plan.nästa_steg_minuter) || 60)));
    }
    if (this.death && !this.found) {
      // Någon hittar kroppen till slut: en förbipasserande på morgonen.
      this.found = { t: Math.max(this.t, parseAt('2 07:40')), by: 'förbipasserande', place: this.death.place };
      this.add({ t: this.found.t, kind: 'fynd', who: [], place: this.death.place, text: `En förbipasserande hittar ${this.ch(this.death.victim)!.name} död och larmar polisen.` });
      return 'klar';
    }
    return this.death ? 'klar' : 'ingen död';
  }
}

// ---------- kompilatorn: från frusen värld till spelbart fall ----------

export async function compile(f: Forge, o: ForgeOptions): Promise<CaseFile> {
  const c = f.cast;
  const d = f.death!;
  const found = f.found!;
  const victim = c.characters.find((x) => x.id === d.victim)!;
  /** Den vars gamla nummer spelaren har. Kan vara offret, den skyldiga eller ett vittne. */
  const owner = c.characters.find((x) => x.id === c.victim)!;
  const living = c.characters.filter((x) => x.id !== d.victim);
  const truthLog = f.log
    .filter((e) => e.kind !== 'plan')
    .map((e) => `[${shortWeekday(c.startDay, e.t)} ${clock(e.t)}] ${e.kind}${e.place ? ' @' + e.place : ''} (${e.who.join(', ')}): ${e.text}`)
    .join('\n');
  const toPlayer = f.log.filter((e) => e.kind === 'sms_till_gamla');

  // Personernas kort efter natten: skrivs från deras eget minne, inte från sanningen.
  const later: Record<string, { secret: string; cover: string; story: string; goals: string; promptExtra: string }> = {};
  for (const x of living) {
    const memory = f.mem[x.id].map((m) => `- [${shortWeekday(c.startDay, m.t)} ${clock(m.t)}] (${m.source}) ${m.text}`).join('\n');
    later[x.id] = await ask(o, 'kompilator', `${FICTION}
Du skriver en persons kort för ett sms-deckarspel, utifrån vad personen själv har varit med om i en simulerad helg. Personen vet BARA det som står i minnet. Skriv i du-form.
- secret: det personen döljer (inklusive sådant som ser misstänkt ut fast hen är oskyldig).
- cover: vad personen säger i stället.
- story: personens bild av helgen och läget nu, efter att ${victim.name} har hittats död.
- goals: vad personen vill nu.
- promptExtra: när och för vem personen skulle kunna berätta det hen vet (förtroende, tryck, rädsla). Inga klockslag, bara villkor.
SVARA med JSON: {"secret": "...", "cover": "...", "story": "...", "goals": "...", "promptExtra": "..."}`, `${x.fullName}. ${x.bio}\nFöre helgen: hemlighet: ${x.secret} Läge: ${x.story}\n\nMinne från helgen:\n${memory}`);
  }

  // Bevis, slut och sanning: skrivs från hela loggen och kontrolleras sedan mot vad personerna faktiskt vet.
  const ids = living.map((x) => `${x.id} (${x.name})`).join(', ');
  const memAll = living.map((x) => `## ${x.id}\n${f.mem[x.id].map((m) => `- [${clock(m.t)}] ${m.text}`).join('\n')}`).join('\n\n');
  const R = await ask<{ evidence: Evidence[]; right: string; wrong: string; weak: string; timeline: string[]; secrets: Record<string, string>; title: string; teaser: string; foundText: string }>(
    o,
    'kompilator',
    `${FICTION}
Du gör om en simulerad helg till slutet av ett sms-deckarspel. Spelaren har ${owner.name}s gamla nummer och har fått de sms som skickades dit. Spelaren kan bara få veta saker genom att personerna berättar i sms, och kan vidarebefordra sms till polisen.
- evidence: 3–6 bevis som pekar mot den ansvariga. Varje bevis är något en NAMNGIVEN person faktiskt vet (står i hens minne) eller ett sms som kom till spelaren. "from" är personens id (eller null om det är ett sms till spelaren, då från avsändaren). "pattern" är ett kort regex (skiftlägesokänsligt, svenska) som matchar ordet eller frasen personen rimligen skulle använda i ett sms om det (t.ex. "diesel|dieselbil"). Inga bevis som bara den ansvariga själv vet, utom sms hen redan har skickat till spelaren.
- right: polisens upplösning när spelaren pekar ut rätt person med bevis (3–4 meningar). wrong: när spelaren pekar ut fel ({name} = den utpekade). weak: rätt person men för lite bevis ({name}).
- timeline: sanningen, 8–14 korta rader med veckodag och klockslag.
- secrets: en mening per person om vad hen döljer.
- title: fallets namn (2–3 ord). teaser: en mening. foundText: polisens kunskap när kroppen hittas (1–2 meningar, inga slutsatser).
SVARA med JSON: {"evidence": [{"id": "kort-id", "label": "...", "from": "<id>"|null, "pattern": "..."}], "right": "...", "wrong": "...", "weak": "...", "timeline": [...], "secrets": {...}, "title": "...", "teaser": "...", "foundText": "..."}`,
    `Personer: ${ids}. Offer: ${victim.name}. Ansvarig: ${d.responsible ?? 'ingen'} (${d.how}, ${d.intentional ? 'avsiktligt' : 'inte avsiktligt'}).\n\nSANNINGSLOGG\n${truthLog}\n\nSMS SOM KOM TILL SPELAREN\n${toPlayer.map((e) => `[${clock(e.t)}] ${e.who[0]}: ${e.text}`).join('\n') || '(inga)'}\n\nVAD VAR OCH EN MINNS\n${memAll}`,
  );

  const knows = (id: string): KnowsEntry[] => f.mem[id].map((m) => ({ at: fmt(m.t), text: m.text }));
  const characters: CaseCharacter[] = c.characters.map((x) => {
    const base = {
      aliases: [],
      talk: 0.4,
      dailyBudget: 12,
      stress: 2,
      schedule: { wake: '07:00', sleep: '23:30' },
      color: '#6b7280',
      ...(x as Partial<CaseCharacter>),
      knows: knows(x.id),
      aliveUntil: x.id === d.victim ? fmt(d.t) : null,
    } as CaseCharacter;
    // Den inblandade bär på det från dödsögonblicket, alla andra från fyndet.
    if (later[x.id]) base.later = [{ at: fmt(x.id === d.responsible ? d.t : found.t), ...later[x.id] }];
    return base;
  });

  const foundAt = fmt(found.t);
  const endT = Math.floor(found.t / 1440) * 1440 + 2 * 1440 + parseAt('0 20:20');
  const services = c.services.map((sv) =>
    sv.id === 'polis'
      ? {
          ...sv,
          persona: `Polisen i Värmland. Du är utredaren Ingrid Lind: saklig, vänlig men kortfattad. Innan ${victim.name} har hittats finns inget ärende, och en vuxen som inte svarar i telefon är inget polisärende.`,
          knows: [
            { at: foundAt, text: R.foundText },
            { at: fmt(found.t + 240), text: `${victim.name} var en av sex i ett spelsällskap som vann 2,1 miljoner i lördags. Raden är registrerad på ${owner.fullName}s gamla nummer ${c.player.number}, som nu har en ny ägare.` },
          ],
        }
      : sv,
  );
  const events: CaseEvent[] = [
    ...c.premiseEvents,
    ...toPlayer.map((e) => ({ at: fmt(e.t), from: e.who[0], text: e.text })),
    { at: fmt(found.t + 180), from: 'kuriren', news: { paper: 'Västersjö-Kuriren', head: `Dödsfall vid Västersjön`, sub: 'Polisen utesluter inte brott.' } },
    { at: fmt(endT), from: 'polis', text: 'Polisen i Värmland igen. Vi behöver din bedömning nu. Vem tror du gjorde det?', end: true },
  ].sort((a, b) => parseAt(a.at) - parseAt(b.at));

  const evidence = checkEvidence(f, R.evidence ?? [], d.responsible ?? '');
  const accusable = living.map((x) => x.id);
  const out: CaseFile = {
    id: `${c.id}-sim`,
    version: 1,
    title: R.title || c.title,
    teaser: R.teaser || c.teaser,
    language: c.language,
    startDay: c.startDay,
    start: c.start,
    end: fmt(endT),
    player: c.player,
    world: c.world,
    characters,
    services,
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
      minEvidence: Math.min(2, evidence.kept.length),
      lastContact: `Ditt sista sms till {name} gick iväg {time}, medan han ännu levde: "{text}"`,
      endOnEvidence: 'Tack. Med det här har vi tillräckligt för att gå vidare. En sista fråga: vem tror du gjorde det?',
    },
    truth: { timeline: R.timeline ?? [], secrets: R.secrets ?? {}, found: foundAt },
  };
  (out as unknown as Record<string, unknown>).forge = { dropped: evidence.dropped };
  return out;
}

/** Ett bevis gäller bara om källan faktiskt vet det: mönstret måste träffa hens minne eller ett sms till spelaren. */
export function checkEvidence(f: Forge, ev: Evidence[], culprit: string) {
  const kept: Evidence[] = [];
  const dropped: { id: string; why: string }[] = [];
  const toPlayer = f.log.filter((e) => e.kind === 'sms_till_gamla');
  for (const x of ev) {
    let re: RegExp;
    try {
      re = new RegExp(x.pattern, 'i');
    } catch {
      dropped.push({ id: x.id, why: 'ogiltigt mönster' });
      continue;
    }
    const from = x.from ? String(x.from) : null;
    const inSms = toPlayer.some((e) => (!from || e.who[0] === from) && re.test(e.text));
    const inMem = !!from && (f.mem[from] ?? []).some((m) => re.test(m.text));
    if (from === culprit && !inSms) {
      dropped.push({ id: x.id, why: 'bara den skyldiga vet' });
      continue;
    }
    if (!inSms && !inMem) {
      dropped.push({ id: x.id, why: 'källan vet inte detta' });
      continue;
    }
    kept.push({ ...x, from: from ?? undefined });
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

export async function check(f: Forge, cf: CaseFile, o: ForgeOptions): Promise<Check> {
  const reasons: string[] = [];
  const errs = validateCase(cf);
  if (errs.length) reasons.push(...errs.map((e) => 'validering: ' + e));
  const d = f.death;
  if (!d) reasons.push('ingen död');
  if (d && !d.responsible) reasons.push('ingen ansvarig (olycka utan inblandad)');
  const ev = cf.endings.evidence ?? [];
  const sources = new Set(ev.map((x) => x.from ?? 'sms'));
  const nonCulprit = ev.filter((x) => x.from && x.from !== cf.endings.culprit);
  if (ev.length < 3) reasons.push(`för få kontrollerade bevis (${ev.length})`);
  if (sources.size < 2) reasons.push('bevisen har bara en källa');
  if (!nonCulprit.length) reasons.push('inget bevis från ett vittne');
  const toPlayer = cf.events.filter((e) => e.from && f.cast.characters.some((x) => x.id === e.from)).length;
  if (toPlayer < 3) reasons.push(`för få sms till spelaren (${toPlayer})`);
  const numbers = { bevis: ev.length, källor: [...sources], smsTillSpelaren: toPlayer, dödsTid: d && fmt(d.t), fynd: f.found && fmt(f.found.t), ansvarig: d?.responsible, ...f.stats };

  let critic: Check['critic'];
  try {
    critic = await ask(o, 'kritiker', `Du bedömer ett simulerat fall till ett sms-deckarspel innan det spelas. Var ärlig och sträng.
Betyg 1–5: trovärdighet (följer allt av personernas motiv, inga konstigheter), intresse (spänning, vändningar, mänskligt), rättvisa (kan en spelare lista ut det via sms från personerna, flera vägar), villospår (finns det andra rimliga misstänkta).
SVARA med JSON: {"trovärdighet": n, "intresse": n, "rättvisa": n, "villospår": n, "sammanfattning": "2–3 meningar", "svagheter": ["..."]}`, `SANNING\n${cf.truth.timeline.join('\n')}\n\nANSVARIG: ${cf.endings.culprit}\n\nBEVIS\n${ev.map((x) => `- ${x.label} (från ${x.from ?? 'sms till spelaren'})`).join('\n')}\n\nSMS TILL SPELAREN\n${cf.events.filter((e) => e.text && f.cast.characters.some((x) => x.id === e.from)).map((e) => `[${e.at}] ${e.from}: ${e.text}`).join('\n')}\n\nHEMLIGHETER\n${Object.entries(cf.truth.secrets).map(([k, v]) => `- ${k}: ${v}`).join('\n')}`);
  } catch {
    /* utan kritiker */
  }
  const score = critic ? critic.trovärdighet + critic.intresse + critic.rättvisa + critic.villospår : 0;
  return { ok: reasons.length === 0, reasons, numbers, critic, score: reasons.length ? score - 10 : score };
}
