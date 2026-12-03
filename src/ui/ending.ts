import type { Game } from '../game';
import { clock, parseAt, weekday } from '../engine/time';
import { clear, h } from './dom';

export function endingView(root: HTMLElement, g: Game, on: { again: () => void; back: () => void }) {
  const { c, state: s } = g;
  const r = s.ended!;
  const ch = c.characters.find((x) => x.id === r.accused)!;
  const shown = s.contacts[ch.id]?.name ?? ch.number;
  const choice = c.endings.choices.find((x) => x.id === r.choice);
  clear(root);
  const name = `${ch.fullName} (${shown})`;
  const weak = r.right && r.strong === false && c.endings.weak;
  const outcome = weak ? c.endings.weak!.replaceAll('{name}', name) : r.right ? c.endings.right : c.endings.wrong.replaceAll('{name}', name);
  const evidence = (c.endings.evidence ?? []).filter((x) => r.evidence?.includes(x.id));
  // Skrev spelaren till någon som sedan dog?
  const last = c.endings.lastContact
    ? c.characters.flatMap((x) => {
        if (!x.aliveUntil) return [];
        const sent = (s.chats[x.id] ?? []).filter((m) => m.from === 'player' && m.t < parseAt(x.aliveUntil!));
        const m = sent.at(-1);
        if (!m) return [];
        const text = c.endings.lastContact!.replaceAll('{name}', x.name).replaceAll('{time}', `${weekday(c.startDay, m.t).toLowerCase()} ${clock(m.t)}`).replaceAll('{text}', m.text ?? '');
        return [h('p', { class: 'scene', text })];
      })
    : [];
  root.append(
    h(
      'main',
      { class: 'page ending' },
      h('p', { class: 'muted small', text: `${weekday(c.startDay, s.t)} ${clock(s.t)} · ${c.title}` }),
      h('h1', { text: weak ? 'Du hade rätt, men det räckte inte.' : r.right ? 'Du hade rätt.' : 'Du hade fel.' }),
      h('p', { class: 'lead', text: `Du pekade ut ${ch.fullName} (${shown}).` }),
      choice ? h('p', { class: 'scene', text: choice.text }) : null,
      h('p', { text: outcome }),
      c.endings.evidence
        ? h(
            'p',
            { class: 'muted' },
            evidence.length ? `Polisen hade fått av dig: ${evidence.map((x) => x.label.charAt(0).toLowerCase() + x.label.slice(1)).join('; ')}.` : 'Polisen hade inte fått några bevis av dig.',
          )
        : null,
      ...last,
      choice ? h('p', { text: (weak ? (choice.epilogueWeak ?? choice.epilogueWrong) : r.right ? choice.epilogueRight : choice.epilogueWrong) ?? '' }) : null,
      h('h2', { text: 'Det här hände egentligen' }),
      h('ol', { class: 'timeline' }, ...c.truth.timeline.map((t) => h('li', { text: t }))),
      h('h2', { text: 'Allas hemligheter' }),
      h(
        'dl',
        { class: 'secrets' },
        ...c.characters.flatMap((x) => [
          h('dt', {}, h('strong', { text: x.fullName }), h('span', { class: 'muted', text: ` ${x.number}${s.contacts[x.id] ? ` · du kallade personen "${s.contacts[x.id].name}"` : ''}` })),
          h('dd', { text: c.truth.secrets[x.id] ?? x.secret }),
        ]),
      ),
      h(
        'p',
        { class: 'muted small' },
        `Du spelade från ${weekday(c.startDay, parseAt(c.start)).toLowerCase()} till ${weekday(c.startDay, s.t).toLowerCase()}. `,
        `${Object.values(s.chats).flat().filter((m) => m.from === 'player').length} sms skickade, ${s.usage.calls} AI-anrop.`,
      ),
      h('div', { class: 'row-inline' }, h('button', { type: 'button', class: 'btn primary', text: 'Spela igen', onclick: on.again }), h('button', { type: 'button', class: 'btn', text: 'Startsidan', onclick: on.back })),
    ),
  );
  (root.querySelector('h1') as HTMLElement).tabIndex = -1;
  (root.querySelector('h1') as HTMLElement).focus();
}
