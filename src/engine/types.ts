// Typer för fallformatet (case.json). Motorn innehåller ingen berättelse.

export type CharId = string;
export type ServiceId = string;
export type GroupId = string;
export type ChatId = string;

export interface News {
  paper: string;
  head: string;
  sub?: string;
}

export interface KnowsEntry {
  at: string;
  text: string;
}

export interface Guard {
  type: 'neverSay';
  pattern: string;
  log?: string;
}

/** Fält som ersätter personens grundfält från en viss tid (t.ex. efter mordet). */
export interface LaterPhase {
  at: string;
  secret?: string;
  cover?: string;
  story?: string;
  goals?: string;
  aboutPlayer?: string;
  promptExtra?: string;
}

export type MockLine = string | { from: string; text: string };

export interface CaseCharacter {
  id: CharId;
  name: string;
  fullName: string;
  number: string;
  color: string;
  aliases: string[];
  bio: string;
  style: string;
  secret: string;
  /** Den version personen ger utåt. */
  cover?: string;
  story: string;
  goals: string;
  /** Vad personen tror om spelarens nummer i början. */
  aboutPlayer?: string;
  knows: KnowsEntry[];
  schedule: { wake: string; sleep: string };
  talk: number;
  dailyBudget: number;
  stress: number;
  /** Speltid "D HH:MM" då personen dör, eller null. */
  aliveUntil: string | null;
  guards?: Guard[];
  promptExtra?: string;
  /** Nummer som personen har sparat för andra, om det skiljer sig från deras riktiga (t.ex. ett gammalt nummer). */
  phoneBook?: Record<CharId, string>;
  /** Senare versioner av hemlighet, historia, mål m.m. Personen vet inte om dem i förväg. */
  later?: LaterPhase[];
  /** Korta repliker för demoläget utan nyckel. Med "from" används raden först från den tiden. */
  mockLines?: MockLine[];
}

export interface CaseService {
  id: ServiceId;
  name: string;
  number: string;
  autoReply?: string;
  /** Färdiga svar (demoläget, och när det inte finns någon persona). */
  replies?: string[];
  /** Med en persona svarar tjänsten själv med AI, utifrån det den vet (t.ex. polisen). */
  persona?: string;
  /** Det tjänsten vet, med tid (som knows för personer). */
  knows?: KnowsEntry[];
}

/** Ett bevis som polisen kan få av spelaren: ett sms från en viss avsändare som matchar mönstret. */
export interface Evidence {
  id: string;
  label: string;
  /** Person eller tjänst som sms:et ursprungligen kom från. Saknas: vilket sms som helst. */
  from?: string;
  pattern: string;
}

export interface CreateGroup {
  id: GroupId;
  name: string;
  createdBy: CharId;
  members: 'allAlive' | CharId[];
}

export interface CaseEvent {
  at: string;
  from?: CharId | ServiceId;
  to?: GroupId;
  text?: string;
  news?: News;
  image?: string;
  /** Beskrivning av bilden (läses av agenterna och skärmläsare). */
  alt?: string;
  stress?: Record<string, number>;
  react?: boolean;
  createGroup?: CreateGroup;
  /** Raderas efter några sekunder. */
  deleteAfter?: number;
  if?: { playerRevealed?: CharId; flag?: string; notFlag?: string };
  /**
   * Situationen för personen. Om hen redan pratar med spelaren skriver hen själv utifrån den
   * (i stället för text), så att manuset inte krockar med samtalet. Demoläget använder alltid text.
   */
  nudge?: string;
  /** Fortsättning på förra händelsen från samma person. Hoppas över om den skrevs med egna ord. */
  followUp?: boolean;
  end?: boolean;
}

export interface EndingChoice {
  id: string;
  label: string;
  availableFrom: string;
  text: string;
  /** Extra text i slutet beroende på om spelaren pekade ut rätt. */
  epilogueRight?: string;
  epilogueWrong?: string;
  /** Rätt person men för få bevis. */
  epilogueWeak?: string;
}

export interface CaseFile {
  id: string;
  version: number;
  title: string;
  teaser: string;
  language: string;
  startDay: string;
  start: string;
  end: string;
  player: { number: string; premise: string; labelInPrompts: string; previousOwner: string };
  world: string;
  characters: CaseCharacter[];
  services: CaseService[];
  events: CaseEvent[];
  endings: {
    prompt: string;
    choices: EndingChoice[];
    accusable: CharId[];
    culprit: CharId;
    right: string;
    wrong: string;
    /** Tjänsten som tar emot tips och utpekanden (t.ex. polisen). */
    tipTo?: ServiceId;
    /** Bevis polisen behöver. Pekar spelaren ut rätt men med för få bevis blir det "weak". */
    evidence?: Evidence[];
    minEvidence?: number;
    /** Rätt person men för lite bevis. {name} ersätts. */
    weak?: string;
    /** Visas om spelaren hann skriva till någon som sedan dog. {name}, {time} och {text} ersätts. */
    lastContact?: string;
    /** Om satt: polisen skickar den här texten och avslutar fallet så snart spelaren har gett minEvidence bevis. */
    endOnEvidence?: string;
  };
  truth: {
    timeline: string[];
    secrets: Record<CharId, string>;
    /** När kroppen hittades (D HH:MM). Polisen har inget ärende före det. */
    found?: string;
    /** Ledtrådar som fallet bygger på, för speltest: räknas som nådda när de står i ett sms till spelaren. Saknas: endings.evidence. */
    clues?: Evidence[];
  };
}
