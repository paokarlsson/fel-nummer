# Feedback från senaste speltestet

Skrivs av `tests/sim/review.sim.ts`. Läs den innan du ändrar riggen, motorn eller fallet. Fullständiga loggar ligger i omgångens mapp och checkas inte in.

## Omgång 2026-12-02 (Fel nummer, rig6-lottogang-sim)

Inställningar: `{"comment":"Inställningar för den levande världen under speltest (tests/sim/live.ts). Granskningen efter varje omgång föreslår ändringar här (tests/sim/FEEDBACK.md).","version":6,"perPerson":3,"perDay":10,"traceGapMinutes":120,"tracesPerDay":9,"sceneModel":"haiku"}`

| Spelstil | Utpekad | När | Min | Anrop | Bevis | Ledtrådar | Tips | Spänning/rättvisa/realism/tempo |
|---|---|---|---|---|---|---|---|---|
| bluff | rogge ✗ | Sön 06:45 | 27 | 54 | 2 | 2/6 | 1 | 3/2/3/3 |
| detektiv | matte ✗ | Tis 20:20 | 92 | 171 | 0 | 2/6 | 5 | 4/2/3/3 |
| forsiktig | jenny ✗ | Tis 20:20 | 56 | 84 | 0 | 2/6 | 0 | 3/2/3/3 |

Spelet har en stark öppning (Rogges felskickade lotto-sms, Cecilias 'nytt nummer', Mattes växlande berättelser) men är orättvist: i alla tre varven pekade spelaren ut fel person, och de avgörande uppgifterna (Görans erkännande, Cecilias bil/skrapmärken, krattad gård, Mattes 02:40) låg i dolda förhör som aldrig nådde telefonen. Bara 2–3 av 6 spår nådde spelaren, Göran och Kenta hade 0 turer i alla varv, polisen gav nästan ingen återkoppling, och riggen avvisade viktiga handlingar. Tempot varierade från 27 till 92 minuter, så slutpekandet är dåligt reglerat.

**Prioriterat till nästa version**
1. **Avgörande bevis måste nå spelaren** (rigg): Alla tre varv: fel person utpekad med evidence [] (detektiv/försiktig) eller svag evidens (bluff). Görans erkännande, Cecilias Volvo/skrapmärken, krattad gård låg bara i 🔒-logg. Spår till spelaren: 2, 3, 2 av 6. → I fallet: markera 3–4 nyckelfakta som 'måste nå spelaren'. I riggen: när ett förhör/scen avslöjar en sådan fakta, skapa ett spår (sms från vittne, eller polisen som återger det) inom X timmar. Räkna 'nyckelfakta levererade' som mätvärde.
2. **Polisen ska ge substantiell återkoppling** (motor): Detektiv: 'Noterat. Den uppgiften har vi redan.' på tre tips, 66 svar utan nytt innehåll. Försiktig: 1 polissvar. Bluff: trippelsvar 'tillräckligt för att gå vidare' på tunt underlag. → Polisprompten/motorn: bekräfta rätt tips med delfakta eller motfråga ('grå Volvo vid norra stranden – vet du vem som äger en?'), slå ihop vidarebefordringar inom samma minut till ett svar, och säg 'för tidigt' om bevisen inte pekar ut någon.
3. **Riggen avvisar polissamtal som 'samma par i dag'** (rigg): Bluff: Jenny avvisades 3 gånger medan hon sa 'jag ringer polisen nu'. Försiktig: Matte och Jenny avvisades upprepat (8 avvisade). Detektiv: 21 avvisade, 19 upprepade tips. → Rigg-validering: undanta typ 'polisen' från parspärren (eller ha separat kvot), och när en handling avvisas ska personen inte fortsätta utfästa den. Skicka avvisningen som feedback till agenten.
4. **Göran, Kenta och Cecilia är passiva och nås inte** (rigg): Göran/Kenta turer 0 i alla varv, Cecilia 0 i två. Jennys scen till Göran flyttades 'sover' två gånger och skedde aldrig. Spelaren fick aldrig Görans nummer. → Scenplanering: prioritera personer med låg turer-räkning. Flytta 'sover'-scener max en gång, sedan sms vid uppvaknande. Låt Göran initiera kontakt (han frågade ju Matte om polisen). Låt nummer spridas via tips.
5. **Slutpekande utan spärr** (testspelare): Bluff pekade ut efter 27 min (2 av 6 spår); detektiv efter 92 min och försiktig efter 56 min, båda med dålig grund. → Testspelaren/motorn: kräv minst 4 spår eller ~60–90 min och minst en kontakt med varje central person innan slutanklagan; annars polisen 'vi behöver mer'.
6. **Testspelarna är passiva eller fastnar i ett spår** (testspelare): Detektiv väntade ~20 timmar och pekade ut Matte tre gånger; försiktig inaktiv i över två dygn; bluff ignorerade Rogges krav och ringde aldrig. → Persona-prompter: tvinga fram aktiv utredning (kontakta alla namngivna personer minst en gång, pröva alternativ teori innan slutpek), och begränsa väntan till några timmar.
7. **Fallets fakta är inkonsekventa** (fall): Matte citerar Kenta som källa fast Kenta är död/inte svarar; Jenny hör rop på måndagen efter att Kenta hittats död; Matte 'hittade Kenta 14:10' men 'satt i köket 02:20'. → Faktabladet: separera vad varje person sett, hört och hört av andra, med tidpunkt. Ta bort eller förklara Jennys rop på måndagen.
8. **Upprepning och tjat i agenternas sms** (motor): Detektiv: 5 upprepningar, Jenny och Matte sms:ar samma sak; försiktig: 8 'tjat utan svar'; bluff: 1. → Agentprompt: ingen upprepning utan ny information; max 1–2 sms till obesvarat nummer per halvdag, därefter paus eller ändrad kanal (ringa).

**Föreslagna inställningar:** `{"perPerson":"4","perDay":"14","tracesPerDay":"12","traceGapMinutes":"90"}`

**Behåll:** Öppningen med Rogges felskickade lotto-sms och kravet på sin del; Cecilia som ringer Rogge, 'nytt nummer' och formellt svar till gamla numret; Mattes skiftande berättelser och förhörsscener; Rogge/Jenny-motsägelsen (tio/halv tio) som levande scen bakom kulisserna; Möjligheten att vidarebefordra sms, med personer som reagerar på läckor; Stabil teknik: 0 fel, 0 ogiltiga svar, 0 misslyckade scener, ~11 s median per anrop

**Mät nästa gång:** Antal nyckelfakta som nått spelaren (mål ≥4 av 6) och hur lång tid efter att de uppstod; Om spelaren fått kontakt med Göran, Cecilia och Kenta, och turer per agent (ingen på 0); Antal avvisade handlingar per orsak, särskilt polis och 'samma par' (mål nära 0); Hur ofta polissvar innehåller ny information eller motfråga jämfört med 'noterat'; Speltid och antal spår vid slutpekande (mål ca 90 min, minst 4 spår) och om rätt person pekas ut; Antal flyttade scener per orsak 'sover' och om flyttade scener faktiskt genomförs; Upprepningar och tjat utan svar per varv efter anti-upprepningsprompten; Spridning mellan personor: ger samma ändringar bättre utfall för bluff, detektiv och försiktig?
