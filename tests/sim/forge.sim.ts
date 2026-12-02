// Kör fallgeneratorn: simulerar fram WORLDS världar parallellt, kompilerar och kontrollerar dem, och väljer den bästa.
// Kör: OUT=<mapp> WORLDS=3 npx vitest run --config vitest.sim.config.ts tests/sim/forge.sim.ts
// Utdata per värld i <OUT>/varld-<n>/: events.jsonl (varje steg), varld.md (läsbar sanning), case.json, kontroll.json
// Bästa fallet: <OUT>/basta/case.json. Sammanfattning: <OUT>/forge.md
import { it } from 'vitest';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { clock, shortWeekday } from '../../src/engine/time';
import { cli } from './cli';
import { Forge, compile, check, type Cast, type Check } from './forge';

const OUT = process.env.OUT ?? 'test-results/forge';
const WORLDS = Number(process.env.WORLDS ?? 3);
const CAST = process.env.CAST ?? 'tests/sim/forge/cast-lottogang.json';
const MODELS: Record<string, string> = {
  spelledare: process.env.DIRECTOR_MODEL ?? 'sonnet',
  scen: process.env.SCENE_MODEL ?? 'sonnet',
  vittne: process.env.WITNESS_MODEL ?? 'sonnet',
  kompilator: process.env.COMPILER_MODEL ?? 'sonnet',
  kritiker: process.env.CRITIC_MODEL ?? 'sonnet',
};

async function one(n: number) {
  const dir = `${OUT}/varld-${n}`;
  mkdirSync(dir, { recursive: true });
  const evFile = `${dir}/${process.env.RECOMPILE === '1' ? 'recompile' : 'events'}.jsonl`;
  writeFileSync(evFile, '');
  const log = (type: string, data: Record<string, unknown>) => appendFileSync(evFile, JSON.stringify({ type, wall: Date.now(), ...data }) + '\n');
  let calls = 0;
  const o = {
    llm: async (role: string, system: string, prompt: string) => {
      calls++;
      const t0 = Date.now();
      const r = await cli(MODELS[role] ?? 'sonnet', system, prompt);
      log('anrop', { roll: role, modell: MODELS[role], ms: Date.now() - t0, in: r.input, ut: r.output });
      return r.text;
    },
    log,
  };
  const cast = JSON.parse(readFileSync(CAST, 'utf8')) as Cast;
  const f = new Forge(cast, o);
  const started = Date.now();
  let status: string;
  // RECOMPILE=1: hoppa över simuleringen och kompilera om en sparad värld (t.ex. efter en ändring i kompilatorn).
  if (process.env.RECOMPILE === '1') {
    const st = JSON.parse(readFileSync(`${dir}/state.json`, 'utf8'));
    Object.assign(f, st.forge);
    status = st.status;
  } else {
    try {
      status = await f.run();
    } catch (e) {
      status = 'fel: ' + String(e).slice(0, 200);
    }
    const { log: l, mem, where, alive, death, found, stats, t } = f;
    writeFileSync(`${dir}/state.json`, JSON.stringify({ status, forge: { log: l, mem, where, alive, death, found, stats, t } }));
  }
  const st = (t: number) => `${shortWeekday(cast.startDay, t)} ${clock(t)}`;
  writeFileSync(
    `${dir}/varld.md`,
    `# Värld ${n}: ${status}\n\n${f.log
      .map((e) =>
        e.kind === 'plan'
          ? `\n### ${st(e.t)} spelledaren: ${e.text}`
          : `- \`${st(e.t)}\` **${e.kind}**${e.place ? ` @ ${e.place}` : ''} (${e.who.join(', ')}): ${e.text}${(e.data as { repliker?: string[] })?.repliker?.length ? '\n  > ' + (e.data as { repliker: string[] }).repliker.join('\n  > ') : ''}`,
      )
      .join('\n')}\n\n## Minnen\n${Object.entries(f.mem)
      .map(([id, m]) => `### ${id}\n${m.map((x) => `- [${st(x.t)}] (${x.source}) ${x.text}`).join('\n')}`)
      .join('\n\n')}\n`,
  );
  let result: { n: number; status: string; check?: Check; calls: number; wallMinutes: number } = { n, status, calls, wallMinutes: 0 };
  if (status === 'klar' && f.death) {
    try {
      const cf = await compile(f, o);
      writeFileSync(`${dir}/case.json`, JSON.stringify(cf, null, 2));
      const ch = await check(f, cf, o);
      writeFileSync(`${dir}/kontroll.json`, JSON.stringify(ch, null, 2));
      result = { ...result, check: ch };
    } catch (e) {
      result.status = 'kompileringsfel: ' + String(e).slice(0, 200);
    }
  }
  result.calls = calls;
  result.wallMinutes = Math.round((Date.now() - started) / 60000);
  log('resultat', result as unknown as Record<string, unknown>);
  return result;
}

it(
  'simulerar fram fall',
  async () => {
    mkdirSync(OUT, { recursive: true });
    const results = await Promise.all(Array.from({ length: WORLDS }, (_, i) => one(i + 1)));
    const ok = results.filter((r) => r.check).sort((a, b) => b.check!.score - a.check!.score);
    const best = ok.find((r) => r.check!.ok) ?? ok[0];
    if (best) {
      mkdirSync(`${OUT}/basta`, { recursive: true });
      writeFileSync(`${OUT}/basta/case.json`, readFileSync(`${OUT}/varld-${best.n}/case.json`));
    }
    const rows = results.map((r) => {
      const k = r.check;
      const cr = k?.critic;
      return `| ${r.n} | ${r.status} | ${k?.numbers.ansvarig ?? '-'} | ${k?.numbers.dödsTid ?? '-'} | ${k?.numbers.bevis ?? '-'} | ${k?.numbers.smsTillSpelaren ?? '-'} | ${cr ? `${cr.trovärdighet}/${cr.intresse}/${cr.rättvisa}/${cr.villospår}` : '-'} | ${k ? (k.ok ? 'ok' : k.reasons.join('; ')) : '-'} | ${r.calls} | ${r.wallMinutes} |`;
    });
    writeFileSync(
      `${OUT}/forge.md`,
      `# Fallgenerator\n\n| Värld | Status | Ansvarig | Död | Bevis | Sms till spelaren | Trov/intr/rätt/villo | Kontroll | Anrop | Min |\n|---|---|---|---|---|---|---|---|---|---|\n${rows.join('\n')}\n\nBäst: ${best ? `värld ${best.n}` : 'ingen'}\n\n${results
        .filter((r) => r.check?.critic)
        .map((r) => `## Värld ${r.n}\n${r.check!.critic!.sammanfattning}\n\nSvagheter:\n${r.check!.critic!.svagheter.map((x) => '- ' + x).join('\n')}`)
        .join('\n\n')}\n`,
    );
    writeFileSync(`${OUT}/forge.json`, JSON.stringify(results, null, 2));
  },
  4 * 60 * 60 * 1000,
);
