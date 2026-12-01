// Tempomätning: kör Lottogänget i simulerad väggklocka och mäter hur lång tid ett fall tar.
import { it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { CaseFile } from '../../src/engine/types';
import { newGame } from '../../src/engine/state';
import { Engine, type Tempo } from '../../src/engine/engine';
import { seeded } from '../../src/engine/rng';
import { MockProvider } from '../../src/llm/mock';
import { clock, dayIndex } from '../../src/engine/time';

const c = JSON.parse(readFileSync('public/cases/lottoganget/case.json', 'utf8')) as CaseFile;

async function play(tempo: Tempo, profile: 'passiv' | 'aktiv', seed: number) {
  const s = newGame(c);
  let now = 0;
  const mock = new MockProvider(c, seeded(seed));
  const provider = { ...mock, id: 'mock', complete: async (r: any) => { now += 1800; return mock.complete(r); }, validateKey: async () => true };
  let silentMs = 0, busyMs = 0;
  const e = new Engine(c, s, {
    provider, model: () => 'm', rng: seeded(seed), tempo: () => tempo, now: () => now,
    sleep: async (ms) => { now += ms; },
  });
  let lastSeen = 0;
  const jumps: number[] = [];
  for (let i = 0; i < 200000 && !s.endReached; i++) {
    const t0 = now;
    await e.idle();
    busyMs += now - t0;
    if (profile === 'aktiv') {
      // Spelaren läser och svarar på nya privata sms från personer: 20 s per svar.
      for (const ch of c.characters) {
        const msgs = s.chats[ch.id] ?? [];
        const last = msgs[msgs.length - 1];
        if (last && last.from === ch.id && last.id > lastSeen && e.char(ch.id)) {
          now += 20000;
          e.playerSend(ch.id, 'vem är det här? jag har nytt nummer');
        }
      }
      lastSeen = s.nextId;
      await e.idle();
    }
    const before = s.t;
    now += 1000; silentMs += 1000;
    e.tick();
    if (s.t !== before) jumps.push(s.t - before);
  }
  const min = now / 60000;
  return { tempo, profile, min: min.toFixed(0), tystMin: (silentMs / 60000).toFixed(0), upptagenMin: (busyMs / 60000).toFixed(0), hopp: jumps.length, anrop: mock.calls, slut: `${dayIndex(s.t)} ${clock(s.t)}` };
}

it('tempo', async () => {
  const rows = [];
  for (const tempo of ['lugnt', 'normalt', 'snabbt'] as Tempo[])
    for (const profile of ['passiv', 'aktiv'] as const) rows.push(await play(tempo, profile, 3));
  process.stdout.write(JSON.stringify(rows, null, 0).replace(/},/g, "},\n") + "\n");
}, 600000);
