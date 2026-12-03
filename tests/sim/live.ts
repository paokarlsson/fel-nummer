// Världen medan ett fall spelas. Scenerna kommer från personernas egna handlingar och från polisen, och det
// som händer i det dolda når spelmotorn: det personerna får veta blir sådant de kan skriva om, och den som
// vill nå numret får ett skäl att skriva dit. Allt spelaren ska kunna använda går via telefonen.
import type { CaseFile, CharId } from '../../src/engine/types';
import type { GameState } from '../../src/engine/state';
import type { Engine } from '../../src/engine/engine';
import { violatedGuard, type AgentAction } from '../../src/engine/guards';
import { dayIndex } from '../../src/engine/time';
import { list, type Ask, type Log } from './llm';
import { World, type Entry, type Reply, type Scene } from './world';

/** Inställningar (tests/sim/rig.config.json). */
export interface RigConfig {
  version: number;
  /** Dolda scener som en person får starta per dag. */
  perPerson: number;
  /** Dolda scener totalt per dag. */
  perDay: number;
  /** Minsta tid mellan två gånger som samma person får ett skäl att skriva till spelaren. */
  traceGapMinutes: number;
  /** Sådana skäl totalt per dag. */
  tracesPerDay: number;
  sceneModel: string;
}

export class Live extends World {
  /** Räknare för kvoterna, t.ex. "dag:2" eller "par:jenny+matte:2". */
  private used: Record<string, number> = {};
  private lastTrace: Record<string, number> = {};
  protected rules = 'Ingen erkänner ett brott i den här scenen. Den som har numret nu är aldrig med i en scen och säger ingenting: det personerna vet om hen kommer från deras sms.';

  constructor(
    private cf: CaseFile,
    private s: GameState,
    private e: Engine,
    o: { ask: Ask; log: Log; rng?: () => number },
    private cfg: RigConfig,
  ) {
    super(cf, o);
    // Polisen förhör alla två timmar efter fyndet.
    const victim = this.death ? this.name(this.death.victim) : 'den döde';
    if (this.found) cf.endings.accusable.forEach((id, i) => this.queue.push({ at: this.found!.t + 120 + i * 75, typ: 'förhör', who: [id, 'polis'], upplägg: `rutinförhör om ${victim}s död: var var du när det hände, och vad vet du om ${victim} och de andra` }));
  }

  private n = (key: string) => this.used[key] ?? 0;
  private use = (...keys: string[]) => keys.forEach((k) => (this.used[k] = this.n(k) + 1));

  /** Personernas egna handlingar (ringa, träffa, polisen) blir scener, inom kvoterna. */
  onActions(who: CharId, actions: AgentAction[]) {
    const day = dayIndex(this.s.t);
    for (const act of actions.slice(0, 2)) {
      const typ = act.typ === 'polisen' ? 'polisen' : act.typ === 'träffa' ? 'möte' : 'samtal';
      const b = typ === 'polisen' ? 'polis' : this.id(act.till);
      const keys = [`par:${[who, b].sort().join('+')}:${day}`, `person:${who}:${day}`, `dag:${day}`];
      // Polisens egna förhör står i kön från början och hindrar ingen från att ringa dit själv.
      const queued = this.queue.some((q) => q.typ === typ && q.who.includes(who) && q.who.includes(b ?? ''));
      // Samma par pratar en gång per dag. Polisen kan man ringa igen, inom sin egen kvot.
      const no = !b || b === who || b === 'numret' ? 'okänd mottagare' : queued ? 'redan planerat' : b !== 'polis' && this.n(keys[0]) ? 'samma par i dag' : this.n(keys[1]) >= this.cfg.perPerson || this.n(keys[2]) >= this.cfg.perDay ? 'över budget' : '';
      if (no) {
        this.o.log('rigg.handling.avvisad', { vem: who, ...act, orsak: no });
        // Personen får veta att det inte blev av, så att hen inte lovar samma sak igen.
        if (b && no !== 'okänd mottagare' && no !== 'redan planerat' && !this.n(`nej:${keys[0]}`)) this.remember(who, `Du får inte tag på ${this.name(b)} igen i dag.`, 'själv', this.s.t);
        this.use(`nej:${keys[0]}`);
        continue;
      }
      this.use(...keys);
      const at = this.s.t + Math.round(typ === 'möte' ? 45 + this.rng() * 90 : 5 + this.rng() * 30);
      this.queue.push({ at, typ, who: [who, b!], upplägg: `${this.name(who)} ${typ === 'möte' ? 'söker upp' : 'ringer'} ${this.name(b!)}. Syfte: ${act.syfte}` });
      this.o.log('rigg.scen.planerad', { vem: who, typ, till: b, syfte: act.syfte, när: at });
    }
  }

  /** Spelaren har skrivit till polisen. De som nämns förhörs, men bara om det är något nytt: ett vidarebefordrat sms, eller första gången personen pekas ut. */
  onTip(text: string, fwdFrom?: string) {
    this.remember('polis', `Från ${this.c.player.number}: ${fwdFrom ? `[vidarebefordrat från ${fwdFrom}] ` : ''}${text}`, 'tips');
    if (!this.found || this.s.t < this.found.t) return;
    const day = dayIndex(this.s.t);
    for (const x of this.cf.characters) {
      const named = [x.name, x.fullName, x.number, ...x.aliases].some((a) => text.toLowerCase().includes(a.toLowerCase())) || (!!fwdFrom && this.id(fwdFrom) === x.id);
      if (!named || !this.alive(x.id, this.s.t)) continue;
      const repeat = (!fwdFrom && this.n(`tips:${x.id}`) > 0) || this.n(`förhör:${x.id}:${day}`) > 0;
      this.use(`tips:${x.id}`);
      if (repeat) {
        this.o.log('rigg.tips.upprepat', { om: x.id, text });
        continue;
      }
      this.use(`förhör:${x.id}:${day}`);
      const at = this.s.t + 120 + Math.round(this.rng() * 360);
      this.queue.push({ at, typ: 'förhör', who: [x.id, 'polis'], upplägg: `polisen har fått uppgifter: "${text.slice(0, 200)}"` });
      this.o.log('rigg.förhör.planerat', { om: x.id, när: at, text });
    }
  }

  /** Kortet får också det som bara finns i spelet: stressen just nu och sms:en med numret. */
  card(id: string, n?: number) {
    const a = this.s.agents[id];
    if (!a) return super.card(id, n);
    const own = this.name(this.owner);
    const sms = (this.s.chats[id] ?? []).filter((m) => m.from !== 'system').slice(-10);
    return [
      super.card(id, n),
      a.revealed ? 'Vet att en okänd har numret nu.' : this.onlyOld(id) ? `Tror att numret är ${own}s.` : `Vet att ${own} har bytt nummer, men inte vem som har det gamla numret.`,
      sms.length ? 'Senaste sms med numret:' : '',
      ...sms.map((m) => `  - ${m.from === 'player' ? 'Numret' : 'Du'}: ${m.fwdFrom ? `[vidarebefordrat från ${m.fwdFrom}] ` : ''}${m.text ?? m.news?.head ?? '[bild]'}`),
    ]
      .filter(Boolean)
      .join('\n');
  }

  /** Det någon får veta i det dolda blir något hen kan skriva om i spelet. */
  remember(id: string, text: string, source: string, t = this.t) {
    const now = Math.min(t, this.s.t);
    super.remember(id, text, source, now);
    if (id === 'polis') ((this.s.serviceNotes ??= {}).polis ??= []).push({ t: now, text: source === 'tips' ? text : `[${source}] ${text}` });
    else if (this.s.agents[id]) (this.s.agents[id].heard ??= []).push({ t: now, text, from: source });
  }

  /** Det som går till numret hamnar i spelarens telefon. */
  add(e: Omit<Entry, 'n'>) {
    const x = super.add(e);
    if (x.kind === 'missat' && x.data?.numret) this.e.systemNote(x.who[0], `Missat samtal ${this.stamp(this.s.t)}`);
    if (x.kind === 'sms_till_gamla') this.trace(x.who[0], x.text);
    return x;
  }

  /** Någon vill skriva till numret: personen får skälet och skriver själv sitt sms i spelmotorn. Inte för ofta, annars blir det tjat. */
  private trace(id: string, text: string) {
    const day = `spår:${dayIndex(this.s.t)}`;
    const stop = this.s.t - (this.lastTrace[id] ?? -Infinity) < this.cfg.traceGapMinutes ? 'gap' : this.n(day) >= this.cfg.tracesPerDay ? 'dagskvot' : '';
    this.o.log(stop ? 'rigg.spår.stoppat' : 'rigg.spår', { vem: id, text, orsak: stop || undefined });
    if (stop) return;
    this.lastTrace[id] = this.s.t;
    this.use(day);
    this.e.promptAgent(id, `Du har just bestämt dig för att skriva till ${this.c.player.number}. Det du tänker säga: "${text}"`);
  }

  /** Fallets spärrar gäller även i det dolda. */
  protected veto(r: Reply, who: string[]) {
    for (const x of this.cf.characters.filter((x) => who.includes(x.id))) {
      const own = list(r.repliker).filter((l) => l.toLowerCase().startsWith(x.name.toLowerCase()));
      const g = violatedGuard(x, own.join(' '));
      if (g) return `spärr (${x.id}): ${g.log ?? g.pattern}`;
    }
    return undefined;
  }

  /** Stressen ägs av spelmotorn: scenen läser den därifrån och lämnar tillbaka den. */
  async play(sc: Scene) {
    for (const [id, a] of Object.entries(this.s.agents)) this.stress[id] = a.stress;
    await super.play(sc);
    for (const [id, a] of Object.entries(this.s.agents)) a.stress = this.stress[id];
  }
}
