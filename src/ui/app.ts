import { ChartView, type OverlayInput } from '../chart/chartView';
import { DRAW_COLOR, DRAW_LINE_WIDTH } from '../chart/drawingsPrimitive';
import { isThemeMode, setThemeMode, THEME, type ThemeMode } from '../chart/theme';
import { CONFIG } from '../config';
import { analyzeAutoLevels, pickCandidate, type AutoSL } from '../core/analysis';
import { lossPct, SL_PICK_COLORS, slPickName, slPickView } from './slPick';
import { captureEntry, evaluateFreshness, type FeedSnapshot, type Freshness } from '../core/freshness';
import { barRemainingMs, formatCountdown } from '../core/countdown';
import { applyTrade } from '../core/liveCandle';
import { TURN_NAME, type PullbackSignal } from '../core/pullback';
import { parseRR, rrLevels, tpForRR } from '../core/presets';
import { computeMetrics, formatRR, type Metrics } from '../core/metrics';
import {
  loadDrawings, loadSettings, loadSizing, loadState, saveDrawings, saveSettings, saveSizing, saveState, type StorageLike, type UiSelection,
  loadStash,
  saveStash,
} from '../core/persistence';
import { DRAW_PALETTE, DRAWING_KINDS, DRAWING_NAMES, isColor, placingHint, type Drawing, type DrawingKind } from '../core/drawings';
import { decimalsOf, formatPrice, snapToTick } from '../core/price';
import { boxShiftOf, createScenario, replaceAuto, restoreAuto, setBoxShift, setEntry, setLevel, type Scenario } from '../core/scenario';
import { DEFAULT_SETTINGS, SL_BUFFER_PCT_RANGE, SL_MODES_PICKABLE, sanitizeSettings, type AnalysisSettings, type SlMode } from '../core/settings';
import {
  DEFAULT_SIZING,
  DEFAULT_FEE_TIER,
  FEE_RATES,
  FEE_TIERS,
  feeAtStop,
  feePctText,
  isFeeTier,
  type FeeTier,
  MAX_SPLITS,
  parseSplitCount,
  planSizing,
  profitAt,
  ratioLabel,
  readWeightsInput,
  resizeSplits,
  sanitizeSizing,
  weightsText,
  type SizeMode,
  type SizingPlan,
  type SizingSettings,
} from '../core/sizing';
import { barEnd, defaultSlTf, TIMEFRAMES, tfLabel, tfMs } from '../core/timeframe';
import type { Candle, PriceTick, Side, SymbolInfo, Timeframe } from '../core/types';
import type { SocketState } from '../data/bybit/socket';
import { CandleStore } from '../data/candleStore';
import type { FeedListener, MarketDataProvider } from '../data/provider';
import { h, setText, show } from './dom';
import { compactUsdt, formatClock, formatPct, formatTime, settingsSummary, SL_MODE_HELP, SL_MODE_NAMES, slRationale, SWING_LEVELS, swingLevelName, tfName, tpRationale } from './format';
import { HUNT_FAR_PCT, HUNT_NEAR_PCT, huntTip, huntZone, inHuntZone } from '../core/huntZone';
import { planAge, sameLocalDay } from '../core/planAge';
import { FlowBoard } from './flowBoard';
import { WatchList } from './watchList';
import { EntryButton, loadJournal } from './journalForm';
import { autoRiskPct, entryWarnings, JOURNAL_KEY, type Trade } from '../core/journal';
import { ViewPane } from './viewPane';
import { fillPanes, parseSplit, SPLITS, type PaneSel, type SplitCount, type SplitState } from '../core/split';
import { loadCoinMeta } from '../data/coinMeta';
import { icon, type IconName } from './icons';
import { siteNav } from './siteNav';
import { SymbolPicker } from './symbolPicker';
import { Tour, type TourStep } from './tour';

export interface AppDeps {
  root: HTMLElement;
  storage: StorageLike;
  /** 시세 공급원 (앱은 Bybit. 자동 테스트만 가짜 시세를 넣는다) */
  createProvider(): MarketDataProvider;
  /** 브라우저 시계 */
  now(): number;
}

/** 처음 열 때 종목 (목록에 없으면 목록의 첫 종목) */
const DEFAULT_UI: UiSelection = { provider: 'bybit', symbol: 'BTCUSDT', timeframe: '15' };

/**
 * 자동 제안 설정 칸. core = 늘 보이는 핵심 (SL 방식 + 그 방식의 숫자 1개 + 손익비),
 * advanced = '고급'에 접어 두는 것. modes가 있으면 그 SL 방식일 때만 보인다.
 */
type SettingField = { key: keyof AnalysisSettings; label: string; hint?: string; options?: [string, string][]; step?: string; modes?: SlMode[] };
const CORE_SETTINGS: SettingField[] = [
  { key: 'slMode', label: 'SL 방식', options: SL_MODES_PICKABLE.map((m) => [m, SL_MODE_NAMES[m]]) },
  // 저점으로 칠 바닥의 크기: 양옆 몇 봉보다 낮아야 하는지 (숫자 대신 세 단계)
  // 후보 카드 3개가 늘 같이 계산되므로 방식별 숫자도 늘 보인다 (2026-11-30)
  { key: 'swingBars', label: '가까운 바닥 크기', options: SWING_LEVELS.map(([n, label]) => [String(n), label]) },
  { key: 'slLowestBars', label: 'N봉 최저의 봉 수' },
  { key: 'lookback', label: '찾을 봉 수', modes: ['spike'] },
  // 스탑 털림 방지(%)는 자주 바꾸는 핵심 값이라 여기 대신 패널 손절 줄 바로 아래에 둔다
  { key: 'defaultRR', label: '기본 손익비 1:', step: '0.1' },
];
const ADVANCED_SETTINGS: SettingField[] = [
  // 평균 캔들 크기 = ATR. '가장 큰 캔들' 방식에서만 쓴다
  { key: 'atrPeriod', label: '평균 캔들 크기 (봉)', hint: '큰 캔들 방식', modes: ['spike'] },
  { key: 'atrMethod', label: '평균 내는 법', hint: '큰 캔들 방식', modes: ['spike'], options: [['wilder', '최근 봉 중시'], ['sma', '단순 평균']] },
  { key: 'boxOffsetBars', label: '박스 시작 (봉)' },
  { key: 'boxExtendBars', label: '박스 연장 (봉)' },
  { key: 'staleAfterSec', label: '지연 판정 (초)' },
  { key: 'maxPriceAgeSec', label: '가격 유효 (초)' },
];
/** 바꾸면 지금 계산의 자동 SL·TP를 다시 계산하는 설정 */
const ANALYSIS_KEYS: (keyof AnalysisSettings)[] = ['slMode', 'swingBars', 'slLowestBars', 'lookback', 'atrPeriod', 'atrMethod', 'slBufferPct', 'defaultRR'];

/** 차트의 노란 띠(SL을 정한 캔들) 이름표 */
/** 차트의 SL 캔들 띠 이름. SL 기준 시간봉이 차트와 다르면 시간봉도 붙인다 (예: 'SL 기준 1시간봉 최근 저점') */
function slBandLabel(a: AutoSL, side: Side, chartTf: Timeframe): string {
  const low = side === 'LONG';
  const tf = a.timeframe !== chartTf ? `${tfName(a.timeframe)} ` : '';
  switch (a.method) {
    case 'swing':
      return `SL 기준 ${tf}최근 ${low ? '저점' : '고점'}`;
    case 'lowestN':
      return `SL 기준 ${tf}${a.bars ?? '?'}봉 중 ${low ? '최저가' : '최고가'}`;
    case 'prevCandle':
      return `SL 기준 ${tfName(a.timeframe)}`;
    default:
      return `SL 기준 ${tf}캔들`;
  }
}

/** 폰 화면 (styles.css의 640px 구간과 같은 기준) */
/** 종목 리스트가 화면을 덮는 폭 (styles.css @media 900px와 같게) */
const NARROW = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 900px)') : ({ matches: false } as MediaQueryList);
const PHONE = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 640px)') : ({ matches: false } as MediaQueryList);

/** 화면 테마 (다크 = 기본, 검정 바탕). index.html의 첫 스크립트도 같은 키를 읽어 깜빡임 없이 연다 */
export const THEME_KEY = 'rrtool.v1.theme';

/** 손절 시 수수료에 쓰는 Bybit 수수료 등급 (일반·VIP1~5) */
export const FEE_TIER_KEY = 'rrtool.v1.feetier';

/** 패널 손절 줄 아래 스탑 털림 방지 빠른 선택 (%) */
const SL_BUFFER_CHIPS = [0, 0.5, 1, 2];

/** 패널의 손익비 빠른 선택 칩 */
const RR_CHIPS = [1, 1.5, 2, 2.5, 3];

/** 패널 카드 머리: 아이콘 + 제목, 뒤로 알약·설명 (오른쪽 끝으로 미는 건 .pc-meta) */
function cardHead(ic: IconName, text: string, ...extra: (HTMLElement | null)[]): HTMLDivElement {
  return h('div', { class: 'pc-head' }, icon(ic), h('h3', { class: 'pc-title' }, text), ...extra);
}

/** 리스크 칸의 큰 금액(+ 작은 USDT) + 아래 설명 줄들. 9자 이상이면 글자를 줄여 칸 안에 (바뀔 때만 다시 씀) */
function bigAmount(dd: HTMLElement, main: string, subs: string[]): void {
  const unit = main === '—' ? '' : 'USDT';
  if (dd.textContent === main + unit + subs.join('')) return;
  dd.replaceChildren(
    h('span', { class: `risk-amt${main.length >= 9 ? ' long' : ''}` }, main, unit ? h('span', { class: 'risk-unit' }, unit) : null),
    ...subs.map((t) => h('span', { class: 'risk-sub' }, t)),
  );
}

/** 첫 사용 안내를 봤는지 (끝까지 보거나 건너뛰면 '1'. 그 뒤로는 '?' 버튼으로만 다시 연다) */
export const TOUR_KEY = 'rrtool.v1.tourDone';

const DRAW_TOOLS_KEY = 'rrtool.v1.drawtools';
/** 다우 이론 구조 표시 (HH·HL·LH·LL, BOS·CHoCH) 켜짐 여부. 기본 켜짐, 끄면 'off' */
export const STRUCTURE_KEY = 'rrtool.v1.structure';
export const VOL_PEAK_KEY = 'rrtool.v1.volPeak';
/** 변곡? 알림 (하이킨아시 + MA20 + 파동 3). 단방향만 (사용자: 동시 감시 안 함). 저장하지 않는다 — 창을 열 때마다 꺼짐 (2026-11-18 사용자 요청) */
type PullbackMode = 'off' | 'long' | 'short';
export type VolPeakMode = 'wave' | 'cal' | 'off';
/** 파동 기준: 다우 구조(5봉)보다 넓게 잡아 큰 파동만 (2026-11-12 사용자 선택 「파동 크게」) */
export const VOL_PEAK_WAVE_BARS = 10;
/** 종목 리스트 열림 여부 ('open'/'closed'). 없으면 넓은 화면(1500px+)에서만 연다 */
export const WATCH_KEY = 'rrtool.v1.watch';
/** 박스 끌기 안내 말풍선을 봤는지 ('1') */
export const BOX_HINT_KEY = 'rrtool.v1.boxhint';
/** 화면 분할 (칸 수 + 보기 칸 종목·시간봉) */
export const SPLIT_KEY = 'rrtool.v1.split';
/** 구조는 SL용 스윙(기본 2봉)보다 크게 본다 — 2봉이면 15분봉에서 CHoCH가 수십 개라 읽을 수 없다(2026-11-04 시안) */
export const STRUCTURE_BARS = 5;
/** 다우 구조 숨김 (2026-11-19 사용자: 전부 손봐야 함). false로 돌리면 버튼·표시가 돌아온다 */
const DOW_HIDDEN = true;
const DRAW_COLOR_KEY = 'rrtool.v1.drawcolor';

/** 작도 도구 아이콘 (20×20 선화) */
const svg = (body: string) =>
  `<svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">${body}</svg>`;
const DRAW_ICONS: Record<DrawingKind | 'clear', string> = {
  trend: svg('<line x1="4" y1="16" x2="16" y2="4"/><circle cx="4" cy="16" r="1.8" fill="currentColor"/><circle cx="16" cy="4" r="1.8" fill="currentColor"/>'),
  hline: svg('<line x1="2" y1="10" x2="18" y2="10"/><circle cx="10" cy="10" r="1.8" fill="currentColor"/>'),
  vline: svg('<line x1="10" y1="2" x2="10" y2="18"/><circle cx="10" cy="10" r="1.8" fill="currentColor"/>'),
  channel: svg('<line x1="3" y1="12" x2="14" y2="4"/><line x1="6" y1="16" x2="17" y2="8"/><line x1="4.5" y1="14" x2="15.5" y2="6" stroke-dasharray="2 2" stroke-width="1"/>'),
  fib: svg('<line x1="3" y1="4" x2="17" y2="4"/><line x1="3" y1="8" x2="17" y2="8"/><line x1="3" y1="11" x2="17" y2="11"/><line x1="3" y1="16" x2="17" y2="16"/><line x1="4" y1="16" x2="16" y2="4" stroke-dasharray="2 2" stroke-width="1"/>'),
  measure: svg('<rect x="3" y="4" width="14" height="12" rx="1" stroke-dasharray="2 2" stroke-width="1"/><line x1="10" y1="15" x2="10" y2="6"/><path d="M7.5 8.5L10 6l2.5 2.5"/>'),
  clear: svg('<path d="M5 6h10M8 6V4h4v2M6.5 6l.8 10h5.4l.8-10"/>'),
};

const usdtFmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usdt = (n: number) => usdtFmt.format(n);

const emptyFeed = (): FeedSnapshot => ({ socketOpen: false, lastMessageAt: null, clock: null, lastPrice: null });

export class App {
  private provider!: MarketDataProvider;
  private ui!: UiSelection;
  private settings: AnalysisSettings = DEFAULT_SETTINGS;
  private watchOpen = false;
  private journalWarnings: string[] = [];
  /** 자유 모드: 박스를 잡은 순간의 계산 (위아래 이동 기준) */
  private freeBase: Scenario | null = null;
  /** 박스·선을 끌기 전 계산 (Ctrl+Z로 되돌리기, 최대 20개) */
  private moveHistory: Scenario[] = [];
  /** 지금 끄는 중이면 true (한 번 끄는 동안 기록은 한 번만) */
  private gesture = false;
  private split: SplitState = { n: 1, panes: [] };
  private viewPanes: ViewPane[] = [];
  /** 멀티차트: 계산기 칸이 아닌 칸에 맡겨 둔 계산 (종목별) */
  private stash = new Map<string, Scenario>();
  private structureOn = true;
  private pullback: PullbackMode = 'off';
  /** 거래 터진 곳: 파동마다 / 하루·한 주마다 / 끔 */
  private volPeakMode: VolPeakMode = 'wave';
  private volPeakPeriod: 'day' | 'week' = 'day';
  private sizing: SizingSettings = DEFAULT_SIZING;
  /** 종목별 작도 */
  private drawingsBySymbol: Record<string, Drawing[]> = {};
  private symbols: SymbolInfo[] = [];
  private tickSize = 0.01;
  private store = new CandleStore();
  private feed: FeedSnapshot = emptyFeed();
  private socketState: SocketState = 'idle';
  private scenario: Scenario | null = null;
  private loadError: string | null = null;
  private stopWatch: (() => void) | null = null;
  private seq = 0;
  private creating = false;
  private renderQueued = false;
  private toastTimer: number | null = null;
  private countdown: { text: string; remainingMs: number } | null = null;
  private lastCopied: string | null = null;
  /** 방금 복사한 주문표 칸 (표는 매번 새로 그려지므로 앱이 기억). 1.2초 동안 초록 체크 */
  private copied: { key: string; until: number } | null = null;
  /** 주문표가 마지막으로 그린 내용 (같으면 줄을 다시 만들지 않는다) */
  private sizingTableSig = '';
  private feeTier: FeeTier = DEFAULT_FEE_TIER;
  /** 되돌리기 알림 (마지막 지우기 하나만) */
  private undoAction: { run: () => void; timer: number } | null = null;
  /** SL·TP 선을 끄는 중이면 숫자 굴림 효과를 끈다 */
  private dragging = false;
  private undoFlip = false;
  private lastRolled: { id: string; rr: string; sumRr: string; profit: string } | null = null;
  private chart!: ChartView;
  private themeMode: ThemeMode = 'dark';
  private el!: ReturnType<App['buildDom']>;

  constructor(private readonly d: AppDeps) {}

  async start(): Promise<void> {
    this.settings = loadSettings(this.d.storage);
    this.sizing = loadSizing(this.d.storage);
    this.feeTier = this.loadFeeTier();
    this.drawingsBySymbol = loadDrawings(this.d.storage);
    this.stash = loadStash(this.d.storage);
    const saved = loadState(this.d.storage);
    // 계산기라 '종료된 시나리오'는 없다 (이전 버전에서 종료한 것은 버린다)
    this.scenario = saved?.scenario?.status === 'active' ? saved.scenario : null;
    this.ui = saved?.ui ? { ...saved.ui } : { ...DEFAULT_UI };
    // 이전 버전의 slTf는 '직전 마감 봉' 방식에서만 쓰였고 차트를 바꿀 때마다 자동으로 바뀌던 값이다.
    // 그 방식에서 사용자가 기본값과 다르게 고른 경우만 SL 기준으로 옮긴다 (스윙 SL이 갑자기 4시간봉이 되지 않게)
    if (this.ui.slTf !== undefined) {
      const { slTf, ...rest } = this.ui;
      this.ui = rest;
      if (this.ui.slBasis === undefined && this.settings.slMode === 'prevCandle' && slTf !== defaultSlTf(this.ui.timeframe)) {
        this.ui.slBasis = slTf;
      }
    }

    this.themeMode = this.loadTheme();
    this.setTheme(this.themeMode, false);
    this.el = this.buildDom();
    this.chart = new ChartView(this.el.chart, {
      onDrawingsChange: (list) => {
        const sym = this.ui.symbol;
        if (list.length) this.drawingsBySymbol[sym] = list;
        else delete this.drawingsBySymbol[sym];
        saveDrawings(this.d.storage, this.drawingsBySymbol);
      },
      onDrawState: (st) => this.renderDrawTools(st),
      onDrawingSelect: (d) => this.renderDrawEdit(d),
      onPullbackSignal: (sig) => this.notifyPullback(sig),
      onDrag: (which, price) => {
        this.dragging = true;
        if (!this.scenario) return;
        this.beginGesture();
        // 진입 선(노란 선)을 끌면 지정가 진입으로 (SL·TP는 그 자리 그대로, 손익비가 바뀐다)
        this.scenario = which === 'entry' ? setEntry(this.scenario, price) : setLevel(this.scenario, which, price);
        this.renderNow();
      },
      onDragEnd: () => {
        this.dragging = false;
        this.gesture = false;
        this.persist();
        this.renderNow(); // 끄는 동안 멈춰 둔 숫자 굴림을 손을 뗀 자리에서 한 번
      },
      onBoxMove: (bars, done) => {
        if (!this.scenario) return;
        if (!done) this.beginGesture();
        this.scenario = setBoxShift(this.scenario, bars);
        this.renderNow();
        if (done) {
          this.gesture = false;
          this.persist();
        }
      },
      // 자유 모드: 박스 통째로 위아래. 누른 순간의 진입·손절·목표에서 같은 만큼 옮긴다 (손익비 모양 그대로)
      onBoxPrice: (delta, done) => {
        const s0 = this.freeBase ?? this.scenario;
        if (!s0 || !this.scenario) return;
        if (!done) this.beginGesture();
        this.freeBase = s0;
        const t = s0.tickSize;
        let next = setEntry(this.scenario, snapToTick(s0.entry + delta, t));
        if (s0.applied.sl !== null) next = setLevel(next, 'sl', snapToTick(s0.applied.sl + delta, t));
        if (s0.applied.tp !== null) next = setLevel(next, 'tp', snapToTick(s0.applied.tp + delta, t));
        this.scenario = next;
        this.renderNow();
        if (done) {
          this.freeBase = null;
          this.gesture = false;
          this.persist();
        }
      },
      onPreset: (which, price) => {
        if (!this.scenario || which === 'entry') return; // 점선(1:2 등)은 SL·TP 자리만
        // 손절 후보 점선: 그 방식을 고른 것과 같다 (카드 누르기)
        const cand = which === 'sl' ? this.scenario.auto.candidates?.find((c) => c.price === price) : undefined;
        if (cand) return this.pickSlCandidate(cand.method);
        this.scenario = setLevel(this.scenario, which, price);
        this.persist();
        this.renderNow(true);
      },
      formatTime: (ms) => formatTime(ms),
    });
    this.chart.setDefaultDrawColor(this.loadDrawColor());
    this.placeControls();
    PHONE.addEventListener?.('change', () => this.placeControls());
    this.chart.onVolumePeakPeriod((p) => {
      this.volPeakPeriod = p;
      this.renderVolPeakBtn();
    });
    this.volPeakPeriod = this.chart.getVolumePeakPeriod();

    // 저널(다른 탭)에서 기록·청산·설정을 바꾸면 경고·리스크 조절을 바로 다시 / 날이 바뀌면 경고도 바뀌니 1분마다
    window.addEventListener('storage', (ev) => {
      if (ev.key === JOURNAL_KEY) this.journalChanged();
    });
    window.setInterval(() => this.renderJournal(), 60_000);
    this.setWatchOpen(this.loadWatchOpen(), false);
    try {
      this.split = parseSplit(this.d.storage.getItem(SPLIT_KEY));
    } catch {
      // 기본 1칸
    }
    // 다우 구조(추세 지속·추세전환 표시)는 다시 손볼 때까지 숨긴다 (2026-11-19 사용자). 저장된 값은 무시, 버튼도 안 붙임
    this.structureOn = DOW_HIDDEN ? false : this.loadStructureOn();
    this.applyPullback();
    this.volPeakMode = this.loadVolPeakMode();
    this.applyStructure();
    this.applyVolPeak();
    this.setTheme(this.themeMode, false); // 버튼 글자 (차트는 이미 이 테마 색으로 만들어짐)
    PHONE.addEventListener?.('change', () => {
      this.renderTopbar();
      this.setSplit(this.split.n, false); // 폰이 되면 1칸, 넓어지면 고른 칸 수로
    });
    window.setInterval(() => {
      this.renderStatus();
      this.renderCountdown();
    }, 500);
    await this.connect();
    // 처음 들어온 사람에게만 한 번 (차트가 그려진 뒤)
    if (!this.tourDone()) this.openTour();
  }

  private tourDone(): boolean {
    try {
      return this.d.storage.getItem(TOUR_KEY) === '1';
    } catch {
      return false;
    }
  }

  private openTour(): void {
    const e = this.el;
    const steps: TourStep[] = [
      {
        target: () => e.picker.root.closest('.field'),
        title: '종목 고르기',
        body: '누르면 전 종목이 거래대금 순으로 뜹니다. 위 탭으로 상승률·하락률 순으로 바꿀 수 있어요.',
      },
      {
        target: () => e.long.parentElement,
        title: 'LONG 또는 SHORT',
        body: '누르는 순간의 체결가가 진입가가 되고, 손절(SL)·목표(TP)를 자동으로 제안합니다.',
      },
      {
        // 폰에서는 주문 설정이 접혀 있어 그 버튼을 비춘다
        target: () => (e.sizing.bar.getClientRects().length ? e.sizing.bar : e.sizing.fold.getClientRects().length ? e.sizing.fold : e.moreBtn),
        title: '총 자산과 투입금',
        body: PHONE.matches
          ? '⋯ 를 누르면 총 자산과 이번에 넣을 돈(투입금, 또는 손절 시 잃을 자산 %), 분할 수·비중, SL 기준을 정할 수 있어요. 적으면 분할 주문표가 계산됩니다.'
          : '총 자산과 이번에 넣을 돈(투입금, 또는 손절 시 잃을 자산 %)을 적으면 분할 주문표가 계산됩니다. 분할 수·비중도 여기서 정합니다.',
      },
      {
        target: () => e.chart.closest('.chart-wrap'),
        title: '차트에서 고치기',
        body: '빨간 SL 선·초록 TP 선을 위아래로 끌어 옮깁니다. 박스 안의 1:x 칩을 누르면 그 손익비로 TP가 갑니다.',
      },
      {
        target: () => e.card.closest('.scenario'),
        title: '주문표 복사',
        body: '계산 결과와 분할 주문표가 여기에 나옵니다. 숫자를 누르면 복사되니 Bybit 주문창에 붙여 넣으세요.',
      },
    ];
    this.chart.clearSelection();
    e.tour.open(steps);
  }

  // ───────────── 데이터 ─────────────

  private async connect(): Promise<void> {
    this.stopWatch?.();
    this.stopWatch = null;
    this.provider = this.d.createProvider();
    this.symbols = [];
    this.loadError = null;
    this.renderTopbar();
    const seq = ++this.seq;
    try {
      const symbols = await this.provider.listSymbols();
      if (seq !== this.seq) return;
      this.symbols = symbols;
    } catch (e) {
      if (seq !== this.seq) return;
      this.loadError = `종목 목록을 불러오지 못했습니다 (${errText(e)}). 네트워크나 Bybit 접속을 확인한 뒤 새로고침하세요.`;
      this.renderAll();
      return;
    }
    if (!this.symbols.some((s) => s.symbol === this.ui.symbol)) this.ui.symbol = this.symbols[0]?.symbol ?? '';
    this.el.picker.setSymbols(this.symbols);
    this.el.flow.start(this.provider, this.symbols.map((s) => s.symbol));
    this.el.watch.setSymbols(this.symbols);
    this.el.symbolList.replaceChildren(...this.symbols.map((s) => h('option', { value: s.symbol.replace(/USDT$/, '') })));
    for (const p of this.viewPanes) p.setSymbols(this.symbols);
    this.setSplit(this.split.n, false);
    await this.loadMarket();
  }

  private async loadMarket(): Promise<void> {
    const seq = ++this.seq;
    this.stopWatch?.();
    this.stopWatch = null;
    this.store = new CandleStore();
    this.feed = emptyFeed();
    this.socketState = 'idle';
    this.loadError = null;
    const { symbol, timeframe } = this.ui;
    // 종목을 바꾸면 이전 종목의 계산은 지운다
    if (this.scenario && this.scenario.symbol !== symbol) this.scenario = null;
    this.tickSize = this.symbols.find((s) => s.symbol === symbol)?.tickSize ?? 0.01;
    this.chart.setPriceFormat(this.tickSize);
    this.chart.setCandles([], tfMs(timeframe), true);
    this.chart.setTool(null);
    this.chart.setDrawings(this.drawingsBySymbol[symbol] ?? []);
    this.persist();
    this.renderAll();

    try {
      const { candles } = await this.provider.fetchCandles(symbol, timeframe, CONFIG.historyLimit);
      if (seq !== this.seq) return;
      this.store.setAll(candles);
      this.chart.setCandles(this.store.all(), tfMs(timeframe), true);
    } catch (e) {
      if (seq !== this.seq) return;
      this.loadError = `캔들을 불러오지 못했습니다 (${errText(e)}).`;
    }
    this.stopWatch = this.provider.watch(symbol, timeframe, this.listener(seq, symbol, timeframe));
    this.renderAll();
  }

  private listener(seq: number, symbol: string, tf: Timeframe): FeedListener {
    const live = () => seq === this.seq;
    return {
      onCandle: (c) => {
        if (!live()) return;
        const kind = this.store.upsert(c);
        this.chart.upsertCandle(c, kind, this.store.all());
        // kline 값은 최신 체결보다 늦을 수 있으므로 진행 중 캔들에 최신 체결가를 다시 반영한다
        const lp = this.feed.lastPrice;
        if (!c.confirmed && lp && lp.time >= c.time) this.applyTradeToCandle(lp, tf);
      },
      onPrice: (t) => {
        if (!live()) return;
        if (!this.feed.lastPrice || t.time >= this.feed.lastPrice.time) {
          this.feed.lastPrice = t;
          this.applyTradeToCandle(t, tf);
          this.renderCountdown(); // 가격 라벨과 같은 순간에 색·위치를 맞춘다
          this.scheduleRender();
        }
      },
      onMessage: (ts, receivedAt) => {
        if (!live()) return;
        this.feed.lastMessageAt = receivedAt;
        if (ts !== null) this.feed.clock = { serverTs: ts, receivedAt };
      },
      onSocketState: (s) => {
        if (!live()) return;
        this.socketState = s;
        this.feed.socketOpen = s === 'open';
        this.renderStatus();
      },
      onReconnected: () => {
        if (!live()) return;
        void this.provider
          .fetchCandles(symbol, tf, CONFIG.historyLimit)
          .then(({ candles }) => {
            if (!live()) return;
            this.store.merge(candles);
            this.chart.setCandles(this.store.all(), tfMs(tf), false);
          })
          .catch((e) => this.toast(`재연결 후 캔들 보충 실패: ${errText(e)}`));
      },
    };
  }

  /** kline 푸시(1~60초 간격) 사이에도 마지막 캔들이 체결가를 따라가게 한다 */
  private applyTradeToCandle(t: PriceTick, tf: Timeframe): void {
    const r = applyTrade(this.store.last(), t, tf);
    if (!r) return;
    const kind = this.store.upsert(r.candle);
    this.chart.upsertCandle(r.candle, kind, this.store.all());
  }

  /** 가격축 카운트다운: 거래소 시각 기준으로 현재 캔들 마감까지 남은 시간 */
  private renderCountdown(): void {
    const last = this.store.last();
    const clock = this.feed.clock;
    if (!this.chart || !last || !clock) {
      this.countdown = null;
      this.chart?.setCountdown(null);
      return;
    }
    const serverNow = clock.serverTs + (this.d.now() - clock.receivedAt);
    const remainingMs = barRemainingMs(last.time, barEnd(this.ui.timeframe, last.time) - last.time, serverNow);
    this.countdown = { text: formatCountdown(remainingMs), remainingMs };
    this.chart.setCountdown({ text: this.countdown.text, price: last.close, up: last.close >= last.open });
  }

  private freshness(): Freshness {
    return evaluateFreshness(this.feed, this.d.now(), {
      staleAfterMs: this.settings.staleAfterSec * 1000,
      maxPriceAgeMs: this.settings.maxPriceAgeSec * 1000,
    });
  }

  // ───────────── 계산 ─────────────

  /** LONG/SHORT: 누를 때마다 그 순간 가격으로 새로 계산한다 (이전 계산은 대체) */
  private async onSide(side: Side): Promise<void> {
    if (this.creating) return;
    // 내 규칙 경고는 막지 않고 알려만 준다 (판단은 사용자)
    if (this.journalWarnings.length) this.toast(`⚠ ${this.journalWarnings.join(' · ')}`);
    // 클릭 순간의 최신 수신 가격을 가장 먼저 고정한다
    const cap = captureEntry(this.feed, this.d.now(), {
      staleAfterMs: this.settings.staleAfterSec * 1000,
      maxPriceAgeMs: this.settings.maxPriceAgeSec * 1000,
    });
    if (!cap.ok) {
      this.toast(`계산할 수 없습니다: ${cap.reason}`);
      return;
    }
    const { symbol, timeframe } = this.ui;
    const tickSize = this.tickSize;
    const settings = this.settings;

    this.creating = true;
    this.renderStatus();
    const auto = await this.analyzeAt(side, cap.price, cap.priceTime, settings);
    const created = createScenario({
      id: newId(),
      symbol,
      timeframe,
      side,
      entry: { price: cap.price, priceTime: cap.priceTime, source: cap.source, clickedAt: cap.clickedAt },
      tickSize,
      auto,
      settings,
    });
    // 박스는 진입 봉에서 몇 봉 오른쪽에서 시작해 최근 캔들을 가리지 않는다
    this.scenario = setBoxShift(created, settings.boxOffsetBars);
    this.moveHistory = [];
    this.showBoxHint();
    this.creating = false;
    this.persist();
    this.renderAll();
  }

  /**
   * 자동 SL·TP 계산. SL은 SL 기준 시간봉 캔들로 (차트와 같으면 차트 캔들, 다르면 그 시간봉을 받아서).
   * 기준 시각(priceTime) 이후 캔들은 분석에서 걸러진다.
   */
  private async analyzeAt(side: Side, entry: number, priceTime: number, settings: AnalysisSettings) {
    const { symbol, timeframe } = this.ui;
    const slTf = this.currentSlTf();
    const ltfCandles = this.store.all().slice();
    const provider = this.provider;
    let slCandles: Candle[] | null = ltfCandles;
    let error: string | null = null;
    if (slTf !== timeframe) {
      // 스윙(좌우 봉)·급격한 캔들(탐색 범위 + ATR)·최근 N봉에 충분한 개수
      const need = Math.max(settings.lookback + settings.atrPeriod, settings.slLowestBars, settings.swingBars * 2 + 1) + 50;
      try {
        slCandles = (await provider.fetchCandles(symbol, slTf, Math.min(CONFIG.historyLimit, need))).candles;
      } catch (e) {
        slCandles = null;
        error = errText(e);
      }
    }
    const auto = analyzeAutoLevels({
      side,
      entry,
      cutoff: priceTime,
      tickSize: this.tickSize,
      ltf: { timeframe, candles: ltfCandles },
      slTf: slCandles ? { timeframe: slTf, candles: slCandles } : null,
      settings,
    });
    if (!slCandles) {
      // 받지 못했으면 차트 시간봉으로 대신 계산하지 않는다 (고른 시간봉과 다른 SL이 나오지 않게)
      auto.sl = {
        ...auto.sl,
        price: null,
        status: 'unavailable',
        candle: null,
        candidatePrice: null,
        timeframe: slTf,
        reason: `유효한 자동 SL 없음: SL 기준 시간봉(${tfName(slTf)}) 데이터 조회 실패 (${error})`,
      };
      auto.tp = { price: null, candidatePrice: null, status: 'unavailable', reason: '유효한 자동 TP 없음: 자동 SL이 없어 기본 손익비 자리를 정할 수 없음', rr: settings.defaultRR };
      auto.candidates = [];
    }
    return auto;
  }

  /** SL 기준 시간봉: 사용자가 고른 값, 없으면 기본값 (차트 시간봉, '직전 마감 봉' 방식은 한 단계 위) */
  private currentSlTf(): Timeframe {
    return this.ui.slBasis ?? this.defaultSlBasis();
  }

  private defaultSlBasis(): Timeframe {
    return this.settings.slMode === 'prevCandle' ? defaultSlTf(this.ui.timeframe) : this.ui.timeframe;
  }

  /**
   * 손절 후보 카드·차트 점선을 눌렀을 때: 그 방식의 후보를 자동 SL로 (직접 옮긴 SL이어도 — 사용자가 고른 것).
   * TP는 자동이면 그 SL의 기본 손익비 자리로. 고른 방식은 설정에 저장해 다음 계산에도 쓴다.
   * SL 시간봉은 그대로 둔다 (방식마다 기본 시간봉이 달라도 지금 보이는 후보가 바뀌지 않게)
   */
  private pickSlCandidate(mode: SlMode): void {
    const s = this.scenario;
    if (!s || s.status !== 'active') return;
    const auto = pickCandidate(s.auto, mode, s.side, s.capturedEntry ?? s.entry, s.tickSize, this.settings.defaultRR);
    if (!auto || auto.sl.price === null) {
      this.toast(auto?.sl.reason?.replace('유효한 자동 SL 없음: ', '이 방식은 지금 손절 자리가 없어요: ') ?? '이 계산은 후보가 없어요. LONG/SHORT를 다시 누르세요.');
      return;
    }
    const slTf = this.currentSlTf();
    this.settings = sanitizeSettings({ ...this.settings, slMode: mode });
    saveSettings(this.d.storage, this.settings);
    this.ui.slBasis = slTf === this.defaultSlBasis() ? undefined : slTf;
    this.scenario = {
      ...s,
      auto,
      settings: this.settings,
      applied: { sl: auto.sl.price, tp: s.source.tp === 'auto' ? auto.tp.price : s.applied.tp },
      source: { ...s.source, sl: 'auto' },
    };
    this.persist();
    this.renderSettings();
    this.renderTopbar();
    this.renderNow(true);
  }

  /** 상단 'SL 기준'을 바꾸면 지금 계산의 자동 SL을 같은 엔트리·같은 시각 기준으로 다시 계산한다 */
  private async onSlBasisChange(tf: Timeframe): Promise<void> {
    this.ui.slBasis = tf === this.defaultSlBasis() ? undefined : tf;
    this.persist();
    this.renderTopbar();
    await this.recalcAuto();
  }

  /**
   * 지금 계산의 자동 SL·TP를 같은 엔트리·같은 시각 기준으로 다시 계산 (SL 기준·자동 제안 설정을 바꿨을 때).
   * 직접 고친 SL·TP는 그대로 두고 알린다.
   */
  private async recalcAuto(): Promise<void> {
    const s = this.scenario;
    if (!s || s.status !== 'active' || s.symbol !== this.ui.symbol) return;
    const settings = this.settings;
    const auto = await this.analyzeAt(s.side, s.capturedEntry ?? s.entry, s.priceTime, settings);
    if (this.scenario?.id !== s.id) return; // 그 사이 새로 계산했으면 버린다
    this.scenario = replaceAuto(this.scenario, auto, settings);
    if (s.source.sl === 'manual') this.toast("SL을 직접 바꿔 둔 상태라 그대로 둡니다. 새 자동 SL을 쓰려면 '자동값으로 되돌리기'를 누르세요.");
    this.persist();
    this.renderNow(true);
  }

  private clearCalc(): void {
    const prev = this.scenario;
    this.scenario = null;
    this.persist();
    this.renderAll();
    if (prev) {
      this.offerUndo('계산을 지웠습니다', () => {
        if (prev.symbol !== this.ui.symbol) return this.toast('종목이 바뀌어 되돌릴 수 없습니다.');
        this.scenario = prev;
        this.persist();
        this.renderAll();
      });
    }
  }

  /**
   * 손익비·주문표 손익비·목표 시 수익이 바뀌면 숫자가 아래에서 굴러 올라온다.
   * SL·TP 선을 끄는 중(계속 바뀜)이나 손익비를 직접 치는 중에는 하지 않는다. 시세가 움직여도 이 값들은 안 바뀐다
   */
  private rollChanged(id: string, rr: string): void {
    const z = this.el.sizing.sum;
    const now = { id, rr, sumRr: z.rr.textContent ?? '', profit: z.profit.textContent ?? '' };
    // 끄는 동안에는 기준값을 그대로 두어, 손을 떼면 끌기 전과 비교해 한 번만 굴린다
    if (this.dragging) return;
    const prev = this.lastRolled;
    this.lastRolled = now;
    if (!prev) return;
    // 같은 이름의 애니메이션은 다시 돌지 않으므로, 칸마다 지금과 다른 이름으로 바꿔 단다
    const roll = (el: HTMLElement, changed: boolean) => {
      if (!changed) return;
      const next = el.classList.contains('roll-a') ? 'roll-b' : 'roll-a';
      el.classList.remove('roll-a', 'roll-b');
      el.classList.add(next);
    };
    const fresh = prev.id !== id;
    roll(this.el.rr, (fresh || prev.rr !== rr) && document.activeElement !== this.el.rrInput);
    roll(z.rr, fresh || prev.sumRr !== now.sumRr);
    roll(z.profit, fresh || prev.profit !== now.profit);
  }

  /** 작도 지우기(하나·전부)를 되돌릴 수 있게: 지우기 전 목록을 기억 */
  private deleteDrawingWithUndo(): boolean {
    const sym = this.ui.symbol;
    const prev = [...(this.drawingsBySymbol[sym] ?? [])];
    if (!this.chart.deleteSelectedDrawing()) return false;
    this.offerUndo('작도를 지웠습니다', () => this.restoreDrawings(sym, prev));
    return true;
  }

  private restoreDrawings(sym: string, list: Drawing[]): void {
    this.drawingsBySymbol[sym] = list;
    saveDrawings(this.d.storage, this.drawingsBySymbol);
    if (sym === this.ui.symbol) this.chart.setDrawings(list);
  }

  /** 지운 직후 5초 동안 '되돌리기' (Ctrl+Z도). 새로 지우면 앞의 것은 되돌릴 수 없다 */
  private offerUndo(message: string, run: () => void, journalLink = false): void {
    const u = this.el.undo;
    show(u.link, journalLink);
    if (this.undoAction) window.clearTimeout(this.undoAction.timer);
    show(this.el.toast, false);
    setText(u.text, message);
    // 줄어드는 막대 애니메이션을 처음부터 (두 이름을 번갈아 써서 다시 시작)
    this.undoFlip = !this.undoFlip;
    u.bar.className = `undo-progress ${this.undoFlip ? 'run-a' : 'run-b'}`;
    show(u.root, true);
    const timer = window.setTimeout(() => this.closeUndo(), 5_000);
    this.undoAction = { run, timer };
  }

  private closeUndo(): void {
    if (this.undoAction) window.clearTimeout(this.undoAction.timer);
    this.undoAction = null;
    show(this.el.undo.root, false);
  }

  private runUndo(): void {
    const a = this.undoAction;
    this.closeUndo();
    a?.run();
  }

  private applyInput(which: 'entry' | 'sl' | 'tp', raw: string): void {
    if (!this.scenario) return;
    const text = raw.trim().replace(/,/g, '');
    if (text === '') {
      if (which === 'entry') {
        this.renderNow(true);
        return;
      }
      this.scenario = setLevel(this.scenario, which, null);
    } else {
      const v = Number(text);
      if (!Number.isFinite(v) || v <= 0) {
        this.toast('가격은 0보다 큰 숫자로 입력하세요.');
        this.renderNow(true);
        return;
      }
      this.scenario = which === 'entry' ? setEntry(this.scenario, v) : setLevel(this.scenario, which, v);
    }
    this.persist();
    this.renderNow(true);
  }

  /** 손익비 입력 → TP = 진입 ± 손익비 × 손절폭 (사용자가 직접 정하는 TP. 자동 제안은 역산하지 않는다) */
  private applyRR(raw: string): void {
    const s = this.scenario;
    if (!s) return;
    const rr = parseRR(raw);
    if (rr === null) {
      this.toast('손익비는 0보다 큰 숫자로 입력하세요 (예: 1.5).');
      this.renderNow(true);
      return;
    }
    const tp = tpForRR(s.side, s.entry, s.applied.sl, rr, s.tickSize);
    if (tp === null) {
      this.toast(`손익비로 TP를 정하려면 SL을 진입가 ${s.side === 'LONG' ? '아래' : '위'}에 먼저 두세요.`);
      this.renderNow(true);
      return;
    }
    this.scenario = setLevel(s, 'tp', tp);
    this.persist();
    this.renderNow(true);
  }

  private persist(): void {
    saveState(this.d.storage, { version: 1, scenario: this.scenario, ui: this.ui });
  }

  private metricsFor(s: Scenario): Metrics {
    return computeMetrics({ side: s.side, entry: s.entry, sl: s.applied.sl, tp: s.applied.tp, current: null, tickSize: s.tickSize });
  }

  /** 주문표 숫자 복사 (Bybit 주문창에 붙여 넣기) */
  private copy(value: string, key?: string): void {
    this.lastCopied = value;
    // 성공은 누른 칸에 초록 체크로 (아래 알림 없음)
    const done = () => {
      if (!key) return this.toast(`복사했습니다: ${value}`);
      this.copied = { key, until: Date.now() + 1200 };
      this.renderNow();
      window.setTimeout(() => this.renderNow(), 1250);
    };
    const fallback = () => {
      const ta = h('textarea', {}) as HTMLTextAreaElement;
      ta.value = value;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      try {
        document.execCommand('copy');
        done();
      } catch {
        this.toast(`복사하지 못했습니다. 직접 입력하세요: ${value}`);
      }
      ta.remove();
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(value).then(done, fallback);
    else fallback();
  }

  // ───────────── 화면 ─────────────

  private buildDom() {
    const root = this.d.root;
    const sel = (testid: string) => h('select', { 'data-testid': testid });
    const picker = new SymbolPicker(
      (symbol) => {
        this.ui.symbol = symbol;
        void this.loadMarket();
      },
      (query) => this.toast(`'${query}'에 맞는 Bybit USDT 무기한 종목이 없습니다.`),
      () => this.provider.fetchTickers(),
    );
    const tf = sel('tf');
    tf.append(...TIMEFRAMES.map((t) => h('option', { value: t }, tfName(t))));
    const sltf = sel('sltf');
    const long = h('button', { class: 'side long', 'data-testid': 'btn-long', type: 'button' }, 'LONG');
    const short = h('button', { class: 'side short', 'data-testid': 'btn-short', type: 'button' }, 'SHORT');
    const status = h('span', { class: 'pill', 'data-testid': 'feed-status', 'data-state': 'connecting' }, '연결 중');
    const statusReason = h('span', { class: 'status-reason' });
    // 다크/라이트 전환 (누르면 반대 테마로). 폰에서는 아이콘만
    const themeBtn = h('button', { type: 'button', class: 'theme-toggle', 'data-testid': 'theme-toggle' });
    themeBtn.addEventListener('click', () => this.switchTheme(themeBtn));
    // 다우 이론 구조 켜기/끄기 — 차트 범례(이동평균 아래)에 붙인다. 차트 표시라 차트 위에 있는 게 맞다
    const structBtn = h(
      'button',
      { type: 'button', class: 'struct-toggle', 'data-testid': 'structure-toggle', title: '다우 이론: 추세 지속(직전 고점·저점을 같은 방향으로 넘음)·추세전환(강하게 반대로 깸) · 스윙 5봉' },
      h('span', { class: 'dot', 'aria-hidden': 'true' }),
      '다우 구조',
    );
    structBtn.addEventListener('click', () => this.toggleStructure());
    // 하루(넓게 보면 한 주) 중 거래대금이 가장 큰 캔들에 「🔥 $35.2M」 (2026-11-11). 지금 기준을 버튼에 적는다
    const volPeakPeriod = h('span', { class: 'volpeak-period', 'data-testid': 'volpeak-period' }, ' · 파동');
    const volPeakBtn = h(
      'button',
      { type: 'button', class: 'struct-toggle', 'data-testid': 'volpeak-toggle', title: '거래대금이 가장 큰 캔들과 그 금액(USDT) · 누를 때마다 기준이 바뀜: 파동(고점↔저점 한 구간)마다 → 하루마다(넓게 보면 한 주) → 끔 · 이름표를 누르면 고점·저점 선 · Bybit 선물 기준 · 하루 기준은 일봉 이상에서 숨김' },
      h('span', { class: 'dot', 'aria-hidden': 'true' }),
      '거래 터진 곳',
      volPeakPeriod,
    );
    volPeakBtn.addEventListener('click', () => this.toggleVolPeak());
    // 눌림 알림 (2026-11-18): MA20 전환 → 하이킨아시 파동 3+ → 반대 파동 3+ → 다시 원래 방향 봉에 테두리 + 윈도우 알림.
    // 버튼 하나로 끔(흰 테두리) → 매수(초록) → 매도(빨강) → 끔 (사용자 요청: 단방향 거래만)
    const pullbackLabel = h('span', { 'data-testid': 'pullback-label' }, '변곡?');
    const pullbackBtn = h(
      'button',
      { type: 'button', class: 'struct-toggle pb-toggle', 'data-testid': 'pullback-toggle', 'data-mode': 'off', title: '변곡? (추정) 알림 · 누를 때마다 끔 → 매수 → 매도 · MA20 전환 → 하이킨아시 파동 3개+ → 반대 파동 3개+ → 다시 원래 방향 봉이면 표시와 윈도우 알림 · 마감된 봉 기준 · 1RC 탭이 열려 있을 때만' },
      h('span', { class: 'dot', 'aria-hidden': 'true' }),
      pullbackLabel,
    );
    pullbackBtn.addEventListener('click', () => this.togglePullback());

    // 사용 안내 다시 보기 (처음 한 번은 저절로 뜬다)
    const tourBtn = h(
      'button',
      { type: 'button', class: 'tour-open', 'data-testid': 'tour-open', title: '사용 안내 다시 보기', 'aria-label': '사용 안내 다시 보기' },
      h('span', { class: 'icon', 'aria-hidden': 'true' }, '?'),
      h('span', { class: 'label' }, '안내'),
    );
    tourBtn.addEventListener('click', () => this.openTour());
    const tour = new Tour(() => {
      try {
        this.d.storage.setItem(TOUR_KEY, '1');
      } catch {
        // 저장 못 하면 다음에 또 뜬다
      }
    });

    // 우측 위 5분 순위판: 줄을 누르면 그 종목으로 (종목 칸에서 고른 것과 같다)
    const flow = new FlowBoard((symbol) => {
      if (symbol === this.ui.symbol) return;
      this.ui.symbol = symbol;
      void this.loadMarket();
    });
    // 종목 리스트: 줄을 누르면 그 종목으로. 폰에서는 화면을 덮는 목록이라 고르면 닫는다
    const watch = new WatchList(this.d.storage, () => this.provider.fetchTickers(), (symbol) => {
      if (NARROW.matches) this.setWatchOpen(false);
      if (symbol === this.ui.symbol) return;
      this.ui.symbol = symbol;
      void this.loadMarket();
    }, () => this.setWatchOpen(false), () => loadCoinMeta(this.d.storage));
    // 페이지 메뉴 (2026-11-11): PC 왼쪽 세로 줄 · 폰 아래 탭바
    const nav = siteNav('chart');
    const watchBtn = h(
      'button',
      { type: 'button', class: 'theme-toggle watch-toggle', 'data-testid': 'watch-toggle', title: '종목 리스트 열기·닫기' },
      h('span', { class: 'icon', 'aria-hidden': 'true' }, '☰'),
      h('span', { class: 'label' }, '종목'),
    );
    watchBtn.addEventListener('click', () => this.setWatchOpen(!this.watchOpen));
    const field = (label: string, control: HTMLElement) => h('label', { class: 'field' }, h('span', {}, label), control);
    const sizing = this.buildSizing(field);
    // 폰 (2026-11-15 「차트 우선」): 위는 종목 한 줄 + 시간봉 칩 한 줄. 나머지(시간봉 전체·SL 기준·주문 설정·
    // 안내·테마·차트 표시 켜고 끄기)는 ⋯ 안으로. PC에서는 셋 다 숨김
    const moreBtn = h('button', { type: 'button', class: 'more-toggle', 'data-testid': 'more-toggle', 'aria-expanded': 'false', 'aria-label': '설정 더 보기' }, '⋯');
    const morePanel = h('div', { class: 'more-panel', 'data-testid': 'more-panel' });
    const tfChips = h('div', { class: 'tf-chips', role: 'group', 'aria-label': '시간봉', 'data-testid': 'tf-chips' });
    tfChips.addEventListener('click', (ev) => {
      const b = (ev.target as Element).closest<HTMLButtonElement>('button[data-tf]');
      if (!b || b.dataset.tf === tf.value) return;
      tf.value = b.dataset.tf!;
      tf.dispatchEvent(new Event('change'));
    });
    const topbar = h(
      'header',
      { class: 'topbar' },
      // 1RC = 1R calc · 1-click risk calc. 로고는 탭 아이콘과 같은 그림 (손익비 박스 위의 '1')
      h(
        'a',
        { class: 'brand', href: '/', 'data-testid': 'brand', title: '1RC — Crypto Risk Calculator · 차트 화면으로' },
        h('img', { class: 'brand-mark', src: '/favicon.svg', alt: '', width: '22', height: '22' }),
        h('span', { class: 'brand-text' }, h('b', { class: 'brand-name' }, h('span', { class: 'brand-one' }, '1'), 'RC'), h('small', { class: 'brand-sub' }, 'crypto risk calc')),
      ),
      field('종목', picker.root),
      field('차트', tf),
      field('SL 기준', sltf),
      h('div', { class: 'sides' }, long, short),
      h('div', { class: 'status' }, status, statusReason, watchBtn),
      sizing.fold,
      sizing.bar,
      flow.root,
      moreBtn,
      tfChips,
      morePanel,
    );
    // 「종목 · 차트 · SL 기준」 칸을 폰 CSS에서 따로 놓으려고 이름을 붙인다
    picker.root.closest('.field')?.classList.add('field-symbol');
    tf.closest('.field')?.classList.add('field-tf');
    sltf.closest('.field')?.classList.add('field-sltf');
    moreBtn.addEventListener('click', () => this.setMoreOpen(topbar.dataset.more !== 'open'));

    const loadError = h('div', { class: 'banner error', 'data-testid': 'load-error', hidden: true });

    const chart = h('div', { class: 'chart', 'data-testid': 'chart' });

    // 패널: 계산기 (진입·손절·목표 → 손익비 → 분할 주문표)
    const empty = h(
      'div',
      { class: 'empty' },
      h('p', {}, 'LONG 또는 SHORT를 누르면 그 순간 가격을 진입가로 잡고, 가격 구조로 SL·TP를 제안해 손익비와 분할 주문표를 바로 계산합니다.'),
      h('p', { class: 'muted' }, '가격은 차트에서 끌거나 아래 칸에 입력해 고칩니다. 다시 누르면 그 순간 가격으로 새로 계산합니다.'),
    );
    const sideChip = h('span', { class: 'side-chip' });
    const title = h('span', { class: 'scenario-title' });
    const del = h('button', { type: 'button', class: 'link', 'data-testid': 'btn-clear' }, '지우기');
    const times = h('p', { class: 'muted small', 'data-testid': 'entry-time' });
    const planOld = h('p', { class: 'plan-old small', 'data-testid': 'plan-old', role: 'status', hidden: true });
    // 손익비는 결과이자 입력: 고치면 TP가 그 손익비 자리로 간다
    const rrInput = h('input', {
      class: 'rr num', 'data-testid': 'rr-input', inputmode: 'decimal', autocomplete: 'off', placeholder: '—', 'aria-label': '손익비 1:X 의 X',
    });
    const rr = h(
      'label',
      { class: 'rr-edit', 'data-testid': 'rr-edit', title: '숫자를 고치면 TP가 그 손익비로 움직입니다' },
      h('span', { class: 'rr num rr-head' }, '1:'),
      rrInput,
      h('span', { class: 'edit-icon', 'aria-hidden': 'true' }, '✎'),
    );
    rrInput.addEventListener('input', () => (rrInput.style.width = `${Math.max(2, rrInput.value.length) + 0.4}ch`));
    rrInput.addEventListener('change', () => this.applyRR(rrInput.value));
    rrInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') rrInput.blur();
      if (e.key === 'Escape') {
        rrInput.blur();
        this.renderNow(true);
      }
    });
    const rrLabel = h('span', { class: 'muted' }, '손익비');
    const reasons = h('ul', { class: 'reasons', 'data-testid': 'reasons' });
    const priceRow = (which: 'entry' | 'sl' | 'tp', name: string) => {
      const input = h('input', {
        'data-testid': `${which}-input`, inputmode: 'decimal', autocomplete: 'off', 'aria-label': `${name} 가격`,
      });
      const pct = h('span', { class: 'num pct', 'data-testid': `${which}-pct` });
      const badge = h('span', { class: 'source-badge', 'data-testid': `${which}-source` });
      input.addEventListener('change', () => this.applyInput(which, input.value));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
        if (e.key === 'Escape') {
          input.blur();
          this.renderNow(true);
        }
      });
      // 이름(+ 시장가·자동·수동) | % | 가격 입력 (오른쪽 정렬)
      const row = h('div', { class: `price-row ${which}` }, h('span', { class: 'price-label' }, h('span', { class: 'price-name' }, name), badge), pct, input);
      return { row, input, pct, badge };
    };
    const entry = priceRow('entry', '진입');
    const sl = priceRow('sl', '손절');
    // 스탑 털림 방지(설정 이름 slBufferPct): 손절 줄 바로 아래. 꼬리 끝에서 바깥으로 몇 % 더 둘지 (칩 또는 직접 입력)
    const bufferInput = h('input', {
      class: 'num', 'data-testid': 'sl-buffer', inputmode: 'decimal', autocomplete: 'off', 'aria-label': '스탑 털림 방지 % (꼬리 끝 바깥으로)',
    });
    const bufferChips = SL_BUFFER_CHIPS.map((v) => {
      const b = h('button', { type: 'button', class: 'buffer-chip num', 'data-testid': 'sl-buffer-chip', 'data-pct': String(v), 'aria-pressed': 'false' }, `${v}%`);
      b.addEventListener('click', () => void this.setSlBuffer(v));
      return b;
    });
    const bufferNote = h('span', { class: 'buffer-note', 'data-testid': 'sl-buffer-note' });
    // 가격 줄과 같은 칸 나눔: 윗줄 이름 | 설명, 아랫줄 빠른 선택 칩 | 입력 % (가격 줄의 % 자리), 그 아래 안내
    const bufferRow = h(
      'div',
      { class: 'buffer-row', 'data-testid': 'sl-buffer-row', title: '자동 SL을 꼬리 끝(롱은 저가, 숏은 고가)에서 바깥으로 이만큼 더 둡니다' },
      h('span', { class: 'buffer-name' }, icon('shield', 'buffer-icon'), '스탑 털림 방지'),
      h('span', { class: 'buffer-hint' }, '꼬리 끝 바깥으로'),
      h('div', { class: 'buffer-chips', role: 'group', 'aria-label': '스탑 털림 방지 빠른 선택' }, ...bufferChips),
      h('label', { class: 'buffer-input' }, bufferInput, h('span', { class: 'buffer-unit' }, '%')),
      bufferNote,
    );
    bufferInput.addEventListener('change', () => {
      const v = Number(bufferInput.value.replace('%', '').replace(',', '.').trim());
      if (bufferInput.value.trim() === '' || !Number.isFinite(v)) {
        this.toast(`스탑 털림 방지는 ${SL_BUFFER_PCT_RANGE[0]}~${SL_BUFFER_PCT_RANGE[1]} 사이 숫자로 적으세요 (예: 0.5).`);
        bufferInput.value = String(this.settings.slBufferPct);
        return;
      }
      void this.setSlBuffer(v);
    });
    bufferInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') bufferInput.blur();
      if (e.key === 'Escape') {
        bufferInput.value = String(this.settings.slBufferPct);
        bufferInput.blur();
      }
    });
    const tp = priceRow('tp', '목표');
    // 손절 자리 고르기 카드 (손절 줄 바로 아래)
    const slPick = slPickView((m) => this.pickSlCandidate(m), (tf) => void this.onSlBasisChange(tf));
    // 자동 제안 근거는 카드로 늘 보이지 않고 '자동' 표시에 마우스를 올리면 (title).
    // 자동 SL을 못 정했을 때만 그 이유를 손절 줄 아래에 노랗게 보여 준다
    const slWhy = h('p', { class: 'sl-warning', 'data-testid': 'sl-rationale', hidden: true });
    const restore = h('button', { type: 'button', 'data-testid': 'btn-restore' }, '자동값으로 되돌리기');
    // 손익비 빠른 선택: 누르면 TP가 그 손익비 자리로 (차트의 1:x 칩과 같은 동작)
    // 칩 아래 금액 = 분할 전부 체결 후 그 손익비 자리(TP)에서의 수익. 운영자산을 넣었을 때만
    const rrChips = RR_CHIPS.map((v) => {
      const b = h(
        'button',
        { type: 'button', class: 'rr-chip num', 'data-testid': 'rr-chip', 'data-rr': String(v), 'aria-pressed': 'false' },
        h('span', { class: 'rr-chip-ratio' }, `1:${v}`),
        h('span', { class: 'rr-chip-profit', 'data-testid': 'rr-chip-profit' }),
      );
      b.addEventListener('click', () => this.applyRR(String(v)));
      return b;
    });
    // 지금 목표가 (손익비 카드 머리의 초록 알약)
    const rrTp = h('span', { class: 'tag profit num', 'data-testid': 'rr-tp', title: '지금 목표가 (TP)' });
    const rrProfitNote = h('p', { class: 'rr-profit-note', 'data-testid': 'rr-profit-note', hidden: true }, '칩 아래 = 분할 전부 체결 후 그 자리 수익 (USDT)');
    // 가상 진입: 계산 칸 맨 아래에 붙어 있는 「롱/숏 진입 기록」 한 번 → 매매일지 「진행 중」 + 자동 추적
    // (2026-11-12: 차트 박스 위에 떠 있던 것을 늘 같은 자리로 — PC는 패널 아래, 폰은 LONG/SHORT 바로 위)
    const journalForm = new EntryButton(
      this.d.storage,
      () => {
        const sc = this.scenario;
        if (!sc) return null;
        const plan = this.sizingPlan(sc).plan;
        const cap = this.sizing.capital;
        return {
          scenario: sc,
          qty: plan ? plan.totalQty : null,
          riskUsdt: plan ? plan.lossAtSl : null,
          riskPct: plan && cap ? (plan.lossAtSl / cap) * 100 : null,
          feeRate: FEE_RATES[this.feeTier].taker,
        };
      },
      () => this.renderJournal(),
      (msg) => this.toast(msg),
      (message, run) => this.offerUndo(message, run, true),
    );
    // 패널은 카드 묶음: 가격 / 손익비 / 분할 진입 / 리스크 / 근거
    const card = h(
      'div',
      { class: 'card', hidden: true },
      h('div', { class: 'card-head' }, sideChip, title, del),
      h(
        'div',
        { class: 'panel-card levels', 'data-testid': 'group-levels' },
        cardHead('levels', '진입 / 손절 / 목표'),
        h('div', { class: 'prices' }, entry.row, sl.row, slPick.el, slWhy, bufferRow, tp.row),
        times,
        planOld,
      ),
      h(
        'div',
        { class: 'panel-card rr-group', 'data-testid': 'group-rr' },
        cardHead('target', '목표가 & 손익비', rrTp),
        h('div', { class: 'rr-row' }, rrLabel, rr),
        h('div', { class: 'rr-chips', 'data-testid': 'rr-chips', role: 'group', 'aria-label': '손익비 빠른 선택' }, ...rrChips),
        rrProfitNote,
        h('p', { class: 'rr-hint', 'data-testid': 'rr-hint' }, '✎ 숫자를 고치거나 1:x 칩을 누르면 TP 이동'),
      ),
      reasons,
      sizing.box,
      sizing.riskCard,
      h('div', { class: 'actions' }, restore),
      h('p', { class: 'note' }, '가격 기준 계산입니다. 수수료·슬리피지·펀딩비는 반영하지 않았습니다. 주문은 Bybit에서 직접 넣습니다.'),
    );

    const settingsInputs = new Map<keyof AnalysisSettings, HTMLInputElement | HTMLSelectElement>();
    const settingRows = new Map<keyof AnalysisSettings, { row: HTMLElement; modes?: SlMode[] }>();
    const buildRows = (fields: SettingField[]) =>
      fields.map((f) => {
        const control = f.options
          ? (() => {
              const sel = h('select', { 'data-testid': `setting-${f.key}` });
              sel.append(...f.options.map(([v, label]) => h('option', { value: v }, label)));
              return sel;
            })()
          : h('input', { type: 'number', step: f.step ?? '1', inputmode: 'decimal', 'data-testid': `setting-${f.key}` });
        control.addEventListener('change', () => void this.applySettings(f.key));
        settingsInputs.set(f.key, control);
        const name = h('span', { class: 'setting-name' }, f.label);
        const row = h('label', { class: 'setting', 'data-key': f.key }, h('span', {}, name, f.hint ? h('small', {}, f.hint) : ''), control);
        settingRows.set(f.key, { row, modes: f.modes });
        return row;
      });
    const modeHelp = h('p', { class: 'setting-help', 'data-testid': 'setting-mode-help' });
    const coreRows = buildRows(CORE_SETTINGS);
    const settingsBody = h('div', { class: 'settings-grid' }, coreRows[0], modeHelp, ...coreRows.slice(1));
    const advanced = h(
      'details',
      { class: 'settings-advanced', 'data-testid': 'settings-advanced' },
      h('summary', {}, '고급'),
      h('div', { class: 'settings-grid' }, ...buildRows(ADVANCED_SETTINGS)),
    );
    const resetSettings = h('button', { type: 'button', class: 'link' }, '기본값으로 되돌리기');
    const settingsSummaryEl = h('span', { class: 'settings-summary', 'data-testid': 'settings-summary' });
    const settings = h(
      'details',
      { class: 'settings' },
      h('summary', {}, h('span', {}, '⚙ 세부 설정'), settingsSummaryEl),
      settingsBody,
      advanced,
      h('p', { class: 'muted small' }, '바꾸면 바로 다시 계산 (직접 고친 값은 유지)'),
      resetSettings,
    );

    // 진입 전 경고 (저널의 하루 운영 규칙·손실 한도) — 들어가기 전에 보이게 패널 맨 위
    const journalWarn = h('div', { class: 'journal-warn', role: 'status', 'data-testid': 'journal-warn', hidden: true });
    const panel = h('aside', { class: 'panel' }, journalWarn, h('section', { class: 'scenario' }, empty, card, journalForm.root), settings);
    const tools = this.buildDrawTools();
    const chartWrap = h('section', { class: 'chart-wrap', 'data-tools': tools.open ? 'open' : 'closed' }, tools.bar, chart, tools.hint, tools.edit.bar);
    tools.toggle.addEventListener('click', () => {
      const open = chartWrap.dataset.tools !== 'open';
      chartWrap.dataset.tools = open ? 'open' : 'closed';
      tools.toggle.textContent = open ? '‹' : '›';
      tools.toggle.title = open ? '작도 도구 접기' : '작도 도구 열기 (추세선·수평선·수직선·평행 채널·피보나치·% 자)';
      try {
        this.d.storage.setItem(DRAW_TOOLS_KEY, open ? 'open' : 'closed');
      } catch {
        // 무시
      }
      if (!open) this.chart.setTool(null);
    });
    // 종목 리스트 접기·펼치기 손잡이: 차트 오른쪽 가장자리 (열림 ›, 닫힘 ‹ 종목). 좁은 화면은 위쪽 「☰ 종목」 버튼만
    const watchHandle = h(
      'button',
      { type: 'button', class: 'watch-handle', 'data-testid': 'watch-handle' },
      h('span', { class: 'watch-handle-arrow', 'aria-hidden': 'true' }),
      h('span', { class: 'watch-handle-label' }, '종목'),
    );
    watchHandle.addEventListener('click', () => this.setWatchOpen(!this.watchOpen));
    chartWrap.append(watchHandle);
    // 화면 분할: 차트 위 줄 오른쪽 (웨돔처럼). 첫 칸 = 계산기 칸, 나머지는 보기 칸
    const splitBtns = new Map<SplitCount, HTMLButtonElement>();
    const splitGroup = h('div', { class: 'split-group', role: 'group', 'aria-label': '화면 분할' }, h('span', { class: 'split-label' }, '화면 분할'));
    for (const n of SPLITS) {
      const b = h('button', { type: 'button', class: 'split-btn', 'data-n': String(n), 'data-testid': `split-${n}`, title: `${n}칸`, 'aria-label': `화면 ${n}칸` }, h('span', { class: `split-icon split-icon-${n}`, 'aria-hidden': 'true' }));
      b.addEventListener('click', () => this.setSplit(n));
      splitBtns.set(n, b);
      splitGroup.append(b);
    }
    // 칸을 나누면 왼쪽에 「계산기 칸」이 어느 것인지 (노란 테두리 칸)
    const mainLabel = h('span', { class: 'chart-head-main', 'data-testid': 'split-main-label' });
    // 「안내」·「라이트」는 자주 안 누르니 차트 위 줄 오른쪽 끝으로 (2026-11-06: 위쪽 줄은 거래에 쓰는 것만)
    const chartHeadTools = h('div', { class: 'chart-head-tools' }, tourBtn, themeBtn);
    const chartHead = h('div', { class: 'chart-head' }, mainLabel, splitGroup, chartHeadTools);
    // 차트만 크게 (2026-11-15): ⤢ 를 누르면 차트가 화면 전체, 다시 누르면(또는 Esc) 원래대로
    const fullBtn = h('button', { type: 'button', class: 'chart-full-btn', 'data-testid': 'chart-full', 'aria-pressed': 'false', 'aria-label': '차트만 크게 보기', title: '차트만 크게 보기 (Esc로 돌아오기)' }, '⤢');
    fullBtn.addEventListener('click', () => this.setChartFull(document.documentElement.dataset.chartFull !== 'true'));
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && document.documentElement.dataset.chartFull === 'true') this.setChartFull(false);
    });
    chartWrap.append(fullBtn);
    const symbolList = h('datalist', { id: 'pane-symbols' });
    const panes = h('div', { class: 'panes', 'data-split': '1' }, chartWrap);
    const chartArea = h('section', { class: 'chart-area' }, chartHead, panes, symbolList);
    const layout = h('main', { class: 'layout' }, chartArea, watch.root, panel);

    const toast = h('div', { class: 'toast', 'data-testid': 'toast', role: 'status', hidden: true });
    // 되돌리기 알림: 문구 + 되돌리기 버튼 + 5초 줄어드는 막대
    const undoText = h('span', { class: 'undo-text', 'data-testid': 'undo-text' });
    const undoBtn = h('button', { type: 'button', class: 'undo-btn', 'data-testid': 'undo-btn', title: '되돌리기 (Ctrl+Z)' }, '되돌리기');
    // 가상 진입 직후에만 보이는 「저널에서 보기」 (2026-11-11) — 저널이 있다는 걸 진입한 순간에 알린다
    const undoLink = h('a', { class: 'undo-link', href: '/journal', 'data-testid': 'undo-link', hidden: true }, '매매일지에서 보기 ›');
    const undoBar = h('span', { class: 'undo-progress' });
    const undoRoot = h('div', { class: 'undo-bar', 'data-testid': 'undo-bar', role: 'status', hidden: true },
      h('div', { class: 'undo-row' }, undoText, undoLink, undoBtn), h('div', { class: 'undo-track' }, undoBar));
    undoBtn.addEventListener('click', () => this.runUndo());
    const undo = { root: undoRoot, text: undoText, bar: undoBar, link: undoLink };

    root.replaceChildren(nav.root, topbar, loadError, layout, toast, undoRoot, tour.root);

    // 이벤트
    tf.addEventListener('change', () => {
      const t = tf.value as Timeframe;
      this.ui.timeframe = t;
      // 사용자가 고른 SL 기준은 유지 (고르지 않았으면 새 차트 시간봉 기준 기본값을 따라간다)
      if (this.ui.slBasis === this.defaultSlBasis()) this.ui.slBasis = undefined;
      void this.loadMarket();
    });
    sltf.addEventListener('change', () => void this.onSlBasisChange(sltf.value as Timeframe));
    long.addEventListener('click', () => void this.onSide('LONG'));
    short.addEventListener('click', () => void this.onSide('SHORT'));
    restore.addEventListener('click', () => {
      if (!this.scenario) return;
      this.scenario = restoreAuto(this.scenario);
      this.persist();
      this.renderNow(true);
    });
    del.addEventListener('click', () => this.clearCalc());
    resetSettings.addEventListener('click', () => {
      this.settings = { ...DEFAULT_SETTINGS };
      saveSettings(this.d.storage, this.settings);
      this.renderSettings();
      this.renderTopbar();
      this.renderNow();
      void this.recalcAuto();
    });
    // 선택한 작도나 박스는 Delete(또는 Backspace)로 지우기. 입력칸에서 글자를 지울 때는 무시. Esc는 도구·선택 취소
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (this.chart.getDrawState().tool) this.chart.setTool(null);
        this.chart.clearDrawingSelection();
        this.chart.clearSelection();
        return;
      }
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      if (this.deleteDrawingWithUndo()) {
        e.preventDefault();
        return;
      }
      if (!this.chart.isBoxSelected()) return;
      e.preventDefault();
      this.clearCalc();
    });
    // 되돌리기 알림이 떠 있는 동안 Ctrl+Z (⌘Z). 입력칸에서는 글자 되돌리기를 그대로 둔다
    // 알림이 없으면 박스·선 끌기를 하나씩 되돌린다 (2026-11-06)
    document.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.code !== 'KeyZ') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      if (this.undoAction) {
        e.preventDefault();
        this.runUndo();
        return;
      }
      const prev = this.moveHistory.pop();
      if (!prev || !this.scenario || prev.id !== this.scenario.id) return;
      e.preventDefault();
      this.scenario = prev;
      this.persist();
      this.renderNow(true);
      this.toast('되돌렸어요 (Ctrl+Z)');
    });
    // TradingView처럼 Alt+R로 차트 보기 초기화. 한글 입력 상태에서도 되도록 e.code로 본다
    document.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.code !== 'KeyR') return;
      e.preventDefault();
      this.chart.resetView();
    });

    return {
      picker, tf, sltf, long, short, status, statusReason, themeBtn, structBtn, volPeakBtn, pullbackBtn, pullbackLabel, volPeakPeriod,
      loadError, chart, empty, card, sideChip, title, entry, times, planOld, rr, rrInput, rrLabel, rrChips, rrTp, rrProfitNote, reasons, bufferInput, bufferChips, bufferNote,
      sl, tp, slWhy, slPick, sizing, restore, del, settingsInputs, settingRows, modeHelp, settingsSummaryEl, toast, undo, tools, tour, flow, watch, watchBtn, watchHandle, layout, panes, splitBtns, symbolList, mainLabel, journalForm, journalWarn, nav,
      topbar, moreBtn, morePanel, tfChips, chartHeadTools, tourBtn, fullBtn,
    };
  }

  /** 차트 왼쪽 작도 도구: '›'를 누르면 펼쳐진다 */
  private buildDrawTools() {
    let open = false;
    try {
      open = this.d.storage.getItem(DRAW_TOOLS_KEY) === 'open';
    } catch {
      // 무시
    }
    const toggle = h(
      'button',
      { type: 'button', class: 'draw-toggle', 'data-testid': 'draw-toggle', title: open ? '작도 도구 접기' : '작도 도구 열기 (추세선·수평선·수직선·평행 채널·피보나치·% 자)' },
      open ? '‹' : '›',
    );
    const buttons = new Map<DrawingKind, HTMLButtonElement>();
    const list = h('div', { class: 'draw-tools' });
    for (const kind of DRAWING_KINDS) {
      const b = h('button', { type: 'button', class: 'draw-tool', 'data-testid': `draw-${kind}`, title: DRAWING_NAMES[kind], 'aria-label': DRAWING_NAMES[kind] });
      b.innerHTML = DRAW_ICONS[kind];
      b.addEventListener('click', () => this.chart.setTool(this.chart.getDrawState().tool === kind ? null : kind));
      buttons.set(kind, b);
      list.append(b);
    }
    const clear = h('button', {
      type: 'button', class: 'draw-tool danger', 'data-testid': 'draw-clear', title: '이 종목 작도 모두 지우기 (하나만 지우려면 눌러서 선택 후 Delete)', 'aria-label': '이 종목 작도 모두 지우기',
    });
    clear.innerHTML = DRAW_ICONS.clear;
    clear.addEventListener('click', () => {
      const sym = this.ui.symbol;
      const prev = [...(this.drawingsBySymbol[sym] ?? [])];
      if (prev.length === 0) return this.toast('지울 작도가 없습니다.');
      this.chart.setDrawings([]);
      delete this.drawingsBySymbol[sym];
      saveDrawings(this.d.storage, this.drawingsBySymbol);
      this.offerUndo(`${sym} 작도 ${prev.length}개를 지웠습니다`, () => this.restoreDrawings(sym, prev));
    });
    list.append(h('div', { class: 'draw-sep' }), clear);
    const bar = h('div', { class: 'draw-toolbar', 'data-testid': 'draw-toolbar' }, toggle, list);
    const hint = h('div', { class: 'draw-hint', 'data-testid': 'draw-hint', hidden: true });
    return { bar, toggle, buttons, hint, open, edit: this.buildDrawEdit() };
  }

  /** 선택한 작도 편집 막대: 색 견본·색 고르기·기본색·지우기 */
  private buildDrawEdit() {
    const name = h('span', { class: 'draw-edit-name', 'data-testid': 'draw-edit-name' });
    const swatches = DRAW_PALETTE.map((c) => {
      const b = h('button', { type: 'button', class: 'swatch', 'data-testid': 'draw-color-swatch', 'data-color': c, title: c, 'aria-label': `색 ${c}` });
      b.style.background = c;
      b.addEventListener('click', () => this.pickDrawColor(c));
      return b;
    });
    const custom = h('input', { type: 'color', class: 'swatch-custom', 'data-testid': 'draw-color-input', title: '직접 고르기' });
    custom.addEventListener('input', () => this.pickDrawColor(custom.value));
    const reset = h('button', { type: 'button', class: 'link small', 'data-testid': 'draw-color-reset', title: '기본색으로 (피보나치는 레벨별 색)' }, '기본색');
    reset.addEventListener('click', () => this.pickDrawColor(null));
    const del = h('button', { type: 'button', class: 'draw-tool danger', 'data-testid': 'draw-delete', title: '지우기 (Delete)', 'aria-label': '지우기' });
    del.innerHTML = DRAW_ICONS.clear;
    del.addEventListener('click', () => this.deleteDrawingWithUndo());
    const bar = h('div', { class: 'draw-edit', 'data-testid': 'draw-edit', hidden: true }, name, ...swatches, custom, reset, del);
    return { bar, name, swatches, custom };
  }

  private renderDrawEdit(d: Drawing | null): void {
    const e = this.el?.tools.edit;
    if (!e) return;
    show(e.bar, d !== null);
    if (!d) return;
    setText(e.name, DRAWING_NAMES[d.kind]);
    for (const b of e.swatches) b.classList.toggle('active', b.dataset.color?.toLowerCase() === d.color?.toLowerCase());
    e.custom.value = (d.color ?? DRAW_COLOR).toLowerCase();
  }

  /** 선택한 작도의 색을 바꾸고, 다음 작도의 기본색으로도 기억한다 (null = 기본색) */
  private pickDrawColor(color: string | null): void {
    const id = this.chart.selectedDrawingId();
    if (id) this.chart.setDrawingColor(id, color);
    this.chart.setDefaultDrawColor(color);
    try {
      if (color) this.d.storage.setItem(DRAW_COLOR_KEY, color);
      else this.d.storage.removeItem(DRAW_COLOR_KEY);
    } catch {
      // 무시
    }
  }

  private loadTheme(): ThemeMode {
    try {
      const v = this.d.storage.getItem(THEME_KEY);
      return isThemeMode(v) ? v : 'dark';
    } catch {
      return 'dark';
    }
  }

  /** 테마 적용: CSS(data-theme), 차트 색(THEME), 브라우저 상단 바 색, 버튼 글자. persist면 저장 */
  private setTheme(mode: ThemeMode, persist: boolean): void {
    this.themeMode = mode;
    setThemeMode(mode);
    document.documentElement.dataset.theme = mode;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME.bg);
    this.chart?.applyTheme();
    for (const p of this.viewPanes ?? []) p.applyTheme();
    const btn = this.el?.themeBtn;
    if (btn) {
      const next = mode === 'dark' ? '라이트' : '다크';
      btn.replaceChildren(h('span', { class: 'icon', 'aria-hidden': 'true' }, mode === 'dark' ? '☀' : '☾'), h('span', { class: 'label' }, next));
      btn.title = `${next} 모드로 바꾸기`;
      btn.setAttribute('aria-label', `${next} 모드로 바꾸기`);
    }
    if (persist) {
      try {
        this.d.storage.setItem(THEME_KEY, mode);
      } catch {
        // 저장 못 해도 이번 화면에는 적용
      }
    }
    if (this.el && this.chart) this.renderNow(true);
  }

  /**
   * 버튼을 누르면 새 테마가 버튼 자리에서 원으로 퍼져 화면을 덮는다 (View Transitions).
   * 지원하지 않는 브라우저나 '동작 줄이기' 설정이면 바로 바뀐다. 저장은 누르는 즉시.
   */
  private switchTheme(from: HTMLElement): void {
    const next: ThemeMode = this.themeMode === 'dark' ? 'light' : 'dark';
    const doc = document as Document & { startViewTransition?: (update: () => void) => { ready: Promise<void> } };
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!doc.startViewTransition || reduce) {
      this.setTheme(next, true);
      return;
    }
    try {
      this.d.storage.setItem(THEME_KEY, next);
    } catch {
      // 저장 못 해도 이번 화면에는 적용
    }
    const r = from.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    const t = doc.startViewTransition(() => this.setTheme(next, false));
    t.ready
      .then(() => {
        document.documentElement.animate(
          { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
          { duration: 500, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', pseudoElement: '::view-transition-new(root)' },
        );
      })
      .catch(() => {
        // 전환이 건너뛰어져도 테마는 이미 바뀌었다
      });
  }

  private loadFeeTier(): FeeTier {
    try {
      const v = this.d.storage.getItem(FEE_TIER_KEY);
      return isFeeTier(v) ? v : DEFAULT_FEE_TIER;
    } catch {
      return DEFAULT_FEE_TIER;
    }
  }

  /** 수수료 등급 버튼: 고르면 저장하고 수수료 줄만 다시 계산 */
  private setFeeTier(tier: FeeTier): void {
    this.feeTier = tier;
    try {
      this.d.storage.setItem(FEE_TIER_KEY, tier);
    } catch {
      // 저장 못 해도 이번 화면에는 적용
    }
    this.renderNow();
  }

  private loadDrawColor(): string | null {
    try {
      const c = this.d.storage.getItem(DRAW_COLOR_KEY);
      return isColor(c) ? c : null;
    } catch {
      return null;
    }
  }

  private renderDrawTools(st: { tool: DrawingKind | null; placed: number }): void {
    const t = this.el?.tools;
    if (!t) return;
    for (const [kind, b] of t.buttons) b.classList.toggle('active', kind === st.tool);
    show(t.hint, st.tool !== null);
    setText(t.hint, st.tool ? `${placingHint(st.tool, st.placed)} · Esc 취소` : '');
  }

  /** 분할 진입: 입력(총 자산·투입금 또는 손실 %·분할 수·비중)은 상단 바, 분할별 금액표는 패널 */
  private buildSizing(field: (label: string, control: HTMLElement) => HTMLElement) {
    const capital = h('input', {
      'data-testid': 'sizing-capital', inputmode: 'decimal', autocomplete: 'off', placeholder: '예: 10000', 'aria-label': '총 자산 (USDT)',
      title: '계좌 전체 자산(에쿼티). 손실·수익이 총 자산의 몇 %인지 계산하는 기준',
    });
    const risk = h('input', { 'data-testid': 'sizing-risk', type: 'number', step: '0.1', min: '0.1', max: '10', 'aria-label': '손절 시 손실 (총 자산 %)' });
    // 둘째 칸: Bybit 주문창처럼 같은 칸에서 방식만 바꾼다 — 투입금(넣을 돈 → 손실 계산) / 손실 %(잃을 % → 넣을 돈 계산)
    const value = h('input', {
      'data-testid': 'sizing-value', inputmode: 'decimal', autocomplete: 'off', 'aria-label': '투입금 (USDT)',
      title: '이번에 넣을 돈 = 모든 분할의 주문 금액 합 (Bybit 주문창의 주문 금액(Value)과 같은 뜻, 레버리지 곱하기 전). 비우면 총 자산 전부',
    });
    const modeBtn = (m: SizeMode, label: string, title: string) => {
      const b = h('button', { type: 'button', class: 'weights-preset', 'data-testid': `sizing-mode-${m}`, 'aria-pressed': 'false', title }, label);
      b.addEventListener('click', () => apply(m === 'value' ? 'mode-value' : 'mode-risk'));
      return b;
    };
    const byValue = modeBtn('value', '투입금', '넣을 돈(USDT)을 정하면 손절 시 실제 손실을 계산');
    const byRisk = modeBtn('risk', '손실 %', '손절 시 총 자산의 몇 %를 잃을지 정하면 넣을 돈을 거꾸로 계산');
    const sizeField = h('div', { class: 'field size-field' }, h('span', { class: 'weights-head' }, byValue, byRisk), value, risk);
    // 분할 수·비중은 직접 적는다. 예시 두 가지(점점 크게·손실 균등)는 비중 이름 옆 작은 버튼
    const splits = h('input', {
      // 그냥 적는 칸: 위아래 화살표·브라우저 자동완성 목록 없음
      'data-testid': 'sizing-splits', inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false', maxlength: '2',
      placeholder: '3', 'aria-label': '분할 수', title: `1~${MAX_SPLITS} 사이 숫자를 적으세요 (1 = 한 번에 진입)`,
    });
    const splitsField = h('label', { class: 'field' }, h('span', {}, '분할 진입'), h('span', { class: 'with-unit' }, splits, h('span', { class: 'unit' }, '분할')));
    const weights = h('input', {
      'data-testid': 'sizing-weights', autocomplete: 'off', spellcheck: 'false', placeholder: '예: 1:1:2', 'aria-label': '분할 비중',
      title: `1:1:2나 20/30/50처럼 적으면 칸 수가 분할 수 · '균등'을 적으면 분할별 손실 균등 · 최대 ${MAX_SPLITS}칸`,
    });
    const preset = (id: string, label: string, title: string) =>
      h('button', { type: 'button', class: 'weights-preset', 'data-testid': `sizing-weights-${id}`, title }, label);
    const linear = preset('linear', '점점 크게', '1:2:…:N (뒤로 갈수록 크게)');
    const equal = preset('equal', '손실 균등', '분할마다 SL 손실이 같게');
    const weightsField = h('div', { class: 'field' }, h('span', { class: 'weights-head' }, '비중', linear, equal), weights);
    const reason = h('p', { class: 'muted small', 'data-testid': 'sizing-reason' });
    const body = h('tbody');
    const table = h(
      'table',
      { class: 'sizing-table', 'data-testid': 'sizing-table' },
      h('thead', {}, h('tr', {}, ...['차수', '가격', '금액', '수량', '체결 시 평단'].map((t) => h('th', {}, t)))),
      body,
    );
    // 차트의 '체결 시 예상 평단' 점선 켜기/끄기
    const avgShow = h('input', { type: 'checkbox', 'data-testid': 'sizing-avg-toggle' });
    const avgToggle = h('label', { class: 'avg-toggle', title: '차트에 체결 시 예상 평단 점선 표시' }, avgShow, h('span', {}, '차트에 평단 선'));
    avgShow.addEventListener('change', () => {
      this.sizing = { ...this.sizing, showAvgLine: avgShow.checked };
      saveSizing(this.d.storage, this.sizing);
      this.renderNow();
    });
    const mk = (id: string) => h('dd', { class: 'num', 'data-testid': `sizing-${id}` });
    const sum = { total: mk('total'), lev: mk('lev'), fee: mk('fee'), loss: mk('loss'), profit: mk('profit'), avg: mk('avg'), rr: mk('rr') };
    // 손절 시 수수료가 손실에서 차지하는 몫: 한 줄 + 얇은 막대 (10% 미만 초록, 20% 미만 노랑, 그 이상 빨강)
    const feeFill = h('span', { class: 'fee-fill', 'data-testid': 'sizing-fee-fill' });
    // 설명(마우스를 올리면 보임)은 고른 등급의 수수료로 그릴 때마다 바꾼다
    const feeDt = h('dt', {}, '손절 시 수수료');
    // Bybit 수수료 등급 버튼 (일반 · VIP1~5). 고른 등급은 브라우저에 기억
    const feeTierBtns = FEE_TIERS.map((t) => {
      const b = h('button', { type: 'button', class: 'fee-tier', 'data-testid': 'fee-tier', 'data-tier': t, 'aria-pressed': 'false' }, FEE_RATES[t].label);
      b.addEventListener('click', () => this.setFeeTier(t));
      return b;
    });
    const feeRates = h('span', { class: 'fee-rates num', 'data-testid': 'fee-rates' });
    // 자산 % 방식에서 수수료까지 넣어 손실 한도를 맞추기 (기본 꺼짐). 투입금 방식은 금액을 직접 정하므로 잠근다
    const feeInclude = h('input', { type: 'checkbox', 'data-testid': 'sizing-fee-include' });
    const feeIncludeText = h('span', {}, '수수료까지 넣어 손실 맞추기');
    const feeIncludeLabel = h('label', { class: 'avg-toggle fee-include' }, feeInclude, feeIncludeText);
    feeInclude.addEventListener('change', () => {
      this.sizing = { ...this.sizing, includeFees: feeInclude.checked };
      saveSizing(this.d.storage, this.sizing);
      this.renderNow();
    });
    const feeTiers = h(
      'div',
      { class: 'fee-tier-row' },
      h('div', { class: 'fee-tiers', role: 'group', 'aria-label': 'Bybit 수수료 등급' }, ...feeTierBtns),
      feeRates,
      feeIncludeLabel,
    );
    // 금액은 윗줄, '손실의 몇 %'는 얇은 막대 오른쪽에 (한 줄이 길어져 줄바꿈되지 않게)
    const feeShare = h('span', { class: 'fee-share num', 'data-testid': 'sizing-fee-share' });
    const feeMeter = h(
      'div',
      { class: 'fee-row' },
      h('div', { class: 'fee-meter', 'aria-hidden': 'true' }, feeFill, h('span', { class: 'fee-tick', style: 'left: 20%' }), h('span', { class: 'fee-tick', style: 'left: 40%' })),
      feeShare,
    );
    sum.avg.classList.add('avg');
    // 분할 진입 카드 아래: 전부 체결 시 예상 평단 (흰 강조 띠, 차트의 흰 평단 선과 짝) + 차트 선 켜기
    const avgBox = h(
      'div',
      { class: 'avg-box', 'data-testid': 'sizing-avg-box' },
      h('dl', { class: 'avg-row' }, h('dt', { class: 'avg' }, '전부 체결 시 예상 평단'), sum.avg),
      avgToggle,
    );
    // 리스크 카드: 손절 시 / 목표 시 두 칸 (빨강·초록 테두리) + 포지션 규모·레버리지·손익비·수수료
    const lossBox = h('div', { class: 'risk-box loss' }, h('dt', {}, '손절 시'), sum.loss);
    const profitBox = h('div', { class: 'risk-box profit' }, h('dt', {}, '목표 시'), sum.profit);
    const summary = h(
      'dl',
      { class: 'metrics', 'data-testid': 'sizing-summary' },
      h('div', { class: 'risk-boxes' }, lossBox, profitBox),
      h('dt', {}, '투입금 (주문 금액)'), sum.total,
      h('dt', {}, '필요 레버리지'), sum.lev,
      h('dt', {}, '손익비 (전부 체결 시)'), sum.rr,
      feeDt, sum.fee,
      feeMeter,
      feeTiers,
    );
    // 표 아래 안내: 한눈에 두 줄만 (자세한 건 마우스를 올리면). 1분할이면 첫 줄은 숨김
    const noteSplit = h('span', { class: 'note-line' }, '2차부터는 진입가~SL 사이를 같은 간격으로 나눠 걸어요');
    const note = h(
      'p',
      {
        class: 'note sizing-note',
        title: '금액은 레버리지 곱하기 전 포지션 크기예요 (증거금 = 금액 ÷ 레버리지). 수량은 Bybit 주문 단위로 내림. 손실 % 방식이면 전부 체결된 뒤 손절돼도 손실이 총 자산의 그 % 이하가 되게 금액을 정해요.',
      },
      noteSplit,
      h('span', { class: 'note-line' }, '금액·수량은 Bybit 주문창에 그대로 넣으면 돼요 (레버리지 전 금액)'),
    );
    const bar = h(
      'div',
      { class: 'sizing-bar', 'data-testid': 'sizing-bar', id: 'sizing-bar' },
      field('총 자산 (USDT)', capital),
      sizeField,
      splitsField,
      weightsField,
    );
    // 폰 화면 전용: 입력칸 네 개를 한 줄 요약 버튼으로 접어 둔다 (데스크톱에서는 숨김, 입력칸은 항상 보임)
    const fold = h('button', {
      type: 'button', class: 'sizing-toggle', 'data-testid': 'sizing-toggle', 'aria-expanded': 'false', 'aria-controls': 'sizing-bar',
      'aria-label': '주문 설정 펼치기',
    });
    fold.addEventListener('click', () => {
      const open = bar.dataset.open !== 'true';
      bar.dataset.open = String(open);
      fold.setAttribute('aria-expanded', String(open));
    });
    // 분할 수 알약 (예: 3분할, 1이면 '한 번에')
    const splitsPill = h('span', { class: 'tag entry num', 'data-testid': 'sizing-splits-pill' });
    const box = h(
      'section',
      { class: 'sizing panel-card', 'data-testid': 'sizing' },
      cardHead('split', '분할 진입', splitsPill, h('span', { class: 'pc-meta' }, '숫자를 누르면 복사')),
      reason,
      // 금액이 아주 커서(수백만 USDT) 표가 카드보다 넓어지면 표만 옆으로 밀어 본다 (패널은 넘치지 않게)
      h('div', { class: 'table-scroll' }, table),
      avgBox,
      note,
    );
    const riskCard = h('section', { class: 'risk-card panel-card', 'data-testid': 'group-risk', hidden: true }, cardHead('gauge', '리스크'), summary);
    const apply = (src: 'capital' | 'risk' | 'value' | 'mode-value' | 'mode-risk' | 'splits' | 'weights' | 'linear' | 'equal') => {
      const cap = Number(capital.value.replace(/[,\s]/g, ''));
      const prev = this.sizing;
      let next: SizingSettings = { ...prev };
      if (src === 'splits') {
        const n = parseSplitCount(splits.value);
        if (n === null) {
          this.toast(`분할 수는 1~${MAX_SPLITS} 사이 정수로 적으세요 (1 = 한 번에 진입).`);
          this.renderSizingControls(true);
          return;
        }
        next = resizeSplits(prev, n);
      } else if (src === 'weights') {
        const r = readWeightsInput(weights.value, prev.splits);
        if (!r) {
          this.toast(`비중은 1:1:2나 20/30/50처럼 0보다 큰 숫자로 적으세요 (최대 ${MAX_SPLITS}칸, '균등' = 분할별 손실 균등).`);
          this.renderSizingControls(true);
          return;
        }
        next = { ...prev, ...r };
      } else if (src === 'linear' || src === 'equal') {
        next = { ...prev, weightMode: src === 'linear' ? 'linear' : 'equalRisk' };
      } else if (src === 'mode-value' || src === 'mode-risk') {
        next = { ...prev, sizeMode: src === 'mode-value' ? 'value' : 'risk' };
      } else if (src === 'value') {
        const v = Number(value.value.replace(/[,\s]/g, ''));
        if (value.value.trim() !== '' && !(Number.isFinite(v) && v > 0)) {
          this.toast('투입금은 0보다 큰 USDT 금액으로 적으세요 (비우면 총 자산 전부).');
          this.renderSizingControls(true);
          return;
        }
      }
      this.sizing = sanitizeSizing({
        ...next,
        capital: capital.value.trim() === '' ? null : cap,
        riskPct: risk.value.trim() === '' ? undefined : Number(risk.value),
        positionValue: value.value.trim() === '' ? null : Number(value.value.replace(/[,\s]/g, '')),
      });
      saveSizing(this.d.storage, this.sizing);
      this.renderSizingControls(true);
      this.renderNow(true);
    };
    capital.addEventListener('change', () => apply('capital'));
    risk.addEventListener('change', () => apply('risk'));
    value.addEventListener('change', () => apply('value'));
    splits.addEventListener('change', () => apply('splits'));
    weights.addEventListener('change', () => apply('weights'));
    linear.addEventListener('click', () => apply('linear'));
    equal.addEventListener('click', () => apply('equal'));
    for (const c of [capital, value, splits, weights]) c.addEventListener('keydown', (e) => e.key === 'Enter' && c.blur());
    return { bar, fold, box, riskCard, noteSplit, capital, risk, value, byValue, byRisk, splits, weights, linear, equal, reason, table, body, summary, sum, avgShow, avgBox, splitsPill, feeFill, feeMeter, feeShare, feeDt, feeTierBtns, feeRates, feeInclude, feeIncludeLabel };
  }

  /** 상단 바의 분할 진입 입력칸을 저장된 값으로 맞춘다 (시나리오가 없어도 보인다) */
  private renderSizingControls(force: boolean): void {
    const z = this.el.sizing;
    const cfg = this.sizing;
    if (force || document.activeElement !== z.capital) z.capital.value = cfg.capital === null ? '' : String(cfg.capital);
    if (force || document.activeElement !== z.risk) z.risk.value = String(cfg.riskPct);
    if (force || document.activeElement !== z.value) z.value.value = cfg.positionValue === null ? '' : String(cfg.positionValue);
    // 투입금을 비우면 총 자산 전부: 그 금액을 흐리게 보여 준다
    z.value.placeholder = cfg.capital === null ? '= 총 자산' : `${cfg.capital.toLocaleString('en-US')} (전부)`;
    const byValue = cfg.sizeMode === 'value';
    show(z.value, byValue);
    show(z.risk, !byValue);
    for (const [b, on] of [[z.byValue, byValue], [z.byRisk, !byValue]] as const) {
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    }
    if (force || document.activeElement !== z.splits) z.splits.value = String(cfg.splits);
    if (force || document.activeElement !== z.weights) z.weights.value = weightsText(cfg);
    // 지금 쓰는 예시 버튼 표시 (직접 입력한 비율이면 둘 다 꺼짐)
    z.linear.classList.toggle('active', cfg.weightMode === 'linear');
    z.equal.classList.toggle('active', cfg.weightMode === 'equalRisk');
    z.linear.title = `${ratioLabel(Math.max(cfg.splits, 2))} (뒤로 갈수록 크게)`;
    z.avgShow.checked = cfg.showAvgLine;
    setText(z.splitsPill, cfg.splits === 1 ? '한 번에' : `${cfg.splits}분할`);
    show(z.noteSplit, cfg.splits > 1);
    // 폰 요약 버튼: '10,000 USDT · 투입 3,000 · 3분할 1:2:3' 또는 '10,000 USDT · 손실 1% · …'
    const cap = cfg.capital === null ? '총 자산 입력' : `${cfg.capital.toLocaleString('en-US')} USDT`;
    const ratio = cfg.splits === 1 ? '1회 진입' : `${cfg.splits}분할 ${weightsText(cfg)}`;
    const how = byValue ? `투입 ${cfg.positionValue === null ? '전부' : cfg.positionValue.toLocaleString('en-US')}` : `손실 ${cfg.riskPct}%`;
    setText(z.fold, `${cap} · ${how} · ${ratio}`);
    z.fold.title = '주문 설정 (총 자산·투입금 또는 손실 %·분할·비중)';
  }

  private sizingPlan(s: Scenario): { plan: SizingPlan | null; reason: string | null } {
    const info = this.symbols.find((x) => x.symbol === s.symbol);
    const r = planSizing({
      side: s.side, entry: s.entry, sl: s.applied.sl, tp: s.applied.tp, tickSize: s.tickSize,
      qtyStep: info?.qtyStep, minQty: info?.minQty, minNotional: info?.minNotional, feeTier: this.feeTier, settings: this.sizing,
    });
    return r.ok ? { plan: r.plan, reason: null } : { plan: null, reason: r.reason };
  }

  /**
   * 누르면 복사되는 숫자 (value: 복사할 값, 표시와 다르면 지정. 금액은 쉼표 없이).
   * 복사하면 1.2초 동안 그 칸이 초록 + 왼쪽에 체크 (글자 자리는 그대로라 표가 흔들리지 않음)
   */
  private copyCell(text: string, what: string, value: string, key: string): HTMLElement {
    const on = this.copied !== null && this.copied.key === key && Date.now() < this.copied.until;
    const b = h(
      'button',
      { type: 'button', class: on ? 'copy copied' : 'copy', 'data-testid': 'copy', 'data-copy-key': key, title: on ? '복사됨' : `${what} 복사` },
      text,
    );
    b.addEventListener('click', () => this.copy(value, key));
    return b;
  }

  /** 주문표 줄 (1차·2차…: 가격·금액·수량은 누르면 복사, 체결 시 평단) */
  private renderSizingRows(s: Scenario, plan: SizingPlan, info: SymbolInfo | undefined, qd: number): void {
    this.el.sizing.body.replaceChildren(
      ...plan.tranches.map((t) => {
        const row = h(
          'tr',
          { 'data-testid': 'sizing-row', class: t.tooSmall ? 'too-small' : '' },
          h('td', {}, `${t.n}차 `, h('span', { class: 'muted small' }, `${(t.share * 100).toFixed(0)}%`)),
          h('td', { class: 'num' }, this.copyCell(formatPrice(t.price, s.tickSize), '가격', formatPrice(t.price, s.tickSize), `${t.n}-price`)),
          // 복사값 = 보이는 값에서 쉼표만 뺀 것 (toFixed와 표시 반올림이 반 센트에서 갈리지 않게)
          h('td', { class: 'num' }, this.copyCell(usdt(t.notional), '금액', usdt(t.notional).replace(/,/g, ''), `${t.n}-amount`)),
          h('td', { class: 'num' }, this.copyCell(t.qty.toFixed(qd), '수량', t.qty.toFixed(qd), `${t.n}-qty`)),
          // 1차부터 이 분할까지 체결됐을 때의 평단 (1차 = 진입가)
          h(
            'td',
            { class: `num stage-avg${t.n === plan.tranches.length && t.n > 1 ? ' final' : ''}`, 'data-testid': 'stage-avg' },
            formatPrice(snapToTick(t.avgIfFilled, s.tickSize), s.tickSize),
          ),
        );
        if (t.tooSmall) row.title = `거래소 최소 주문(수량 ${info?.minQty ?? '?'}, 금액 ${info?.minNotional ?? '?'} USDT) 미만`;
        return row;
      }),
    );
  }

  private renderSizing(s: Scenario): SizingPlan | null {
    const z = this.el.sizing;
    const { plan, reason } = this.sizingPlan(s);
    show(z.reason, reason !== null);
    setText(z.reason, reason ?? '');
    show(z.table, plan !== null);
    show(z.summary, plan !== null);
    show(z.avgBox, plan !== null);
    show(z.riskCard, plan !== null);
    if (!plan) return null;

    const info = this.symbols.find((x) => x.symbol === s.symbol);
    const qd = info?.qtyStep ? decimalsOf(info.qtyStep) : 4;
    const copiedKey = this.copied !== null && Date.now() < this.copied.until ? this.copied.key : '';
    const sig = JSON.stringify([
      s.tickSize,
      qd,
      info?.minQty,
      info?.minNotional,
      copiedKey,
      plan.tranches.map((t) => [t.n, t.share, t.price, t.notional, t.qty, t.avgIfFilled, t.tooSmall]),
    ]);
    // 시세가 올 때마다 표를 새로 만들면 누르는 사이(누름→뗌) 버튼이 바뀌어 복사 클릭이 사라진다 → 내용이 바뀔 때만
    if (sig !== this.sizingTableSig) {
      this.sizingTableSig = sig;
      this.renderSizingRows(s, plan, info, qd);
    }
    const lev = plan.leverage;
    setText(z.sum.total, `${usdt(plan.totalNotional)} USDT`);
    setText(z.sum.lev, lev > 1 ? `${(Math.ceil(lev * 10) / 10).toFixed(1)}배 이상` : '없음 (1배 이하)');
    const fee = feeAtStop(plan, this.feeTier);
    const rate = FEE_RATES[this.feeTier];
    const tierName = this.feeTier === 'vip0' ? 'Bybit 일반 등급' : `Bybit ${rate.label}`;
    const why = `전부 체결 후 손절 시: 지정가 진입 ${feePctText(rate.maker)} + 시장가 손절 ${feePctText(rate.taker)} (${tierName}). 막대 끝 = 50%`;
    z.feeDt.title = why;
    z.feeMeter.title = why;
    setText(z.feeRates, `지정가 ${feePctText(rate.maker)} · 시장가 ${feePctText(rate.taker)}`);
    for (const b of z.feeTierBtns) {
      const on = b.dataset.tier === this.feeTier;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    }
    const zone = fee.sharePct === null ? '' : fee.sharePct < 10 ? 'low' : fee.sharePct < 20 ? 'mid' : 'high';
    setText(z.sum.fee, `${usdt(fee.fee)} USDT`);
    setText(z.feeShare, fee.sharePct === null ? '' : `손실의 ${fee.sharePct.toFixed(0)}%`);
    z.sum.fee.dataset.zone = zone;
    z.feeShare.dataset.zone = zone;
    z.feeFill.dataset.zone = zone;
    z.feeFill.style.width = `${Math.min(100, ((fee.sharePct ?? 0) / 50) * 100)}%`;
    // 큰 금액 + 아래 작은 줄 (USDT · 자산 대비 %)
    // 큰 금액 아래 두 줄: 총 자산 대비 % / 투입금 대비 %
    const ofValue = (v: number) => (plan.totalNotional > 0 ? (v / plan.totalNotional) * 100 : 0);
    // 수수료 포함 스위치: 자산 % 방식에서만 계산에 들어간다. 켜면 손절 칸에 「수수료 포함」 합계를 한 줄 더
    const feeMode = this.sizing.sizeMode === 'risk';
    const feeOn = feeMode && this.sizing.includeFees;
    z.feeInclude.checked = this.sizing.includeFees;
    z.feeInclude.disabled = !feeMode;
    z.feeIncludeLabel.dataset.off = String(!feeMode);
    z.feeIncludeLabel.title = feeMode
      ? '켜면 「가격 손실 + 손절 시 수수료」가 정한 손실 %가 되도록 포지션을 조금 줄여요'
      : '「자산 %」 방식에서만 쓸 수 있어요 (투입금 방식은 금액을 직접 정하니까요)';
    const lossSubs = [`총 자산 −${plan.lossPct.toFixed(2)}%`, `투입금 −${ofValue(plan.lossAtSl).toFixed(2)}%`];
    if (feeOn) lossSubs.push(`수수료 포함 −${usdt(plan.lossAtSl + fee.fee)}`);
    bigAmount(z.sum.loss, `−${usdt(plan.lossAtSl)}`, lossSubs);
    bigAmount(
      z.sum.profit,
      plan.profitAtTp === null ? '—' : `+${usdt(plan.profitAtTp)}`,
      plan.profitAtTp === null ? ['TP를 정하면 계산'] : [`총 자산 +${plan.profitPct!.toFixed(2)}%`, `투입금 +${ofValue(plan.profitAtTp).toFixed(2)}%`],
    );
    setText(z.sum.avg, formatPrice(plan.avgEntry, s.tickSize));
    setText(z.sum.rr, plan.rr === null ? '—' : formatRR(plan.rr));
    return plan;
  }

  /** 스탑 털림 방지(%)를 바꾸고 지금 계산의 자동 SL을 다시 계산 (직접 옮긴 SL은 그대로) */
  private async setSlBuffer(pct: number): Promise<void> {
    this.settings = sanitizeSettings({ ...this.settings, slBufferPct: pct });
    saveSettings(this.d.storage, this.settings);
    this.renderSettings();
    this.renderNow();
    await this.recalcAuto();
  }

  private async applySettings(changed: keyof AnalysisSettings): Promise<void> {
    // 설정 칸에 없는 값(스탑 털림 방지 등)은 지금 값을 그대로 둔다
    const raw: Record<string, unknown> = { ...this.settings };
    for (const [key, control] of this.el.settingsInputs) {
      // 글자 값 고르기(SL 방식·평균 내는 법)만 글자 그대로, 나머지(바닥 크기 고르기 포함)는 숫자
      raw[key] = key === 'slMode' || key === 'atrMethod' ? control.value : Number(control.value);
    }
    this.settings = sanitizeSettings(raw);
    saveSettings(this.d.storage, this.settings);
    this.renderSettings();
    this.renderTopbar();
    this.renderNow();
    if (ANALYSIS_KEYS.includes(changed)) await this.recalcAuto();
  }

  private toast(msg: string): void {
    setText(this.el.toast, msg);
    show(this.el.toast, true);
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => show(this.el.toast, false), 5_000);
  }

  private scheduleRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.renderNow();
    });
  }

  /** 저널이 밖에서 바뀌었을 때 (다른 탭 · 가상 거래 자동 청산): 경고와 「진입」 버튼 상태를 다시 맞춘다 */
  journalChanged(closed: readonly Trade[] = []): void {
    this.renderJournal();
    this.el?.journalForm.render(this.scenario);
    for (const t of closed) {
      this.toast(`${t.symbol.replace(/USDT$/, '')} ${t.side === 'LONG' ? '롱' : '숏'} ${t.auto === 'tp' ? '목표' : '손절'} 닿음 · 자동 청산 (매매일지에 기록)`);
    }
  }

  /**
   * 저널 쪽 상태를 계산기에 반영: 진입 전 경고(하루 거래 수·연속 손절·하루 한도) + 리스크 자동 조절.
   * 저널 페이지(다른 탭)에서 바꿔도 storage 이벤트로 바로 따라온다
   */
  private renderJournal(): void {
    const e = this.el;
    if (!e) return;
    const j = loadJournal(this.d.storage);
    const openCount = j.trades.filter((t) => t.exit === null).length;
    e.nav.setOpenCount(openCount);
    const warns = entryWarnings(j, this.d.now());
    this.journalWarnings = warns;
    show(e.journalWarn, warns.length > 0);
    e.journalWarn.replaceChildren(h('b', {}, '⚠ 내 규칙'), ...warns.map((w) => h('span', {}, w)), h('a', { href: '/journal' }, '매매일지 보기'));
    const pct = autoRiskPct(j, this.sizing.capital);
    if (pct !== null && pct !== this.sizing.riskPct) {
      const before = this.sizing.riskPct;
      this.sizing = { ...this.sizing, riskPct: pct };
      saveSizing(this.d.storage, this.sizing);
      this.renderSizingControls(true);
      this.renderNow(true);
      this.toast(`리스크 자동 조절: 손실 ${before}% → ${pct}% (매매일지 누적 수익 기준)`);
    }
  }

  private renderAll(): void {
    this.renderTopbar();
    this.renderSettings();
    this.renderStatus();
    this.renderNow(true);
    this.renderJournal();
  }

  /** 폰 시간봉 칩: 자주 쓰는 것 + (그 밖의 것을 고른 경우) 지금 시간봉 */
  private renderTfChips(): void {
    const e = this.el;
    const list: Timeframe[] = (['1', '5', '15', '60', '240', 'D', 'W'] as Timeframe[]).slice();
    if (!list.includes(this.ui.timeframe)) list.push(this.ui.timeframe);
    const key = list.join(',') + '|' + this.ui.timeframe;
    if (e.tfChips.dataset.key === key) return;
    e.tfChips.dataset.key = key;
    e.tfChips.replaceChildren(
      ...list.map((t) => h('button', { type: 'button', class: 'tf-chip', 'data-tf': t, 'data-testid': `tf-chip-${t}`, 'aria-pressed': String(t === this.ui.timeframe) }, tfLabel(t))),
    );
  }

  /** 폰이면 안내·테마·차트 표시 버튼을 ⋯ 안으로, PC면 원래 자리(차트 위 줄 · 차트 범례)로 */
  private placeControls(): void {
    const e = this.el;
    if (PHONE.matches) {
      e.morePanel.append(...(DOW_HIDDEN ? [] : [e.structBtn]), e.volPeakBtn, e.pullbackBtn, e.tourBtn, e.themeBtn);
    } else {
      if (!DOW_HIDDEN) this.chart.addLegendControl(e.structBtn);
      this.chart.addLegendControl(e.volPeakBtn);
      this.chart.addLegendControl(e.pullbackBtn);
      e.chartHeadTools.append(e.tourBtn, e.themeBtn);
      this.setMoreOpen(false);
    }
  }

  private setMoreOpen(open: boolean): void {
    const e = this.el;
    e.topbar.dataset.more = open ? 'open' : 'closed';
    e.moreBtn.setAttribute('aria-expanded', String(open));
    e.moreBtn.setAttribute('aria-label', open ? '설정 닫기' : '설정 더 보기');
    setText(e.moreBtn, open ? '✕' : '⋯');
  }

  private setChartFull(on: boolean): void {
    const e = this.el;
    document.documentElement.dataset.chartFull = String(on);
    e.fullBtn.setAttribute('aria-pressed', String(on));
    e.fullBtn.setAttribute('aria-label', on ? '원래 화면으로' : '차트만 크게 보기');
    e.fullBtn.title = on ? '원래 화면으로 (Esc)' : '차트만 크게 보기 (Esc로 돌아오기)';
    setText(e.fullBtn, on ? '⤡' : '⤢');
    if (on) this.setMoreOpen(false);
  }

  private renderTopbar(): void {
    const e = this.el;
    e.picker.setValue(this.ui.symbol);
    e.flow.setCurrent(this.ui.symbol);
    e.watch.setCurrent(this.ui.symbol);
    setText(e.mainLabel, this.split.n > 1 && !PHONE.matches ? `노란 테두리 = 계산기 칸 · ${this.ui.symbol} ${tfName(this.ui.timeframe)} · 다른 칸은 차트를 클릭하면 계산기 칸이 돼요` : '');
    this.renderPaneBadges();
    e.tf.value = this.ui.timeframe;
    this.renderTfChips();
    // SL 기준: 모든 SL 방식에서 고를 수 있다. 차트와 같은 시간봉에는 '(차트)' 표시
    // 폰은 칸이 좁아 차트와 같은 시간봉을 '차트와 같음'으로 짧게 (옆 칸이 차트 시간봉)
    const chartMark = (t: Timeframe) => (PHONE.matches ? '차트와 같음' : `${tfName(t)} (차트)`);
    e.sltf.replaceChildren(
      ...TIMEFRAMES.map((t) => h('option', { value: t }, t === this.ui.timeframe ? chartMark(t) : tfName(t))),
    );
    e.sltf.value = this.currentSlTf();
    e.sltf.title = 'SL을 계산할 시간봉 (예: 15분봉 차트에서 1시간봉 최근 저점). 바꾸면 지금 계산의 자동 SL도 다시 계산';
    this.renderSizingControls(false);
    show(e.loadError, this.loadError !== null);
    setText(e.loadError, this.loadError ?? '');
  }

  /**
   * 화면 분할 바꾸기. 폰에서는 늘 1칸 (보기 칸은 만들지 않음). 칸을 줄이면 남는 칸은 닫고(연결도 끊음),
   * 고른 종목·시간봉은 저장해 두어 다시 늘리면 그대로 돌아온다
   */
  private setSplit(n: SplitCount, persist = true): void {
    const e = this.el;
    this.split = { ...this.split, n };
    const shown: SplitCount = PHONE.matches ? 1 : n;
    if (this.symbols.length) this.split.panes = fillPanes({ n: shown, panes: this.split.panes }, this.ui.symbol, this.ui.timeframe);
    for (const [k, b] of e.splitBtns) {
      b.classList.toggle('on', k === n);
      b.setAttribute('aria-pressed', String(k === n));
    }
    e.panes.dataset.split = String(shown);
    this.renderTopbar();
    const want = this.symbols.length ? shown - 1 : 0;
    while (this.viewPanes.length > want) this.viewPanes.pop()!.destroy();
    while (this.viewPanes.length < want) {
      const i = this.viewPanes.length;
      const pane = new ViewPane(
        this.split.panes[i],
        {
          createProvider: () => this.d.createProvider(),
          formatTime: (ms) => formatTime(ms),
          onActivate: () => this.activatePane(pane),
          onChange: (sel) => {
            this.split.panes[i] = sel;
            this.saveSplit();
            this.renderPaneBadges();
          },
        },
        'pane-symbols',
      );
      pane.setSymbols(this.symbols);
      pane.setStructure(this.structureOn ? STRUCTURE_BARS : null);
      pane.setVolumePeaks(this.volPeakMode !== 'off', this.volPeakMode === 'wave' ? VOL_PEAK_WAVE_BARS : null);
      e.panes.append(pane.root);
      this.viewPanes.push(pane);
      void pane.load(this.split.panes[i]);
    }
    this.renderPaneBadges();
    if (persist) this.saveSplit();
  }

  private saveSplit(): void {
    try {
      this.d.storage.setItem(SPLIT_KEY, JSON.stringify(this.split));
    } catch {
      // 저장 못 해도 이번 화면에는 적용
    }
  }

  /**
   * 멀티차트 칸 클릭 → 그 칸이 계산기 칸이 된다 (2026-11-06 사용자 요청: 칸마다 손익비 세팅).
   * 계산기 칸과 클릭한 칸의 자리·종목·시간봉을 맞바꾼다. 지금 계산은 그 종목 이름으로 맡겨 두고,
   * 클릭한 칸 종목에 맡겨 둔 계산이 있으면 꺼낸다 → 칸마다 따로 세팅한 손익비가 유지된다
   */
  private activatePane(pane: ViewPane): void {
    const i = this.viewPanes.indexOf(pane);
    if (i < 0) return;
    const target = pane.selection;
    const cur: PaneSel = { symbol: this.ui.symbol, tf: this.ui.timeframe };
    if (this.scenario) this.stash.set(this.scenario.symbol, this.scenario);
    else this.stash.delete(cur.symbol);
    // 자리 맞바꾸기: 노란 테두리 칸이 클릭한 자리로 온다
    const wrap = this.el.chart.parentElement!;
    const mark = document.createComment('swap');
    wrap.replaceWith(mark);
    pane.root.replaceWith(wrap);
    mark.replaceWith(pane.root);
    this.split.panes[i] = cur;
    this.saveSplit();
    void pane.load(cur);
    this.ui.symbol = target.symbol;
    if (target.tf !== this.ui.timeframe) {
      this.ui.timeframe = target.tf;
      if (this.ui.slBasis === this.defaultSlBasis()) this.ui.slBasis = undefined;
    }
    this.scenario = this.stash.get(target.symbol) ?? null;
    this.stash.delete(target.symbol);
    saveStash(this.d.storage, this.stash);
    void this.loadMarket();
    this.renderPaneBadges();
  }

  /** 계산기 칸이 아닌 칸 위에 그 종목에 맡겨 둔 계산 딱지 + 차트에 박스 (보기만) */
  private renderPaneBadges(): void {
    for (const p of this.viewPanes) {
      const s = this.stash.get(p.selection.symbol);
      if (!s || p.selection.symbol === this.ui.symbol) {
        p.setBadge(null);
        continue;
      }
      const rr = this.metricsFor(s).rr;
      p.setBadge(`${s.side}${rr !== null ? ` ${formatRR(rr)}` : ''}`, s.side);
    }
    this.renderPaneOverlays(false);
  }

  /**
   * 다른 칸 차트의 손익비 박스: 계산기 칸과 같은 종목이면 지금 계산을, 아니면 맡겨 둔 계산을 보기만으로.
   * onlyCurrent면 계산기 칸 종목과 같은 칸만 (계산이 바뀔 때마다 부르는 가벼운 경로)
   */
  private renderPaneOverlays(onlyCurrent: boolean): void {
    for (const p of this.viewPanes) {
      const { symbol, tf } = p.selection;
      const same = symbol === this.ui.symbol;
      if (onlyCurrent && !same) continue;
      const s = same ? (this.scenario?.symbol === symbol ? this.scenario : null) : this.stash.get(symbol) ?? null;
      p.setOverlay(s ? this.overlayFor(s, tf, false) : null);
    }
  }

  private loadWatchOpen(): boolean {
    let v: string | null = null;
    try {
      v = this.d.storage.getItem(WATCH_KEY);
    } catch {
      // 기본값
    }
    if (NARROW.matches) return false;
    if (v === 'open' || v === 'closed') return v === 'open';
    return window.innerWidth >= 1500;
  }

  /** 종목 리스트 열기·닫기. 넓은 화면은 차트와 계산기 사이 칸, 폰은 화면을 덮는 목록 */
  private setWatchOpen(open: boolean, persist = true): void {
    this.watchOpen = open;
    this.el.watch.setOpen(open);
    this.el.layout.dataset.watch = open ? 'open' : 'closed';
    this.el.watchBtn.setAttribute('aria-pressed', String(open));
    this.el.watchBtn.classList.toggle('on', open);
    this.el.watchHandle.setAttribute('aria-expanded', String(open));
    this.el.watchHandle.title = open ? '종목 리스트 접기' : '종목 리스트 펼치기';
    this.el.watchHandle.setAttribute('aria-label', this.el.watchHandle.title);
    if (persist && !NARROW.matches) {
      try {
        this.d.storage.setItem(WATCH_KEY, open ? 'open' : 'closed');
      } catch {
        // 저장 못 해도 이번 화면에는 적용
      }
    }
  }

  /** 끌기 시작: 되돌릴 수 있게 지금 계산을 기록 (한 번 끄는 동안 한 번) */
  private beginGesture(): void {
    if (this.gesture || !this.scenario) return;
    this.gesture = true;
    this.moveHistory.push(this.scenario);
    if (this.moveHistory.length > 20) this.moveHistory.shift();
  }

  /** 박스를 처음 만들었을 때 한 번만: 끄는 법 안내 */
  private showBoxHint(): void {
    try {
      if (this.d.storage.getItem(BOX_HINT_KEY) === '1') return;
    } catch {
      return;
    }
    const wrap = this.el.chart.parentElement;
    if (!wrap || wrap.querySelector('.box-hint')) return;
    const ok = h('button', { type: 'button', 'data-testid': 'box-hint-ok' }, '알겠어요');
    const hint = h(
      'div',
      { class: 'box-hint', role: 'status', 'data-testid': 'box-hint' },
      h('b', {}, '손익비 박스 옮기기'),
      h('span', {}, '박스 빈 곳을 끌면 통째로 (위아래·과거까지)'),
      h('span', {}, '손절선·목표선을 끌면 그 가격만'),
      h('span', {}, '실수로 옮겼으면 Ctrl+Z'),
      ok,
    );
    ok.addEventListener('click', () => {
      try {
        this.d.storage.setItem(BOX_HINT_KEY, '1');
      } catch {
        // 못 담으면 다음에 또 뜬다
      }
      hint.remove();
    });
    wrap.append(hint);
  }

  private loadStructureOn(): boolean {
    try {
      return this.d.storage.getItem(STRUCTURE_KEY) !== 'off';
    } catch {
      return true;
    }
  }

  private loadVolPeakMode(): VolPeakMode {
    try {
      const v = this.d.storage.getItem(VOL_PEAK_KEY);
      // 예전 값 'on' = 켜 둔 사람 → 새 기본(파동)
      return v === 'off' || v === 'cal' ? v : 'wave';
    } catch {
      return 'wave';
    }
  }

  /** 누를 때마다 파동 → 하루/한 주 → 끔 */
  private toggleVolPeak(): void {
    this.volPeakMode = this.volPeakMode === 'wave' ? 'cal' : this.volPeakMode === 'cal' ? 'off' : 'wave';
    try {
      this.d.storage.setItem(VOL_PEAK_KEY, this.volPeakMode);
    } catch {
      // 저장 못 해도 이번 화면에는 적용
    }
    this.applyVolPeak();
  }

  private applyVolPeak(): void {
    const on = this.volPeakMode !== 'off';
    const wave = this.volPeakMode === 'wave' ? VOL_PEAK_WAVE_BARS : null;
    this.chart?.setVolumePeaks(on, wave);
    for (const p of this.viewPanes) p.setVolumePeaks(on, wave);
    this.renderVolPeakBtn();
  }

  private renderVolPeakBtn(): void {
    const btn = this.el?.volPeakBtn;
    if (!btn || !this.el) return;
    const on = this.volPeakMode !== 'off';
    const what = this.volPeakMode === 'wave' ? '파동' : this.volPeakPeriod === 'week' ? '한 주' : '하루';
    setText(this.el.volPeakPeriod, on ? ` · ${what}` : '');
    btn.setAttribute('aria-pressed', String(on));
    btn.dataset.mode = this.volPeakMode;
    btn.classList.toggle('on', on);
    const next = this.volPeakMode === 'wave' ? '하루/한 주 기준으로' : this.volPeakMode === 'cal' ? '끄기' : '파동 기준으로 켜기';
    btn.setAttribute('aria-label', `거래 터진 곳 (${on ? `${what}마다` : '꺼짐'}) · 누르면 ${next}`);
  }

  /** 끔 → 매수 → 매도 → 끔 */
  private togglePullback(): void {
    this.pullback = this.pullback === 'off' ? 'long' : this.pullback === 'long' ? 'short' : 'off';
    this.applyPullback();
    if (this.pullback !== 'long') return;
    // 윈도우 알림 허락은 버튼을 누른 순간에만 물을 수 있다 (브라우저 규칙). 처음 켤 때(매수) 한 번 묻는다
    const N = globalThis.Notification;
    if (!N) this.toast('이 브라우저는 알림을 지원하지 않습니다. 화면 표시만 됩니다.');
    else if (N.permission === 'default') void N.requestPermission().then((p) => p !== 'granted' && this.toast('알림을 허락하지 않아 화면 표시만 됩니다.'));
    else if (N.permission === 'denied') this.toast('브라우저에서 알림이 막혀 있습니다. 주소창 왼쪽 자물쇠 → 알림 허용');
  }

  private applyPullback(): void {
    const mode = this.pullback;
    this.chart?.setPullback({ long: mode === 'long', short: mode === 'short' });
    const e = this.el;
    if (!e) return;
    const name = mode === 'long' ? '매수' : mode === 'short' ? '매도' : '';
    setText(e.pullbackLabel, name ? `변곡? · ${name}` : '변곡?');
    e.pullbackBtn.dataset.mode = mode;
    e.pullbackBtn.setAttribute('aria-pressed', String(mode !== 'off'));
    e.pullbackBtn.classList.toggle('on', mode !== 'off');
    const next = mode === 'off' ? '매수로 켜기' : mode === 'long' ? '매도로 바꾸기' : '끄기';
    e.pullbackBtn.setAttribute('aria-label', `변곡? 알림 (${name || '꺼짐'}) · 누르면 ${next}`);
  }

  /** 새 눌림 신호: 화면 안내 + 윈도우 알림 (탭이 뒤에 있어도, 창이 최소화돼도 뜬다) */
  private notifyPullback(sig: PullbackSignal): void {
    const side = sig.dir === 'long' ? '▲ (매수)' : '▼ (매도)';
    const title = `${this.ui.symbol} ${tfName(this.ui.timeframe)} · 변곡? ${TURN_NAME[sig.kind]} ${side}`;
    this.toast(`🔔 ${title}`);
    const N = globalThis.Notification;
    if (N?.permission !== 'granted') return;
    try {
      const n = new N(title, { body: sig.kind === 'aggr' ? `${sig.dir === 'long' ? '바닥' : '천장'} 근처 이른 신호 — 추정일 뿐, 차트를 확인하세요` : `${sig.dir === 'long' ? '정배열' : '역배열'} 뒤 MA20 ${sig.dir === 'long' ? '지지' : '저항'} 확인 — 추정일 뿐, 차트를 확인하세요`, tag: `pullback-${this.ui.symbol}-${this.ui.timeframe}` });
      n.onclick = () => {
        window.focus();
        n.close();
      };
    } catch {
      // 알림을 못 띄워도 화면 안내는 남는다
    }
  }

  private toggleStructure(): void {
    this.structureOn = !this.structureOn;
    try {
      this.d.storage.setItem(STRUCTURE_KEY, this.structureOn ? 'on' : 'off');
    } catch {
      // 저장 못 해도 이번 화면에는 적용
    }
    this.applyStructure();
  }

  /** 차트에 구조 표시 반영 + 버튼 눌림 상태. 스윙 봉 수가 바뀌면 다시 계산 */
  private applyStructure(): void {
    this.chart?.setStructure(this.structureOn ? STRUCTURE_BARS : null);
    for (const p of this.viewPanes) p.setStructure(this.structureOn ? STRUCTURE_BARS : null);
    const btn = this.el?.structBtn;
    if (btn) {
      btn.setAttribute('aria-pressed', String(this.structureOn));
      btn.classList.toggle('on', this.structureOn);
      btn.setAttribute('aria-label', `다우 이론 구조 ${this.structureOn ? '끄기' : '켜기'}`);
    }
  }

  private renderSettings(): void {
    this.applyStructure();
    const e = this.el;
    // 바닥 크기: 저장된 값이 세 단계 밖이면(예: 5) 그 값을 고를 수 있게 한 칸 더 (안 보이면 다른 설정을 바꿀 때 1로 바뀌어 버림)
    const swingSel = e.settingsInputs.get('swingBars');
    if (swingSel instanceof HTMLSelectElement) {
      const want = String(this.settings.swingBars);
      swingSel.querySelectorAll<HTMLOptionElement>('option[data-extra]').forEach((o) => o.value !== want && o.remove());
      if (![...swingSel.options].some((o) => o.value === want)) {
        swingSel.append(h('option', { value: want, 'data-extra': '' }, swingLevelName(this.settings.swingBars)));
      }
    }
    for (const [key, control] of e.settingsInputs) control.value = String(this.settings[key]);
    // 고른 SL 방식에 해당하는 숫자 칸만 보이기
    for (const { row, modes } of e.settingRows.values()) show(row, !modes || modes.includes(this.settings.slMode));
    setText(e.modeHelp, SL_MODE_HELP[this.settings.slMode]);
    setText(e.settingsSummaryEl, settingsSummary(this.settings));
    this.renderSlBuffer();
  }

  /** 손절 줄 아래 스탑 털림 방지: 입력칸·칩, 직접 옮긴 SL이면 안내, SL이 헌팅존 안이면 경고 */
  private renderSlBuffer(): void {
    const e = this.el;
    const v = this.settings.slBufferPct;
    if (document.activeElement !== e.bufferInput) e.bufferInput.value = String(v);
    for (const b of e.bufferChips) {
      const on = Number(b.dataset.pct) === v;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    }
    const s = this.scenario;
    const hunt = s ? this.huntZoneFor(s) : null;
    const note = !s ? '' : s.source.sl === 'manual' ? '직접 옮긴 SL은 그대로' : hunt?.slInside ? '💀 SL이 헌팅존 안' : '';
    setText(e.bufferNote, note);
    e.bufferNote.dataset.kind = !note ? '' : s?.source.sl === 'manual' ? 'manual' : 'hunt';
  }

  private renderStatus(): void {
    if (!this.el) return;
    const f = this.freshness();
    const labels: Record<Freshness['status'], string> = {
      live: '실시간',
      connecting: '연결 중',
      stale: '데이터 지연',
      disconnected: '연결 끊김',
    };
    const label = this.socketState === 'reconnecting' ? '재연결 중' : labels[f.status];
    setText(this.el.status, label);
    this.el.status.title = label; // 폰에서는 점만 보이므로 누르거나 올리면 글자로
    this.el.status.dataset.state = f.status;
    setText(this.el.statusReason, f.canCreate ? '' : f.reason ?? '');
    const disabled = !f.canCreate || this.creating;
    this.el.long.disabled = disabled;
    this.el.short.disabled = disabled;
    const why = this.creating ? '자동 SL·TP 계산 중' : f.reason ?? '';
    this.el.long.title = why;
    this.el.short.title = why;
  }

  /** 패널과 차트 박스를 갱신. force면 입력 중인 칸도 덮어쓴다 */
  private renderNow(force = false): void {
    const e = this.el;
    const s = this.scenario && this.scenario.symbol === this.ui.symbol ? this.scenario : null;
    show(e.empty, !s);
    show(e.card, !!s);
    if (!s) {
      e.journalForm.render(null);
      this.chart.setOverlay(null);
      this.renderPaneOverlays(true);
      return;
    }

    const m = this.metricsFor(s);
    const tick = s.tickSize;
    const fp = (p: number | null) => (p === null ? '—' : formatPrice(p, tick));

    e.sideChip.className = `side-chip ${s.side === 'LONG' ? 'long' : 'short'}`;
    setText(e.sideChip, s.side);
    setText(e.title, `${s.symbol} · ${tfName(s.timeframe)}`);
    const nowMs = Date.now();
    setText(
      e.times,
      s.entryManual
        ? `지정가로 계산 (누를 때 시장가 ${fp(s.capturedEntry ?? s.entry)})`
        : `${sameLocalDay(s.priceTime, nowMs) ? formatClock(s.priceTime) : formatTime(s.priceTime)} ${s.priceSource === 'trade' ? '체결가' : '티커 가격'}로 계산`,
    );
    // 어제 계산이 그대로 남아 있을 때: 얼마나 됐고 지금 가격과 얼마나 벌어졌는지
    const old = planAge(s.clickedAt, s.entry, this.feed.lastPrice?.price ?? null, nowMs, !!s.entryManual);
    setText(e.planOld, old.text ?? '');
    show(e.planOld, old.text !== null);
    e.planOld.dataset.warn = String(old.warn);
    if (force || document.activeElement !== e.rrInput) {
      e.rrInput.value = m.rr === null ? '' : formatRR(m.rr).slice(2);
      e.rrInput.style.width = `${Math.max(2, e.rrInput.value.length) + 0.4}ch`;
    }
    const rrNow = e.rrInput.value;
    // 지금 손익비와 같은 칩을 켜고, SL이 진입가 반대편에 없어 TP를 정할 수 없으면 칩을 잠근다
    const rrCan = tpForRR(s.side, s.entry, s.applied.sl, 1, tick) !== null;
    const rrShown = m.rr === null ? null : formatRR(m.rr);
    // 칩 아래 금액: 운영자산이 있으면 분할 전부 체결 후 그 칩의 TP 자리에서 수익
    const chipPlan = this.sizingPlan(s).plan;
    for (const b of e.rrChips) {
      const v = Number(b.dataset.rr);
      const on = rrShown === `1:${b.dataset.rr}`;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
      b.disabled = !rrCan;
      const at = chipPlan && rrCan ? tpForRR(s.side, s.entry, s.applied.sl, v, tick) : null;
      const gain = chipPlan && at !== null ? profitAt(chipPlan, s.side, at) : null;
      setText(b.querySelector('.rr-chip-profit')!, gain === null ? '' : `+${compactUsdt(gain)}`);
      b.title = at === null ? `TP를 손익비 1:${v} 자리로` : `TP ${formatPrice(at, tick)}${gain === null ? '' : ` · 전부 체결 시 +${usdt(gain)} USDT`}`;
    }
    show(e.rrProfitNote, !!chipPlan && rrCan);
    setText(e.rrTp, s.applied.tp === null ? '' : formatPrice(s.applied.tp, tick));
    show(e.rrTp, s.applied.tp !== null);
    setText(e.rrLabel, this.sizing.splits > 1 ? '손익비 (1차만 체결 시)' : '손익비');
    e.rr.dataset.valid = String(m.valid);
    e.reasons.replaceChildren(...m.reasons.map((r) => h('li', {}, r)));

    const rows = { entry: e.entry, sl: e.sl, tp: e.tp } as const;
    const values = { entry: s.entry, sl: s.applied.sl, tp: s.applied.tp };
    for (const which of ['entry', 'sl', 'tp'] as const) {
      const row = rows[which];
      const value = values[which];
      if (force || document.activeElement !== row.input) row.input.value = value === null ? '' : formatPrice(value, tick);
    }
    setText(e.entry.pct, '');
    setText(e.sl.pct, m.riskPct === null ? '' : `−${formatPct(m.riskPct)}`);
    setText(e.tp.pct, m.rewardPct === null ? '' : `+${formatPct(m.rewardPct)}`);
    setText(e.entry.badge, s.entryManual ? '지정가' : '시장가');
    e.entry.badge.dataset.source = s.entryManual ? 'manual' : 'auto';
    for (const which of ['sl', 'tp'] as const) {
      setText(rows[which].badge, s.source[which] === 'manual' ? '수동' : '자동');
      rows[which].badge.dataset.source = s.source[which];
    }
    // 근거는 '자동'·'수동' 표시의 title로 (마우스를 올리면). 자동 SL을 못 정했으면 손절 줄 아래에 이유
    const slWhy = slRationale(s.auto.sl, s.side);
    e.sl.badge.title = slWhy;
    e.tp.badge.title = tpRationale(s.auto.tp, s.side);
    const slFailed = s.auto.sl.status !== 'ok' && s.source.sl !== 'manual';
    const hasPick = (s.auto.candidates ?? []).some((c) => c.status === 'ok');
    setText(e.slWhy, slFailed ? (hasPick ? '이 방식은 지금 손절 자리가 없어요. 위 후보 중 하나를 누르거나 손절을 직접 넣으세요' : `${slWhy}. 손절을 직접 넣거나 「어느 시간봉 바닥?」을 바꿔 보세요`) : '');
    e.slWhy.title = slFailed ? slWhy : '';
    show(e.slWhy, slFailed);
    e.slPick.render(s, this.ui.timeframe, this.currentSlTf(), PHONE.matches);
    this.renderSlBuffer();
    const plan = this.renderSizing(s);
    this.rollChanged(s.id, rrNow);
    e.journalForm.render(s);

    this.chart.setOverlay(this.overlayFor(s, this.ui.timeframe, true, plan));
    this.renderPaneOverlays(true);
  }

  /**
   * 차트 위 손익비 박스 입력. 계산기 칸은 끌 수 있게(draggable), 멀티차트의 다른 칸은 보기만 (2026-11-06:
   * 칸마다 세팅한 박스가 칸을 옮겨도 차트에 남아 있게)
   */
  private overlayFor(s: Scenario, chartTf: Timeframe, draggable: boolean, plan: SizingPlan | null = this.sizingPlan(s).plan): OverlayInput {
    const m = this.metricsFor(s);
    const tick = s.tickSize;
    const fp = (p: number | null) => (p === null ? '—' : formatPrice(p, tick));
    // 운영 금액을 넣었으면 가격 %와 실제 금액을 같이 (전부 체결 기준): '손절 −3.21% · −96.39 USDT'
    const profit =
      m.rewardDist === null
        ? null
        : plan?.profitAtTp != null
          ? `목표 +${formatPct(m.rewardPct!)} · +${usdt(plan.profitAtTp)} USDT`
          : `목표 +${fp(m.rewardDist)} (${formatPct(m.rewardPct!)})`;
    const loss =
      m.riskDist === null ? null : plan ? `손절 −${formatPct(m.riskPct!)} · −${usdt(plan.lossAtSl)} USDT` : `손절 −${fp(m.riskDist)} (${formatPct(m.riskPct!)})`;
    const center = m.valid ? `손익비 ${formatRR(m.rr!)}` : m.reasons[0] ?? '';

    const overlay: OverlayInput = {
      side: s.side,
      entry: s.entry,
      sl: s.applied.sl,
      tp: s.applied.tp,
      startTime: s.priceTime,
      endTime: null,
      extendBars: this.settings.boxExtendBars,
      draggable,
      labels: { profit, loss, center, centerValid: m.valid },
      // SL 캔들보다 큰 시간봉 차트에서는 띠가 실제보다 넓어 보이므로 그리지 않는다
      slCandle: s.auto.sl.candle && tfMs(s.auto.sl.timeframe) >= tfMs(chartTf)
        ? {
            time: s.auto.sl.candle.time,
            durationMs: barEnd(s.auto.sl.timeframe, s.auto.sl.candle.time) - s.auto.sl.candle.time,
            label: slBandLabel(s.auto.sl, s.side, chartTf),
          }
        : null,
      presets: rrLevels(s.side, s.entry, s.applied.sl, s.tickSize),
      slPresets:
        draggable && s.status === 'active'
          ? (s.auto.candidates ?? []).flatMap((c) =>
              c.status === 'ok' && c.price !== null
                ? [{ id: `slc-${c.method}`, target: 'sl' as const, price: c.price, color: SL_PICK_COLORS[c.method], label: `${slPickName(c, s.side)} −${formatPct(lossPct(s.entry, c.price))}` }]
                : [],
            )
          : [],
      splits: plan ? plan.tranches.slice(1).map((t) => ({ price: t.price, label: `${t.n}차 ${(t.share * 100).toFixed(0)}%` })) : [],
      // 분할별 체결 시 예상 평단: 2차 체결 시 … 전부 체결 시 (1차 체결 시 = 진입가라 따로 그리지 않음)
      avgLines:
        this.sizing.showAvgLine && plan && plan.tranches.length > 1
          ? plan.tranches.slice(1).map((t) => {
              const price = snapToTick(t.avgIfFilled, s.tickSize);
              const final = t.n === plan.tranches.length;
              const p = formatPrice(price, s.tickSize);
              return { price, final, label: `${final ? '전부' : `${t.n}차`} 체결 시 평단 ${p}`, short: `${final ? '전부' : `${t.n}차`} ${p}` };
            })
          : [],
      shiftBars: boxShiftOf(s),
      huntZone: this.huntZoneFor(s),
    };
    return overlay;
  }

  /** SL 기준 꼬리 끝(자동 SL을 고른 캔들의 저가·고가)에서 2~10% 바깥. 지금 SL이 그 안이면 이름표가 경고로 */
  private huntZoneFor(s: Scenario): OverlayInput['huntZone'] {
    const c = s.auto.sl.candle;
    const wick = c ? (s.side === 'LONG' ? c.low : c.high) : null;
    // SL을 직접 옮기면 구간도 같은 비율로 따라간다 (자동 SL일 때는 꼬리 끝 기준 그대로)
    const tip = huntTip(s.side, s.source.sl, s.applied.sl, wick, s.auto.sl.bufferPct ?? 0);
    if (tip === null) return null;
    const z = huntZone(s.side, tip, s.entry);
    if (!z) return null;
    const slInside = s.applied.sl !== null && inHuntZone(z, s.applied.sl);
    const label = slInside ? '스탑헌팅존 · SL이 안에 있음' : `스탑헌팅존 ${HUNT_NEAR_PCT}~${HUNT_FAR_PCT}%`;
    return { ...z, label, slInside };
  }

  /** E2E 검증용 읽기 전용 정보 */
  debugApi() {
    return {
      getScenario: () => (this.scenario ? structuredClone(this.scenario) : null),
      getLastCopied: () => this.lastCopied,
      getMetrics: () => (this.scenario ? this.metricsFor(this.scenario) : null),
      getRenderedGeometry: () => this.chart.getRenderedGeometry(),
      getVolumePeakBoxes: () => this.chart.getVolumePeakBoxes(),
      getVolumePeakPeriod: () => this.chart.getVolumePeakPeriod(),
      computeExpectedGeometry: () => this.chart.computeExpectedGeometry(),
      chartClientRect: () => this.chart.clientRect(),
      getVisibleRange: () => this.chart.getVisibleRange(),
      isPriceAutoScale: () => this.chart.isPriceAutoScale(),
      getCandleCount: () => this.store.all().length,
      getLastPrice: () => this.feed.lastPrice?.price ?? null,
      getCountdown: () => this.countdown,
      getHighlight: () => this.chart.getHighlight(),
      getTheme: () => this.themeMode,
      chartBackground: () => this.chart.backgroundColor(),
      legendBottom: () => this.chart.legendBottom(),
      getOverlayLabels: () => this.chart.getOverlayLabels(),
      isBoxSelected: () => this.chart.isBoxSelected(),
      getDrawings: () => this.chart.getDrawings(),
      getDrawState: () => this.chart.getDrawState(),
      drawLineWidth: () => DRAW_LINE_WIDTH,
      wickColors: () => this.chart.wickColors(),
      timeToX: (ms: number) => this.chart.timeToX(ms),
      getMaLast: () => this.chart.getMaLast(),
      getLegend: () => this.chart.getLegend(),
      getRecentCloses: (n: number) => this.store.all().slice(-n).map((c) => c.close),
      /** 마지막 캔들과 최신 가격을 같은 순간에 읽는다 */
      getLiveSnapshot: () => ({ lastCandle: this.store.last() ?? null, lastPrice: this.feed.lastPrice }),
      priceToClientY: (p: number) => this.chart.priceToClientY(p),
      getFeedStatus: () => this.freshness().status,
    };
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
