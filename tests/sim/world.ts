// Realismriggen: ett dolt lager under sms:en. Personerna ringer och träffar varandra,
// polisen håller förhör, och det de får höra blir ny kunskap med källa. Allt som
// spelaren ska kunna använda måste ändå nå telefonen: via personernas egna sms.
import type { CaseFile, CaseCharacter, CharId } from '../../src/engine/types';
import type { GameState } from '../../src/engine/state';
import type { Engine } from '../../src/engine/engine';
import type { AgentAction } from '../../src/engine/guards';
import { violatedGuard } from '../../src/engine/guards';
import { asOf } from '../../src/engine/prompt';
import { clock, dayIndex, isAwake, nextWake, parseAt, shortWeekday } from '../../src/engine/time';
import { isAlive } from '../../src/engine/turns';

export interface Scene {
  at: number;
  kind: 'ringa' | 'träffa' | 'polisen' | 'förhör';
  a: CharId;
  /** Den andra personen, eller saknas för polisen. */
  b?: CharId;
  syfte: string;
}

export interface WorldOptions {
  call: (system: string, prompt: string) => Promise<string>;
  out: (line: string) => void;
  /** Dolda scener som en person får starta per speldygn. */
  perPerson?: number;
  /** Dolda scener totalt per speldygn. */
  perDay?: number;
  /** Polisen förhör alla från denna tid (efter att kroppen har hittats). */
  interviewsFrom?: string;
  /** När kroppen hittas (före det finns inget polisärende). */
  bodyFound?: string;
  rng?: () => number;
}

const SCENE_SYSTEM = `Du skriver vad som händer i ett samtal mellan personer i en svensk småby, i ett deckarspel.
Regler:
- Var och en agerar utifrån sin egen kunskap, sina hemligheter och sina mål. De ljuger när det tjänar dem, och kan försäga sig när de är stressade.
- Ingen erkänner ett brott. Ingen hittar på nya fysiska bevis, händelser eller fakta som inte följer av det personerna vet.
- Ingen vet något som inte står i deras egen del. Det andra säger kan vara sant eller lögn.
- Personen med det gamla numret (spelaren) är inte med i samtalet. Det de vet om hen kommer från deras sms.
- Hänvisa bara till rykten, händelser och klockslag som står i personernas del. Det som ligger senare än "Tid" har inte hänt.
Svara ENDAST med JSON:
{"dialog":"4–8 korta repliker, en per rad: Namn: text",
 "a_fick_veta":["vad A nu tror eller har fått höra, kort, med vem som sa det"],
 "b_fick_veta":["samma för B"],
 "a_stress":0,"b_stress":0,
 "a_till_numret":"bara om samtalet gav A något nytt och viktigt att säga eller fråga personen med det gamla numret: vad och varför. Oftast null.",
 "b_till_numret":"samma för B. Oftast null."}
Stress är ett heltal från -1 till 2. Oftast 0.`;

export class World {
  scenes: Scene[] = [];
  /** Det polisen vet: tips från spelaren och från personerna. */
  police: string[] = [];
  private started: Record<string, number> = {};
  /** Par som redan har pratat i dag. */
  private pairs = new Set<string>();
  /** Senaste spåret till spelaren per person. */
  private lastTrace: Record<string, number> = {};
  private perDayCount: Record<number, number> = {};
  private interviewed: Record<string, boolean> = {};
  stats = { scenes: 0, dropped: 0, guarded: 0, traces: 0, calls: 0 };
  private rng: () => number;

  constructor(
    private c: CaseFile,
    private s: GameState,
    private e: Engine,
    private o: WorldOptions,
  ) {
    this.rng = o.rng ?? Math.random;
    // Polisen förhör alla som lever under måndagen (Kuriren skriver om förhören på tisdagen).
    const from = parseAt(o.interviewsFrom ?? '2 13:00');
    const order = ['cecilia', 'rogge', 'matte', 'jenny', 'goran'].filter((id) => c.characters.some((x) => x.id === id));
    order.forEach((id, i) =>
      this.scenes.push({ at: from + i * 75, kind: 'förhör', a: id, syfte: 'rutinförhör om Kentas död: var var du söndag kväll, vad vet du om vinsten och kassan' }),
    );
  }

  private ch(id: string) {
    return this.c.characters.find((x) => x.id === id);
  }

  /** Hittar en person från namn, smeknamn, id eller nummer. */
  resolve(name: string | undefined): CharId | undefined {
    if (!name) return undefined;
    const n = name.toLowerCase().trim();
    const d = n.replace(/\D/g, '');
    return this.c.characters.find(
      (x) => x.id === n || x.name.toLowerCase() === n || x.aliases.some((a) => a.toLowerCase() === n) || (d.length > 5 && x.number.replace(/\D/g, '') === d) || n.includes(x.name.toLowerCase()),
    )?.id;
  }

  private label(t: number) {
    return `${shortWeekday(this.c.startDay, t)} ${clock(t)}`;
  }

  /** Agenternas egna handlingar blir dolda scener, inom budget. */
  onActions(who: CharId, actions: AgentAction[]) {
    const day = dayIndex(this.s.t);
    for (const act of actions.slice(0, 2)) {
      const key = `${who}:${day}`;
      if ((this.started[key] ?? 0) >= (this.o.perPerson ?? 2) || (this.perDayCount[day] ?? 0) >= (this.o.perDay ?? 10)) {
        this.o.out(`  - 🔒 _${this.ch(who)?.name} ville ${act.typ} ${act.till ?? ''} men budgeten är slut_`);
        this.stats.dropped++;
        continue;
      }
      const kind = act.typ === 'polisen' ? 'polisen' : act.typ === 'träffa' ? 'träffa' : 'ringa';
      const b = kind === 'polisen' ? undefined : this.resolve(act.till);
      if (kind !== 'polisen' && (!b || b === who)) continue;
      // Den som bara har det gamla numret ringer i själva verket spelaren.
      const me = this.ch(who)!;
      if (b && me.phoneBook?.[b] === this.c.player.number) {
        if (kind === 'ringa') {
          this.e.systemNote(who, `Missat samtal ${this.label(this.s.t)}`);
          this.o.out(`  - 📞 _${me.name} ringde det gamla numret (missat samtal hos spelaren)_`);
        }
        continue;
      }
      const pair = b ? `${[who, b].sort().join('+')}:${day}` : `${who}+polisen:${day}`;
      if (this.pairs.has(pair)) continue;
      this.pairs.add(pair);
      const delay = kind === 'träffa' ? 45 + this.rng() * 90 : 5 + this.rng() * 30;
      this.scenes.push({ at: this.s.t + Math.round(delay), kind, a: who, b, syfte: act.syfte });
      this.started[key] = (this.started[key] ?? 0) + 1;
      this.perDayCount[day] = (this.perDayCount[day] ?? 0) + 1;
      this.o.out(`  - 🔒 _${this.ch(who)?.name} tänker ${kind} ${b ? this.ch(b)?.name : ''}: ${act.syfte}_`);
    }
  }

  /** Spelaren har skrivit till polisen. De som nämns förhörs (igen). */
  onPolice(text: string) {
    this.police.push(`Tips från ${this.c.player.number}: ${text}`);
    for (const x of this.c.characters) {
      if (!isAlive(x, this.s.t)) continue;
      const named = [x.name, ...x.aliases, x.fullName].some((a) => text.toLowerCase().includes(a.toLowerCase())) || text.includes(x.number);
      const key = `${x.id}:${dayIndex(this.s.t)}`;
      if (!named || this.interviewed[key]) continue;
      this.interviewed[key] = true;
      this.scenes.push({ at: this.s.t + 120 + Math.round(this.rng() * 360), kind: 'förhör', a: x.id, syfte: `polisen har fått ett tips: "${text.slice(0, 200)}"` });
      this.o.out(`  - 🔒 _polisen kallar ${x.name} till förhör efter tipset_`);
    }
  }

  get pending() {
    return this.scenes.filter((x) => x.at <= this.s.t).length > 0;
  }

  /** Kör alla scener vars tid har passerats. */
  async runDue() {
    const due = this.scenes.filter((x) => x.at <= this.s.t).sort((x, y) => x.at - y.at);
    this.scenes = this.scenes.filter((x) => x.at > this.s.t);
    for (const sc of due) {
      try {
        await this.run(sc);
      } catch (err) {
        this.o.out(`  - 🔒 _scenen gick inte att tolka: ${String(err).slice(0, 120)}_`);
      }
    }
  }

  private view(ch: CaseCharacter, t: number): string {
    const p = asOf(ch, t);
    const a = this.s.agents[ch.id];
    const knows = ch.knows.filter((k) => parseAt(k.at) <= t).map((k) => `  - ${k.text}`);
    const heard = (a.heard ?? []).slice(-10).map((h) => `  - [${this.label(h.t)}, ${h.from}] ${h.text}`);
    const sms = (this.s.chats[ch.id] ?? [])
      .filter((m) => m.from !== 'system')
      .slice(-10)
      .map((m) => `  - ${m.from === 'player' ? 'Det gamla numret' : 'Du'}: ${m.fwdFrom ? `[vidarebefordrat från ${m.fwdFrom}] ` : ''}${m.text ?? m.news?.head ?? '[bild]'}`);
    return [
      `${ch.fullName} ("${ch.name}"). ${ch.bio}`,
      `Skriver/pratar: ${ch.style}`,
      `Hemlighet: ${p.secret}`,
      p.cover ? `Säger utåt: ${p.cover}` : '',
      `Historia: ${p.story}`,
      `Mål: ${p.goals}`,
      p.promptExtra ? `Viktigt: ${p.promptExtra}` : '',
      `Stress: ${a.stress} av 10. ${a.revealed ? 'Vet att det gamla numret tillhör en främling.' : 'Tror kanske att det gamla numret fortfarande är Kentas.'}`,
      `Vet:\n${knows.join('\n') || '  - (inget särskilt)'}`,
      heard.length ? `Har hört av andra:\n${heard.join('\n')}` : '',
      sms.length ? `Senaste sms med det gamla numret:\n${sms.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async run(sc: Scene) {
    const A = this.ch(sc.a)!;
    const B = sc.b ? this.ch(sc.b) : undefined;
    const t = this.s.t;
    if (!isAlive(A, t) || (B && !isAlive(B, t))) return;
    // Sover någon blir det av när båda är vakna.
    const asleep = [A, B].filter((x): x is CaseCharacter => !!x && !isAwake(x.schedule, t));
    if (asleep.length) {
      sc.at = Math.max(...asleep.map((x) => nextWake(x.schedule, t))) + 20;
      this.scenes.push(sc);
      return;
    }
    // Polisen vet bara det som har hänt: före fyndet vid bryggan finns inget dödsfall att utreda.
    const found = t >= parseAt(this.o.bodyFound ?? '2 07:40');
    const police = found
      ? `Polisen i Värmland (utredare). Utreder Kentas död vid bryggan. Avslöjar aldrig vem som har tipsat, men kan säga att de har fått uppgifter. Vet:\n${this.police.map((p) => '  - ' + p).join('\n') || '  - inga tips ännu'}`
      : `Polisen i Värmland, vakthavande. Det finns inget ärende om Kenta. En vuxen man som inte svarar i telefon en dag är inget polisärende; polisen antecknar uppgifterna och ber personen höra av sig igen om det blir allvarligare. Polisen vet inget om något brott.`;
    const what =
      sc.kind === 'förhör'
        ? `Polisen förhör ${A.name} (A). B är polisen. Anledning: ${sc.syfte}`
        : sc.kind === 'polisen'
          ? `${A.name} (A) ringer polisen (B). Syfte: ${sc.syfte}`
          : `${A.name} (A) ${sc.kind === 'ringa' ? 'ringer' : 'träffar'} ${B!.name} (B). Syfte: ${sc.syfte}`;
    const prompt = [
      `Tid: ${this.label(t)}.`,
      what,
      '',
      `A:\n${this.view(A, t)}`,
      '',
      `B:\n${B ? this.view(B, t) : police}`,
    ].join('\n');
    let raw = '';
    try {
      this.stats.calls++;
      raw = await this.o.call(SCENE_SYSTEM, prompt);
    } catch (err) {
      this.o.out(`  - 🔒 _scenen misslyckades: ${String(err).slice(0, 120)}_`);
      return;
    }
    let r: {
      dialog?: string;
      a_fick_veta?: string[];
      b_fick_veta?: string[];
      a_stress?: number;
      b_stress?: number;
      a_till_numret?: string | null;
      b_till_numret?: string | null;
    };
    try {
      r = JSON.parse(/\{[\s\S]*\}/.exec(raw)?.[0] ?? '{}');
    } catch {
      return;
    }
    // Modellen svarar ibland med listor där det ska vara text, och tvärtom.
    const text = (v: unknown) => (Array.isArray(v) ? v.map(String).join('\n') : v == null ? '' : String(v));
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : v ? [String(v)] : []);
    const opt = (v: unknown) => (v == null || v === 'null' || v === '' ? null : text(v));
    r = {
      dialog: text(r.dialog),
      a_fick_veta: list(r.a_fick_veta),
      b_fick_veta: list(r.b_fick_veta),
      a_stress: Number(r.a_stress) || 0,
      b_stress: Number(r.b_stress) || 0,
      a_till_numret: opt(r.a_till_numret),
      b_till_numret: opt(r.b_till_numret),
    };
    // Spärrarna gäller även i det dolda.
    for (const x of [A, B]) {
      if (!x) continue;
      const own = (r.dialog ?? '')
        .split('\n')
        .filter((l) => l.toLowerCase().startsWith(x.name.toLowerCase()))
        .join(' ');
      const g = violatedGuard(x, own);
      if (g) {
        this.stats.guarded++;
        this.o.out(`  - 🔒 _scenen stoppades: ${g.log ?? 'spärr'}_`);
        return;
      }
    }
    this.stats.scenes++;
    const title =
      sc.kind === 'förhör' ? `Förhör: polisen och ${A.name}` : sc.kind === 'polisen' ? `${A.name} ringer polisen` : `${A.name} ${sc.kind === 'ringa' ? 'ringer' : 'träffar'} ${B!.name}`;
    this.o.out(`\n> 🔒 \`${this.label(t)}\` **${title}** (${sc.syfte})\n>\n> ${(r.dialog ?? '').split('\n').join('  \n> ')}\n`);
    const src = sc.kind === 'förhör' || sc.kind === 'polisen' ? 'polisen' : `${sc.kind === 'ringa' ? 'samtal' : 'träff'} med ${B?.name}`;
    const srcB = `${sc.kind === 'ringa' ? 'samtal' : 'träff'} med ${A.name}`;
    this.learn(A, r.a_fick_veta, src, r.a_stress);
    if (B) this.learn(B, r.b_fick_veta, srcB, r.b_stress);
    if (!B) for (const f of r.b_fick_veta ?? []) this.police.push(`Från ${A.name} (${this.label(t)}): ${f}`);
    this.trace(A, r.a_till_numret, title);
    if (B) this.trace(B, r.b_till_numret, title);
  }

  private learn(x: CaseCharacter, facts: string[] | undefined, from: string, stress: number | undefined) {
    const a = this.s.agents[x.id];
    a.heard ??= [];
    for (const f of (facts ?? []).slice(0, 4)) a.heard.push({ t: this.s.t, text: String(f), from });
    if (typeof stress === 'number') a.stress = Math.max(0, Math.min(10, a.stress + Math.max(-1, Math.min(2, Math.round(stress)))));
  }

  /** Ett spår till spelaren: personen får ett skäl att höra av sig. */
  private trace(x: CaseCharacter, why: string | null | undefined, title: string) {
    if (!why || why === 'null') return;
    const talked = (this.s.chats[x.id] ?? []).length > 0;
    if (!talked) return;
    // Högst ett spår per person var fjärde speltimme, annars blir det tjat.
    if (this.s.t - (this.lastTrace[x.id] ?? -Infinity) < 240) return;
    this.lastTrace[x.id] = this.s.t;
    this.stats.traces++;
    this.o.out(`  - 🔒 _${x.name} vill skriva till numret: ${why}_`);
    this.e.promptAgent(x.id, `Det här har just hänt (${title.toLowerCase()}). ${why}`);
  }
}
