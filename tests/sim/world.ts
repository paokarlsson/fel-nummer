// Världsmotorn: personer möts, ringer, sms:ar och minns, i det dolda. Samma motor används när ett fall
// simuleras fram (forge.ts: en spelledare väljer scenerna) och medan ett fall spelas (live.ts: personernas
// egna handlingar och polisen ger scenerna). Ingen utgång är skriven i förväg: en scenmodell spelar varje
// person från hens eget kort och minne, vittnen avgörs av var folk är, och slumpen avgör om våld blir dödligt.
import type { CaseCharacter, CaseFile, CaseService } from '../../src/engine/types';
import { asOf } from '../../src/engine/prompt';
import { clock, isAwake, nextWake, parseAt, shortWeekday } from '../../src/engine/time';
import { clamp, list, type Ask, type Log } from './llm';

export type Char = Partial<CaseCharacter> & Pick<CaseCharacter, 'id' | 'name' | 'fullName' | 'number' | 'bio' | 'style' | 'secret' | 'story' | 'goals'>;

/** Det världen behöver: en rollista (när ett fall simuleras fram) eller ett färdigt fall (när det spelas). */
export interface Setting {
  startDay: string;
  start: string;
  world: string;
  player: CaseFile['player'];
  characters: Char[];
  services: CaseService[];
  truth?: { found?: string };
}

export interface Fact {
  t: number;
  text: string;
  /** Varifrån personen vet det: själv, en scen ("samtal med Rogge"), sms, iakttagelse. */
  source: string;
}

export interface Entry {
  n: number;
  t: number;
  end?: number;
  kind: 'plan' | 'scen' | 'sms' | 'sms_till_gamla' | 'missat' | 'iakttagelse' | 'våld' | 'död' | 'fynd' | 'misslyckad';
  who: string[];
  place?: string;
  text: string;
  data?: Record<string, unknown>;
}

/** En scen: möte, samtal, sms, ensam, fynd, förhör eller polisen. Deltagare är person-id eller "polis", med den som tar initiativet först. */
export interface Scene {
  at: number;
  typ: string;
  who: string[];
  plats?: string;
  upplägg: string;
}

export interface Reply {
  varaktighet_minuter?: number;
  förlopp?: string;
  repliker?: unknown;
  sms?: { från: string; till: string; text: string }[];
  minnen?: Record<string, unknown>;
  platser_efter?: Record<string, string>;
  stress?: Record<string, number>;
  observerbart?: unknown;
  spår?: unknown;
  våld?: { från: string; mot: string; vad: string; risk: number }[];
}

export const FICTION = 'Det här är en fiktiv värld för ett deckarspel. Personerna är påhittade. Du skriver trovärdig, vardaglig fiktion på svenska.';
/** Speltid som "D HH:MM" (fallens format). */
export const at = (t: number) => `${Math.floor(t / 1440)} ${clock(t)}`;

const VIOLENCE = `Blir det fysiskt (knuff, slag, brottning, någon faller) anger du det under "våld", med en realistisk risk (0–1) för att det slutar med livshotande skada med tanke på platsen och läget (vatten, höjd, mörker, kyla, sten, alkohol, ålder). Du avgör inte om någon dör: det avgörs av slumpen efteråt, som i verkligheten. Skriv förloppet fram till och med det fysiska ögonblicket, och låt "vad" beskriva handlingen och läget, inte hur det slutar. Annars är "våld" [].`;

export class World {
  t: number;
  log: Entry[] = [];
  /** Vad var och en vet och minns. Polisen ("polis") har också ett minne. */
  mem: Record<string, Fact[]> = {};
  where: Record<string, string> = {};
  stress: Record<string, number> = {};
  death?: { t: number; victim: string; how: string; responsible: string | null; place: string };
  found?: { t: number; by: string; place: string };
  /** Scener som väntar på sin tid (medan ett fall spelas). */
  queue: Scene[] = [];
  stats = { scenes: 0, failed: 0, witness: 0, toNumber: 0, missed: 0, violence: 0, moved: 0 };
  /** Den vars gamla nummer spelaren har. */
  owner: string;
  /** Extra regler för scenerna. */
  protected rules = '';
  protected rng: () => number;

  constructor(
    public c: Setting,
    protected o: { ask: Ask; log: Log; rng?: () => number },
  ) {
    this.t = parseAt(c.start);
    this.rng = o.rng ?? Math.random;
    this.owner = c.characters.find((x) => c.characters.some((y) => y.phoneBook?.[x.id] === c.player.number))?.id ?? c.characters[0].id;
    const facts = (k: CaseCharacter['knows'] | undefined) => (k ?? []).map((x) => ({ t: parseAt(x.at), text: x.text, source: 'själv' }));
    for (const x of c.characters) {
      this.mem[x.id] = facts(x.knows);
      this.where[x.id] = 'hemma hos sig';
      this.stress[x.id] = x.stress ?? 2;
      if (x.aliveUntil) this.death = { t: parseAt(x.aliveUntil), victim: x.id, how: '', responsible: null, place: '' };
    }
    this.mem.polis = facts(c.services.find((x) => x.id === 'polis')?.knows);
    if (c.truth?.found) this.found = { t: parseAt(c.truth.found), by: '', place: '' };
  }

  ch(id: string) {
    return this.c.characters.find((x) => x.id === id);
  }
  name(id: string) {
    return id === 'polis' ? 'polisen' : (this.ch(id)?.name ?? id);
  }
  stamp(t = this.t) {
    return `${shortWeekday(this.c.startDay, t)} ${clock(t)}`;
  }
  alive(id: string, t = this.t) {
    return this.death?.victim !== id || t < this.death.t;
  }
  /** Har personen bara ägarens gamla nummer (som nu är spelarens)? */
  onlyOld(id: string) {
    return this.ch(id)?.phoneBook?.[this.owner] === this.c.player.number;
  }

  /** Hittar en person från id, namn, smeknamn eller nummer. "polis" och "numret" (spelarens nummer) är också giltiga. */
  id(raw: unknown): string | undefined {
    const n = String(raw ?? '').toLowerCase().trim();
    const d = n.replace(/\D/g, '');
    const num = (x: string) => d.length > 5 && x.replace(/\D/g, '') === d;
    if (!n) return undefined;
    if (n.startsWith('polis')) return 'polis';
    if (n.includes('numret') || num(this.c.player.number)) return 'numret';
    const cs = this.c.characters;
    return (cs.find((x) => [x.id, x.name, x.fullName, ...(x.aliases ?? [])].some((a) => a.toLowerCase() === n) || num(x.number)) ?? cs.find((x) => n.includes(x.name.toLowerCase())))?.id;
  }

  add(e: Omit<Entry, 'n'>): Entry {
    const x = { n: this.log.length + 1, ...e };
    this.log.push(x);
    this.o.log('värld', { ...x });
    return x;
  }

  remember(id: string, text: string, source: string, t = this.t) {
    if (this.mem[id] && text) this.mem[id].push({ t, text, source });
  }

  /** En persons kort: det scenmodellen får veta om hen. Bara det personen själv vet står här. */
  card(id: string, n = 40): string {
    const m =
      this.mem[id]
        .filter((f) => f.t <= this.t)
        .slice(-n)
        .map((f) => `  - [${this.stamp(f.t)}${f.source === 'själv' ? '' : ', ' + f.source}] ${f.text}`)
        .join('\n') || '  - inget särskilt';
    if (id === 'polis') {
      const sv = this.c.services.find((x) => x.id === 'polis');
      const open = this.found && this.t >= this.found.t;
      return `${sv?.name ?? 'Polisen'} (polis). ${sv?.persona ?? ''}\n${
        open
          ? `Läge: utreder ${this.death ? this.name(this.death.victim) + 's död' : 'ett dödsfall'} och förhör dem som kan veta något. Avslöjar aldrig vem som har tipsat, men kan säga att de har fått uppgifter.\nVet:\n${m}`
          : 'Läge: det finns inget ärende. En vuxen som inte svarar i telefon en dag är inget polisärende: polisen antecknar uppgifterna och ber personen höra av sig igen om det blir allvarligare.'
      }`;
    }
    const x = asOf(this.ch(id) as CaseCharacter, this.t);
    return [
      `${x.fullName} (${x.id}), kallas ${x.name}. ${x.bio}`,
      `Talar och skriver: ${x.style}`,
      `Hemlighet: ${x.secret}`,
      x.cover && `Säger utåt: ${x.cover}`,
      `Läge: ${x.story}`,
      `Vill: ${x.goals}`,
      x.promptExtra && `Viktigt: ${x.promptExtra}`,
      `Är nu: ${this.where[id]}. Stress: ${this.stress[id]} av 10.`,
      `Vet och minns:\n${m}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  /** Det senaste som har hänt i världen (för spelledaren). */
  recent(n = 25) {
    return this.log
      .filter((e) => e.kind !== 'plan')
      .slice(-n)
      .map((e) => `[${this.stamp(e.t)}] ${e.kind}${e.place ? ' @' + e.place : ''} (${e.who.join(', ')}): ${e.text}`)
      .join('\n');
  }

  private sceneSystem(extra: string) {
    const own = this.name(this.owner);
    return `${FICTION}
Du spelar upp en scen i en dold simulering av en liten ort. Varje person agerar BARA utifrån sitt eget kort och minne, mänskligt och i eget intresse: man ljuger, undviker, blir arg, ångrar sig och kan försäga sig under stress. Ingen vet något som inte står i hens kort, ingen hittar på bevis eller händelser som inte följer av korten, och det som ligger efter "Tid" har inte hänt. Du bestämmer inte i förväg hur det slutar.
${extra}
${this.rules}
Fälten:
- "minnen": per deltagare det hen nu vet, tror eller har gjort, i du-form, med vem som sa det och detaljer som tider, bilar och platser. Är polisen med får "polis" också minnen.
- "sms": bara sms som skickas under scenen, med exakt text i avsändarens stil. Mottagaren "numret" är ${own}s gamla telefonnummer: dit går sms från den som bara har det numret till ${own}, och från den som har ett verkligt skäl att nå den som har numret nu.
- "observerbart": det andra i närheten skulle kunna märka (ljud, ljus, bilar, rop, plask). "spår": fysiska spår som blir kvar.
- "stress": ändring per deltagare: -1, 0 eller 1. Oftast 0.
Person-id: ${this.c.characters.map((x) => x.id).join(', ')}, polis.
SVARA med JSON: {"varaktighet_minuter": <n>, "förlopp": "3–6 meningar, konkret: vem gör och säger vad", "repliker": ["Namn: ...", ...], "sms": [{"från": "<id>", "till": "<id>|numret", "text": "..."}], "minnen": {"<id>": ["..."]}, "platser_efter": {"<id>": "plats"}, "stress": {"<id>": 0}, "observerbart": ["..."], "spår": ["..."], "våld": [{"från": "<id>", "mot": "<id>", "vad": "...", "risk": <0–1>}]}`;
  }

  /** Ett skäl att förkasta en spelad scen (t.ex. en spärr i fallet). */
  protected veto(_r: Reply, _who: string[]): string | undefined {
    return undefined;
  }

  /** Spelar en scen och för in utfallet i världen. */
  async play(sc: Scene): Promise<void> {
    const now = (this.t = Math.max(this.t, sc.at));
    let who = [...new Set(sc.who.map((x) => this.id(x)).filter((x): x is string => !!x && x !== 'numret'))];
    let note = '';
    let fallback: string | undefined;
    if ((sc.typ === 'sms' || sc.typ === 'samtal') && who.length === 2) {
      // Den första tar initiativet. Den som söker en död, eller bara har ägarens gamla nummer, når inte fram.
      const [from, to] = who;
      const old = to === this.owner && this.onlyOld(from);
      const lost = old || !this.alive(to) ? to : undefined;
      if (lost && sc.typ === 'samtal') {
        this.stats.missed++;
        this.add({ t: now, kind: 'missat', who: [from], text: `${this.name(from)} ringde ${this.name(lost)}${old ? 's gamla nummer' : ''}. Ingen svarade.`, data: { numret: old } });
        return this.remember(from, `Du ringde ${this.name(lost)} ${clock(now)} men fick inget svar.`, 'själv', now);
      }
      if (lost) {
        who = [from];
        fallback = old ? 'numret' : lost;
        note = `${this.name(from)} skriver till ${this.name(lost)}${old ? 's gamla nummer' : ''}. ${this.name(lost)} får INTE sms:et och svarar inte. Sätt mottagaren till "${fallback}".`;
      }
    }
    const absent = who.filter((x) => !this.alive(x));
    who = who.filter((x) => this.alive(x));
    if (!who.some((x) => x !== 'polis')) return;
    if (absent.length && !note && sc.typ !== 'fynd') note = `${absent.map((x) => this.name(x)).join(' och ')} finns inte där och går inte att nå.`;
    const head = [`Tid: ${this.stamp(now)}. Plats: ${sc.plats ?? 'okänd'}. Typ: ${sc.typ}.`, `Deltagare (bara de här är med, ingen annan): ${who.map((x) => this.name(x)).join(', ')}.`, `Upplägg: ${sc.upplägg}`, note];
    const prompt = [...head, '', ...who.map((id) => 'PERSON\n' + this.card(id, 60))].join('\n');
    let r: Reply;
    try {
      r = await this.o.ask('scen', this.sceneSystem(VIOLENCE), prompt);
      const veto = this.veto(r, who);
      if (veto) throw new Error(veto);
    } catch (e) {
      this.stats.failed++;
      this.add({ t: now, kind: 'misslyckad', who, text: String(e).slice(0, 200) });
      return;
    }
    this.stats.scenes++;
    const { end, entry } = await this.apply(r, sc, who, now, fallback);
    this.t = Math.max(this.t, end);
    if (sc.typ === 'fynd' && this.death && !this.found) {
      this.found = { t: end, by: who[0], place: this.death.place };
      for (const id of who) this.remember(id, `Du hittade ${this.name(this.death.victim)} död (${this.death.place}) och larmade polisen.`, 'själv', end);
    }
    // Våld: slumpen avgör följden, inte modellen. Den som faller kan dö, vem det än är, men bara en gång per värld.
    const v = (Array.isArray(r.våld) ? r.våld : []).map((x) => ({ ...x, from: this.id(x.från), to: this.id(x.mot) })).find((x) => x.from && x.to && who.includes(x.from) && who.includes(x.to));
    if (!v?.from || !v.to) return;
    const risk = clamp(Number(v.risk) || 0, 0, 0.9);
    const roll = this.rng();
    const fatal = !this.death && v.from !== v.to && v.to !== 'polis' && roll < risk;
    this.stats.violence++;
    this.add({ t: end, kind: 'våld', who: [v.from, v.to], place: sc.plats, text: `${v.vad} (risk ${risk.toFixed(2)}, slag ${roll.toFixed(2)}${fatal ? ': dödligt' : ''})` });
    if (!fatal) return;
    // Följden av ett dödligt ögonblick: modellen beskriver bara vad som händer efteråt.
    this.death = { t: end, victim: v.to, how: String(v.vad), responsible: v.from, place: sc.plats ?? '' };
    this.add({ t: end, kind: 'död', who: [v.to, v.from], place: sc.plats, text: `${this.name(v.to)} dör: ${v.vad}` });
    const living = who.filter((x) => x !== v.to);
    const after = `Det fysiska ögonblicket har redan hänt, och följden blev att ${this.name(v.to)} dog. Det var inte planerat. Beskriv bara de närmaste minuterna efteråt för de levande: chock, panik, försök att hjälpa, flykt, att städa undan eller ringa någon. "våld" är [].`;
    try {
      const r2 = await this.o.ask<Reply>('scen', this.sceneSystem(after), [`Tid: ${this.stamp(end)}. Plats: ${sc.plats ?? 'okänd'}.`, `Det som hände: ${entry.text}`, `Det fysiska ögonblicket: ${v.vad}. ${this.name(v.to)} är död.`, '', ...living.map((id) => 'PERSON\n' + this.card(id, 60))].join('\n'));
      this.t = Math.max(this.t, (await this.apply(r2, { ...sc, typ: 'efter' }, living, end)).end);
    } catch {
      for (const id of living) this.remember(id, `${v.vad}. ${this.name(v.to)} rörde sig inte efteråt.`, 'själv', end);
    }
  }

  /** För in en scens utfall: logg, minnen, platser, stress, sms och vittnen. */
  private async apply(r: Reply, sc: Scene, who: string[], now: number, fallback?: string) {
    const end = now + clamp(Number(r.varaktighet_minuter) || 15, 1, 240);
    const obs = list(r.observerbart);
    const entry = this.add({ t: now, end, kind: sc.typ === 'fynd' ? 'fynd' : 'scen', who, place: sc.plats, text: String(r.förlopp ?? ''), data: { typ: sc.typ, upplägg: sc.upplägg, repliker: list(r.repliker), spår: list(r.spår), observerbart: obs } });
    const each = <T>(o: Record<string, T> | undefined, f: (id: string, v: T) => void) =>
      Object.entries(o ?? {}).forEach(([k, v]) => {
        const id = this.id(k);
        if (id && who.includes(id)) f(id, v);
      });
    each(r.minnen, (id, facts) => {
      const others = who.filter((x) => x !== id).map((x) => this.name(x));
      for (const f of list(facts).slice(0, 6)) this.remember(id, f, sc.typ + (others.length ? ' med ' + others.join(' och ') : ''), end);
    });
    each(r.platser_efter, (id, p) => id in this.where && (this.where[id] = String(p)));
    each(r.stress, (id, d) => id in this.stress && (this.stress[id] = clamp(this.stress[id] + clamp(Math.round(Number(d) || 0), -1, 1), 0, 10)));
    for (const m of Array.isArray(r.sms) ? r.sms : []) {
      const from = this.id(m.från);
      const to = this.id(m.till) ?? fallback;
      if (!from || from === 'polis' || !who.includes(from) || !to || to === 'polis' || !m.text) continue;
      // Sms till det gamla numret hamnar hos den som har numret nu: spelaren.
      if (to === 'numret' || (to === this.owner && this.onlyOld(from))) {
        this.stats.toNumber++;
        this.add({ t: now, kind: 'sms_till_gamla', who: [from], text: String(m.text) });
      } else {
        this.add({ t: now, kind: 'sms', who: [from, to], text: String(m.text), data: this.alive(to) ? undefined : { oläst: true } });
        if (this.alive(to)) this.remember(to, `Sms från ${this.name(from)} ${clock(now)}: "${m.text}"`, 'sms', now);
      }
    }
    // Bara det som händer på en plats kan märkas av andra, inte telefonsamtal eller förhör.
    if (obs.length && ['möte', 'ensam', 'fynd', 'efter'].includes(sc.typ)) await this.witness(obs, who, now, sc.plats ?? '');
    return { end, entry };
  }

  /** Vem i närheten märkte något? Avgörs av var alla är, inte av vad som vore spännande. */
  private async witness(obs: string[], present: string[], now: number, place: string) {
    const others = this.c.characters.filter((x) => this.alive(x.id) && !present.includes(x.id));
    if (!others.length) return;
    this.stats.witness++;
    const system = `${FICTION}
Du avgör vad andra personer på orten kan ha märkt av en händelse. Utgå bara från var de befinner sig, vad de gör, avstånd, mörker och om de sover. De flesta märker ingenting. Den som märker något uppfattar det ofullständigt (ljud, en bil, ett ljus), inte vem eller varför, om de inte faktiskt ser det.
SVARA med JSON: {"<id>": "vad personen märkte, i du-form, med klockslag" | null, ...}`;
    const prompt = [`Händelse ${this.stamp(now)} vid ${place}. Det som gick att märka:`, ...obs.map((x) => '- ' + x), '', 'Andra personer just nu:', ...others.map((x) => `- ${x.id} (${x.name}): ${this.where[x.id]}. Sover ${x.schedule?.sleep}–${x.schedule?.wake}.`)].join('\n');
    try {
      const r = await this.o.ask<Record<string, string | null>>('vittne', system, prompt);
      for (const [id, txt] of Object.entries(r)) {
        if (!txt || !others.some((x) => x.id === id)) continue;
        this.remember(id, String(txt), 'iakttagelse', now);
        this.add({ t: now, kind: 'iakttagelse', who: [id], place: this.where[id], text: String(txt) });
      }
    } catch {
      /* ingen vittnesbild: ingen märkte något */
    }
  }

  /** Kör köade scener vars tid är inne. Sover någon blir det av när alla är vakna. */
  async runDue(t: number) {
    this.t = t;
    const due = this.queue.filter((x) => x.at <= t).sort((a, b) => a.at - b.at);
    this.queue = this.queue.filter((x) => x.at > t);
    for (const sc of due) {
      const wake = Math.max(t, ...sc.who.map((id) => this.ch(id)?.schedule).map((s) => (s && !isAwake(s, t) ? nextWake(s, t) : t)));
      if (wake > t) {
        this.queue.push({ ...sc, at: wake + 20 });
        this.stats.moved++;
        this.o.log('rigg.scen.flyttad', { ...sc, till: wake + 20, orsak: 'sover' });
      } else await this.play({ ...sc, at: t });
    }
  }
}
