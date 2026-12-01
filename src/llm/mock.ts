import type { CaseFile } from '../engine/types';
import { parseAt } from '../engine/time';
import type { Rng } from '../engine/rng';
import type { LlmProvider, LlmRequest, LlmResponse } from './provider';

/**
 * Låtsassvar för demoläget och testerna. Personerna svarar med sina manusrader
 * (mockLines) i tur och ordning, men bara rader vars tid har kommit och som de inte
 * redan har skrivit. När raderna är slut avstår de. Ingen nyckel och inget nätverk behövs.
 */
export class MockProvider implements LlmProvider {
  id = 'mock';
  private used: Record<string, Set<number>> = {};
  public calls = 0;

  constructor(private c: CaseFile, private rng: Rng = Math.random) {}

  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.calls++;
    const id = req.meta?.charId ?? '';
    const situation = req.meta?.situation ?? 'reply';
    const ch = this.c.characters.find((x) => x.id === id);
    const lines = (ch?.mockLines?.length ? ch.mockLines : ['ok', 'hm', 'vem är det här?']).map((l) =>
      typeof l === 'string' ? { from: 0, text: l } : { from: parseAt(l.from), text: l.text },
    );
    // I grupper och vid initiativ avstår man ibland, precis som en riktig agent.
    const abstain = situation !== 'reply' && this.rng() < 0.4;
    let text: string | null = null;
    if (!abstain) {
      const used = (this.used[id] ??= new Set());
      const t = req.meta?.t ?? Infinity;
      // Rader som redan står i sms:en räknas som använda, även efter att spelet har laddats om.
      const i = lines.findIndex((l, i) => !used.has(i) && l.from <= t && !req.prompt.includes(`Du: ${l.text}`));
      if (i >= 0) {
        used.add(i);
        text = lines[i].text;
      }
    }
    const stress = Math.round(this.rng() * 2) - 1;
    // Personen förstår att numret har bytt ägare när spelaren säger det i deras privata sms.
    // Annars kan villkorade händelser (if: playerRevealed) aldrig ske i demoläget.
    const forstar = this.playerToldThem(req.prompt);
    return { text: JSON.stringify({ text, kanal: 'samma', stress, radera: false, forstar }), usage: { input: 0, output: 0 } };
  }

  private playerToldThem(prompt: string): boolean {
    const { number, previousOwner } = this.c.player;
    const start = prompt.indexOf('ERA PRIVATA SMS');
    if (start < 0) return false;
    const end = prompt.indexOf('\n\n', start);
    const mine = prompt
      .slice(start, end < 0 ? undefined : end)
      .split('\n')
      .filter((l) => l.includes(`] ${number}:`));
    const told = new RegExp(`fel nummer|nytt (nummer|kort)|kontantkort|främling|inte ${previousOwner}`, 'i');
    return mine.some((l) => told.test(l));
  }

  async validateKey(): Promise<boolean> {
    return true;
  }
}
