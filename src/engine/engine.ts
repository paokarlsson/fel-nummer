// Motorn: klocka, händelsekö, jobbkö (pump) och agentturer.
import type { CaseEvent, CaseFile, CaseCharacter, ChatId, CharId } from './types';
import type { GameState, LogEntry, Message, EndingResult } from './state';
import { parseAt, nextWake, isAwake, dayIndex } from './time';
import { between, type Rng } from './rng';
import { buildPrompt, buildServicePrompt, buildServiceSystem, buildSystem, REPLY_SCHEMA, REPLY_SCHEMA_WITH_ACTIONS, type Situation } from './prompt';
import { cleanText, parseAgentReply, splitSms, violatedGuard, type AgentAction } from './guards';
import { canAct, groupScores, isAlive, pickGroupTurns, pickInitiative, MAX_DEPTH } from './turns';
import { LlmError, type LlmProvider } from '../llm/provider';

export type Tempo = 'lugnt' | 'normalt' | 'snabbt';
export const TEMPO: Record<Tempo, { factor: number; silence: number }> = {
  lugnt: { factor: 0.9, silence: 40 },
  normalt: { factor: 0.7, silence: 28 },
  snabbt: { factor: 0.5, silence: 18 },
};

type Job =
  | { kind: 'event'; ev: CaseEvent }
  | { kind: 'turn'; who: CharId; situation: Situation; chat: ChatId; depth: number; nudge?: string }
  | { kind: 'service'; id: string; text: string };

/** Högst så här många turer per person och spelad timme. Sedan svarar hen efter nästa hopp. */
export const TURNS_PER_HOUR = 5;

export type EngineNotice = 'auth' | 'rate' | 'rate-ok' | 'budget' | 'end';

export interface EngineDeps {
  provider: LlmProvider;
  model: () => string;
  rng: Rng;
  sleep: (ms: number) => Promise<void>;
  tempo: () => Tempo;
  now?: () => number;
  /** Max antal anrop per spel, eller 0 för obegränsat. */
  callLimit?: () => number;
  onChange?: () => void;
  onIncoming?: (chat: ChatId, msg: Message) => void;
  onNotice?: (kind: EngineNotice, text?: string) => void;
  /** Det dolda lagret: agenterna får göra saker utanför sms:en (bara i testriggen än så länge). */
  onActions?: (who: CharId, actions: AgentAction[], situation: Situation) => void;
}

const digits = (s: string) => s.replace(/\D/g, '');

export class Engine {
  readonly events: CaseEvent[];
  private queue: Job[] = [];
  private running: Promise<void> | null = null;
  private halted = false;
  /** Vem som skriver i varje chatt just nu (visas som "skriver…"). */
  typing: Record<ChatId, CharId | undefined> = {};
  lastActivity: number;
  /** Antal klockhopp i rad där ingenting hände. Då hoppar klockan snabbare nästa gång. */
  private quietJumps = 0;
  /** Personen som senast skrev en händelse med egna ord (dess fortsättningar hoppas över). */
  private nudged: CharId | undefined;

  constructor(
    readonly c: CaseFile,
    readonly s: GameState,
    private d: EngineDeps,
  ) {
    // Händelserna sorteras på tid. Samma tid behåller filens ordning.
    this.events = c.events
      .map((ev, i) => ({ ev, i, t: parseAt(ev.at) }))
      .sort((a, b) => a.t - b.t || a.i - b.i)
      .map((x) => x.ev);
    this.lastActivity = this.now();
  }

  // ---------- hjälpare ----------

  private now() {
    return this.d.now ? this.d.now() : Date.now();
  }
  /** Något hände (eller spelaren är upptagen): tystnaden börjar om. */
  touch() {
    this.lastActivity = this.now();
  }
  private get f() {
    return TEMPO[this.d.tempo()].factor;
  }
  char(id: string): CaseCharacter | undefined {
    return this.c.characters.find((x) => x.id === id);
  }
  isGroup(chat: ChatId) {
    return chat in this.s.groups;
  }
  log(who: string, kind: LogEntry['kind'], text: string) {
    this.s.log.push({ t: this.s.t, who, kind, text });
    if (this.s.log.length > 500) this.s.log.splice(0, this.s.log.length - 500);
  }
  private changed() {
    this.d.onChange?.();
  }
  get busy(): boolean {
    return this.running !== null || this.queue.length > 0 || Object.values(this.typing).some(Boolean);
  }
  nextEventTime(): number | null {
    const ev = this.events[this.s.eventIdx];
    return ev ? parseAt(ev.at) : null;
  }

  private push(chat: ChatId, m: Omit<Message, 'id' | 't'> & { t?: number }): Message {
    const msg: Message = { id: this.s.nextId++, t: m.t ?? this.s.t, ...m };
    (this.s.chats[chat] ??= []).push(msg);
    this.quietJumps = 0;
    if (m.from !== 'player' && m.from !== 'system') {
      this.s.unread[chat] = (this.s.unread[chat] ?? 0) + 1;
      this.d.onIncoming?.(chat, msg);
    }
    this.changed();
    return msg;
  }

  /** Spelarens nummer för en avsändare: sparat namn eller numret. */
  label(id: string): string {
    if (id === 'player') return 'Du';
    const saved = this.s.contacts[id]?.name;
    if (saved) return saved;
    return this.c.characters.find((x) => x.id === id)?.number ?? this.c.services.find((x) => x.id === id)?.number ?? id;
  }

  /** Numret bakom en chatt eller avsändare. */
  numberOf(id: string): string {
    if (id.startsWith('num:')) return id.slice(4);
    return this.c.characters.find((x) => x.id === id)?.number ?? this.c.services.find((x) => x.id === id)?.number ?? '';
  }

  // ---------- spelarens handlingar ----------

  playerSend(chat: ChatId, text: string, extra: Partial<Message> = {}) {
    if (this.s.ended) return;
    const ch = this.char(chat);
    const dead = ch ? !isAlive(ch, this.s.t) : false;
    const unknown = chat.startsWith('num:');
    const left = this.isGroup(chat) ? false : dead || unknown;
    this.push(chat, { from: 'player', text, status: left ? 'sent' : 'delivered', ...extra });
    this.lastActivity = this.now();
    this.afterPlayerMessage(chat);
  }

  forward(msg: Message, fromChat: ChatId, toChat: ChatId) {
    const origin = msg.fwdFrom ?? (msg.from === 'player' ? this.c.player.number : this.numberOf(msg.from === 'system' ? fromChat : msg.from));
    this.playerSend(toChat, msg.text ?? '', {
      fwdFrom: msg.news ? msg.news.paper : origin,
      news: msg.news,
      image: msg.image,
      alt: msg.alt,
    });
  }

  /** Öppnar (eller hittar) en chatt för ett nummer som spelaren skriver in. */
  chatForNumber(raw: string): ChatId | null {
    const d = digits(raw);
    if (d.length < 5) return null;
    if (d === digits(this.c.player.number)) return null;
    const ch = this.c.characters.find((x) => digits(x.number) === d);
    if (ch) return ch.id;
    const sv = this.c.services.find((x) => digits(x.number) === d);
    if (sv) return sv.id;
    return `num:${raw.trim()}`;
  }

  private afterPlayerMessage(chat: ChatId) {
    const sv = this.c.services.find((x) => x.id === chat);
    if (sv) {
      // Dynamiskt slut: när polisen har fått tillräckligt med bevis ber den om spelarens bedömning direkt.
      // Före fyndet finns inget ärende, och då räcker inga bevis.
      const e = this.c.endings;
      const open = !this.c.truth.found || this.s.t >= parseAt(this.c.truth.found);
      if (sv.id === this.tipTo && e.endOnEvidence && open && !this.s.endReached && this.evidenceGiven().length >= (e.minEvidence ?? 2)) {
        this.queue = this.queue.filter((j) => !(j.kind === 'service' && j.id === sv.id));
        this.log(sv.name, 'info', `har fått tillräckligt med bevis (${this.evidenceGiven().join(', ')})`);
        this.enqueue({ kind: 'event', ev: { at: this.c.start, from: sv.id, text: e.endOnEvidence, end: true } });
        return;
      }
      const reply = sv.autoReply ?? (sv.replies?.length ? sv.replies[Math.floor(this.d.rng() * sv.replies.length)] : null);
      // Flera sms i rad (t.ex. vidarebefordringar) får ett svar, inte ett per sms.
      const queued = this.queue.some((j) => j.kind === 'service' && j.id === sv.id);
      if (reply && !queued) this.enqueue({ kind: 'service', id: sv.id, text: reply });
      return;
    }
    if (this.isGroup(chat)) {
      this.groupReact(chat, 0);
      return;
    }
    const ch = this.char(chat);
    if (!ch || !isAlive(ch, this.s.t)) return;
    if (!isAwake(ch.schedule, this.s.t)) {
      const p = this.s.agents[ch.id].pending;
      if (!p.includes(chat)) p.push(chat);
      this.log(ch.name, 'info', 'sover, svarar när hen vaknar');
      return;
    }
    this.enqueueTurn(ch.id, 'reply', chat, 0);
  }

  // ---------- köer ----------

  private enqueue(job: Job) {
    this.queue.push(job);
    this.pump();
  }

  private enqueueTurn(who: CharId, situation: Situation, chat: ChatId, depth: number) {
    const dupe = this.queue.some((j) => j.kind === 'turn' && j.who === who && j.chat === chat);
    if (!dupe) this.enqueue({ kind: 'turn', who, situation, chat, depth });
  }

  /** Lägger in passerade händelser i jobbkön. */
  private fireDue() {
    while (this.s.eventIdx < this.events.length && parseAt(this.events[this.s.eventIdx].at) <= this.s.t) {
      this.queue.unshift({ kind: 'event', ev: this.events[this.s.eventIdx++] });
    }
  }

  /** Kör jobben ett i taget. Returnerar när kön är tom. */
  pump(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      // Vänta en mikrotask så att this.running hinner sättas innan loopen kan avslutas.
      await null;
      try {
        for (;;) {
          if (this.halted || this.s.ended) break;
          this.fireDue();
          const job = this.queue.shift();
          if (!job) break;
          await this.run(job);
          this.lastActivity = this.now();
          if (this.queue.length) await this.d.sleep(1500 * this.f);
        }
      } finally {
        this.running = null;
        this.lastActivity = this.now();
        this.changed();
      }
    })();
    return this.running;
  }

  /** Väntar tills allt som är på gång är klart (används i tester). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /** Stoppar körningen (t.ex. utan giltig nyckel). Jobbet som pågick läggs tillbaka. */
  halt() {
    this.halted = true;
  }
  setProvider(p: LlmProvider) {
    this.d.provider = p;
  }
  resume() {
    this.halted = false;
    this.lastActivity = this.now();
    this.pump();
  }

  private async run(job: Job) {
    if (job.kind === 'event') return this.runEvent(job.ev);
    if (job.kind === 'service') {
      await this.d.sleep(2500 * this.f);
      const text = (await this.serviceReply(job.id)) ?? job.text;
      for (const part of splitSms(text)) this.push(job.id, { from: job.id, text: part });
      return;
    }
    await this.runTurn(job);
  }

  /** En tjänst med persona (t.ex. polisen) svarar själv. Null betyder: använd det färdiga svaret. */
  private async serviceReply(id: string): Promise<string | null> {
    const sv = this.c.services.find((x) => x.id === id);
    if (!sv?.persona || this.d.provider.id === 'mock') return null;
    if (!this.serviceHasNews(id)) {
      this.log(sv.name, 'info', 'inget nytt: kort kvittens');
      return 'Noterat. Den uppgiften har vi redan.';
    }
    const limit = this.d.callLimit?.() ?? 0;
    if (limit > 0 && this.s.usage.calls >= limit) return null;
    try {
      const res = await this.d.provider.complete({
        system: buildServiceSystem(this.c, sv),
        prompt: buildServicePrompt(this.c, this.s, sv),
        model: this.d.model(),
        maxTokens: 600,
        meta: { charId: sv.id, situation: 'service', t: this.s.t },
      });
      this.s.usage.calls++;
      this.s.usage.inputTokens += res.usage?.input ?? 0;
      this.s.usage.outputTokens += res.usage?.output ?? 0;
      const m = /\{[\s\S]*\}/.exec(res.text);
      const text = m ? (JSON.parse(m[0]) as { text?: unknown }).text : null;
      if (typeof text === 'string' && text.trim()) {
        this.log(sv.name, 'turn', text.replace(/\n/g, ' / '));
        return cleanText(text);
      }
    } catch (e) {
      this.log(sv.name, 'error', `svarade inte: ${String(e).slice(0, 120)}`);
    }
    return null;
  }

  /** Har spelaren skrivit något nytt till tjänsten sedan dess senaste svar? Upprepningar kostar inget anrop. */
  private serviceHasNews(id: string): boolean {
    const msgs = (this.s.chats[id] ?? []).filter((m) => m.from !== 'system');
    let last = -1;
    msgs.forEach((m, i) => m.from !== 'player' && (last = i));
    const norm = (m: Message) => `${m.fwdFrom ?? ''}|${m.text ?? ''}|${m.news?.head ?? ''}|${m.image ?? ''}`.toLowerCase().replace(/\s+/g, ' ').trim();
    const earlier = new Set(msgs.slice(0, last + 1).filter((m) => m.from === 'player').map(norm));
    const fresh = msgs.slice(last + 1).filter((m) => m.from === 'player');
    if (last < 0) return true;
    return fresh.some((m) => !earlier.has(norm(m)));
  }

  // ---------- händelser ----------

  private conditionHolds(ev: CaseEvent): boolean {
    const cond = ev.if;
    if (!cond) return true;
    if (cond.playerRevealed && !this.s.agents[cond.playerRevealed]?.revealed) return false;
    if (cond.flag && !this.s.flags[cond.flag]) return false;
    if (cond.notFlag && this.s.flags[cond.notFlag]) return false;
    return true;
  }

  private async runEvent(ev: CaseEvent) {
    if (!this.conditionHolds(ev)) {
      this.log('händelse', 'event', `hoppade över ${ev.at} (villkor)`);
      return;
    }
    if (ev.stress) {
      for (const [id, delta] of Object.entries(ev.stress)) {
        const ids = id === 'all' ? Object.keys(this.s.agents) : [id];
        for (const x of ids) if (this.s.agents[x]) this.s.agents[x].stress = clamp(this.s.agents[x].stress + delta, 0, 10);
      }
    }
    if (ev.createGroup) {
      const g = ev.createGroup;
      const members =
        g.members === 'allAlive' ? this.c.characters.filter((ch) => isAlive(ch, this.s.t)).map((ch) => ch.id) : g.members;
      this.s.groups[g.id] = { name: g.name, members, createdBy: g.createdBy };
      this.push(g.id, { from: 'system', text: `${this.label(g.createdBy)} skapade gruppen "${g.name}" och lade till dig` });
      this.s.unread[g.id] = (this.s.unread[g.id] ?? 0) + 1;
    }
    if (ev.from && (ev.text || ev.news || ev.image)) {
      const chat = ev.to ?? ev.from;
      const ch = this.char(ev.from);
      // En fortsättning på en händelse som personen redan har skrivit med egna ord.
      if (ev.followUp && this.nudged === ev.from) {
        this.log(ch?.name ?? ev.from, 'event', `hoppade över "${ev.text ?? ''}" (skrev själv)`);
        return;
      }
      this.nudged = undefined;
      // Pratar personen redan med spelaren skriver hen själv utifrån situationen, i stället för manuset.
      if (ch && ev.nudge && !ev.to && this.d.provider.id !== 'mock' && isAlive(ch, this.s.t) && this.talksWithPlayer(ch.id)) {
        this.log(ch.name, 'event', `skriver själv: ${ev.nudge}`);
        const sent = await this.runTurn({ kind: 'turn', who: ch.id, situation: 'event', chat: ch.id, depth: 0, nudge: ev.nudge });
        if (sent) {
          this.nudged = ch.id;
          if (ev.end) this.endEvent();
          this.changed();
          return;
        }
      }
      if (ch) {
        this.typing[chat] = ch.id;
        this.changed();
        await this.d.sleep(typingMs(ev.text ?? '') * this.f);
        this.typing[chat] = undefined;
      }
      const msg = this.push(chat, { from: ev.from, text: ev.text, news: ev.news, image: ev.image, alt: ev.alt });
      this.log(ch?.name ?? ev.from, 'event', ev.text ?? ev.news?.head ?? '[bild]');
      if (ev.deleteAfter) this.scheduleDelete(msg, ev.deleteAfter * 1000);
      if (ev.react && this.isGroup(chat)) this.groupReact(chat, 0);
    }
    if (ev.end) this.endEvent();
    this.changed();
  }

  private endEvent() {
    this.s.endReached = true;
    this.log('händelse', 'event', 'fallets slutpunkt');
    this.d.onNotice?.('end');
  }

  /** Personen har förstått att numret har bytt ägare, eller spelaren har skrivit till hen. */
  private talksWithPlayer(id: CharId): boolean {
    return !!this.s.agents[id]?.revealed || (this.s.chats[id] ?? []).some((m) => m.from === 'player');
  }

  private scheduleDelete(msg: Message, ms: number) {
    void this.d.sleep(ms).then(() => {
      msg.deleted = true;
      this.changed();
    });
  }

  // ---------- grupper ----------

  private groupReact(chat: ChatId, depth: number) {
    if (depth > MAX_DEPTH) return;
    const scores = groupScores(this.c, this.s, chat, this.d.rng);
    if (scores.length) {
      this.log(
        this.s.groups[chat].name,
        'score',
        scores.map((x) => `${this.char(x.id)?.name} ${x.score.toFixed(2)}`).join(', ') + ` (gräns ${(0.95 + 0.3 * depth).toFixed(2)})`,
      );
    }
    for (const id of pickGroupTurns(scores, depth, this.d.rng)) this.enqueueTurn(id, 'group', chat, depth);
  }

  // ---------- agentturer ----------

  /** Kör en agenttur. Returnerar true om personen skickade något. */
  private async runTurn(job: Extract<Job, { kind: 'turn' }>): Promise<boolean> {
    const ch = this.char(job.who);
    if (!ch) return false;
    const forced = job.situation === 'event';
    const a = this.s.agents[ch.id];
    await this.d.sleep(between(this.d.rng, 1500, 4000) * this.f);
    if (!isAlive(ch, this.s.t)) return false;
    if (!forced && !canAct(ch, this.s)) {
      if (job.situation === 'reply' && !a.pending.includes(job.chat)) a.pending.push(job.chat);
      this.log(ch.name, 'abstain', isAwake(ch.schedule, this.s.t) ? 'slut på dagens kvot' : 'sover');
      return false;
    }
    // Ingen sms:ar i timmar i sträck: efter några svar blir personen upptagen en stund.
    const recent = (a.recent ?? []).filter((x) => x > this.s.t - 60);
    if (!forced && job.situation !== 'group' && recent.length >= TURNS_PER_HOUR) {
      if (job.situation === 'reply' && !a.pending.includes(job.chat)) a.pending.push(job.chat);
      this.log(ch.name, 'abstain', 'upptagen, svarar senare');
      return false;
    }
    const limit = this.d.callLimit?.() ?? 0;
    if (limit > 0 && this.s.usage.calls >= limit) {
      if (forced) return false;
      this.queue.unshift(job);
      this.halt();
      this.d.onNotice?.('budget');
      return false;
    }

    // Visa "skriver…" medan agenten formulerar sig.
    const typingChat = job.situation === 'group' ? job.chat : ch.id;
    this.typing[typingChat] = ch.id;
    this.changed();

    let raw: string | null = null;
    try {
      raw = await this.callWithBackoff(ch, job);
    } catch (e) {
      this.typing[typingChat] = undefined;
      const err = e instanceof LlmError ? e : new LlmError('other', String(e));
      if (err.kind === 'auth') {
        if (forced) return false;
        this.queue.unshift(job);
        this.halt();
        this.d.onNotice?.('auth', err.message);
        return false;
      }
      this.log(ch.name, 'error', `${err.kind}: ${err.message} (räknas som att hen avstår)`);
      return false;
    }

    const reply = raw ? parseAgentReply(raw) : null;
    if (reply?.handlingar.length) this.d.onActions?.(ch.id, reply.handlingar, job.situation);
    if (!reply || !reply.text) {
      this.typing[typingChat] = undefined;
      this.changed();
      this.log(ch.name, 'abstain', reply ? 'avstod' : 'ogiltigt svar, avstår');
      this.applyMood(ch, reply?.stress ?? 0, reply?.forstar ?? false);
      return false;
    }
    const text = cleanText(reply.text);
    const guard = violatedGuard(ch, text);
    if (guard) {
      this.typing[typingChat] = undefined;
      this.changed();
      this.log(ch.name, 'guard', `${guard.log ?? 'stoppad av spärr'}: "${text}"`);
      return false;
    }

    // Kanal: bara grupper personen är med i, annars privat till spelaren.
    let chat: ChatId = ch.id;
    const wantsGroup = reply.kanal === 'grupp' || (reply.kanal === 'samma' && job.situation === 'group');
    if (wantsGroup && this.isGroup(job.chat) && this.s.groups[job.chat].members.includes(ch.id)) chat = job.chat;
    if (chat !== typingChat) {
      this.typing[typingChat] = undefined;
      this.typing[chat] = ch.id;
    }

    const parts = splitSms(text);
    let last: Message | null = null;
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        this.typing[chat] = ch.id;
        this.changed();
      }
      await this.d.sleep(typingMs(parts[i]) * this.f);
      this.typing[chat] = undefined;
      last = this.push(chat, { from: ch.id, text: parts[i] });
    }
    this.typing[chat] = undefined;

    a.used[dayIndex(this.s.t)] = (a.used[dayIndex(this.s.t)] ?? 0) + 1;
    a.recent = [...recent, this.s.t];
    a.last = text;
    a.pending = a.pending.filter((x) => x !== chat && x !== job.chat);
    this.applyMood(ch, reply.stress, reply.forstar);
    this.log(ch.name, 'turn', `${chat === ch.id ? 'privat' : this.s.groups[chat].name}: ${text.replace(/\n/g, ' / ')}`);
    if (reply.radera && a.stress >= 6 && last) this.scheduleDelete(last, 3500);

    // Tiden går några minuter medan folk skriver, men aldrig förbi nästa händelse.
    const next = this.nextEventTime();
    const later = this.s.t + Math.round(between(this.d.rng, 2, 4));
    this.s.t = next == null ? later : Math.min(later, Math.max(this.s.t, next));
    this.changed();
    if (this.isGroup(chat)) this.groupReact(chat, job.depth + 1);
    return true;
  }

  private applyMood(ch: CaseCharacter, stress: number, forstar: boolean) {
    const a = this.s.agents[ch.id];
    a.stress = clamp(a.stress + stress, 0, 10);
    if (forstar && !a.revealed) {
      a.revealed = true;
      this.s.flags[`playerRevealed:${ch.id}`] = true;
      this.log(ch.name, 'info', 'förstår nu att numret tillhör en främling');
    }
  }

  private async callWithBackoff(ch: CaseCharacter, job: Extract<Job, { kind: 'turn' }>): Promise<string> {
    const req = {
      system: buildSystem(this.c, ch, this.s.t, !!this.d.onActions),
      prompt: buildPrompt(this.c, this.s, ch, job.situation, job.chat, job.nudge),
      model: this.d.model(),
      maxTokens: 1024,
      schema: (this.d.onActions ? REPLY_SCHEMA_WITH_ACTIONS : REPLY_SCHEMA) as unknown as Record<string, unknown>,
      meta: { charId: ch.id, situation: job.situation, t: this.s.t },
    };
    const waits = [2000, 4000, 8000];
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.d.provider.complete(req);
        this.s.usage.calls++;
        this.s.usage.inputTokens += res.usage?.input ?? 0;
        this.s.usage.outputTokens += res.usage?.output ?? 0;
        if (attempt > 0) this.d.onNotice?.('rate-ok');
        return res.text;
      } catch (e) {
        if (e instanceof LlmError && e.kind === 'rate' && attempt < waits.length) {
          this.d.onNotice?.('rate', `Väntar ${waits[attempt] / 1000} s …`);
          await this.d.sleep(waits[attempt]);
          continue;
        }
        throw e;
      }
    }
  }

  /** En systemrad i en chatt som syns för spelaren, t.ex. ett missat samtal. */
  systemNote(chat: ChatId, text: string) {
    this.push(chat, { from: 'system', text });
    this.s.unread[chat] = (this.s.unread[chat] ?? 0) + 1;
  }

  /** Ger en person ett skäl att höra av sig (t.ex. efter något hen har hört). Kvoterna gäller. */
  promptAgent(id: CharId, reason: string) {
    const ch = this.char(id);
    if (!ch || !isAlive(ch, this.s.t)) return;
    this.enqueue({ kind: 'turn', who: id, situation: 'initiative', chat: id, depth: 0, nudge: reason });
  }

  // ---------- klockan ----------

  /** Anropas varje sekund. Hoppar fram i tiden efter en stunds tystnad. */
  tick(playerTyping = false) {
    if (this.s.paused || this.s.ended || this.halted) return;
    const now = this.now();
    if (this.busy || playerTyping) {
      this.lastActivity = now;
      return;
    }
    if (now - this.lastActivity < this.silenceMs()) return;
    this.lastActivity = now;
    this.jump(true);
  }

  /** Hur länge det ska vara tyst innan klockan hoppar. Kortare om förra hoppet inte gav något. */
  silenceMs(): number {
    // Första sms:et ska inte dröja: spelaren har just satt i kortet och tittar på en tom lista.
    if (this.s.nextId <= 1) return 4000;
    const base = TEMPO[this.d.tempo()].silence * 1000;
    return this.quietJumps > 0 ? Math.max(6000, base / 2) : base;
  }

  /**
   * Flyttar klockan 20–45 min, eller 45–90 min om nästa händelse är mer än fyra timmar bort
   * (eller till nästa uppvaknande om alla sover), men aldrig förbi nästa händelse.
   */
  jump(initiative: boolean) {
    const t = this.s.t;
    const next = this.nextEventTime();
    const far = next == null || next - t > 240;
    let target = t + Math.round(far ? between(this.d.rng, 45, 90) : between(this.d.rng, 20, 45));
    const alive = this.c.characters.filter((ch) => isAlive(ch, t));
    if (alive.length && alive.every((ch) => !isAwake(ch.schedule, t))) {
      target = Math.max(target, Math.min(...alive.map((ch) => nextWake(ch.schedule, t))));
    }
    if (next != null) target = Math.min(target, Math.max(next, t));
    if (next == null && this.s.endReached) return;
    this.advance(target, initiative);
    // Ett tyst hopp: ingen händelse blev aktuell och ingen fick en tur.
    const eventDue = next != null && this.s.t >= next;
    this.quietJumps = this.queue.length || eventDue ? 0 : this.quietJumps + 1;
  }

  /** Spola fram: hoppa direkt till nästa schemalagda händelse. */
  skip() {
    if (this.s.ended || this.busy) return false;
    const next = this.nextEventTime();
    if (next == null) return false;
    this.advance(Math.max(next, this.s.t), false);
    return true;
  }

  private advance(target: number, initiative: boolean) {
    const fromDay = dayIndex(this.s.t);
    this.s.t = Math.max(this.s.t, target);
    // En natts sömn lugnar: stressen sjunker 2 steg per natt, men aldrig under personens grundnivå.
    const nights = dayIndex(this.s.t) - fromDay;
    if (nights > 0) {
      for (const ch of this.c.characters) {
        const a = this.s.agents[ch.id];
        a.stress = Math.max(Math.min(a.stress, ch.stress), a.stress - 2 * nights);
      }
    }
    this.lastActivity = this.now();
    // Obesvarade sms får svar när personen har vaknat.
    for (const ch of this.c.characters) {
      const a = this.s.agents[ch.id];
      if (a.pending.length && canAct(ch, this.s)) {
        const chats = a.pending;
        a.pending = [];
        for (const chat of chats) this.enqueueTurn(ch.id, this.isGroup(chat) ? 'group' : 'reply', chat, 0);
      }
    }
    if (initiative) {
      const who = pickInitiative(this.c, this.s, this.d.rng);
      if (who) {
        this.log(this.char(who)!.name, 'info', 'får chansen att höra av sig');
        this.enqueueTurn(who, 'initiative', who, 0);
      }
    }
    this.changed();
    this.pump();
  }

  // ---------- slut ----------

  /** Tjänsten som tar emot tips (polisen). */
  get tipTo(): ChatId {
    return this.c.endings.tipTo ?? 'polis';
  }

  /** Före slutet: att peka ut någon blir ett tips till polisen, och spelet fortsätter. */
  tip(id: CharId): boolean {
    const ch = this.char(id);
    if (!ch || this.s.ended) return false;
    // Samma misstanke igen inom en timme skickas inte: spelaren har redan sagt det.
    if ((this.s.tips ?? []).some((x) => x.accused === id && this.s.t - x.t < 60)) return false;
    (this.s.tips ??= []).push({ t: this.s.t, accused: id });
    this.log('du', 'info', `tipsade polisen om ${ch.name}`);
    this.playerSend(this.tipTo, `Jag tror att det var ${ch.fullName} (${ch.number}).`);
    return true;
  }

  /** Bevisen som spelaren har gett polisen: vidarebefordrade eller skrivna sms som matchar fallets bevis. */
  evidenceGiven(): string[] {
    const ev = this.c.endings.evidence ?? [];
    const sent = (this.s.chats[this.tipTo] ?? []).filter((m) => m.from === 'player');
    return ev
      .filter((x) => {
        const re = new RegExp(x.pattern, 'i');
        const fromNo = x.from ? digits(this.numberOf(x.from)) : '';
        const fromName = this.c.services.find((sv) => sv.id === x.from)?.name;
        return sent.some((m) => {
          const txt = `${m.text ?? ''} ${m.news?.head ?? ''} ${m.alt ?? ''}`;
          if (!re.test(txt)) return false;
          if (!x.from) return true;
          return (!!fromNo && digits(m.fwdFrom ?? '') === fromNo) || (!!fromName && m.fwdFrom === fromName);
        });
      })
      .map((x) => x.id);
  }

  accuse(id: CharId, choice?: string): EndingResult {
    const evidence = this.evidenceGiven();
    const strong = evidence.length >= (this.c.endings.minEvidence ?? 0);
    const result: EndingResult = { accused: id, right: id === this.c.endings.culprit, choice, evidence, strong };
    this.s.ended = result;
    this.queue = [];
    this.typing = {};
    this.changed();
    return result;
  }
}

function clamp(x: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, x));
}

/** Skrivtid för ett sms: 900 ms + 45 ms/tecken, 1,3–6,5 s. */
export function typingMs(text: string) {
  return clamp(900 + 45 * text.length, 1300, 6500);
}
