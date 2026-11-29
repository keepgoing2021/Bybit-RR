import type { AutoSL } from '../core/analysis';
import { formatPrice } from '../core/price';
import type { Scenario } from '../core/scenario';
import type { SlMode } from '../core/settings';
import { tfMs } from '../core/timeframe';
import type { Side, Timeframe } from '../core/types';
import { h, setText, show } from './dom';
import { formatPct, tfName } from './format';

/**
 * 손절 자리 고르기 (2026-11-30, 사용자가 고른 「A+B 섞은 안」): 손절 줄 아래 후보 카드 3개 + 차트의 같은 색 점선.
 * 방법 이름을 몰라도 「가격 · 손실 %」로 비교해 누르면 끝. 고른 방식은 다음 계산에도 쓴다
 */
export const SL_PICK_COLORS: Record<SlMode, string> = {
  swing: '#f08c3a',
  lowestN: '#5b8def',
  prevCandle: '#a06cf0',
  spike: '#8b929c',
};

/** 카드·점선 이름 (짧게). 예: '가까운 바닥', '20봉 최저', '직전 봉' */
export function slPickName(c: AutoSL, side: Side): string {
  const low = side === 'LONG';
  if (c.method === 'swing') return low ? '가까운 바닥' : '가까운 꼭대기';
  if (c.method === 'lowestN') return `${c.bars ?? 'N'}봉 ${low ? '최저' : '최고'}`;
  if (c.method === 'prevCandle') return '직전 봉';
  return '큰 캔들';
}

/** 카드 둘째 줄 설명. SL 시간봉이 차트와 다르면 시간봉을 붙인다 */
export function slPickSub(c: AutoSL, side: Side, chartTf: Timeframe): string {
  const low = side === 'LONG';
  const tf = c.timeframe !== chartTf ? `${tfName(c.timeframe)} ` : '';
  if (c.method === 'swing') return `${tf}최근 ${low ? '저점' : '고점'} · 꺾인 자리`;
  if (c.method === 'lowestN') return `${tf}최근 ${c.bars ?? 'N'}봉 중 가장 ${low ? '낮은' : '높은'} 곳`;
  if (c.method === 'prevCandle') return `바로 앞 ${tf || '봉 '}${low ? '저가' : '고가'}`.replace('  ', ' ');
  return '';
}

/** 엔트리에서 손절까지 % (항상 양수) */
export const lossPct = (entry: number, price: number) => (Math.abs(entry - price) / entry) * 100;

/** 지금 이 후보가 적용 중인지 (자동 SL이 이 방식이고 값이 같을 때) */
export function isPicked(s: Scenario, c: AutoSL): boolean {
  return s.source.sl === 'auto' && s.auto.sl.method === c.method && c.price !== null && s.applied.sl === c.price;
}

/** 카드 아래 「어느 시간봉 바닥?」 칩: 차트 시간봉 + 그보다 큰 1시간·4시간·일봉 (+ 지금 고른 값이 없으면 그것도) */
export function slTfChoices(chartTf: Timeframe, current: Timeframe): Timeframe[] {
  const out: Timeframe[] = [chartTf];
  for (const t of ['60', '240', 'D'] as Timeframe[]) if (tfMs(t) > tfMs(chartTf)) out.push(t);
  if (!out.includes(current)) out.push(current);
  return out.sort((a, b) => tfMs(a) - tfMs(b));
}

export interface SlPickView {
  el: HTMLElement;
  render(s: Scenario | null, chartTf: Timeframe, slTf: Timeframe, phone: boolean): void;
}

export function slPickView(onPick: (mode: SlMode) => void, onTf: (tf: Timeframe) => void): SlPickView {
  const cards = h('div', { class: 'sl-pick-cards', role: 'group', 'aria-label': '손절 자리 고르기' });
  const head = h('span', { class: 'sl-pick-hint', 'data-testid': 'sl-pick-hint' });
  const chips = h('div', { class: 'sl-tf-chips', role: 'group', 'aria-label': '어느 시간봉 바닥?' });
  const el = h(
    'div',
    { class: 'sl-pick', 'data-testid': 'sl-pick', hidden: true },
    h('div', { class: 'sl-pick-head' }, h('span', { class: 'sl-pick-title' }, '손절 자리 고르기'), head),
    cards,
    h('div', { class: 'sl-tf-row' }, h('span', { class: 'sl-tf-label' }, '어느 시간봉 바닥?'), chips),
  );
  // 시세가 움직일 때마다 다시 그리면 누르는 중인 버튼이 바뀌어 클릭이 사라진다 → 내용이 바뀔 때만
  let last = '';
  return {
    el,
    render(s, chartTf, slTf, phone) {
      const list = s && s.status === 'active' ? (s.auto.candidates ?? []) : [];
      show(el, list.length > 0);
      if (!s || list.length === 0) return;
      const key = JSON.stringify([s.id, s.side, s.entry, s.capturedEntry, s.applied.sl, s.source.sl, s.auto.sl.method, list.map((c) => [c.method, c.price, c.timeframe, c.bars]), chartTf, slTf, phone]);
      if (key === last) return;
      last = key;
      setText(head, phone ? '' : '차트 점선을 눌러도 돼요');
      cards.replaceChildren(
        ...list.map((c) => {
          const ok = c.status === 'ok' && c.price !== null;
          const on = isPicked(s, c);
          const b = h(
            'button',
            {
              type: 'button',
              class: `sl-pick-card${on ? ' on' : ''}`,
              'data-testid': `sl-pick-${c.method}`,
              'aria-pressed': String(on),
              disabled: !ok,
              title: ok ? `누르면 손절을 ${formatPrice(c.price!, s.tickSize)}로` : (c.reason ?? '').replace('유효한 자동 SL 없음: ', '이 방식은 지금 자리가 없어요: '),
              style: `--pick:${SL_PICK_COLORS[c.method]}`,
            },
            h('span', { class: 'sl-pick-dot' }),
            h('span', { class: 'sl-pick-text' }, h('b', {}, slPickName(c, s.side)), h('small', {}, slPickSub(c, s.side, chartTf))),
            h(
              'span',
              { class: 'sl-pick-value num' },
              ok ? `${formatPrice(c.price!, s.tickSize)} −${formatPct(lossPct(s.capturedEntry ?? s.entry, c.price!))}` : '자리 없음',
            ),
          );
          b.addEventListener('click', () => onPick(c.method));
          return b;
        }),
      );
      chips.replaceChildren(
        ...slTfChoices(chartTf, slTf).map((t) => {
          const on = t === slTf;
          const b = h(
            'button',
            { type: 'button', class: `sl-tf-chip${on ? ' on' : ''}`, 'data-testid': 'sl-tf-chip', 'data-tf': t, 'aria-pressed': String(on) },
            t === chartTf ? `차트 (${tfName(t)})` : tfName(t),
          );
          b.addEventListener('click', () => onTf(t));
          return b;
        }),
      );
    },
  };
}
