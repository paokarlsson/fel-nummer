// Kör fallgeneratorn: simulerar fram WORLDS världar parallellt, kompilerar och kontrollerar dem, och väljer den bästa.
// Kör: OUT=<mapp> WORLDS=3 npx vitest run --config vitest.sim.config.ts tests/sim/forge.sim.ts
// Utdata per värld i <OUT>/varld-<n>/: events.jsonl (varje steg), varld.md (läsbar sanning), state.json, case.json, kontroll.json
// Bästa fallet: <OUT>/basta/case.json. Sammanfattning: <OUT>/forge.md
// RECOMPILE=1 hoppar över simuleringen och kompilerar om sparade världar (t.ex. efter en ändring i kompilatorn).
import { it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { caller, openLog, readLog, render } from './llm';
import { World } from './world';
import { simulate, compile, check, type Cast, type Check } from './forge';

const OUT = process.env.OUT ?? 'test-results/forge';
const WORLDS = Number(process.env.WORLDS ?? 3);
const RECOMPILE = process.env.RECOMPILE === '1';
const cast = JSON.parse(readFileSync(process.env.CAST ?? 'tests/sim/forge/cast-lottogang.json', 'utf8')) as Cast;
const MODELS = { spelledare: process.env.DIRECTOR_MODEL ?? 'sonnet', scen: process.env.SCENE_MODEL ?? 'sonnet', vittne: process.env.WITNESS_MODEL ?? 'sonnet', kompilator: process.env.COMPILER_MODEL ?? 'sonnet', kritiker: process.env.CRITIC_MODEL ?? 'sonnet' };

async function one(n: number) {
  const dir = `${OUT}/varld-${n}`;
  mkdirSync(dir, { recursive: true });
  const log = openLog(`${dir}/${RECOMPILE ? 'recompile' : 'events'}.jsonl`);
  const llm = caller(MODELS, log);
  const w = new World(cast, { ask: llm.ask, log });
  const started = Date.now();
  let status: string;
  if (RECOMPILE) {
    const st = JSON.parse(readFileSync(`${dir}/state.json`, 'utf8'));
    Object.assign(w, st.world);
    status = st.status;
  } else {
    status = await simulate(w, cast, llm.ask).catch((e) => 'fel: ' + String(e).slice(0, 200));
    const { log: entries, mem, where, stress, death, found, stats, t } = w;
    writeFileSync(`${dir}/state.json`, JSON.stringify({ status, world: { log: entries, mem, where, stress, death, found, stats, t } }));
    const memories = Object.entries(w.mem).map(([id, m]) => `### ${id}\n${m.map((x) => `- [${w.stamp(x.t)}, ${x.source}] ${x.text}`).join('\n')}`);
    writeFileSync(`${dir}/varld.md`, `# Värld ${n}: ${status}\n\n${render(readLog(`${dir}/events.jsonl`), cast)}\n\n## Minnen\n${memories.join('\n\n')}\n`);
  }
  let result: { n: number; status: string; check?: Check; calls: number; wallMinutes: number } = { n, status, calls: 0, wallMinutes: 0 };
  if (status === 'klar') {
    try {
      const { cf, dropped } = await compile(w, cast, llm.ask);
      writeFileSync(`${dir}/case.json`, JSON.stringify(cf, null, 2));
      result.check = await check(w, cf, llm.ask);
      writeFileSync(`${dir}/kontroll.json`, JSON.stringify({ ...result.check, struknaBevis: dropped }, null, 2));
    } catch (e) {
      result.status = 'kompileringsfel: ' + String(e).slice(0, 200);
    }
  }
  result = { ...result, calls: llm.stats.calls, wallMinutes: Math.round((Date.now() - started) / 60000) };
  log('resultat', result);
  return result;
}

it(
  'simulerar fram fall',
  async () => {
    mkdirSync(OUT, { recursive: true });
    const results = await Promise.all(Array.from({ length: WORLDS }, (_, i) => one(i + 1)));
    const done = results.filter((r) => r.check).sort((a, b) => b.check!.score - a.check!.score);
    const best = done.find((r) => r.check!.ok) ?? done[0];
    if (best) {
      mkdirSync(`${OUT}/basta`, { recursive: true });
      writeFileSync(`${OUT}/basta/case.json`, readFileSync(`${OUT}/varld-${best.n}/case.json`));
    }
    const rows = results.map((r) => {
      const k = r.check;
      const cr = k?.critic;
      return `| ${r.n} | ${r.status} | ${k?.numbers.ansvarig ?? '-'} | ${k?.numbers.dödsTid ?? '-'} | ${k?.numbers.bevis ?? '-'} | ${k?.numbers.smsTillSpelaren ?? '-'} | ${cr ? `${cr.trovärdighet}/${cr.intresse}/${cr.rättvisa}/${cr.villospår}` : '-'} | ${k ? (k.ok ? 'ok' : k.reasons.join('; ')) : '-'} | ${r.calls} | ${r.wallMinutes} |`;
    });
    const notes = results.filter((r) => r.check?.critic).map((r) => `## Värld ${r.n}\n${r.check!.critic!.sammanfattning}\n\nSvagheter:\n${r.check!.critic!.svagheter.map((x) => '- ' + x).join('\n')}`);
    writeFileSync(
      `${OUT}/forge.md`,
      `# Fallgenerator\n\n| Värld | Status | Ansvarig | Död | Bevis | Sms till spelaren | Trov/intr/rätt/villo | Kontroll | Anrop | Min |\n|---|---|---|---|---|---|---|---|---|---|\n${rows.join('\n')}\n\nBäst: ${best ? `värld ${best.n}${best.check!.ok ? '' : ' (klarar inte kontrollen)'}` : 'ingen'}\n\n${notes.join('\n\n')}\n`,
    );
    writeFileSync(`${OUT}/forge.json`, JSON.stringify(results, null, 2));
  },
  4 * 60 * 60 * 1000,
);
