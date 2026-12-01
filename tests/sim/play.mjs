// Speltest: en nyfiken spelare som svarar, sparar kontakter, vidarebefordrar ledtrådar och pekar ut.
// Kör: npm run build && node tests/sim/play.mjs <ut-mapp> [speed] [pek-id]
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

const out = process.argv[2] ?? 'test-results/play';
const SPEED = Number(process.argv[3] ?? 8);
const ACCUSE = process.argv[4] ?? '070-145 72 60';
mkdirSync(out, { recursive: true });
const PORT = 4180 + Math.floor(Math.random() * 50);
const server = spawn('node_modules/.bin/vite', ['preview', '--port', String(PORT), '--strictPort'], { stdio: 'pipe' });
await new Promise((r, j) => { server.stdout.on('data', (d) => String(d).includes(String(PORT)) && r()); setTimeout(() => j(new Error('server')), 20000); });

const NAMES = { '070-923 40 11': 'Rogge?', '070-145 72 60': 'Advokaten?', '070-388 19 04': 'Matte?', '070-551 20 87': 'Jenny?', '070-317 66 02': 'Grannen?' };
const NAMES_BY_ANY = (t) => Object.keys(NAMES).find((n) => t.includes(n) || NAMES[n] === t) ?? t;
const FIRST = 'Hej! Jag har fått ett nytt kontantkort och det här numret var visst Kentas förut. Jag är inte Kenta. Vem är du?';
const log = [];
const t0 = Date.now();
const note = (s) => { const line = `[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s] ${s}`; log.push(line); console.log(line); };
const errors = [];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
page.on('pageerror', (e) => errors.push(e.message));
page.on('dialog', (d) => d.accept());
await page.goto(`http://localhost:${PORT}/fel-nummer/?speed=${SPEED}&debug`);
await page.getByRole('button', { name: 'Nytt spel' }).click();
await page.getByRole('button', { name: 'Spela demo utan nyckel' }).click();
await page.screenshot({ path: `${out}/0-intro.png` });
await page.getByRole('button', { name: 'Sätt i kortet' }).click();
await page.getByRole('heading', { name: 'Meddelanden' }).waitFor();

const greeted = new Set();
const forwarded = new Set();
const seen = new Map();
let lastClock = '';
let shots = 0;

async function readChat(title) {
  title = (await page.locator('.chat-title strong').innerText().catch(() => title)).trim();
  const id = NAMES_BY_ANY(title);
  const msgs = await page.locator('.log .msg').evaluateAll((els) => els.map((e) => ({ out: e.classList.contains('out'), text: e.innerText.replace(/\s+/g, ' ').trim() })));
  const n = seen.get(id) ?? 0;
  for (const m of msgs.slice(n)) note(`   ${m.out ? '→' : '←'} ${title}: ${m.text}`);
  seen.set(id, msgs.length);
  return msgs;
}

async function send(text) {
  await page.getByRole('textbox', { name: 'Sms' }).fill(text);
  await page.keyboard.press('Enter');
  note(`   → ${text}`);
}

async function forwardMatching(re, toName) {
  const key = `${re}->${toName}`;
  if (forwarded.has(key)) return;
  const b = page.locator('.msg.in .bubble', { hasText: re }).first();
  if (!(await b.count())) return;
  await b.click();
  await page.getByRole('button', { name: 'Vidarebefordra' }).click();
  const target = page.locator('.pick', { hasText: toName }).first();
  if (!(await target.count())) { await page.keyboard.press('Escape'); return; }
  forwarded.add(key);
  await target.click();
  note(`   ⇒ vidarebefordrade "${re}" till ${toName}`);
  await page.waitForTimeout(300);
}

const toList = async () => {
  for (let k = 0; k < 3 && (await page.getByRole('button', { name: 'Tillbaka' }).isVisible().catch(() => false)); k++) {
    await page.getByRole('button', { name: 'Tillbaka' }).click().catch(() => {});
  }
};

for (let i = 0; i < 4000; i++) {
  if (await page.getByText('Fallet närmar sig sitt slut.').count()) break;
  await page.keyboard.press('Escape');
  await toList();
  try {
    await step();
  } catch (err) {
    note(`(skriptet snubblade: ${String(err.message).split('\n')[0]})`);
  }
}

async function step() {
  const clock = (await page.locator('.list-title').innerText().catch(() => '')).split('\n')[0];
  if (clock && clock !== lastClock) {
    if (clock.slice(0, 3) !== lastClock.slice(0, 3)) {
      note(`== ${clock}`);
      await page.screenshot({ path: `${out}/${++shots}-lista.png` });
    }
    lastClock = clock;
  }
  const unread = page.locator('.row:has(.badge)');
  if (!(await unread.count())) { await page.waitForTimeout(250); return; }
  const row = unread.first();
  const title = (await row.locator('.row-title, strong, .name').first().innerText().catch(() => '?')).trim();
  await row.click();
  await page.waitForTimeout(150);
  const msgs = await readChat(title);
  const number = Object.keys(NAMES).find((n) => title.includes(n) || NAMES[n] === title);
  const lastIn = [...msgs].reverse().find((m) => !m.out)?.text ?? '';
  if (number && !greeted.has(number)) {
    greeted.add(number);
    await send(FIRST);
    await page.getByRole('button', { name: 'Spara kontakt' }).click().catch(() => {});
    await page.getByLabel('Namn').fill(NAMES[number]).catch(() => {});
    await page.getByRole('button', { name: 'Spara', exact: true }).click().catch(() => {});
  } else if (/Polisen/.test(lastIn) && !greeted.has('polis') && msgs.length) {
    greeted.add('polis');
    await send('Jag fick numret för en vecka sedan. Kenta fick sms om en grå bil vid grinden på söndagskvällen.');
  } else if (number === '070-388 19 04' && /grå/.test(lastIn) && !greeted.has('matte2')) {
    greeted.add('matte2');
    await send('Vilken sorts bil? Såg du vem som körde?');
  } else if (number === '070-317 66 02' && /diesel|kvinna/.test(lastIn) && !greeted.has('goran2')) {
    greeted.add('goran2');
    await send('Tack. Vet du vem kvinnan var?');
  }
  if (number === '070-388 19 04') {
    await forwardMatching('grå bil', 'Advokaten?');
    await toList();
    await page.locator('.row', { hasText: 'Matte?' }).click();
    await forwardMatching('grå bil', 'Rogge?');
  }
  if (number === '070-923 40 11') await forwardMatching('diesel', 'Grannen?');
  if (number === '070-145 72 60') await forwardMatching('förlåt', 'Jenny?');
}
note(`== slut nått efter ${((Date.now() - t0) / 60000).toFixed(1)} min (speed ${SPEED} → ca ${((Date.now() - t0) * SPEED / 60000).toFixed(0)} min i verkligheten)`);
await page.screenshot({ path: `${out}/${++shots}-lista.png` });
// Läs Göran och gruppen innan utpekandet.
for (const name of ['Grannen?', 'Minnesstund för Kenta']) {
  const r = page.locator('.row', { hasText: name });
  if (await r.count()) { await r.click(); await readChat(name); await page.screenshot({ path: `${out}/${++shots}-${name.slice(0, 6)}.png` }); await page.getByRole('button', { name: 'Tillbaka' }).click(); }
}
await page.getByRole('button', { name: 'Meny' }).click();
await page.getByRole('menuitem', { name: 'Peka ut…' }).click();
await page.screenshot({ path: `${out}/${++shots}-peka.png` });
await page.getByRole('button', { name: 'Åk till stugan först' }).click();
await page.screenshot({ path: `${out}/${++shots}-stugan.png` });
await page.locator('.pick', { hasText: ACCUSE }).click();
await page.waitForTimeout(500);
await page.screenshot({ path: `${out}/${++shots}-slut.png`, fullPage: true });
note('slut: ' + (await page.locator('h1, h2').first().innerText()));
writeFileSync(`${out}/logg.txt`, log.join('\n') + '\n\nFel:\n' + errors.join('\n'));
await browser.close();
server.kill();
