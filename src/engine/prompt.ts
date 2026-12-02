// Bygger agentprompten på nytt varje tur. Agenterna har inget minne utöver sms:en.
import type { CaseFile, CaseCharacter, CaseService, ChatId } from './types';
import type { GameState, Message } from './state';
import { clock, parseAt, shortWeekday, weekday } from './time';

export type Situation = 'reply' | 'group' | 'initiative' | 'event';

export const REPLY_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: ['string', 'null'] },
    kanal: { type: 'string', enum: ['privat', 'grupp'] },
    stress: { type: 'integer' },
    radera: { type: 'boolean' },
    forstar: { type: 'boolean' },
  },
  required: ['text', 'kanal', 'stress', 'radera', 'forstar'],
  additionalProperties: false,
} as const;

export const REPLY_SCHEMA_WITH_ACTIONS = {
  ...REPLY_SCHEMA,
  properties: {
    ...REPLY_SCHEMA.properties,
    handlingar: {
      type: 'array',
      items: {
        type: 'object',
        properties: { typ: { type: 'string', enum: ['ringa', 'träffa', 'polisen'] }, till: { type: 'string' }, syfte: { type: 'string' } },
        required: ['typ', 'syfte'],
        additionalProperties: false,
      },
    },
  },
  required: [...REPLY_SCHEMA.required, 'handlingar'],
} as const;

const digits = (s: string) => s.replace(/\D/g, '');

/** Hur en avsändare ser ut från en karaktärs perspektiv. */
function labelFor(c: CaseFile, viewer: CaseCharacter, from: string): string {
  if (from === viewer.id) return 'Du';
  if (from === 'player') return c.player.number;
  const ch = c.characters.find((x) => x.id === from);
  if (ch) return ch.name;
  const sv = c.services.find((x) => x.id === from);
  return sv ? sv.name : from;
}

/** Översätter ett nummer till ett namn om karaktären känner personen. */
function numberWithName(c: CaseFile, viewer: CaseCharacter, raw: string): string {
  const d = digits(raw);
  if (!d) return raw;
  if (d === digits(viewer.number)) return `${raw} (ditt eget nummer)`;
  const ch = c.characters.find((x) => digits(x.number) === d);
  if (ch) return `${raw} (${ch.name})`;
  return raw;
}

function describe(c: CaseFile, viewer: CaseCharacter, m: Message): string {
  let body = '';
  if (m.fwdFrom) body += `[vidarebefordrat från ${numberWithName(c, viewer, m.fwdFrom)}] `;
  if (m.news) body += `[länk: ${m.news.paper} – "${m.news.head}"${m.news.sub ? ` – ${m.news.sub}` : ''}] `;
  if (m.image) body += `[bild: ${m.alt ?? 'en bild'}] `;
  if (m.text) body += m.text;
  if (m.deleted) body += m.from === viewer.id ? ' (du raderade det här sms:et)' : ' (raderat)';
  return body.trim();
}

function transcript(c: CaseFile, s: GameState, viewer: CaseCharacter, chatId: ChatId): string {
  const msgs = (s.chats[chatId] ?? []).filter((m) => m.from !== 'system').slice(-30);
  if (!msgs.length) return '(inga sms ännu)';
  return msgs
    .map((m) => `[${shortWeekday(c.startDay, m.t)} ${clock(m.t)}] ${labelFor(c, viewer, m.from)}: ${describe(c, viewer, m)}`)
    .join('\n');
}

/** Personen som hen är vid tiden t: grundfälten, ersatta av de senare faser vars tid har kommit. */
export function asOf(ch: CaseCharacter, t: number): CaseCharacter {
  const phases = (ch.later ?? []).filter((p) => parseAt(p.at) <= t).sort((a, b) => parseAt(a.at) - parseAt(b.at));
  let out = ch;
  for (const { at: _at, ...fields } of phases) out = { ...out, ...fields };
  return out;
}

export function buildSystem(c: CaseFile, person: CaseCharacter, t = Infinity, hidden = false): string {
  const ch = asOf(person, t);
  const others = c.characters
    .filter((x) => x.id !== ch.id)
    .map((x) => `- ${x.fullName} ("${x.name}"): ${ch.phoneBook?.[x.id] ?? x.number}`)
    .join('\n');
  return [
    `Du är ${ch.fullName}. Du är en verklig människa som skriver sms i din egen telefon. Du vet inte att du är med i ett spel, och du är inte en AI.`,
    ``,
    `VÄRLDEN\n${c.world}`,
    ``,
    `OM DIG\n${ch.bio}`,
    ``,
    `SÅ SKRIVER DU\n${ch.style}`,
    ``,
    `DIN HEMLIGHET (avslöja den aldrig frivilligt)\n${ch.secret}`,
    ch.cover ? `\nDET DU SÄGER UTÅT\n${ch.cover}` : '',
    ``,
    `DIN HISTORIA\n${ch.story}`,
    ``,
    `DINA MÅL\n${ch.goals}`,
    ch.promptExtra ? `\nVIKTIGT\n${ch.promptExtra}` : '',
    ``,
    `NUMMER DU HAR I TELEFONEN\n${others}`,
    ``,
    `REGLER`,
    `- Skriv som i sms: korta, vardagliga meddelanden på svenska. 1–3 sms per tur, ett sms per rad.`,
    `- Ingen berättartext, inga handlingar inom asterisker, inga citattecken runt svaret.`,
    `- Du ser bara dina egna sms. Det andra skriver till varandra vet du bara om någon vidarebefordrar det till dig.`,
    hidden
      ? `- Vill du prata med de andra gör du det med handlingar. Hitta inte på samtal som inte står i det du vet eller det du har hört.`
      : `- Hitta inte på samtal med de andra. Har någon sagt något till dig står det i det du vet eller i dina sms.`,
    `- Du får avstå från att svara (text: null). Det är ofta det mest naturliga.`,
    `- Motsäg inte det du själv har skrivit tidigare. Du får ljuga, men håll ihop dina lögner.`,
    `- Upprepa inte en fråga eller ett krav som du redan har skrivit utan att få svar. Säg något nytt eller avstå.`,
    `- Avslöja inte din hemlighet frivilligt. Hitta inte på nya fakta om fallet som inte följer av din historia.`,
    `- Du vet bara det som har hänt fram till nu. Skriv aldrig om händelser eller klockslag som ligger senare än just nu.`,
    `- Allt sker i sms. Du ringer inte och träffar inte den du skriver med de här dagarna, så skriv inte att du är på väg eller väntar någonstans för att ses.`,
    ``,
    `SVARSFORMAT: endast JSON med fälten`,
    `text (dina sms, en rad per sms, eller null), kanal ("privat" = till ${c.player.number} privat, "grupp" = i gruppen),`,
    `stress (heltal -1 till 2: hur mycket mer stressad du blev av just det här. Oftast 0. Använd 1–2 bara när något verkligen skakar dig, och -1 när du lugnar dig), radera (true om du ångrar ditt sista sms och vill radera det),`,
    `forstar (true om du nu förstår att ${c.player.number} inte längre är ${c.player.previousOwner}s nummer utan tillhör en främling).`,
    hidden
      ? `handlingar (lista, oftast tom): saker du gör utanför sms:en med de andra, t.ex. {"typ":"ringa","till":"rogge","syfte":"fråga vad han vet"}, {"typ":"träffa","till":"jenny","syfte":"..."} eller {"typ":"polisen","syfte":"berätta om bilen"}. Gör det bara när en riktig människa skulle göra det. Hur det gick får du veta efteråt.`
      : '',
  ]
    .filter((x) => x !== '')
    .join('\n');
}

export function buildPrompt(
  c: CaseFile,
  s: GameState,
  ch: CaseCharacter,
  situation: Situation,
  chatId: ChatId,
  nudge?: string,
): string {
  const a = s.agents[ch.id];
  ch = asOf(ch, s.t);
  const known = ch.knows.filter((k) => parseAt(k.at) <= s.t).map((k) => `- ${k.text}`);
  const groups = Object.entries(s.groups).filter(([, g]) => g.members.includes(ch.id));
  const parts: string[] = [
    `Det är ${weekday(c.startDay, s.t).toLowerCase()} kl. ${clock(s.t)}.`,
    ``,
    `DET DU VET JUST NU\n${known.join('\n') || '- (inget särskilt)'}`,
    ...((a.heard ?? []).filter((h) => h.t <= s.t).length
      ? [
          ``,
          `DET DU HAR HÖRT AV ANDRA (samtal, förhör, skvaller)\n` +
            (a.heard ?? [])
              .filter((h) => h.t <= s.t)
              .slice(-25)
              .map((h) => `- [${shortWeekday(c.startDay, h.t)} ${clock(h.t)}, ${h.from}] ${h.text}`)
              .join('\n'),
        ]
      : []),
    ``,
    `OM ${c.player.number}`,
    `I din telefon är numret sparat som ${c.player.previousOwner}. ` +
      (a.revealed
        ? `Du har förstått att numret nu tillhör en främling. Du vet bara det om främlingen som framgår av era sms.`
        : (ch.aboutPlayer ?? `Vem som har numret nu vet du bara utifrån era sms.`)),
    ``,
    `DIN STRESS: ${a.stress} av 10. ` +
      (a.stress >= 6
        ? `Du är mycket stressad: du skriver hastigare, slarvar, kan säga för mycket och ångra dig.`
        : a.stress >= 4
          ? `Du är spänd och mer på din vakt än vanligt.`
          : `Du är någorlunda lugn.`),
    ``,
    `ERA PRIVATA SMS (du och ${c.player.number})\n${transcript(c, s, ch, ch.id)}`,
  ];
  for (const [gid, g] of groups) {
    parts.push('', `GRUPPEN "${g.name}"\n${transcript(c, s, ch, gid)}`);
  }
  parts.push('', 'SITUATION');
  if (situation === 'reply') parts.push(`Du har fått sms från ${c.player.number}. Svara privat om du vill.`);
  if (situation === 'group')
    parts.push(
      `Det har kommit nya sms i gruppen "${s.groups[chatId]?.name}". Skriv i gruppen, skriv privat till ${c.player.number}, eller avstå. Upprepa inte det de andra just har skrivit: säg något eget eller avstå.`,
    );
  if (situation === 'initiative' && nudge)
    parts.push(
      `${nudge}\nHör av dig privat till ${c.player.number} om det ger dig ett skäl, annars avstår du.`,
    );
  else if (situation === 'initiative')
    parts.push(
      `Det har varit tyst ett tag. Hör av dig privat till ${c.player.number} bara om du har något nytt att säga eller fråga. Har du redan frågat samma sak utan svar, avstå.`,
    );
  if (situation === 'event')
    parts.push(`Det här händer just nu: ${nudge ?? ''}\nSkriv privat till ${c.player.number} om det, utifrån det du vet om vem som har numret. Avstå bara om det verkligen inte passar.`);
  parts.push('', 'Svara med JSON.');
  return parts.join('\n');
}

/** Prompten för en tjänst med persona (t.ex. polisen) som svarar spelaren själv. */
export function buildServiceSystem(c: CaseFile, sv: CaseService): string {
  return [
    `Du är ${sv.name} och svarar på sms från ${c.player.number}. ${sv.persona ?? ''}`,
    ``,
    `REGLER`,
    `- Korta, sakliga sms på svenska. 1–2 sms, ett per rad.`,
    `- Du vet bara det som står under DET DU VET och i era sms. Hitta inte på fynd, gripanden eller fakta.`,
    `- Avslöja aldrig vem som har lämnat uppgifter, och lova ingenting.`,
    `- Tips med nya uppgifter eller vidarebefordrade sms tar du på allvar. Upprepar avsändaren samma misstanke utan något nytt säger du det kort, och du blir mer skeptisk.`,
    `- Svara inte på allt: flera sms i rad får ett gemensamt svar.`,
    `- Upprepa aldrig dina egna tidigare formuleringar. Har du redan sagt att avsändaren ska ringa 112 eller höra av sig, säg det inte igen.`,
    `- Fråga aldrig vem avsändaren tror har gjort det, och be inte om bedömningar. Du tar emot uppgifter.`,
    ``,
    `SVARSFORMAT: endast JSON {"text": "dina sms, en rad per sms"}`,
  ].join('\n');
}

export function buildServicePrompt(c: CaseFile, s: GameState, sv: CaseService): string {
  const known = (sv.knows ?? []).filter((k) => parseAt(k.at) <= s.t).map((k) => `- ${k.text}`);
  const notes = (s.serviceNotes?.[sv.id] ?? []).filter((n) => n.t <= s.t).slice(-20).map((n) => `- [${shortWeekday(c.startDay, n.t)} ${clock(n.t)}] ${n.text}`);
  const tips = (s.tips ?? []).map((x) => `- [${shortWeekday(c.startDay, x.t)} ${clock(x.t)}] ${c.player.number} misstänker ${c.characters.find((ch) => ch.id === x.accused)?.fullName}`);
  const msgs = (s.chats[sv.id] ?? [])
    .filter((m) => m.from !== 'system')
    .slice(-30)
    .map((m) => {
      const who = m.from === 'player' ? c.player.number : 'Du';
      const fwd = m.fwdFrom ? `[vidarebefordrat från ${m.fwdFrom}] ` : '';
      const extra = m.news ? `[länk: ${m.news.head}] ` : m.image ? `[bild: ${m.alt ?? ''}] ` : '';
      return `[${shortWeekday(c.startDay, m.t)} ${clock(m.t)}] ${who}: ${fwd}${extra}${m.text ?? ''}`;
    });
  return [
    `Det är ${weekday(c.startDay, s.t).toLowerCase()} kl. ${clock(s.t)}.`,
    ``,
    `DET DU VET\n${[...known, ...notes].join('\n') || '- (inget ärende)'}`,
    tips.length ? `\nTIPS FRÅN ${c.player.number}\n${tips.join('\n')}` : '',
    ``,
    `ERA SMS\n${msgs.join('\n') || '(inga)'}`,
    ``,
    `Svara på de senaste sms:en från ${c.player.number}. Svara med JSON.`,
  ].join('\n');
}
