// Gemensamt för riggen: modellanrop via `claude -p` (inga verktyg, ingen session), JSON-svar med omförsök,
// och händelseloggen (jsonl) som allt annat räknas fram ur: läsbar logg, mätvärden och granskning.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { clock, shortWeekday } from '../../src/engine/time';

export async function cli(model: string, system: string, prompt: string): Promise<{ text: string; input: number; output: number }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await new Promise((resolve, reject) => {
        const p = spawn('claude', ['-p', '--model', model, '--tools', '', '--system-prompt', system, '--output-format', 'json', '--no-session-persistence'], {
          cwd: process.env.CLI_CWD ?? '/tmp',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let so = '';
        let se = '';
        p.stdout.on('data', (d) => (so += d));
        p.stderr.on('data', (d) => (se += d));
        const timer = setTimeout(() => p.kill(), 180_000);
        p.on('close', () => {
          clearTimeout(timer);
          try {
            const j = JSON.parse(so);
            if (j.is_error) return reject(new Error(String(j.result)));
            resolve({ text: String(j.result ?? ''), input: j.usage?.input_tokens ?? 0, output: j.usage?.output_tokens ?? 0 });
          } catch {
            reject(new Error(`claude -p: ${se || so}`.slice(0, 300)));
          }
        });
        p.stdin.end(prompt);
      });
    } catch (e) {
      if (attempt === 2) throw e;
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
    }
  }
}

/** Plockar ut JSON-objektet ur ett svar (tål text och kodblock runt omkring). */
export function json<T>(raw: string): T {
  const s = raw.indexOf('{');
  const e = raw.lastIndexOf('}');
  if (s < 0 || e < s) throw new Error('inget JSON i svaret: ' + raw.slice(0, 200));
  return JSON.parse(raw.slice(s, e + 1)) as T;
}

/** Modellen svarar ibland med text där det ska vara en lista, och tvärtom. */
export const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : []);
export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

// ---------- händelseloggen ----------

export type Ev = Record<string, any> & { type: string };
export type Log = (type: string, data?: Record<string, unknown>) => void;

/** Öppnar en händelselogg: en rad per steg. `base` läggs på varje rad (t.ex. speltiden). */
export function openLog(file: string, base: () => Record<string, unknown> = () => ({})): Log {
  writeFileSync(file, '');
  return (type, data = {}) => appendFileSync(file, JSON.stringify({ type, wall: Date.now(), ...base(), ...data }) + '\n');
}
export const readLog = (file: string): Ev[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

export type Ask = <T>(role: string, system: string, prompt: string) => Promise<T>;

/** Modellanrop per roll. Varje anrop loggas med prompt och svar; systemprompter sparas en gång per innehåll. */
export function caller(models: Record<string, string>, log: Log) {
  const seen = new Set<string>();
  /** down: misslyckade anrop i rad. Många i rad betyder att modellen inte går att nå (t.ex. en användningsgräns). */
  const stats = { calls: 0, down: 0 };
  const raw = async (role: string, system: string, prompt: string, meta: Record<string, unknown> = {}) => {
    const hash = createHash('sha1').update(system).digest('hex').slice(0, 10);
    if (!seen.has(hash)) log('systemprompt', { hash, text: system });
    seen.add(hash);
    stats.calls++;
    const t0 = Date.now();
    const modell = models[role] ?? 'sonnet';
    try {
      const r = await cli(modell, system, prompt);
      stats.down = 0;
      log('llm', { roll: role, modell, system: hash, prompt, svar: r.text, ms: Date.now() - t0, in: r.input, ut: r.output, ...meta });
      return r;
    } catch (err) {
      stats.down++;
      log('llm.fel', { roll: role, fel: String(err).slice(0, 300), ms: Date.now() - t0, ...meta });
      throw err;
    }
  };
  /** Frågar och tolkar svaret som JSON. Ett svar som inte går att tolka ger två nya försök. */
  const ask: Ask = async <T>(role: string, system: string, prompt: string) => {
    for (let i = 0; ; i++) {
      const r = await raw(role, system, prompt + (i ? '\n\nDitt förra svar gick inte att tolka. Svara ENDAST med ett giltigt JSON-objekt.' : ''));
      try {
        return json<T>(r.text);
      } catch (e) {
        if (i === 2) throw e;
      }
    }
  };
  return { raw, ask, stats };
}

// ---------- läsbar logg ----------

/** Gör en läsbar logg (markdown) av händelserna: sms, spelarens tankar (💭), det dolda (🔒) och riggens beslut (⚙️). */
export function render(evs: Ev[], c: { startDay: string; characters: { id: string; name: string }[] }): string {
  const st = (t: number) => `\`${shortWeekday(c.startDay, t)} ${clock(t)}\``;
  const nm = (id: string) => c.characters.find((x) => x.id === id)?.name ?? id;
  const brief = ({ type: _t, wall: _w, t: _tt, ...rest }: Ev) => JSON.stringify(rest).slice(0, 300);
  return evs
    .map((x) => {
      if (x.type === 'sms')
        return `- ${st(x.t)} ${x.från === 'player' ? `**DU** → ${nm(x.chatt)}` : nm(x.från) + (x.chatt === x.från ? '' : ` i ${x.chatt}`)}: ${x.fwdFrom ? `[vidarebefordrat från ${x.fwdFrom}] ` : ''}${[x.nyhet && `[länk: ${x.nyhet}]`, x.bild && `[bild: ${x.bild}]`, x.text, x.raderat && '(raderat)'].filter(Boolean).join(' ').replace(/\n/g, ' / ')}`;
      if (x.type === 'spelare.tankar') return `\n> 💭 ${st(x.t)} ${x.text ?? ''}\n`;
      if (x.type === 'värld' && (x.kind === 'scen' || x.kind === 'fynd'))
        return `\n> 🔒 ${st(x.t)} **${x.data?.typ ?? x.kind}: ${x.who.map(nm).join(', ')}**${x.place ? ` @${x.place}` : ''}${x.data?.upplägg ? ` (${x.data.upplägg})` : ''}\n>\n> ${[x.text, ...list(x.data?.repliker)].join('  \n> ')}\n`;
      if (x.type === 'värld') return x.kind === 'plan' ? `\n_${st(x.t)} spelledaren: ${x.text}_\n` : `  - 🔒 ${st(x.t)} _${x.kind} (${x.who.map(nm).join(', ')}): ${x.text}_`;
      if (x.type === 'utpekad' || x.type === 'resultat') return `\n## ${x.type}\n\`\`\`json\n${JSON.stringify({ ...x, wall: undefined }, null, 1)}\n\`\`\`\n`;
      if (x.type === 'spelare.handling' && /^(skickat|redan)/.test(x.utfall)) return '';
      if (/^(rigg|spelare)\./.test(x.type) || /^motor\.(abstain|guard|error)/.test(x.type)) return `  - ⚙️ ${st(x.t)} _${x.type}: ${brief(x)}_`;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}
