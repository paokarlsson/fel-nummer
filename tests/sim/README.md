# Riggen

Allt här körs med riktiga modeller via `claude -p`. Genererade fall och loggar checkas inte in, bara sammanfattningen av den senaste omgången.

| Fil | Gör |
|---|---|
| `world.ts` | Världsmotorn. Personer möts, ringer, sms:ar och minns i det dolda. En scenmodell spelar varje person från hens eget kort och minne, vittnen avgörs av var folk är, och slumpen avgör om våld blir dödligt. Sms till det gamla numret hamnar hos spelaren. |
| `forge.ts`, `forge.sim.ts` | Fallgeneratorn. Rollistan (`cast-lottogang.json`) är ett befintligt fall utan sitt mord. En spelledare väljer scener i världsmotorn tills någon har dött och hittats. Världen fryses till sanning och kompileras till ett fall (`case.json`). Ett bevis godkänns bara om det går att nå i telefonen. |
| `live.ts`, `llm-play.sim.ts` | Speltest. Samma världsmotor lever vidare medan en AI-spelare spelar fallet: personernas egna handlingar och polisen ger scenerna, och det de får veta kan de skriva om. |
| `review.sim.ts` | Granskar en omgång speltest. Sammanfattningen av den senaste omgången står i `FEEDBACK.md`. |
| `llm.ts` | Modellanrop, JSON-svar med omförsök, händelseloggen (`events-*.jsonl`) och den läsbara loggen som räknas fram ur den. |
| `pace.sim.ts` | Tempomätning utan modeller (`npm run pace`). |

```sh
# Simulera fram fall (4 världar parallellt, cirka 45 min). Bästa fallet hamnar i <mapp>/basta/case.json
OUT=<mapp> WORLDS=4 npx vitest run --config vitest.sim.config.ts tests/sim/forge.sim.ts
# Spela ett fall med en AI-spelare (detektiv, forsiktig eller bluff). Utan CASE spelas Lottogänget.
RIG=1 LLM_PLAY=detektiv CASE=<fall.json> OUT=<mapp> npx vitest run --config vitest.sim.config.ts tests/sim/llm-play.sim.ts
# Granska omgången
CASE=<fall.json> OUT=<mapp> npx vitest run --config vitest.sim.config.ts tests/sim/review.sim.ts
```

Fallet bestämmer tider och ledtrådar (`truth.found`, `truth.clues`, `endings.evidence`). Riggens egna inställningar är bara kvoter (`rig.config.json`).
