import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps';

// ============================================================================
// App State & MCP Bridge (max 3 concurrent tool calls to stay under host cap 4)
// ============================================================================
const PLUGIN_VERSION = '__AGY_PLUGIN_VERSION__';
const app = new App({ name: 'agy-context-dashboard', version: PLUGIN_VERSION }, {});

const state = {
  activeNav: 'overview',
  sidebarCollapsed: false,
  mobileSidebarOpen: false,
  connected: false,
  version: PLUGIN_VERSION,
  tasks: null,
  heatmap: null,
  analytics: null,
  analyticsRange: 'today',
  analyticsStart: '',
  analyticsEnd: '',
  accountsData: null,
  selectedSessionId: '',
  unlockStatus: null,
  updateStatus: null,
  serverPreset: null,
  selectedPreset: null,
  editingAliasId: null,
  confirmDeleteId: null,
  confirmDeleteTimer: null,
  isSwitchingAccount: false,
  searchQuery: '',
  kernel: {
    supported: true,
    loaded: false,
    targets: [],
    backupDir: '',
    selectedTargetId: '',
    inspection: null,
    selectedMode: '',
    selectedTemplate: '',
    drafts: {},
    resetAllPrompts: false,
    busy: false
  },
  dialogConfirmHandler: null,
  dialogConfirmBusy: false
};

let sessionReqSeq = 0;
let analyticsReqSeq = 0;
let tasksPolling = false;
let accountsPolling = false;
let heatmapCellByDate = new Map();
let lastTasksRenderSig = '';
let lastTasksRenderAt = 0;
let lastSessionsRenderSig = '';
let lastSessionsRenderAt = 0;

let inflight = 0;
const callQueue = [];

const CHART_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
  'var(--chart-7)',
  'var(--chart-8)'
];

const BAR_COLORS = [
  'var(--bar-1)',
  'var(--bar-2)',
  'var(--bar-3)',
  'var(--bar-4)'
];

function runQueued(fn) {
  return new Promise((resolve, reject) => {
    const task = async () => {
      inflight++;
      try {
        resolve(await fn());
      } catch (err) {
        reject(err);
      } finally {
        inflight--;
        if (callQueue.length > 0) {
          const next = callQueue.shift();
          next();
        }
      }
    };
    if (inflight < 3) {
      task();
    } else {
      callQueue.push(task);
    }
  });
}

async function callTool(name, args = {}) {
  return runQueued(async () => {
    const res = await app.callServerTool({ name, arguments: args });
    if (res?.isError) {
      const msg = res?.structuredContent?.error || res?.content?.[0]?.text || '操作失败';
      throw new Error(msg);
    }
    return res?.structuredContent ?? {};
  });
}

// ============================================================================
// Utilities & UI Primitives
// ============================================================================
const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtCompact(n) {
  const num = Number(n) || 0;
  if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
  if (num >= 1e6) return `${(num / 1e6).toFixed(1)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(1)}K`;
  return String(Math.round(num));
}

function fmtRelative(ms) {
  if (!ms) return '--';
  const diff = Math.max(0, Date.now() - ms);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const days = Math.floor(hr / 24);
  return `${days} 天前`;
}

function fmtDuration(ms) {
  if (!ms || ms <= 0) return '--';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remS = sec % 60;
  if (min < 60) return `${min}m ${remS}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function fmtResetShort(iso) {
  if (!iso) return '';
  const diff = Date.parse(iso) - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) return '已重置';
  const min = Math.ceil(diff / 60000);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h${min % 60 ? `${min % 60}m` : ''}`;
  const d = Math.floor(hr / 24);
  return `${d}d${hr % 24 ? `${hr % 24}h` : ''}`;
}

function quotaStatus(pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'muted';
  if (pct >= 60) return 'high';
  if (pct >= 30) return 'mid';
  if (pct > 0) return 'low';
  return 'empty';
}

const SPINNER_SVG = '<svg class="icon spinner" data-slot="spinner" data-icon="inline-start" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';

async function withButtonLoading(btn, loadingText, fn) {
  if (!btn) return fn();
  const prevHtml = btn.innerHTML;
  const prevDisabled = btn.disabled;
  btn.disabled = true;
  btn.innerHTML = `${SPINNER_SVG}<span>${esc(loadingText)}</span>`;
  try {
    return await fn();
  } finally {
    btn.disabled = prevDisabled;
    btn.innerHTML = prevHtml;
  }
}

function updateSyncClock() {
  $('topbar-sync-time').textContent = `同步于 ${new Date().toTimeString().slice(0, 8)}`;
}

function renderEmptyState(
  title,
  desc = '',
  iconPath = '<circle cx="12" cy="12" r="9"/><path d="M9 12h6"/>',
  { compact = false, actionHtml = '' } = {}
) {
  return `
    <div class="empty${compact ? ' empty-compact' : ''}" data-slot="empty">
      <div class="empty-header" data-slot="empty-header">
        <div class="empty-media" data-slot="empty-media" data-variant="icon" aria-hidden="true">
          <svg class="icon" viewBox="0 0 24 24">${iconPath}</svg>
        </div>
        <div class="empty-title" data-slot="empty-title">${esc(title)}</div>
        ${desc ? `<div class="empty-description" data-slot="empty-description">${esc(desc)}</div>` : ''}
      </div>
      ${actionHtml ? `<div class="empty-content" data-slot="empty-content">${actionHtml}</div>` : ''}
    </div>
  `;
}

let toastTimer = null;
function showToast(msg, type = 'info') {
  const el = $('toast');
  const iconMap = {
    ok: '<svg class="icon icon-ok" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>',
    warn: '<svg class="icon icon-warn" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>',
    error: '<svg class="icon icon-crit" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>',
    info: '<svg class="icon text-muted" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>'
  };
  el.innerHTML = `${iconMap[type] || iconMap.info}<span>${esc(msg)}</span>`;
  el.classList.add('visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('visible'), 3000);
}

function renderChartTipHtml(data) {
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  const rowsHtml = rows.map((r) => `
    <div class="chart-tip-row">
      <span class="chart-tip-key">
        ${r.color ? `<span class="chart-tip-dot" style="background:${esc(r.color)};"></span>` : ''}
        <span>${esc(r.label)}</span>
      </span>
      <span class="chart-tip-val mono">${esc(r.value)}</span>
    </div>
  `).join('');
  const noteHtml = data?.note?.text
    ? `<div class="chart-tip-note tone-${esc(data.note.tone || 'info')}">${esc(data.note.text)}</div>`
    : '';
  return `
    <div class="chart-tip">
      ${data?.title ? `<div class="chart-tip-title">${esc(data.title)}</div>` : ''}
      ${rowsHtml ? `<div class="chart-tip-rows">${rowsHtml}</div>` : ''}
      ${noteHtml}
    </div>
  `;
}

function showFloatingTip(anchorEl, content, { html = false } = {}) {
  if (!content) return;
  const tip = $('floating-tip');
  if (html) {
    tip.innerHTML = content;
  } else {
    tip.textContent = content;
  }
  tip.classList.add('visible');
  const rect = anchorEl.getBoundingClientRect();
  const tw = tip.offsetWidth || 180;
  const th = tip.offsetHeight || 48;
  let left = rect.left + rect.width / 2 - tw / 2;
  left = Math.max(8, Math.min(window.innerWidth - tw - 8, left));
  let top = rect.top - th - 8;
  if (top < 8) top = Math.min(window.innerHeight - th - 8, rect.bottom + 8);
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function showTipForElement(el) {
  if (!el) return;
  if (el.dataset.heatTip === '1' && el.dataset.date) {
    const c = heatmapCellByDate.get(el.dataset.date);
    if (c) {
      const tipData = c.totalTokens > 0
        ? {
            title: c.date,
            rows: [
              { label: '总计', value: `${fmtCompact(c.totalTokens)} tokens`, color: `var(--heat-${Math.max(1, c.level || 1)})` },
              { label: '输入 / 输出', value: `${fmtCompact(c.inputTokens)} / ${fmtCompact(c.outputTokens)}` },
              { label: '请求 / 费用', value: `${c.requests} 次 · $${c.cost.toFixed(2)}` }
            ]
          }
        : {
            title: c.date,
            rows: [{ label: '活跃记录', value: '无调用', color: 'var(--heat-0)' }]
          };
      showFloatingTip(el, renderChartTipHtml(tipData), { html: true });
      return;
    }
  }
  if (el.dataset.tipJson) {
    try {
      const data = JSON.parse(el.dataset.tipJson);
      showFloatingTip(el, renderChartTipHtml(data), { html: true });
      return;
    } catch {}
  }
  if (el.dataset.tip) {
    showFloatingTip(el, el.dataset.tip);
    return;
  }
  const railBtn = el.closest?.('[data-nav-label]');
  if (railBtn && ((state.sidebarCollapsed && window.innerWidth > 860) || (window.innerWidth <= 860 && !state.mobileSidebarOpen))) {
    const label = railBtn.dataset.navLabel;
    const badge = railBtn.querySelector('.rail-badge:not([hidden]), .rail-dot-badge:not([hidden])');
    const badgeText = badge?.textContent?.trim() || badge?.getAttribute('aria-label')?.trim() || '';
    const txt = badgeText ? `${label} (${badgeText})` : label;
    showFloatingTip(railBtn, txt);
  }
}

function hideFloatingTip() {
  $('floating-tip').classList.remove('visible');
}

async function copyText(text) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  }
}

// ============================================================================
// Top-Layer Dialog Exit Animation Fallback (modern-web-guidance compliant)
// ============================================================================
let supportsDisplayTransition;
function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
}

async function closeTopLayerDialog(dialog) {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400))
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  dialog.close();
}

// ============================================================================
// Theme Synchronization (Host Context -> data-theme + CSS variables)
// ============================================================================
function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
    document.documentElement.style.colorScheme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    const vars = { ...ctx.styles.variables };
    delete vars['--font-sans'];
    delete vars['--font-mono'];
    applyHostStyleVariables(vars);
  }
}

// ============================================================================
// Navigation & Breadcrumb
// ============================================================================
const NAV_META = {
  overview: { group: '监控概览', title: '汇总大看板', sub: '365 天活跃热力图、连续天数与全局运行概览' },
  tasks: { group: '监控概览', title: '多任务监控', sub: '实时追踪正在运行的任务与已完成未读会话进度' },
  analytics: { group: '诊断与用量', title: '用量分析', sub: '按时间维度分析 Token 消耗、缓存命中率、性能与费用' },
  sessions: { group: '诊断与用量', title: '会话诊断', sub: '检索本地历史会话，剖析上下文演进曲线与构成明细' },
  accounts: { group: '管理与系统', title: '账号与额度', sub: '实时模型配额监控与多账号快照矩阵切换' },
  system: { group: '管理与系统', title: '系统与解锁', sub: '256K 上下文门禁解锁、目标档位预算与插件热升级' }
};

function closeMobileSidebar() {
  if (!state.mobileSidebarOpen) return;
  state.mobileSidebarOpen = false;
  $('app-shell').classList.remove('sidebar-mobile-open');
  const backdrop = $('sidebar-backdrop');
  if (backdrop) backdrop.hidden = true;
  if (window.innerWidth <= 860) {
    $('btn-sidebar-toggle').setAttribute('aria-expanded', 'false');
  }
}

function switchNav(navId, { skipLoad = false } = {}) {
  if (!NAV_META[navId]) navId = 'overview';
  closeMobileSidebar();
  state.activeNav = navId;
  for (const btn of document.querySelectorAll('.rail-btn[data-nav]')) {
    const isCur = btn.dataset.nav === navId;
    if (isCur) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
  for (const sec of document.querySelectorAll('.view-panel')) {
    sec.hidden = sec.id !== `view-${navId}`;
  }
  $('topbar-group').textContent = NAV_META[navId].group;
  $('topbar-title').textContent = NAV_META[navId].title;
  const topInfo = $('topbar-info');
  if (topInfo) topInfo.dataset.tip = NAV_META[navId].sub;

  if (skipLoad) return;

  if (navId === 'overview') {
    if (!state.heatmap) loadHeatmap(false);
    if (!state.tasks) loadTasks();
  } else if (navId === 'tasks') {
    loadTasks();
  } else if (navId === 'analytics') {
    if (!state.analytics) loadAnalytics(false);
  } else if (navId === 'accounts') {
    if (!state.accountsData) loadAccounts(false);
  } else if (navId === 'sessions') {
    ensureSessionsLoaded();
  } else if (navId === 'system') {
    if (!state.unlockStatus) loadUnlockStatus(false);
    if (!state.updateStatus) loadUpdateStatus();
    if (!state.kernel.loaded && state.kernel.supported) loadKernelTargets();
  }
}

function toggleSidebar() {
  if (window.innerWidth <= 860) {
    state.mobileSidebarOpen = !state.mobileSidebarOpen;
    $('app-shell').classList.toggle('sidebar-mobile-open', state.mobileSidebarOpen);
    const backdrop = $('sidebar-backdrop');
    if (backdrop) backdrop.hidden = !state.mobileSidebarOpen;
    $('btn-sidebar-toggle').setAttribute('aria-expanded', String(state.mobileSidebarOpen));
    return;
  }
  state.sidebarCollapsed = !state.sidebarCollapsed;
  $('app-shell').classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
  $('btn-sidebar-toggle').setAttribute('aria-expanded', String(!state.sidebarCollapsed));
}

// ============================================================================
// View 1: Overview & 365-Day Activity Heatmap
// ============================================================================
async function loadHeatmap(force = false) {
  try {
    const data = await callTool('app_get_heatmap', { days: 365, force });
    state.heatmap = data;
    renderHeatmapView(data);
    updateSyncClock();
  } catch (err) {
    showToast(`加载热力图失败: ${err.message}`, 'error');
  }
}

function renderHeatmapView(data) {
  if (!data?.summary) return;
  const s = data.summary;

  $('ov-active-days').textContent = `${s.totalActiveDays} 天`;
  $('ov-streak').textContent = `连续 ${s.currentStreak} 天`;
  $('ov-active-rate').textContent = `活跃率 ${s.activeRatePercent}% · 最长连续 ${s.longestStreak} 天`;

  $('ov-total-tokens').textContent = s.totalTokensCompact;
  $('ov-cache-badge').textContent = `缓存 ${s.cacheHitRatio}%`;
  $('ov-cache-rate').textContent = `活跃日均消耗 ${s.avgDailyActiveCompact}`;

  $('ov-total-cost').textContent = s.totalCostFormatted;
  $('ov-total-req').textContent = `${(s.totalRequests || 0).toLocaleString()} 次生成请求`;

  $('ov-top-model').textContent = s.topModel ? s.topModel.model : '--';
  $('ov-peak-day').textContent = s.peakDay ? `峰值 ${s.peakDay.compact}` : '峰值 --';
  const peakInfo = s.peakDay ? `峰值日 ${s.peakDay.date}` : '暂无峰值';
  $('ov-top-model-sub').textContent = s.topModel
    ? `占比 ${s.topModel.sharePercent}% · ${peakInfo}`
    : peakInfo;

  $('ov-db-meta').textContent = `已聚合 ${s.databasesScanned} 个会话库`;
  $('heatmap-range-sub').textContent = `${data.startDate} ~ ${data.endDate}`;

  // Render Heatmap Grid & Month labels
  const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const grid = $('heatmap-grid');
  const monthsBar = $('heatmap-months');
  const cells = data.cells || [];
  const totalWeeks = Math.ceil(cells.length / 7);
  const monthLabels = new Array(totalWeeks).fill('');
  let lastMonth = '';
  let lastLabeledWeek = -1;
  for (let w = 0; w < totalWeeks; w++) {
    const firstCell = cells[w * 7];
    if (firstCell?.date) {
      const m = firstCell.date.slice(0, 7);
      if (m !== lastMonth) {
        const isTooCloseToNext = w === 0 && (
          (cells[7]?.date && cells[7].date.slice(0, 7) !== m) ||
          (cells[14]?.date && cells[14].date.slice(0, 7) !== m)
        );
        if (!isTooCloseToNext && (lastLabeledWeek < 0 || w - lastLabeledWeek >= 3)) {
          monthLabels[w] = MONTH_SHORT[Number(firstCell.date.slice(5, 7)) - 1] || '';
          lastLabeledWeek = w;
        }
        lastMonth = m;
      }
    }
  }
  monthsBar.innerHTML = monthLabels.map(lbl => `<span>${esc(lbl)}</span>`).join('');

  heatmapCellByDate = new Map();
  grid.innerHTML = cells.map(c => {
    heatmapCellByDate.set(c.date, c);
    const cls = c.inSpan ? 'heat-cell' : 'heat-cell out-span';
    return `<button type="button" class="${cls}" data-level="${c.level}" data-date="${esc(c.date)}" data-has-data="${c.totalTokens > 0 ? '1' : '0'}" data-heat-tip="1" aria-label="${esc(c.date)} ${fmtCompact(c.totalTokens)} tokens"></button>`;
  }).join('');

  // Render Monthly Trend Bars + Y-Axis
  const monthly = data.monthlyTrend || [];
  const mBars = $('ov-monthly-bars');
  const mAxis = $('ov-monthly-axis');
  const mYaxis = $('ov-monthly-yaxis');
  if (monthly.length === 0) {
    mBars.innerHTML = `<div class="flex-1">${renderEmptyState('暂无月度消耗数据', '在会话中使用模型后将自动统计', undefined, { compact: true })}</div>`;
    mAxis.innerHTML = '';
    if (mYaxis) mYaxis.innerHTML = '<span>--</span><span>--</span><span>0</span>';
  } else {
    const maxTok = Math.max(1, ...monthly.map(m => m.totalTokens));
    if (mYaxis) {
      mYaxis.innerHTML = `<span>${esc(fmtCompact(maxTok))}</span><span>${esc(fmtCompact(maxTok / 2))}</span><span>0</span>`;
    }
    mBars.innerHTML = monthly.map(m => {
      const pct = Math.max(4, Math.round((m.totalTokens / maxTok) * 100));
      const tipJson = JSON.stringify({
        title: m.month,
        rows: [
          { label: '总用量', value: `${m.compact} tokens`, color: 'var(--primary)' },
          { label: '生成请求', value: `${m.requests} 次` },
          { label: '预估费用', value: `$${m.cost.toFixed(2)}` }
        ]
      });
      return `<div class="hist-bar" style="height:${pct}%;" data-tip-json="${esc(tipJson)}"></div>`;
    }).join('');
    mAxis.innerHTML = monthly.map(m => `<span>${esc(m.month.slice(2))}</span>`).join('');
  }

  // Render Top Models
  const topEl = $('ov-top-models-list');
  const topModels = (data.topModels || []).slice(0, 5);
  if (topModels.length === 0) {
    topEl.innerHTML = renderEmptyState('暂无模型记录', '过去 365 天未检测到模型调用');
  } else {
    topEl.innerHTML = topModels.map((m, idx) => {
      const color = CHART_COLORS[idx % CHART_COLORS.length];
      return `
        <div class="stack gap-1">
          <div class="row-between gap-2 text-xs">
            <span class="row gap-2 min-w-0">
              <span class="color-swatch" style="background:${color};"></span>
              <span class="font-medium truncate">${esc(m.model)}</span>
            </span>
            <span class="mono text-muted shrink-0">${esc(m.compact)} · ${m.sharePercent}%</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="width:${Math.max(2, m.sharePercent)}%;background:${color};"></div>
          </div>
        </div>
      `;
    }).join('');
  }
}

// ============================================================================
// View 2: Multi-Task Monitor Kanban
// ============================================================================
async function loadTasks(force = false) {
  if (tasksPolling && !force) return;
  tasksPolling = true;
  try {
    const data = await callTool('app_get_tasks', { sessionLimit: 80, force: Boolean(force) });
    state.tasks = data;
    renderTasksViews(data);
    updateSyncClock();
  } catch (err) {
    showToast(`刷新任务监控失败: ${err.message}`, 'error');
  } finally {
    tasksPolling = false;
  }
}

function renderStepRow(s) {
  const iconMap = {
    done: '<svg class="icon icon-xs icon-ok" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>',
    in_progress: '<svg class="icon icon-xs icon-fg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4" fill="currentColor"/></svg>',
    pending: '<svg class="icon icon-xs icon-dim" viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/></svg>',
    skipped: '<svg class="icon icon-xs icon-dim" viewBox="0 0 24 24"><path d="M5 12h14"/></svg>',
    failed: '<svg class="icon icon-xs icon-crit" viewBox="0 0 24 24"><path d="m18 6-12 12"/><path d="m6 6 12 12"/></svg>'
  };
  const icon = iconMap[s.status] || iconMap.pending;
  return `<li class="step-row ${esc(s.status)}"><span class="step-mark" aria-hidden="true">${icon}</span><span class="truncate">${esc(s.title)}</span></li>`;
}

function buildTaskCostBadgeHtml(task) {
  if (!task?.estimatedCostFormatted) return '';
  const detail = task.costDetail;
  let tipAttr = `data-tip="当前会话预估 API 费用"`;
  if (detail && typeof detail.total === 'number') {
    const rows = [
      { label: '预估总计', value: `${fmtUsdDetail(detail.total)}${detail.requestCount ? ` (${detail.requestCount}次)` : ''}` },
      { label: '输入费用', value: fmtUsdDetail(detail.inputCost) },
      { label: '缓存读取', value: fmtUsdDetail(detail.cachedCost) },
      { label: '输出费用', value: fmtUsdDetail(detail.outputCost) }
    ];
    if (detail.cacheSaved > 0) {
      rows.push({ label: '缓存节省', value: fmtUsdDetail(detail.cacheSaved) });
    }
    if (Array.isArray(detail.byModel) && detail.byModel.length > 0) {
      for (const m of detail.byModel.slice(0, 3)) {
        rows.push({ label: m.model, value: fmtUsdDetail(m.cost) });
      }
    }
    tipAttr = `data-tip-json="${esc(JSON.stringify({ title: '会话预估 API 费用', rows }))}"`;
  }
  return `<span class="badge badge-secondary mono task-cost-badge shrink-0" data-slot="badge" ${tipAttr}>${esc(task.estimatedCostFormatted)}</span>`;
}

function renderTaskCard(task, isRunning) {
  const p = task.progress || {};
  const hasSteps = Array.isArray(p.steps) && p.steps.length > 0;
  const pct = hasSteps ? (p.progressPercent ?? 0) : null;
  const elapsed = isRunning && p.turnStartedAt ? fmtDuration(Date.now() - p.turnStartedAt) : fmtRelative(task.updateTimeMs);

  const metaParts = [];
  if (task.workspaceName) metaParts.push(esc(task.workspaceName));
  if (p.currentModel) metaParts.push(esc(p.currentModel));
  if (task.subagentTotal > 0) metaParts.push(`子代理 ${task.subagentRunning}/${task.subagentTotal}`);
  metaParts.push(`${task.stepCount || 0} steps`);
  if (p.latestContextTokens > 0) metaParts.push(`${fmtCompact(p.latestContextTokens)} ctx`);

  const stepsHtml = hasSteps
    ? `
      <div class="stack gap-2">
        <div class="row-between text-xs text-muted">
          <span>执行步骤</span>
          <span class="mono font-semibold step-done-summary">${p.stepsDone}/${p.stepsTotal} · ${pct}%</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" style="width:${pct}%;"></div>
        </div>
        <ul class="steps-list">${p.steps.map(renderStepRow).join('')}</ul>
      </div>
    `
    : (p.latestActivity
      ? `<div class="text-xs text-muted">${esc(p.latestActivity)}</div>`
      : (task.summary ? `<div class="text-xs text-muted">${esc(task.summary)}</div>` : ''));

  const focusHtml = p.focus
    ? `<div class="task-focus-pill"><span class="dot ${isRunning ? 'pulse' : 'done'}"></span><span class="truncate">${esc(p.focus)}</span></div>`
    : '';
  const costBadgeHtml = buildTaskCostBadgeHtml(task);

  return `
    <article class="task-card" data-conv-id="${esc(task.id)}">
      <div class="task-card-head">
        <h3 class="task-title" data-open-session="${esc(task.id)}" title="点击查看完整上下文诊断">${esc(task.title)}</h3>
        <div class="task-head-badges">
          ${costBadgeHtml}
          <span class="badge shrink-0 ${isRunning ? 'badge-running' : 'badge-done'}">${isRunning ? '运行中' : '未读'}</span>
        </div>
      </div>

      <div class="task-meta-line mono">
        <span>${metaParts.join(' <span class="meta-sep">·</span> ')}</span>
        <span class="ml-auto shrink-0">${esc(elapsed)}</span>
      </div>

      ${focusHtml}
      ${stepsHtml}

      <div class="task-actions">
        <div class="row-wrap gap-2">
          <button type="button" class="btn btn-primary btn-sm" data-slot="button" data-variant="default" data-size="sm" data-jump-conv="${esc(task.id)}" data-jump-title="${esc(task.title)}">跳转会话</button>
          <button type="button" class="btn btn-outline btn-sm" data-slot="button" data-variant="outline" data-size="sm" data-open-session="${esc(task.id)}">上下文诊断</button>
        </div>
        ${!isRunning ? `<button type="button" class="btn btn-ghost btn-sm" data-slot="button" data-variant="ghost" data-size="sm" data-mark-read="${esc(task.id)}" data-update-ms="${task.updateTimeMs}">标为已读</button>` : ''}
      </div>
    </article>
  `;
}

function buildTasksRenderSignature(running, unread) {
  const summarize = (arr) => arr.map(t => {
    const p = t.progress || {};
    return `${t.id}:${t.updateTimeMs || 0}:${t.stepCount || 0}:${t.estimatedCostFormatted || ''}:${t.subagentRunning || 0}/${t.subagentTotal || 0}:${p.focus || ''}:${p.stepsDone || 0}/${p.stepsTotal || 0}:${p.latestActivity || ''}`;
  }).join('|');
  return `${running.length}#${unread.length}#${summarize(running)}##${summarize(unread)}`;
}

function renderTasksViews(data) {
  const running = data.running || [];
  const unread = data.unread || [];
  const totalMonitored = running.length + unread.length;
  const sig = buildTasksRenderSignature(running, unread);
  const now = Date.now();
  // Skip redundant full-DOM innerHTML rebuilds during idle 5s polls when no task is running and nothing changed
  if (running.length === 0 && sig === lastTasksRenderSig && (now - lastTasksRenderAt < 60000)) {
    renderSessionsList();
    return;
  }
  lastTasksRenderSig = sig;
  lastTasksRenderAt = now;

  // Update Left Nav Badge
  const badge = $('nav-tasks-badge');
  if (totalMonitored > 0) {
    badge.hidden = false;
    badge.textContent = String(totalMonitored);
    badge.className = running.length > 0 ? 'rail-badge running' : 'rail-badge done';
  } else {
    badge.hidden = true;
  }

  // Update Overview Collapsible Live Banner
  const ovDot = $('ov-live-dot');
  ovDot.className = running.length > 0 ? 'dot pulse' : (unread.length > 0 ? 'dot done' : 'dot');
  const ovCounts = $('ov-live-counts');
  ovCounts.textContent = totalMonitored > 0
    ? `运行中 ${running.length} · 待查收 ${unread.length}`
    : '暂无活跃后台任务';
  ovCounts.className = running.length > 0 ? 'badge badge-running' : (unread.length > 0 ? 'badge badge-done' : 'badge');

  const ovCards = $('ov-live-cards');
  const combined = [...running, ...unread].slice(0, 3);
  ovCards.hidden = false;
  if (combined.length === 0) {
    ovCards.innerHTML = renderEmptyState(
      '暂无活跃任务',
      '当前没有运行中或待查收的会话',
      '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/>',
      { compact: true }
    );
  } else {
    ovCards.innerHTML = combined.map(t => {
      const p = t.progress || {};
      const isRun = t.category === 'running';
      const pct = p.stepsTotal > 0 ? `${p.stepsDone}/${p.stepsTotal}` : `${t.stepCount || 0} steps`;
      const costBadge = buildTaskCostBadgeHtml(t);
      return `
        <button type="button" class="live-mini-card" data-open-session="${esc(t.id)}">
          <span class="live-mini-row">
            <span class="font-semibold text-sm truncate">${esc(t.title)}</span>
            <span class="task-head-badges">
              ${costBadge}
              <span class="badge shrink-0 ${isRun ? 'badge-running' : 'badge-done'}">${isRun ? '运行中' : '未读'}</span>
            </span>
          </span>
          <span class="live-mini-sub text-xs text-muted truncate">${esc(p.focus || p.latestActivity || t.summary || '--')}</span>
          <span class="live-mini-row mono text-xs text-muted">
            <span class="truncate">${esc(t.workspaceName || '全局')} · ${esc(pct)}</span>
            <span class="shrink-0">${esc(fmtRelative(t.updateTimeMs))}</span>
          </span>
        </button>
      `;
    }).join('');
  }

  // Update Multi-Task Kanban View
  $('tm-count-running').textContent = `运行中 ${running.length}`;
  $('tm-count-unread').textContent = `已完成未读 ${unread.length}`;
  $('tm-col-running-num').textContent = String(running.length);
  $('tm-col-unread-num').textContent = String(unread.length);
  $('tm-mark-all-btn').disabled = unread.length === 0;

  $('tm-running-list').innerHTML = running.length > 0
    ? running.map(t => renderTaskCard(t, true)).join('')
    : renderEmptyState('暂无运行中任务', '当有后台会话执行时将实时出现在此列', '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>');

  $('tm-unread-list').innerHTML = unread.length > 0
    ? unread.map(t => renderTaskCard(t, false)).join('')
    : renderEmptyState('暂无待查收会话', '所有已完成的会话均已审阅', '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/>');

  renderSessionsList();
}

async function tryJumpToConversation(convId, title) {
  if (!convId) return;
  const label = title ? `「${title}」` : convId.slice(0, 8);
  try {
    const res = await callTool('app_jump_conversation', { conversationId: convId });
    if (res?.jumped) {
      showToast(`已跳转至会话 ${label}`, 'ok');
      return;
    }
    const convUrl = `conversation://${convId}`;
    const copied = await copyText(convUrl);
    if (res?.queued) {
      showToast(
        copied
          ? '暂未检测到展开的右侧 Context Usage 面板，已复制链接并暂存跳转（打开右侧面板即可自动跳转）'
          : '暂未检测到展开的右侧 Context Usage 面板，已暂存跳转指令',
        'warn'
      );
    } else {
      showToast(
        copied
          ? `未连接到右侧面板中继，已复制会话链接（${convId.slice(0, 8)}）`
          : `[${title || convId}](${convUrl})`,
        copied ? 'warn' : 'info'
      );
    }
  } catch {
    const convUrl = `conversation://${convId}`;
    const copied = await copyText(convUrl);
    showToast(copied ? `已复制会话链接（${convId.slice(0, 8)}）` : convUrl, copied ? 'warn' : 'info');
  }
}

// ============================================================================
// View 3: Usage Analytics (Histogram + Interactive Donut + Sortable Table)
// ============================================================================
async function loadAnalytics(force = false) {
  const seq = ++analyticsReqSeq;
  try {
    const data = await callTool('app_get_global_tokens', {
      range: state.analyticsRange,
      start: state.analyticsStart,
      end: state.analyticsEnd,
      force
    });
    if (seq !== analyticsReqSeq) return;
    state.analytics = data;
    renderAnalytics(data);
    updateSyncClock();
  } catch (err) {
    if (seq !== analyticsReqSeq) return;
    showToast(`加载用量分析失败: ${err.message}`, 'error');
  }
}

function updateCustomRangeButtonLabel() {
  const lbl = $('an-custom-range-label');
  if (!lbl) return;
  if (state.analyticsRange === 'custom' && state.analyticsStart && state.analyticsEnd) {
    const short = (s) => {
      const p = String(s || '').split('-');
      return p.length === 3 ? `${p[1]}/${p[2]}` : s;
    };
    lbl.textContent = state.analyticsStart === state.analyticsEnd
      ? short(state.analyticsStart)
      : `${short(state.analyticsStart)}–${short(state.analyticsEnd)}`;
  } else {
    lbl.textContent = '自定义范围';
  }
}

function renderAnalytics(d) {
  const dateSpan = d.startDate && d.endDate
    ? (d.startDate === d.endDate ? d.startDate : `${d.startDate} ~ ${d.endDate}`)
    : '';
  const rawLbl = String(d.rangeLabel || '').trim();
  const cleanLbl = !rawLbl || rawLbl === dateSpan || rawLbl.includes('~')
    ? (dateSpan || rawLbl || d.range || '--')
    : (dateSpan ? `${rawLbl} · ${dateSpan}` : rawLbl);
  $('an-range-badge').textContent = cleanLbl;
  if (d.startDate && d.endDate && state.analyticsRange === 'custom') {
    state.analyticsStart = d.startDate;
    state.analyticsEnd = d.endDate;
  }
  updateCustomRangeButtonLabel();

  $('an-total').textContent = d.totalTokens?.compact ?? '--';
  $('an-total-full').textContent = d.totalTokens?.full ?? '--';
  $('an-input').textContent = d.inputTokens?.compact ?? '--';
  $('an-input-full').textContent = d.inputTokens?.full ?? '--';
  $('an-output').textContent = d.outputTokens?.compact ?? '--';
  $('an-output-full').textContent = d.outputTokens?.full ?? '--';
  $('an-cost').textContent = d.costEstimate?.formatted ?? '$--';
  $('an-reqs').textContent = d.costEstimate?.requests ?? '--';

  $('an-cache').textContent = d.cacheHitRatio?.percent ?? '--%';
  const ttftVal = d.ttft?.value;
  $('an-ttft').textContent = (ttftVal !== undefined && ttftVal !== null && ttftVal !== '--') ? `${ttftVal} s` : '--';
  $('an-ttft-sub').textContent = d.ttft?.sub ?? '--';
  const spdVal = d.speed?.value;
  $('an-speed').textContent = (spdVal !== undefined && spdVal !== null && spdVal !== '--') ? `${spdVal} tok/s` : '--';
  $('an-speed-sub').textContent = d.speed?.sub ?? '--';
  $('an-avg-in').textContent = d.avgInput?.formatted ?? '--';
  $('an-avg-sub').textContent = d.avgInput?.sub ?? '--';

  // Histogram
  const chart = d.chart || {};
  const buckets = chart.buckets || [];
  const granMap = { hourly: '按小时', daily: '按天', weekly: '按周', monthly: '按月' };
  $('an-hist-gran').textContent = granMap[chart.granularity] || chart.type || '--';

  const barsEl = $('an-hist-bars');
  const axisEl = $('an-hist-axis');
  const yAxisEl = $('an-hist-yaxis');
  const maxVal = Math.max(1, ...buckets.map(b => b.rawTotal || 0));
  const activeIdx = chart.defaultActiveIndex ?? Math.max(0, buckets.length - 1);

  const setBucketHeader = (b) => {
    if (!b) return;
    $('an-b-time').textContent = b.time || '--';
    $('an-b-total').textContent = b.compactTotal || b.fullTotal || '--';
    $('an-b-in').textContent = b.inputCompact || '--';
    $('an-b-out').textContent = b.outputCompact || '--';
    $('an-b-cache').textContent = b.cacheCompact || '--';
    $('an-b-cost').textContent = b.cost || '$0.00';
  };

  if (buckets.length === 0) {
    barsEl.innerHTML = `<div class="flex-1">${renderEmptyState('当前周期暂无生成记录', '尝试切换其他统计时间范围')}</div>`;
    axisEl.innerHTML = '';
    if (yAxisEl) yAxisEl.innerHTML = '<span>--</span><span>--</span><span>0</span>';
    setBucketHeader({ time: '--', compactTotal: '--', inputCompact: '--', outputCompact: '--', cacheCompact: '--', cost: '$--' });
  } else {
    if (yAxisEl) {
      yAxisEl.innerHTML = `<span>${esc(fmtCompact(maxVal))}</span><span>${esc(fmtCompact(maxVal / 2))}</span><span>0</span>`;
    }
    barsEl.innerHTML = buckets.map((b, i) => {
      const h = b.rawTotal > 0 ? Math.max(4, Math.round((b.rawTotal / maxVal) * 100)) : 2;
      return `<div class="hist-bar ${i === activeIdx ? 'active' : ''}" data-bidx="${i}" style="height:${h}%;"></div>`;
    }).join('');
    setBucketHeader(buckets[activeIdx]);

    const labels = chart.xLabels || [];
    const step = Math.max(1, Math.ceil(labels.length / 8));
    axisEl.innerHTML = labels.filter((_, i) => i % step === 0 || i === labels.length - 1).map(l => `<span>${esc(l)}</span>`).join('');
  }

  // Model Distribution (Tokens & Interactive Donut)
  const models = d.models || [];
  $('an-model-count').textContent = `${models.length} 个模型`;
  const tokList = $('panel-dist-tokens');
  if (models.length === 0) {
    tokList.innerHTML = renderEmptyState('暂无模型统计', '当前时间范围内无调用记录');
  } else {
    tokList.innerHTML = models.slice(0, 8).map((m, idx) => {
      const mName = m.model || '--';
      const pctNum = parseFloat(String(m.percent || '0')) || 0;
      const color = CHART_COLORS[idx % CHART_COLORS.length];
      return `
        <div class="stack gap-1">
          <div class="row-between gap-2 text-xs">
            <span class="row gap-2 min-w-0">
              <span class="color-swatch" style="background:${color};"></span>
              <span class="truncate font-medium">${esc(mName)}</span>
            </span>
            <span class="mono text-muted shrink-0">${esc(m.compactTotal || m.total || '0')} · ${esc(m.percent || '0%')}</span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${Math.max(2, pctNum)}%;background:${color};"></div></div>
        </div>
      `;
    }).join('');
  }

  // Cost Donut (bucket >6 priced models into "Other" + show unpricedCount notice)
  const activePriced = models.filter(m => (m.rawCost || 0) > 0);
  const totalCost = activePriced.reduce((acc, m) => acc + m.rawCost, 0);
  $('an-donut-cost').textContent = d.costEstimate?.formatted ?? '$0.00';
  const donutSubEl = $('an-donut-sub');
  if (donutSubEl) {
    donutSubEl.textContent = d.unpricedCount > 0 ? `部分估算 (${d.unpricedCount} 未计价)` : '预估总计';
  }
  const donutSvg = $('an-donut-svg');
  const legendEl = $('an-donut-legend');
  if (totalCost <= 0) {
    donutSvg.innerHTML = '<circle cx="60" cy="60" r="44" fill="none" stroke="var(--chart-track)" stroke-width="14"/>';
    legendEl.innerHTML = renderEmptyState('暂无计费明细', '', undefined, { compact: true });
  } else {
    const r = 44;
    const circ = 2 * Math.PI * r;
    let offset = 0;
    let donutItems;
    if (activePriced.length > 6) {
      const top6 = activePriced.slice(0, 6);
      const rest = activePriced.slice(6);
      const restCost = rest.reduce((acc, m) => acc + m.rawCost, 0);
      donutItems = [
        ...top6,
        {
          model: `Other (${rest.length} 个模型)`,
          rawCost: restCost,
          cost: `$${restCost.toFixed(2)}`
        }
      ];
    } else {
      donutItems = activePriced;
    }
    donutSvg.innerHTML = donutItems.map((m, idx) => {
      const frac = m.rawCost / totalCost;
      const len = Math.max(2, frac * circ - 2.5);
      const color = CHART_COLORS[idx % CHART_COLORS.length];
      const seg = `<circle class="donut-seg" data-donut-idx="${idx}" cx="60" cy="60" r="${r}" fill="none" stroke="${color}" stroke-width="14" stroke-dasharray="${len.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}"/>`;
      offset += frac * circ;
      return seg;
    }).join('');
    legendEl.innerHTML = donutItems.map((m, idx) => {
      const color = CHART_COLORS[idx % CHART_COLORS.length];
      return `
        <div class="donut-legend-row" data-donut-idx="${idx}">
          <span class="row gap-2 min-w-0">
            <span class="color-swatch" style="background:${color};"></span>
            <span class="truncate">${esc(m.model || '--')}</span>
          </span>
          <span class="mono text-muted shrink-0">${esc(m.cost)}</span>
        </div>
      `;
    }).join('');
  }

  // Model Details Sortable Table (reset aria-sort to match fresh default sort order)
  const modelTableHead = $('an-model-table')?.tHead?.rows?.[0];
  if (modelTableHead) {
    for (const th of modelTableHead.cells) th.removeAttribute('aria-sort');
    if (modelTableHead.cells[1]) modelTableHead.cells[1].setAttribute('aria-sort', 'descending');
  }
  const parseCommaNum = (v) => Number(String(v || '0').replace(/,/g, '')) || 0;
  const maxModelTok = Math.max(1, ...models.map(m => m.rawTotal || 0));
  const tbody = $('an-model-tbody');
  if (models.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-table-cell">${renderEmptyState('当前时间范围内暂无模型明细', '尝试切换其他统计时间范围或自定义日期', undefined, { compact: true })}</td></tr>`;
    return;
  }
  tbody.innerHTML = models.map(m => {
    const mName = m.model || '--';
    const rawIn = parseCommaNum(m.input);
    const rawCache = parseCommaNum(m.cache);
    const rawOut = parseCommaNum(m.output);
    const shareW = Math.max(2, Math.round(((m.rawTotal || 0) / maxModelTok) * 100));
    return `
      <tr>
        <td data-value="${esc(mName)}">
          <div class="table-model-cell">
            <span class="truncate font-medium model-name-sans">${esc(mName)}</span>
            <span class="table-inline-bar" aria-hidden="true"><span style="width:${shareW}%;"></span></span>
          </div>
        </td>
        <td data-value="${m.rawTotal || 0}" class="font-semibold">${esc(m.compactTotal || m.total || '0')}</td>
        <td data-value="${m.rawCost || 0}">${esc(m.cost || '$0.00')}</td>
        <td data-value="${rawIn}">${esc(fmtCompact(rawIn))}</td>
        <td data-value="${rawCache}">${esc(fmtCompact(rawCache))}</td>
        <td data-value="${rawOut}">${esc(fmtCompact(rawOut))}</td>
        <td data-value="${m.requests || 0}">${m.requests || 0}</td>
      </tr>
    `;
  }).join('');
}

const tableCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function sortModelTable(button) {
  const table = $('an-model-table');
  const tbody = $('an-model-tbody');
  const th = button.closest('th');
  if (!th) return;
  const colIdx = th.cellIndex;
  const type = th.dataset.type || 'string';
  const direction = th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending';
  const factor = direction === 'ascending' ? 1 : -1;

  for (const header of table.tHead.rows[0].cells) header.removeAttribute('aria-sort');
  th.setAttribute('aria-sort', direction);

  const rows = [...tbody.rows].filter(r => r.cells.length > 1);
  rows.sort((a, b) => {
    const va = a.cells[colIdx]?.dataset.value ?? a.cells[colIdx]?.textContent.trim() ?? '';
    const vb = b.cells[colIdx]?.dataset.value ?? b.cells[colIdx]?.textContent.trim() ?? '';
    return factor * (type === 'number' ? Number(va) - Number(vb) : tableCollator.compare(va, vb));
  });

  for (const row of rows) {
    if (typeof tbody.moveBefore === 'function') tbody.moveBefore(row, null);
    else tbody.appendChild(row);
  }

  $('table-sort-status').textContent = `按 ${button.textContent.trim()} ${direction === 'ascending' ? '升序' : '降序'} 排列，共 ${rows.length} 行`;
}

function highlightDonutSegment(idx) {
  const svg = $('an-donut-svg');
  for (const seg of svg.querySelectorAll('.donut-seg')) {
    if (idx === null) {
      seg.style.opacity = '1';
      seg.setAttribute('stroke-width', '14');
    } else {
      const match = seg.dataset.donutIdx === String(idx);
      seg.style.opacity = match ? '1' : '0.28';
      seg.setAttribute('stroke-width', match ? '16' : '14');
    }
  }
}

// ============================================================================
// View 4: Accounts & Quotas Matrix
// ============================================================================
async function loadAccounts(force = false) {
  if (accountsPolling && !force) return;
  accountsPolling = true;
  try {
    const data = await callTool('app_get_accounts_quota', { force });
    state.accountsData = data;
    renderAccounts(data, { skipGridIfEditing: !force });
    updateSyncClock();
  } catch (err) {
    showToast(`获取账号额度失败: ${err.message}`, 'error');
  } finally {
    accountsPolling = false;
  }
}

function renderQuotaWindowBar(label, win, fallbackHint = '') {
  if (!win || typeof win.remainingPercent !== 'number') {
    if (!fallbackHint) return '';
    return `<div class="quota-row mono"><span class="text-muted">${esc(label)}</span><span class="text-muted text-xs">${esc(fallbackHint)}</span><span></span><span></span></div>`;
  }
  const pct = win.isEstimatedReset ? (win.cappedByWeekly ? 0 : 100) : (typeof win.effectivePercent === 'number' ? win.effectivePercent : win.remainingPercent);
  const clamped = Math.max(0, Math.min(100, pct));
  const reset = pct < 100 && win.resetTime ? fmtResetShort(win.resetTime) : (win.isEstimatedReset ? '已重置' : '');
  const resetTip = reset ? (reset === '已重置' ? '配额窗口已到重置时间' : `预计 ${reset} 后重置`) : '';
  return `
    <div class="quota-row mono">
      <span class="text-muted truncate">${esc(label)}</span>
      <div class="progress-track"><div class="progress-fill" data-status="${quotaStatus(pct)}" style="width:${clamped}%;"></div></div>
      ${reset ? `<span class="quota-reset" data-tip="${esc(resetTip)}">${esc(reset)}</span>` : '<span></span>'}
      <span class="quota-pct-val">${pct}%</span>
    </div>
  `;
}

function renderAccounts(data, { skipGridIfEditing = false } = {}) {
  const q = data.quota;
  const acctList = data.accounts?.accounts || [];
  const wkSummary = data.accounts?.weeklyTokenSummary;

  // Update Sidebar Footer Account Card
  const chipDot = $('rail-quota-dot');
  const avatarChar = $('rail-avatar-char');
  const chipName = $('rail-quota-name');
  const chipTxt = $('rail-quota-text');
  if (q?.available && q?.account) {
    const minPct = q.summary?.minRemainingPercent;
    const email = q.account.email || q.account.name || '--';
    const matched = acctList.find(a => String(a.email || '').toLowerCase() === String(email).toLowerCase());
    const shortName = String(email).split('@')[0] || email;
    const displayLabel = matched?.alias || shortName;
    avatarChar.textContent = displayLabel.slice(0, 1).toUpperCase();
    const minStatus = quotaStatus(minPct);
    chipDot.className = `avatar-badge ${minStatus !== 'muted' ? minStatus : ''}`;
    chipName.textContent = displayLabel;
    chipTxt.textContent = `最低余量 ${typeof minPct === 'number' ? `${minPct}%` : '--'}`;
  } else {
    avatarChar.textContent = '?';
    chipDot.className = 'avatar-badge';
    chipName.textContent = '未连接账号';
    chipTxt.textContent = '点击检查配额';
  }

  // Active Account Card
  const notice = $('ac-notice');
  const quotaGroupsEl = $('ac-quota-groups');
  if (!q?.available || !q?.account) {
    $('ac-avatar').textContent = '!';
    $('ac-email').textContent = '未检测到活跃账户';
    $('ac-plan').hidden = true;
    $('ac-credits').textContent = '当前离线 · 可直接切换或管理下方已保存账号快照';
    notice.className = 'alert alert-warn';
    notice.innerHTML = `
      <div class="alert-body">
        <svg class="icon alert-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>
        <div class="min-w-0">
          <div class="alert-title">${esc(q?.error || '未连接到 Antigravity 运行时')}</div>
          <div class="alert-desc">请确认 Antigravity 已登录并启用右侧「Context Inspector」Sidecar 面板，随后重试检测。</div>
        </div>
      </div>
      <button type="button" class="btn btn-outline btn-sm shrink-0" data-slot="button" data-variant="outline" data-size="sm" data-ac-retry="1">重试检测</button>
    `;
    notice.hidden = false;
    quotaGroupsEl.hidden = true;
    quotaGroupsEl.innerHTML = '';
  } else {
    const email = q.account.email || q.account.name || '--';
    $('ac-avatar').textContent = email.slice(0, 1).toUpperCase();
    $('ac-email').textContent = email;
    const plan = q.account.planName || q.account.planTier;
    $('ac-plan').hidden = !plan;
    if (plan) $('ac-plan').textContent = plan;
    const syncTime = q.fetchedAt ? new Date(q.fetchedAt).toTimeString().slice(0, 8) : '--';
    if (q.fromDiskCache) {
      $('ac-credits').textContent = `缓存快照 · 同步于 ${syncTime}（等待实时桥接恢复）`;
    } else {
      $('ac-credits').textContent = `最近同步: ${syncTime}`;
    }

    const groups = q.quotaGroups || [];
    const wkHint = wkSummary ? `7d ${wkSummary.compactTotal}` : '--';
    quotaGroupsEl.hidden = false;
    quotaGroupsEl.innerHTML = groups.length > 0
      ? groups.map(g => {
          const title = g.key === 'claude_gpt' ? 'Claude & GPT' : g.title;
          return `
            <div class="quota-group-box">
              <div class="font-semibold text-sm">${esc(title)}</div>
              ${g.fiveHour ? renderQuotaWindowBar('5小时', g.fiveHour) : ''}
              ${renderQuotaWindowBar('周额度', g.weekly, wkHint)}
            </div>
          `;
        }).join('')
      : renderEmptyState('暂无模型分组配额', '', undefined, { compact: true });
    notice.hidden = true;
    notice.innerHTML = '';
  }

  // Saved Accounts Grid (Independent Cards; never clobber active alias input during background poll)
  $('ac-saved-count').textContent = String(acctList.length);
  const grid = $('ac-accounts-grid');
  grid.dataset.count = String(acctList.length);
  const activeInGrid = grid.contains(document.activeElement) && document.activeElement?.tagName === 'INPUT';
  if (skipGridIfEditing && (state.editingAliasId || activeInGrid)) {
    return;
  }
  if (acctList.length === 0) {
    grid.innerHTML = `<div class="grid-span-all">${renderEmptyState('暂无已保存账号快照', '点击上方「刷新额度」自动同步当前登录账号，支持多账号快速对比与切换', '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" x2="19" y1="8" y2="14"/><line x1="22" x2="16" y1="11" y2="11"/>')}</div>`;
    return;
  }
  grid.innerHTML = acctList.map(acct => {
    const isEditing = state.editingAliasId === acct.id;
    const isConfirmDel = state.confirmDeleteId === acct.id;
    const eff = acct.effectiveQuota || acct.lastQuota;
    const groups = eff?.quotaGroups || [];
    const quotaRows = groups.map(g => {
      const groupTitle = g.key === 'claude_gpt' ? 'Claude & GPT' : (g.key === 'gemini' ? 'Gemini' : (g.title || '其他模型'));
      const rows = [
        g.fiveHour ? renderQuotaWindowBar('5小时', g.fiveHour) : '',
        renderQuotaWindowBar('周额度', g.weekly)
      ].filter(Boolean).join('');
      if (!rows) return '';
      return `
        <div class="quota-card-group">
          <div class="quota-card-group-title">${esc(groupTitle)}</div>
          ${rows}
        </div>
      `;
    }).filter(Boolean).join('');

    const rawEmail = acct.email || acct.accountId || '--';
    const displayName = acct.alias || (acct.email ? acct.email.split('@')[0] : '') || rawEmail;

    return `
      <div class="account-card" data-slot="card"${acct.isCurrent ? ' data-current="true"' : ''}>
        <div class="row-between gap-2">
          <div class="min-w-0 flex-1">
            ${isEditing
              ? `<div class="row gap-1">
                   <input type="text" class="input input-sm" id="alias-input-${esc(acct.id)}" value="${esc(acct.alias || '')}" placeholder="输入备注名" />
                   <button type="button" class="btn btn-primary btn-sm" data-slot="button" data-variant="default" data-size="sm" data-acct-act="save-alias" data-acct-id="${esc(acct.id)}">保存</button>
                   <button type="button" class="btn btn-outline btn-sm" data-slot="button" data-variant="outline" data-size="sm" data-acct-act="cancel-alias" data-acct-id="${esc(acct.id)}">取消</button>
                 </div>`
              : `<div class="row gap-2 min-w-0">
                   <span class="font-semibold text-sm truncate">${esc(displayName)}</span>
                   ${acct.isCurrent ? '<span class="badge badge-ok" data-slot="badge">当前</span>' : ''}
                   ${acct.planName ? `<span class="badge badge-secondary" data-slot="badge">${esc(acct.planName)}</span>` : ''}
                 </div>
                 <div class="mono text-xs text-muted truncate">${esc(rawEmail)}</div>`
            }
          </div>
        </div>

        <div class="stack gap-2">
          ${quotaRows || renderEmptyState('暂无切出配额快照', '', '<rect width="18" height="14" x="3" y="5" rx="2"/><path d="M7 15h4m4 0h2"/>', { compact: true })}
        </div>

        <div class="account-card-footer">
          <span class="mono text-xs text-muted">${acct.lastUsedAt ? `活跃 ${fmtRelative(Date.parse(acct.lastUsedAt))}` : ''}</span>
          <div class="row gap-1">
            <button type="button" class="btn btn-ghost btn-sm" data-slot="button" data-variant="ghost" data-size="sm" data-acct-act="alias" data-acct-id="${esc(acct.id)}"${state.isSwitchingAccount ? ' disabled' : ''}>备注</button>
            ${!acct.isCurrent ? `<button type="button" class="btn btn-primary btn-sm" data-slot="button" data-variant="default" data-size="sm" data-acct-act="switch" data-acct-id="${esc(acct.id)}"${state.isSwitchingAccount ? ' disabled' : ''}>切换</button>` : ''}
            ${!acct.isCurrent ? `<button type="button" class="btn btn-sm ${isConfirmDel ? 'btn-destructive-solid' : 'btn-destructive'}" data-slot="button" data-variant="destructive" data-size="sm" data-acct-act="delete" data-acct-id="${esc(acct.id)}"${state.isSwitchingAccount ? ' disabled' : ''}>${isConfirmDel ? '确认删除' : '删除'}</button>` : ''}
          </div>
        </div>
      </div>
    `;
  }).join('');
}

// ============================================================================
// View 5: Sessions Inspector (Master-Detail + Smooth Monotone AreaChart)
// ============================================================================
async function ensureSessionsLoaded() {
  if (!state.tasks) await loadTasks();
  renderSessionsList();
  const sessions = state.tasks?.sessions || [];
  if (!state.selectedSessionId && sessions.length > 0) {
    selectSession(sessions[0].id);
  }
}

function renderSessionsList() {
  const listEl = $('se-list');
  if (!listEl || !state.tasks) return;
  const q = state.searchQuery.trim().toLowerCase();
  const all = state.tasks.sessions || [];
  const filtered = q
    ? all.filter(s => (s.title || '').toLowerCase().includes(q) || (s.workspaceName || '').toLowerCase().includes(q) || s.id.toLowerCase().includes(q))
    : all;
  const sig = `${q}|${state.selectedSessionId}|${filtered.map(s => `${s.id}:${s.updateTimeMs || 0}:${s.isRunning ? 1 : 0}:${s.isUnread ? 1 : 0}:${s.stepCount || 0}:${s.estimatedCostFormatted || ''}`).join(',')}`;
  const now = Date.now();
  if (sig === lastSessionsRenderSig && (now - lastSessionsRenderAt < 60000)) {
    return;
  }
  lastSessionsRenderSig = sig;
  lastSessionsRenderAt = now;
  $('se-list-count').textContent = `显示 ${filtered.length} / ${all.length} 条会话`;

  if (filtered.length === 0) {
    listEl.innerHTML = renderEmptyState('未匹配到会话', '尝试更换搜索关键词');
    return;
  }
  listEl.innerHTML = filtered.map(s => `
    <button type="button" class="session-item ${s.id === state.selectedSessionId ? 'active' : ''}" data-select-session="${esc(s.id)}">
      <div class="row-between gap-2">
        <span class="font-medium text-sm truncate">${esc(s.title)}</span>
        ${s.isRunning ? '<span class="dot pulse"></span>' : (s.isUnread ? '<span class="dot done"></span>' : '')}
      </div>
      <div class="row-between mono text-xs text-muted">
        <span class="truncate">${esc(s.workspaceName || '全局')} · ${s.stepCount || 0} steps</span>
        <span class="shrink-0">${s.estimatedCostFormatted ? `<span class="session-list-cost">${esc(s.estimatedCostFormatted)}</span> · ` : ''}${esc(fmtRelative(s.updateTimeMs))}</span>
      </div>
    </button>
  `).join('');
}

function fmtUsdDetail(val) {
  const n = Number(val) || 0;
  if (n <= 0) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function resetSessionDetailVisuals() {
  const segIds = ['se-seg-sys', 'se-seg-tool', 'se-seg-user', 'se-seg-model'];
  for (const id of segIds) {
    const el = $(id);
    if (el) {
      el.style.width = '0%';
      delete el.dataset.tipJson;
      delete el.dataset.tip;
    }
  }
  $('se-cache-ratio').textContent = '--%';
  $('se-uncached').textContent = '--';
  $('se-output').textContent = '--';
  $('se-remaining').textContent = '--';
  $('se-body-speed').textContent = '--';
  $('se-total-speed').textContent = '--';
  $('se-ttft').textContent = '--';
  $('se-latency').textContent = '--';
  $('se-tool-total').textContent = '-- 次';
  const compStrip = $('se-compactions-strip');
  if (compStrip) { compStrip.hidden = true; compStrip.innerHTML = ''; }
  const cpLeg = $('se-tl-legend-cp');
  if (cpLeg) cpLeg.hidden = true;
  const swLeg = $('se-tl-legend-sw');
  if (swLeg) swLeg.hidden = true;
  const zcBanner = $('se-zero-cache-banner');
  if (zcBanner) { zcBanner.hidden = true; zcBanner.innerHTML = ''; }
  const avgBadge = $('se-avg-cache-badge');
  if (avgBadge) avgBadge.textContent = '累计命中率 --%';
  const cacheTbody = $('se-cache-tbody');
  if (cacheTbody) {
    cacheTbody.innerHTML = '<tr><td colspan="6" class="empty-table-cell">暂无每轮缓存记录</td></tr>';
  }
}

async function selectSession(convId) {
  const seq = ++sessionReqSeq;
  state.selectedSessionId = convId;
  renderSessionsList();
  const metaItem = (state.tasks?.sessions || []).find(s => s.id === convId);
  $('se-title').textContent = metaItem?.title || convId;
  $('se-meta-sub').textContent = `${metaItem?.workspaceName ? `${metaItem.workspaceName} · ` : ''}${convId}`;

  resetSessionDetailVisuals();
  $('se-cur-tokens').innerHTML = '<span data-slot="skeleton" class="skeleton skel-kpi"></span>';
  $('se-max-tokens').textContent = '--';
  $('se-cost-val').textContent = metaItem?.estimatedCostFormatted || '$--';
  delete $('se-cost-pill').dataset.tipJson;
  $('se-cost-pill').dataset.tip = '正在计算会话费用...';
  $('se-usage-badge').textContent = '--%';
  $('se-usage-badge').className = 'badge';
  $('se-tl-stats').textContent = '正在加载轮次曲线...';
  $('se-timeline-svg').hidden = true;
  $('se-timeline-empty').hidden = false;
  $('se-timeline-empty').innerHTML = '<span data-slot="skeleton" class="skeleton skel-chart"></span>';
  $('se-breakdown-list').innerHTML = '<span data-slot="skeleton" class="skeleton skel-line"></span><span data-slot="skeleton" class="skeleton skel-line skel-line-md"></span>';
  $('se-tools-list').innerHTML = '<span data-slot="skeleton" class="skeleton skel-line"></span><span data-slot="skeleton" class="skeleton skel-line skel-line-sm"></span>';
  const cacheTbody = $('se-cache-tbody');
  if (cacheTbody) {
    cacheTbody.innerHTML = '<tr><td colspan="6" class="empty-table-cell">正在加载每轮缓存记录...</td></tr>';
  }

  try {
    const detail = await callTool('app_get_session_detail', { conversationId: convId });
    if (seq !== sessionReqSeq || state.selectedSessionId !== convId) return;
    renderSessionDetail(detail);
  } catch (err) {
    if (seq !== sessionReqSeq || state.selectedSessionId !== convId) return;
    resetSessionDetailVisuals();
    $('se-cur-tokens').textContent = '--';
    $('se-max-tokens').textContent = '--';
    $('se-cost-val').textContent = '$--';
    delete $('se-cost-pill').dataset.tipJson;
    $('se-cost-pill').dataset.tip = '暂无会话费用数据';
    $('se-tl-stats').textContent = '暂无轮次记录';
    $('se-timeline-svg').hidden = true;
    $('se-timeline-empty').hidden = false;
    $('se-timeline-empty').innerHTML = renderEmptyState(
      '加载上下文曲线失败',
      err.message,
      '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
      { compact: true }
    );
    $('se-breakdown-list').innerHTML = renderEmptyState('暂无本地 Transcript 数据', '', undefined, { compact: true });
    $('se-tools-list').innerHTML = renderEmptyState('暂无工具调用记录', '', undefined, { compact: true });
  }
}

function formatSessionGapSec(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${m}m`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h${m}m`;
}

function getSessionTurnCacheRatio(t) {
  if (typeof t?.cache_hit_ratio === 'number') return t.cache_hit_ratio;
  const total = Number(t?.total_context) || 0;
  return total > 0 ? Number((((t?.cache_tokens || 0) / total) * 100).toFixed(1)) : 0;
}

function diagnoseTurnZeroCache(t, isCompaction = false) {
  if (!t || (Number(t.turn) || 0) <= 1 || (Number(t.cache_tokens) || 0) > 0 || isCompaction) return null;
  if (t.model_switched) {
    return { kind: 'switched', tone: 'info', text: '模型切换，缓存不跨模型复用' };
  }
  if (typeof t.same_model_gap_seconds === 'number' && t.same_model_gap_seconds >= 300) {
    return {
      kind: 'expired',
      tone: 'warn',
      text: `同模型间隔 ${formatSessionGapSec(t.same_model_gap_seconds)}，缓存可能已过期`
    };
  }
  if (typeof t.same_model_gap_seconds === 'number') {
    return {
      kind: 'anomaly',
      tone: 'crit',
      text: `同模型间隔仅 ${formatSessionGapSec(t.same_model_gap_seconds)} 却 0 缓存，疑似异常击穿`
    };
  }
  return { kind: 'first', tone: 'info', text: '该模型首次调用或无前置同模型缓存' };
}

function renderSessionCacheDiagnostics(timeline, compactions, overview) {
  const avgBadge = $('se-avg-cache-badge');
  const tbody = $('se-cache-tbody');
  const zcBanner = $('se-zero-cache-banner');
  const points = Array.isArray(timeline) ? timeline : [];

  let avgRatio = (overview && typeof overview.avgCacheHitRatio === 'number') ? overview.avgCacheHitRatio : null;
  if (avgRatio === null && points.length > 0) {
    const sumCache = points.reduce((acc, p) => acc + (p.cache_tokens || 0), 0);
    const sumWin = points.reduce((acc, p) => acc + (p.input_tokens || 0) + (p.cache_tokens || 0), 0);
    avgRatio = sumWin > 0 ? Number(((sumCache / sumWin) * 100).toFixed(1)) : 0;
  }
  if (avgBadge) {
    avgBadge.textContent = avgRatio !== null ? `累计命中率 ${avgRatio.toFixed(1)}%` : '累计命中率 --%';
  }

  const cpTurnSet = new Set((compactions || []).map(c => c.turn).filter(t => t != null));

  // 0-Cache Diagnosis Alert Banner
  if (zcBanner) {
    const missTurns = points.filter((p, idx) => {
      const turnNum = Number(p.turn) || (idx + 1);
      return turnNum > 1 && (p.cache_tokens || 0) === 0 && !p.compaction && !cpTurnSet.has(turnNum);
    });
    if (points.length > 1 && missTurns.length > 0) {
      let anomalyCnt = 0;
      let expiredCnt = 0;
      let switchedCnt = 0;
      for (const m of missTurns) {
        const diag = diagnoseTurnZeroCache(m, false);
        if (diag?.kind === 'anomaly') anomalyCnt++;
        else if (diag?.kind === 'expired') expiredCnt++;
        else if (diag?.kind === 'switched') switchedCnt++;
      }
      const parts = [];
      if (anomalyCnt > 0) parts.push(`${anomalyCnt} 轮短间隔异常 0 缓存击穿`);
      if (expiredCnt > 0) parts.push(`${expiredCnt} 轮超过 5 分钟 TTL 缓存过期`);
      if (switchedCnt > 0) parts.push(`${switchedCnt} 轮切换模型重建缓存`);
      const isCrit = anomalyCnt > 0;
      zcBanner.className = `alert ${isCrit ? 'alert-crit' : 'alert-warn'}`;
      zcBanner.innerHTML = `
        <div class="alert-body">
          <svg class="icon alert-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>
          <div class="min-w-0">
            <div class="alert-title">0 缓存未命中诊断：共检测到 ${missTurns.length} 轮非首轮交互未命中 Prompt 缓存</div>
            <div class="alert-desc">${esc(parts.join(' · ') || '检测到连续多轮未命中缓存，建议减少模型频繁切换或长间隔中断')}</div>
          </div>
        </div>
      `;
      zcBanner.hidden = false;
    } else {
      zcBanner.hidden = true;
      zcBanner.innerHTML = '';
    }
  }

  if (!tbody) return;
  if (points.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-table-cell">暂无每轮缓存记录</td></tr>';
    return;
  }

  const rows = [];
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i];
    const turnNum = Number(p.turn) || (i + 1);
    const totalCtx = Number(p.total_context || 0);
    const cacheTok = Number(p.cache_tokens || 0);
    const outTok = Number(p.output_tokens || 0);
    const ratio = Math.max(0, Math.min(100, getSessionTurnCacheRatio(p)));
    const toneColor = ratio >= 70 ? 'var(--accent-green)' : (ratio >= 40 ? 'var(--accent-amber)' : 'var(--destructive)');
    const isCp = Boolean(p.compaction || cpTurnSet.has(turnNum));
    const diag = diagnoseTurnZeroCache(p, isCp);
    const turnTag = diag
      ? `<span class="badge ${diag.tone === 'crit' ? 'badge-crit' : 'badge-warn'}" data-tip="${esc(diag.text)}">T${turnNum} · 0%</span>`
      : `T${turnNum}`;
    rows.push(`
      <tr>
        <td class="font-semibold">${turnTag}</td>
        <td style="text-align:left;"><span class="truncate model-name-sans" style="display:inline-block;max-width:190px;vertical-align:bottom;">${esc(p.model || '--')}</span></td>
        <td>${esc(totalCtx.toLocaleString())}</td>
        <td class="text-muted">${esc(cacheTok.toLocaleString())}</td>
        <td>
          <span class="cache-ratio-cell">
            <span class="cache-mini-track" aria-hidden="true"><span class="cache-mini-fill" style="width:${ratio.toFixed(1)}%;background:${toneColor};"></span></span>
            <span class="font-semibold" style="color:${toneColor};">${ratio.toFixed(1)}%</span>
          </span>
        </td>
        <td class="text-muted">${esc(outTok.toLocaleString())}</td>
      </tr>
    `);
  }
  tbody.innerHTML = rows.join('');
}

function renderSessionDetail(d) {
  if (!d?.overview) return;
  const ov = d.overview;
  const limit = ov.effectiveLimit || ov.modelLimit || d.meta?.modelLimit || 256000;
  const cur = ov.currentTotalContext || 0;
  const pct = Math.min(100, Math.round((cur / Math.max(1, limit)) * 1000) / 10);

  $('se-cur-tokens').textContent = fmtCompact(cur);
  $('se-max-tokens').textContent = fmtCompact(limit);

  const cost = d.cost || null;
  const costPill = $('se-cost-pill');
  const costValEl = $('se-cost-val');
  const totalCost = typeof cost?.total === 'number'
    ? cost.total
    : (typeof ov.estimatedCost === 'number' ? ov.estimatedCost : null);
  if (totalCost !== null) {
    const formatted = cost?.formatted || ov.estimatedCostFormatted || (totalCost > 0 && totalCost < 0.01 ? '<$0.01' : `$${totalCost.toFixed(2)}`);
    costValEl.textContent = formatted;
    const rows = [
      { label: '预估总计', value: `${fmtUsdDetail(totalCost)}${cost?.requestCount ? ` (${cost.requestCount}次)` : ''}` }
    ];
    if (cost) {
      rows.push({ label: '输入费用', value: fmtUsdDetail(cost.inputCost) });
      rows.push({ label: '缓存读取', value: fmtUsdDetail(cost.cachedCost) });
      rows.push({ label: '输出费用', value: fmtUsdDetail(cost.outputCost) });
      if (cost.cacheSaved > 0) {
        rows.push({ label: '缓存节省', value: fmtUsdDetail(cost.cacheSaved) });
      }
      if (Array.isArray(cost.byModel) && cost.byModel.length > 0) {
        for (const m of cost.byModel.slice(0, 3)) {
          rows.push({ label: m.model, value: fmtUsdDetail(m.cost) });
        }
      }
    }
    delete costPill.dataset.tip;
    costPill.dataset.tipJson = JSON.stringify({ title: '当前会话 API 费用估算', rows });

    const convId = d.meta?.conversationId || state.selectedSessionId;
    const listItem = (state.tasks?.sessions || []).find(s => s.id === convId);
    if (listItem && totalCost > 0 && listItem.estimatedCostFormatted !== formatted) {
      listItem.estimatedCost = totalCost;
      listItem.estimatedCostFormatted = formatted;
      renderSessionsList();
    }
  } else {
    costValEl.textContent = '$--';
    delete costPill.dataset.tipJson;
    costPill.dataset.tip = '暂无会话费用估算';
  }

  const badge = $('se-usage-badge');
  badge.textContent = `${pct}%`;
  badge.className = `badge ${pct >= 80 ? 'badge-crit' : pct >= 60 ? 'badge-warn' : 'badge-ok'}`;

  $('se-cache-ratio').textContent = `${ov.cacheHitRatio ?? 0}%`;
  $('se-uncached').textContent = fmtCompact(ov.uncachedTokens || 0);
  $('se-output').textContent = fmtCompact(ov.totalOutputTokens || 0);
  $('se-remaining').textContent = fmtCompact(Math.max(0, limit - cur));

  // Stacked Bar & Breakdown Color Mapping (Official 2-group uses --bar-1 + --bar-4 for high contrast)
  const bd = d.breakdown || [];
  const totalBd = Math.max(1, bd.reduce((acc, x) => acc + (x.tokens || 0), 0));
  const fillPct = Math.min(100, (cur / Math.max(1, limit)) * 100);
  const segIds = ['se-seg-sys', 'se-seg-tool', 'se-seg-user', 'se-seg-model'];
  let segItems;
  let breakdownColors;
  if (bd.length === 2) {
    segItems = [bd[0], null, null, bd[1]];
    breakdownColors = [BAR_COLORS[0], BAR_COLORS[3]];
  } else if (bd.length === 3) {
    segItems = [bd[0], bd[1], null, bd[2]];
    breakdownColors = [BAR_COLORS[0], BAR_COLORS[1], BAR_COLORS[3]];
  } else {
    segItems = [bd[0] || null, bd[1] || null, bd[2] || null, bd[3] || null];
    breakdownColors = bd.map((_, idx) => BAR_COLORS[idx % BAR_COLORS.length]);
  }
  segIds.forEach((id, idx) => {
    const el = $(id);
    if (!el) return;
    const item = segItems[idx];
    const w = item && item.tokens > 0 ? (item.tokens / totalBd) * fillPct : 0;
    el.style.width = `${w.toFixed(2)}%`;
    if (item && item.tokens > 0) {
      const tipRows = [
        { label: '占用体积', value: `${(item.tokens || 0).toLocaleString()} tokens (${item.percent ?? 0}%)`, color: BAR_COLORS[idx] }
      ];
      if (Array.isArray(item.subItems)) {
        for (const sub of item.subItems.slice(0, 5)) {
          tipRows.push({ label: sub.label, value: (sub.tokens || 0).toLocaleString() });
        }
      }
      el.dataset.tipJson = JSON.stringify({ title: item.label || item.key || '上下文分组', rows: tipRows });
    } else {
      delete el.dataset.tipJson;
    }
  });

  // Perf Strip
  const perf = d.performance || {};
  const bodySpd = perf.bodySpeed?.median ?? perf.bodySpeed?.latest;
  const totalSpd = perf.totalSpeed?.avg ?? perf.totalSpeed?.latest;
  const ttftVal = perf.ttft?.median ?? perf.ttft?.latest;
  const latTotal = perf.latency?.totalSeconds;
  $('se-body-speed').textContent = typeof bodySpd === 'number' ? bodySpd.toFixed(1) : '--';
  $('se-total-speed').textContent = typeof totalSpd === 'number' ? totalSpd.toFixed(1) : '--';
  $('se-ttft').textContent = typeof ttftVal === 'number' ? ttftVal.toFixed(2) : '--';
  $('se-latency').textContent = typeof latTotal === 'number' ? fmtDuration(latTotal * 1000) : '--';

  // Dual-Axis Smooth AreaChart Timeline + Cache Hit Log
  renderWideTimelineChart(d.timeline || [], d.compactions || [], ov);
  renderSessionCacheDiagnostics(d.timeline || [], d.compactions || [], ov);

  // Breakdown list (synchronized with Stacked Bar segments)
  $('se-breakdown-list').innerHTML = bd.length > 0
    ? bd.map((item, idx) => {
        const color = breakdownColors[idx] || BAR_COLORS[idx % BAR_COLORS.length];
        const subItems = Array.isArray(item.subItems) ? item.subItems.filter(s => (s.tokens || 0) > 0) : [];
        const subHtml = subItems.length > 0
          ? `<div class="stack gap-1 text-xs text-muted mono" style="padding-left:14px;">${subItems.slice(0, 5).map(s => `<div class="row-between gap-2"><span class="truncate">${esc(s.label)}</span><span class="shrink-0">${esc((s.tokens || 0).toLocaleString())}</span></div>`).join('')}</div>`
          : '';
        return `
          <div class="stack gap-1">
            <div class="row-between gap-2 text-xs">
              <span class="row gap-2 min-w-0">
                <span class="color-swatch" style="background:${color};"></span>
                <span class="font-medium truncate">${esc(item.label || item.key)}</span>
              </span>
              <span class="mono text-muted shrink-0">${fmtCompact(item.tokens)} (${item.percent ?? 0}%)</span>
            </div>
            <div class="progress-track"><div class="progress-fill" style="width:${Math.min(100, item.percent || 0)}%;background:${color};"></div></div>
            ${subHtml}
          </div>
        `;
      }).join('')
    : renderEmptyState('暂无构成明细');

  // Tool stats with inline share backdrop
  const toolsObj = d.toolStats && typeof d.toolStats === 'object' ? d.toolStats : {};
  const tools = Object.entries(toolsObj)
    .map(([name, info]) => ({
      name,
      count: Number(info?.count) || 0,
      tokens: Number(info?.estimatedTokens) || 0
    }))
    .sort((a, b) => b.count - a.count);
  const totalCalls = tools.reduce((acc, t) => acc + t.count, 0);
  const maxToolCalls = Math.max(1, ...tools.map(t => t.count));
  $('se-tool-total').textContent = `${totalCalls} 次`;
  $('se-tools-list').innerHTML = tools.length > 0
    ? tools.slice(0, 16).map(t => {
        const bgW = Math.max(6, Math.round((t.count / maxToolCalls) * 100));
        return `
          <div class="tool-stat-row mono">
            <div class="tool-stat-bg" style="width:${bgW}%;"></div>
            <span class="truncate">${esc(t.name)}</span>
            <span class="text-muted shrink-0">${t.count} 次 · ${fmtCompact(t.tokens)}</span>
          </div>
        `;
      }).join('')
    : renderEmptyState('暂无工具调用记录');
}

// Monotone Cubic SVG Path Builder (shadcn/ui AreaChart smooth curve)
function buildSmoothPath(points) {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  if (points.length === 2) {
    return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)} L ${points[1].x.toFixed(1)} ${points[1].y.toFixed(1)}`;
  }

  const n = points.length;
  const dx = [];
  const dy = [];
  const m = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = points[i + 1].x - points[i].x;
    dy[i] = points[i + 1].y - points[i].y;
    m[i] = dx[i] !== 0 ? dy[i] / dx[i] : 0;
  }

  const tangents = new Array(n);
  tangents[0] = m[0];
  tangents[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (m[i - 1] + m[i]) / 2;
    }
  }

  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i] / m[i];
      const b = tangents[i + 1] / m[i];
      const h = Math.hypot(a, b);
      if (h > 3) {
        const s = 3 / h;
        tangents[i] = s * a * m[i];
        tangents[i + 1] = s * b * m[i];
      }
    }
  }

  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const seg = dx[i] / 3;
    const cp1x = points[i].x + seg;
    const cp1y = points[i].y + tangents[i] * seg;
    const cp2x = points[i + 1].x - seg;
    const cp2y = points[i + 1].y - tangents[i + 1] * seg;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${points[i + 1].x.toFixed(1)} ${points[i + 1].y.toFixed(1)}`;
  }
  return d;
}

let seTimelineObserver = null;
let seLastTimelineArgs = null;

function renderWideTimelineChart(timeline, compactions, overview = null) {
  const svg = $('se-timeline-svg');
  const stage = $('se-timeline-stage');
  const compStrip = $('se-compactions-strip');
  const cpLeg = $('se-tl-legend-cp');
  const swLeg = $('se-tl-legend-sw');
  seLastTimelineArgs = { timeline, compactions, overview };

  if (stage && typeof ResizeObserver !== 'undefined' && !seTimelineObserver) {
    let rzTimer = null;
    seTimelineObserver = new ResizeObserver(() => {
      if (!seLastTimelineArgs || state.activeNav !== 'sessions') return;
      clearTimeout(rzTimer);
      rzTimer = setTimeout(() => {
        renderWideTimelineChart(
          seLastTimelineArgs.timeline,
          seLastTimelineArgs.compactions,
          seLastTimelineArgs.overview
        );
      }, 60);
    });
    seTimelineObserver.observe(stage);
  }

  const emptyEl = $('se-timeline-empty');
  if (!timeline || timeline.length === 0) {
    $('se-tl-stats').textContent = '暂无轮次记录';
    if (compStrip) { compStrip.hidden = true; compStrip.innerHTML = ''; }
    if (cpLeg) cpLeg.hidden = true;
    if (swLeg) swLeg.hidden = true;
    svg.hidden = true;
    svg.innerHTML = '';
    if (emptyEl) {
      emptyEl.hidden = false;
      emptyEl.innerHTML = renderEmptyState(
        '暂无上下文演进数据',
        '会话产生多轮上下文交互后将自动绘制曲线',
        '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>',
        { compact: true }
      );
    }
    return;
  }
  if (emptyEl) {
    emptyEl.hidden = true;
    emptyEl.innerHTML = '';
  }
  svg.hidden = false;

  const ctxOf = (t) => Number(t.total_context) || 0;
  const first = ctxOf(timeline[0]);
  const last = ctxOf(timeline[timeline.length - 1]);
  const peak = Math.max(...timeline.map(ctxOf));
  $('se-tl-stats').textContent = `共 ${timeline.length} 轮 · 首轮 ${fmtCompact(first)} · 峰值 ${fmtCompact(peak)} · 最新 ${fmtCompact(last)}`;

  const rawW = Math.round((stage?.clientWidth || 840) - 8);
  const W = Math.max(240, rawW);
  const H = Math.max(180, Math.round((stage?.clientHeight || 228) - 8));
  const hasCompactions = Array.isArray(compactions) && compactions.length > 0;
  const padL = W < 360 ? 40 : 50;
  const padR = W < 360 ? 34 : 40;
  const padT = hasCompactions ? 28 : 18;
  const padB = 26;
  const plotW = Math.max(60, W - padL - padR);
  const plotH = Math.max(60, H - padT - padB);
  const maxY = Math.max(1000, peak * 1.12);

  const xOf = (i) => timeline.length === 1 ? padL + plotW / 2 : padL + (i / (timeline.length - 1)) * plotW;
  const yOf = (v) => padT + plotH - ((v || 0) / maxY) * plotH;
  const cacheYOf = (ratio) => padT + plotH - (Math.max(0, Math.min(100, ratio)) / 100) * plotH;

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map(f => {
    const y = (padT + plotH - f * plotH).toFixed(1);
    const val = fmtCompact(f * maxY);
    return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="3 3"/><text x="${padL - 8}" y="${Number(y) + 3}" text-anchor="end" fill="var(--muted-foreground)" font-size="10" class="mono">${val}</text>`;
  }).join('');

  const rightAxisLabels = [0, 0.5, 1].map(f => {
    const y = (padT + plotH - f * plotH + 3).toFixed(1);
    return `<text x="${W - padR + 6}" y="${y}" text-anchor="start" fill="var(--accent-green)" font-size="9.5" opacity="0.88" class="mono">${Math.round(f * 100)}%</text>`;
  }).join('');

  const points = timeline.map((t, i) => ({ x: xOf(i), y: yOf(ctxOf(t)) }));
  const cachePoints = timeline.map((t, i) => {
    const ratio = getSessionTurnCacheRatio(t);
    return { x: xOf(i), y: cacheYOf(ratio), ratio };
  });

  let linePath;
  let cacheLinePath;
  let areaPath;
  if (points.length === 1) {
    const span = Math.min(28, plotW * 0.25);
    const x0 = Math.max(padL, points[0].x - span);
    const x1 = Math.min(W - padR, points[0].x + span);
    linePath = `M ${x0.toFixed(1)} ${points[0].y.toFixed(1)} L ${x1.toFixed(1)} ${points[0].y.toFixed(1)}`;
    cacheLinePath = `M ${x0.toFixed(1)} ${cachePoints[0].y.toFixed(1)} L ${x1.toFixed(1)} ${cachePoints[0].y.toFixed(1)}`;
    areaPath = `${linePath} L ${x1.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${x0.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;
  } else {
    linePath = buildSmoothPath(points);
    cacheLinePath = buildSmoothPath(cachePoints);
    const lastPt = points[points.length - 1];
    const firstPt = points[0];
    areaPath = `${linePath} L ${lastPt.x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${firstPt.x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;
  }

  // Model switch dotted vertical lines
  let switchCount = 0;
  const switchMarks = timeline.map((t, i) => {
    if (!t.model_switched) return '';
    switchCount++;
    const x = xOf(i).toFixed(1);
    const cy = points[i].y.toFixed(1);
    return `<line x1="${x}" y1="${padT}" x2="${x}" y2="${padT + plotH}" stroke="var(--status-info)" stroke-dasharray="2 3" stroke-width="1" opacity="0.75"/><circle cx="${x}" cy="${cy}" r="3" fill="var(--status-info)" stroke="var(--card)" stroke-width="1.5" pointer-events="none"/>`;
  }).join('');

  if (swLeg) {
    swLeg.hidden = switchCount === 0;
    const swTxt = $('se-tl-legend-sw-txt');
    if (swTxt) swTxt.textContent = `切模型 (${switchCount})`;
  }

  // Compaction dashed lines + diamond header anchors (do not map missing c.turn to index 0)
  const cpTurnSet = new Set();
  const compMarks = (compactions || []).map((c) => {
    let tIdx = -1;
    if (c.turn != null) {
      cpTurnSet.add(c.turn);
      tIdx = timeline.findIndex(t => (t.turn || 0) >= c.turn);
    } else if (c.before_turn != null) {
      tIdx = timeline.findIndex(t => (t.turn || 0) >= c.before_turn);
      if (tIdx >= 0 && tIdx < timeline.length - 1) tIdx += 1;
    } else if (c.step != null) {
      tIdx = timeline.findIndex(t => (t.step || 0) >= c.step);
    }
    if (tIdx < 0) return '';
    const xNum = xOf(tIdx);
    const x = xNum.toFixed(1);
    const dy = 14;
    const pts = `${x},${dy - 4} ${(xNum + 4).toFixed(1)},${dy} ${x},${dy + 4} ${(xNum - 4).toFixed(1)},${dy}`;
    return `<line x1="${x}" y1="${padT}" x2="${x}" y2="${padT + plotH}" stroke="var(--status-warn)" stroke-dasharray="4 3" stroke-width="1.25"/><polygon points="${pts}" fill="var(--card)" stroke="var(--status-warn)" stroke-width="1.5"/>`;
  }).join('');

  if (cpLeg) {
    cpLeg.hidden = !hasCompactions;
    const cpTxt = $('se-tl-legend-cp-txt');
    if (cpTxt && hasCompactions) cpTxt.textContent = `压缩 (${compactions.length})`;
  }

  if (compStrip) {
    if (hasCompactions) {
      compStrip.hidden = false;
      compStrip.innerHTML = `<span class="text-xs font-medium">上下文压缩 (${compactions.length})</span>` + compactions.map((cp, i) => {
        const turnLbl = cp.turn ? `T${cp.turn}` : (cp.before_turn ? `T${cp.before_turn}后` : '');
        const saved = cp.saved_tokens > 0 ? `-${fmtCompact(cp.saved_tokens)}` : '';
        return `<span class="compaction-chip"><span class="compaction-tag">#${cp.index || (i + 1)}</span>${turnLbl ? `<span>${esc(turnLbl)}</span>` : ''}${saved ? `<span class="text-muted">${esc(saved)}</span>` : ''}</span>`;
      }).join('');
    } else {
      compStrip.hidden = true;
      compStrip.innerHTML = '';
    }
  }

  // Key markers (Peak + Latest + Cache hit dots)
  const peakIdx = timeline.findIndex(t => ctxOf(t) === peak);
  const keyIndices = new Set([peakIdx, timeline.length - 1].filter(i => i >= 0));
  const keyDots = [...keyIndices].map(i => {
    const pt = points[i];
    const cp = cachePoints[i];
    const isPeak = i === peakIdx;
    return `
      <circle cx="${cp.x.toFixed(1)}" cy="${cp.y.toFixed(1)}" r="2.6" fill="var(--accent-green)" stroke="var(--card)" stroke-width="1.5" pointer-events="none"/>
      <circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${isPeak ? 4.5 : 3.5}" fill="${isPeak ? 'var(--status-info)' : 'var(--foreground)'}" stroke="var(--card)" stroke-width="2" pointer-events="none"/>
    `;
  }).join('');

  // Invisible hit bands for smooth crosshair hover across every turn
  const bandW = timeline.length > 1 ? plotW / (timeline.length - 1) : plotW;
  const hitZones = timeline.map((t, i) => {
    const val = ctxOf(t);
    const pt = points[i];
    const cp = cachePoints[i];
    const isPeak = i === peakIdx;
    const turnNum = Number(t.turn) || (i + 1);
    const rx = Math.max(padL, pt.x - bandW / 2);
    const rw = Math.min(W - padR, pt.x + bandW / 2) - rx;
    const sw = t.model_switched ? ` · 切换至 ${t.model || '新模型'}` : '';
    const isCp = Boolean(t.compaction || cpTurnSet.has(turnNum));
    const diag = diagnoseTurnZeroCache(t, isCp);
    const tipRows = [
      { label: '上下文总量', value: fmtCompact(val), color: isPeak ? 'var(--status-info)' : 'var(--foreground)' },
      { label: '缓存命中率', value: `${cp.ratio.toFixed(1)}%`, color: 'var(--accent-green)' },
      { label: 'Prompt 缓存', value: fmtCompact(t.cache_tokens || 0) },
      { label: '未缓存输入', value: fmtCompact(t.input_tokens || 0) },
      { label: '生成输出', value: fmtCompact(t.output_tokens || 0) }
    ];
    if (t.model) {
      tipRows.push({ label: '模型', value: t.model, color: t.model_switched ? 'var(--status-info)' : undefined });
    }
    if (t.same_model_prev_turn != null && typeof t.same_model_gap_seconds === 'number') {
      tipRows.push({ label: '距同模型上轮', value: `${formatSessionGapSec(t.same_model_gap_seconds)} (T${t.same_model_prev_turn})` });
    }
    const tipData = {
      title: `第 ${turnNum} 轮${isPeak ? ' · PEAK' : ''}${sw}`,
      rows: tipRows,
      ...(diag ? { note: { text: diag.text, tone: diag.tone } } : {})
    };
    return `<rect class="tl-hit" x="${rx.toFixed(1)}" y="${padT}" width="${Math.max(4, rw).toFixed(1)}" height="${plotH}" fill="transparent" style="cursor:crosshair;" data-cx="${pt.x.toFixed(1)}" data-cy="${pt.y.toFixed(1)}" data-ccy="${cp.y.toFixed(1)}" data-tip-json="${esc(JSON.stringify(tipData))}"/>`;
  }).join('');

  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.innerHTML = `
    <defs>
      <linearGradient id="tlAreaGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="var(--foreground)" stop-opacity="0.14"/>
        <stop offset="100%" stop-color="var(--foreground)" stop-opacity="0.01"/>
      </linearGradient>
    </defs>
    ${gridLines}
    ${rightAxisLabels}
    ${switchMarks}
    ${compMarks}
    <path d="${areaPath}" fill="url(#tlAreaGrad)"/>
    <path d="${cacheLinePath}" fill="none" stroke="var(--accent-green)" stroke-width="1.5" stroke-dasharray="4 3" stroke-linecap="round" stroke-linejoin="round" opacity="0.88"/>
    <path d="${linePath}" fill="none" stroke="var(--foreground)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
    ${keyDots}
    <line id="tl-crosshair" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="var(--muted-foreground)" stroke-dasharray="3 3" stroke-width="1" opacity="0" pointer-events="none"/>
    <circle id="tl-hover-cache-dot" cx="0" cy="0" r="3.4" fill="var(--accent-green)" stroke="var(--card)" stroke-width="1.5" opacity="0" pointer-events="none"/>
    <circle id="tl-hover-dot" cx="0" cy="0" r="4.5" fill="var(--foreground)" stroke="var(--card)" stroke-width="2" opacity="0" pointer-events="none"/>
    ${hitZones}
    <text x="${padL}" y="${H - 6}" fill="var(--muted-foreground)" font-size="10" class="mono">T1</text>
    <text x="${W - padR}" y="${H - 6}" text-anchor="end" fill="var(--muted-foreground)" font-size="10" class="mono">T${timeline.length}</text>
  `;
}

// ============================================================================
// View 6: System, Unlock (Radio Cards), Kernel Inspector & OTA Updater
// ============================================================================
const KERNEL_MODES = ['stock', '512k', '900k', 'dynamic'];
const VALID_PRESETS = ['256k', '512k', '900k', 'dynamic'];
const kernelTextEncoder = new TextEncoder();
let restartFallbackTimer = null;

function clearRestartFallbackTimer() {
  if (restartFallbackTimer) {
    clearTimeout(restartFallbackTimer);
    restartFallbackTimer = null;
  }
}

function normalizePresetKey(raw) {
  const k = String(raw || '').trim().toLowerCase();
  return VALID_PRESETS.includes(k) ? k : '';
}

function presetDisplayLabel(preset) {
  switch (preset) {
    case '256k': return '256K (官方默认)';
    case '512k': return '512K';
    case '900k': return '900K';
    case 'dynamic': return '动态上限';
    default: return '';
  }
}

function syncPresetStatusUi() {
  const noteEl = $('sy-preset-server-note');
  const dirtyEl = $('sy-preset-dirty-badge');
  const applyBtn = $('sy-unlock-btn');
  if (noteEl) {
    noteEl.textContent = state.serverPreset
      ? `当前预设档位: ${presetDisplayLabel(state.serverPreset)}`
      : '当前预设档位: 检测中...';
  }
  const hasPendingChange = Boolean(
    state.selectedPreset &&
    (!state.serverPreset || state.selectedPreset !== state.serverPreset)
  );
  if (dirtyEl) dirtyEl.hidden = !hasPendingChange;
  if (applyBtn && !applyBtn.disabled && !applyBtn.querySelector('.spinner')) {
    applyBtn.textContent = hasPendingChange ? '保存并应用上下文设置' : '应用上下文设置';
  }
}

async function loadUnlockStatus(force = false, { syncSelection = false } = {}) {
  try {
    const data = await callTool('app_unlock_action', { action: 'status', force });
    state.unlockStatus = data;
    renderUnlockStatus(data, { syncSelection });
  } catch (err) {
    showToast(`检测解锁状态失败: ${err.message}`, 'error');
  }
}

function setPresetRadioSelection(preset) {
  const target = normalizePresetKey(preset);
  for (const card of document.querySelectorAll('#sy-preset-group [role="radio"]')) {
    card.setAttribute('aria-checked', String(Boolean(target && card.dataset.preset === target)));
  }
  syncPresetStatusUi();
}

function renderUnlockStatus(d, { syncSelection = false } = {}) {
  if (!d) return;
  const serverPreset = normalizePresetKey(d.activePreset || d.preset);
  const prevServer = state.serverPreset;
  if (serverPreset) state.serverPreset = serverPreset;
  if (syncSelection || !state.selectedPreset || state.selectedPreset === prevServer) {
    state.selectedPreset = state.serverPreset || '';
  }
  setPresetRadioSelection(state.selectedPreset);

  const rawTargets = [d.desktop, d.cli, ...(Array.isArray(d.targets) ? d.targets : [])].filter(Boolean);
  const existingTargets = rawTargets.filter(t => t.exists);
  const supportedTargets = existingTargets.filter(t => t.supported !== false);
  const unlocked = supportedTargets.some(t => t.isUnlocked);

  const badge = $('sy-unlock-badge');
  if (existingTargets.length === 0) {
    badge.textContent = '未检测到目标';
    badge.className = 'badge card-action';
  } else if (supportedTargets.length === 0) {
    badge.textContent = '暂不支持';
    badge.className = 'badge badge-warn card-action';
  } else {
    badge.textContent = unlocked ? '已解锁' : '官方默认 (256K)';
    badge.className = `badge card-action ${unlocked ? 'badge-ok' : ''}`;
  }

  const renderTarget = (info, badgeId, pathId) => {
    const b = $(badgeId);
    const p = $(pathId);
    if (!info || !info.exists) {
      b.textContent = '未找到';
      b.className = 'badge shrink-0';
      p.textContent = '未检测到可执行文件';
      p.removeAttribute('title');
      return;
    }
    const verTag = info.appVersion ? ` · v${info.appVersion}` : '';
    if (info.supported === false) {
      b.textContent = `暂不支持${verTag}`;
      b.className = 'badge shrink-0 badge-warn';
      p.textContent = info.reason ? `${info.path || '--'} · ${info.reason}` : (info.path || '--');
      p.title = p.textContent;
      return;
    }
    const modeTag = info.isUnlocked && info.mode ? ` (${String(info.mode).toUpperCase()})` : '';
    const staleTag = info.staleBackup
      ? (info.canAutoRebaseline ? ' · 可重设基线' : ' · 外部修改(需先恢复)')
      : '';
    b.textContent = `${info.isUnlocked ? `已解锁${modeTag}` : '未解锁'}${verTag}${staleTag}`;
    if (info.staleBackup && !info.canAutoRebaseline) {
      b.className = 'badge shrink-0 badge-crit';
    } else if (info.isUnlocked && !info.staleBackup) {
      b.className = 'badge shrink-0 badge-ok';
    } else {
      b.className = 'badge shrink-0 badge-warn';
    }
    p.textContent = info.path || '--';
    p.title = info.reason || info.path || '';
  };
  renderTarget(d.desktop, 'sy-desktop-badge', 'sy-desktop-path');
  renderTarget(d.cli, 'sy-cli-badge', 'sy-cli-path');

  const allBlocked =
    existingTargets.length === 0 ||
    existingTargets.every(t => t.supported === false || (t.staleBackup && !t.canAutoRebaseline));
  $('sy-unlock-btn').disabled = allBlocked;
  syncPresetStatusUi();

  const hasBackup = rawTargets.some(t => t.hasBackup || t.backupAvailable);
  $('sy-restore-btn').disabled = !hasBackup;
}

async function loadUpdateStatus(force = false) {
  try {
    const data = await callTool('app_update_action', { action: 'check', force });
    state.updateStatus = data;
    state.version = data.currentVersion || state.version;
    $('rail-version').textContent = `v${state.version}`;
    $('sy-curr-ver').textContent = `v${data.currentVersion || '--'}`;
    $('sy-latest-ver').textContent = `v${data.latestVersion || data.currentVersion || '--'}`;
    $('sy-release-date').textContent = data.releaseDate ? String(data.releaseDate).slice(0, 10) : '--';
    $('sy-changelog').textContent = data.changelog || '暂无更新日志';

    const hasUpd = Boolean(data.hasUpdate);
    $('nav-update-badge').hidden = !hasUpd;
    $('sy-apply-update').hidden = !hasUpd;
    const vb = $('sy-ver-badge');
    vb.textContent = hasUpd ? '发现新版本' : '已是最新';
    vb.className = `badge card-action ${hasUpd ? 'badge-brand' : 'badge-ok'}`;
  } catch (err) {
    $('sy-changelog').textContent = `检查更新失败: ${err.message}`;
  }
}

// ============================================================================
// Shared In-App Confirm AlertDialog & Restart Fallback Guard
// ============================================================================
function setDialogError(title, desc) {
  const errBox = $('dlg-error');
  if (!errBox) return;
  if (!title && !desc) {
    errBox.hidden = true;
    errBox.innerHTML = '';
    return;
  }
  errBox.hidden = false;
  errBox.innerHTML = `
    <div class="alert-body">
      <svg class="icon alert-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>
      <div class="min-w-0">
        <div class="alert-title">${esc(title || '操作失败')}</div>
        <div class="alert-desc">${esc(desc || '')}</div>
      </div>
    </div>
  `;
}

function openConfirmDialog({
  title,
  descHtml,
  cancelLabel = '取消',
  confirmLabel = '确认执行',
  confirmVariant = 'primary',
  onConfirm
}) {
  clearRestartFallbackTimer();
  state.dialogConfirmBusy = false;
  state.dialogConfirmHandler = onConfirm || null;
  $('dlg-title').textContent = title || '确认操作';
  $('dlg-desc').innerHTML = descHtml || '';
  setDialogError('', '');
  $('dlg-cancel').textContent = cancelLabel;
  $('dlg-cancel').disabled = false;
  const btn = $('dlg-confirm');
  btn.disabled = false;
  btn.textContent = confirmLabel;
  btn.className = `btn ${confirmVariant === 'destructive' ? 'btn-destructive' : 'btn-primary'} btn-sm`;
  btn.setAttribute('data-variant', confirmVariant === 'destructive' ? 'destructive' : 'default');
  $('restart-dialog').showModal();
}

function openRestartDialog(targetLabel) {
  openConfirmDialog({
    title: '重启 Antigravity 使账号生效',
    descHtml: `已切换至账号 <strong id="dlg-target-acct" class="mono dialog-target-acct">${esc(targetLabel)}</strong>，需要重启 Antigravity 客户端完成会话与凭证切换。`,
    cancelLabel: '稍后手动重启',
    confirmLabel: '立即重启',
    confirmVariant: 'primary',
    onConfirm: async () => {
      const btn = $('dlg-confirm');
      btn.disabled = true;
      btn.innerHTML = `${SPINNER_SVG}<span>重启中...</span>`;
      clearRestartFallbackTimer();
      try {
        const res = await callTool('app_account_action', { action: 'restart' });
        if (!res.success) throw new Error(res.error || '重启失败');
        showToast('正在重启 Antigravity...', 'ok');
        restartFallbackTimer = setTimeout(() => {
          const dlg = $('restart-dialog');
          if (!dlg?.open) return;
          setDialogError('重启超时未自动退出', '10 秒内未检测到 Antigravity 关闭，请点击下方按钮重试或手动重启客户端。');
          btn.disabled = false;
          btn.textContent = '重试重启';
        }, 10000);
      } catch (err) {
        clearRestartFallbackTimer();
        setDialogError('重启失败', err.message);
        btn.disabled = false;
        btn.textContent = '重试重启';
      }
    }
  });
}

// ============================================================================
// View 6B: Target Kernel Inspector & Built-in System Prompt Editor
// ============================================================================
function renderKernelAlertBox(id, title, desc, tone = 'crit') {
  const el = $(id);
  if (!el) return;
  if (!title && !desc) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  el.className = `alert${tone === 'crit' ? ' alert-crit' : tone === 'warn' ? ' alert-warn' : ''}`;
  el.innerHTML = `
    <div class="alert-body">
      <svg class="icon alert-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>
      <div class="min-w-0">
        ${title ? `<div class="alert-title">${esc(title)}</div>` : ''}
        ${desc ? `<div class="alert-desc">${esc(desc)}</div>` : ''}
      </div>
    </div>
  `;
}

function kernelDraftKey(targetId, tplName) {
  return `${targetId}\u0000${tplName}`;
}

function isUnknownCustomizationToolError(err) {
  const msg = String(err?.message || err || '');
  return /unknown tool|method not found|-32601|unsupported tool/i.test(msg);
}

function setKernelUnsupported(reasonText) {
  state.kernel.supported = false;
  state.kernel.loaded = true;
  state.kernel.busy = false;
  const notice = $('sy-k-unsupported-notice');
  if (notice) notice.hidden = false;
  if ($('sy-k-unsupported-desc') && reasonText) {
    $('sy-k-unsupported-desc').textContent = reasonText;
  }
  updateKernelActionAvailability();
}

function setKernelBusy(busy, label = '处理中...') {
  state.kernel.busy = Boolean(busy);
  const badge = $('sy-k-busy-badge');
  if (badge) {
    badge.hidden = !busy;
    badge.textContent = label;
  }
  updateKernelActionAvailability();
}

function currentKernelTemplate() {
  const insp = state.kernel.inspection;
  if (!insp || !Array.isArray(insp.templates)) return null;
  return insp.templates.find(t => t.name === state.kernel.selectedTemplate) || null;
}

function validateKernelPrompt(content, tpl) {
  if (!tpl) return { ok: true, bytes: 0, cap: 0, err: '' };
  const text = String(content ?? '');
  const bytes = kernelTextEncoder.encode(text).length;
  const cap = typeof tpl.capacity === 'number' ? tpl.capacity : 0;
  if (text.includes('\0')) {
    return { ok: false, bytes, cap, err: '提示词不能包含 NUL 空字符 (\\0)。' };
  }
  if (text.includes('{{') || text.includes('}}')) {
    const openCount = (text.match(/\{\{/g) || []).length;
    const closeCount = (text.match(/\}\}/g) || []).length;
    const detail = openCount !== closeCount
      ? `检测到未闭合的 {{ / }} (${openCount} 对 {{, ${closeCount} 对 }})；`
      : '';
    return {
      ok: false,
      bytes,
      cap,
      err: `${detail}自定义提示词仅接受纯文本，请移除 Go 模板指令 {{ … }}；如需官方原版模板请开启「重置全部提示词」后应用。`
    };
  }
  if (cap > 0 && bytes > cap) {
    return {
      ok: false,
      bytes,
      cap,
      err: `当前 UTF-8 长度 ${bytes.toLocaleString()} 字节超出槽位上限 ${cap.toLocaleString()} 字节，无法安全写入二进制。`
    };
  }
  return { ok: true, bytes, cap, err: '' };
}

async function loadKernelTargets(force = false) {
  const k = state.kernel;
  if (!k.supported && !force) return;
  renderKernelAlertBox('sy-k-err', '', '');
  renderKernelAlertBox('sy-k-msg', '', '');
  setKernelBusy(true, '扫描目标中...');
  try {
    const data = await callTool('app_customization_list', {});
    k.supported = true;
    k.loaded = true;
    const notice = $('sy-k-unsupported-notice');
    if (notice) notice.hidden = true;
    k.targets = Array.isArray(data?.targets) ? data.targets : [];
    k.backupDir = data?.backupDir || '';
    if ($('sy-k-backup-dir')) {
      $('sy-k-backup-dir').textContent = `备份目录: ${k.backupDir || '--'}`;
    }
    const stillValid = k.targets.some(t => t.id === k.selectedTargetId && t.exists);
    if (!stillValid) {
      const firstExisting = k.targets.find(t => t.exists);
      k.selectedTargetId = firstExisting ? firstExisting.id : (k.targets[0]?.id || '');
      k.selectedTemplate = '';
      k.selectedMode = '';
    }
    renderKernelTargets();
    setKernelBusy(false);
    if (k.selectedTargetId && k.targets.some(t => t.id === k.selectedTargetId && t.exists)) {
      await inspectKernelTarget(k.selectedTargetId);
    } else {
      k.inspection = null;
      renderKernelInspection();
      renderKernelAlertBox('sy-k-err', '未检测到可用二进制目标', '未在本机发现可执行程序文件。', 'warn');
    }
  } catch (err) {
    setKernelBusy(false);
    if (isUnknownCustomizationToolError(err)) {
      setKernelUnsupported('当前 MCP 服务端未提供 app_customization_list / inspect / apply 工具，请先升级至最新版插件并重启 Antigravity。');
      return;
    }
    renderKernelAlertBox('sy-k-err', '扫描内核目标失败', err.message, 'crit');
  }
}

function renderKernelTargets() {
  const sel = $('sy-k-target-select');
  if (!sel) return;
  const targets = state.kernel.targets || [];
  if (targets.length === 0) {
    sel.innerHTML = '<option value="">未发现可选目标</option>';
    return;
  }
  sel.innerHTML = targets.map(t => {
    const suffix = t.exists ? '' : ' (未检测到)';
    const label = `${t.label || t.id}${t.path ? ` — ${t.path}` : ''}${suffix}`;
    return `<option value="${esc(t.id)}" ${t.exists ? '' : 'disabled'} ${t.id === state.kernel.selectedTargetId ? 'selected' : ''}>${esc(label)}</option>`;
  }).join('');
}

async function inspectKernelTarget(targetId) {
  if (!targetId || !state.kernel.supported) return;
  renderKernelAlertBox('sy-k-err', '', '');
  renderKernelAlertBox('sy-k-msg', '', '');
  setKernelBusy(true, '深度检测中...');
  try {
    const data = await callTool('app_customization_inspect', { targetId });
    state.kernel.inspection = data;
    const ctxMode = data?.context?.mode;
    state.kernel.selectedMode = KERNEL_MODES.includes(ctxMode) ? ctxMode : '';
    const templates = Array.isArray(data?.templates) ? data.templates : [];
    if (!templates.some(t => t.name === state.kernel.selectedTemplate)) {
      const firstEditable = templates.find(t => t.editable);
      state.kernel.selectedTemplate = firstEditable ? firstEditable.name : (templates[0]?.name || '');
    }
    renderKernelInspection();
  } catch (err) {
    if (isUnknownCustomizationToolError(err)) {
      setKernelUnsupported('当前 MCP 服务端未提供 app_customization_inspect 工具。');
      return;
    }
    state.kernel.inspection = null;
    renderKernelInspection();
    renderKernelAlertBox('sy-k-err', '内核检测失败', err.message, 'crit');
  } finally {
    setKernelBusy(false);
  }
}

function renderKernelInspection() {
  const k = state.kernel;
  const insp = k.inspection;
  $('sy-k-path').textContent = insp?.path || '--';
  const hashEl = $('sy-k-hash');
  hashEl.textContent = insp?.hash || '--';
  hashEl.title = insp?.hash || '';

  const ctx = insp?.context || null;
  const kindLabel = ctx?.targetKind === 'cli' ? ' · CLI' : ctx?.targetKind === 'server' ? ' · Server' : '';
  $('sy-k-arch').textContent = insp ? `${insp.format || '--'} / ${insp.arch || '--'}${kindLabel}` : '--';

  const supported = Boolean(ctx?.supported);
  $('sy-k-supported').textContent = insp ? (supported ? '支持' : '不支持') : '--';
  const modeDisplay = !ctx?.mode
    ? '--'
    : ctx.mode === 'mixed'
      ? 'mixed (门禁模式不一致)'
      : ctx.mode === 'unknown'
        ? 'unknown (未识别)'
        : String(ctx.mode).toUpperCase();
  $('sy-k-mode').textContent = modeDisplay;

  const reasonRow = $('sy-k-reason-row');
  if (reasonRow) {
    reasonRow.hidden = !(ctx && ctx.reason);
    $('sy-k-reason').textContent = ctx?.reason || '--';
  }

  let backupTxt = '--';
  if (insp) {
    if (insp.staleBackup) {
      backupTxt = insp.canAutoRebaseline ? '客户端已更新 (可自动/手动重建基线)' : '外部修改 (已禁止覆盖备份)';
    } else {
      backupTxt = insp.backupAvailable ? '可用 (校验通过)' : '尚未创建 (首次修改时自动备份)';
    }
  }
  $('sy-k-backup').textContent = backupTxt;

  const backupPathRow = $('sy-k-backup-path-row');
  if (backupPathRow) {
    backupPathRow.hidden = !insp?.backupPath;
    $('sy-k-backup-path').textContent = insp?.backupPath || '--';
  }

  const rebaselineRow = $('sy-k-rebaseline-row');
  if (rebaselineRow) {
    rebaselineRow.hidden = !(insp && insp.staleBackup && insp.canAutoRebaseline);
  }

  renderKernelAlertBox('sy-k-warn', insp?.warning ? '内核基线提醒' : '', insp?.warning || '', 'warn');

  const gates = Array.isArray(ctx?.gates) ? ctx.gates : [];
  $('sy-k-gates-count').textContent = String(gates.length);
  const gatesList = $('sy-k-gates-list');
  if (gates.length === 0) {
    gatesList.innerHTML = `<div class="text-xs text-muted mono">${insp ? '未识别到上下文门控偏移' : '--'}</div>`;
  } else {
    gatesList.innerHTML = gates.map(g => {
      const hexOff = typeof g.offset === 'number' ? `0x${g.offset.toString(16)}` : '--';
      return `
        <div class="kernel-gate-row">
          <span>${esc(g.id || '--')}</span>
          <span class="text-muted">${esc(g.mode || '--')} @ ${esc(hexOff)}</span>
        </div>
      `;
    }).join('');
  }

  renderKernelModeButtons();
  renderKernelTemplateControls();
  updateKernelActionAvailability();
}

function renderKernelModeButtons() {
  for (const btn of document.querySelectorAll('#sy-k-mode-group [data-k-mode]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.kMode === state.kernel.selectedMode));
  }
}

function renderKernelTemplateControls() {
  const k = state.kernel;
  const sel = $('sy-k-tpl-select');
  const templates = Array.isArray(k.inspection?.templates) ? k.inspection.templates : [];
  if (templates.length === 0) {
    sel.innerHTML = `<option value="">${k.inspection ? '未检测到内置提示词槽位' : '尚未扫描目标'}</option>`;
    k.selectedTemplate = '';
  } else {
    if (!templates.some(t => t.name === k.selectedTemplate)) {
      k.selectedTemplate = templates[0].name;
    }
    sel.innerHTML = templates.map(t => {
      const capLabel = typeof t.capacity === 'number' ? ` (${t.capacity.toLocaleString()}B)` : '';
      const roLabel = t.editable ? '' : ' [只读]';
      return `<option value="${esc(t.name)}" ${t.name === k.selectedTemplate ? 'selected' : ''}>${esc(t.name + capLabel + roLabel)}</option>`;
    }).join('');
  }
  renderKernelEditorContent();
}

function renderKernelEditorContent() {
  const k = state.kernel;
  const tpl = currentKernelTemplate();
  const editor = $('sy-k-tpl-editor');
  const meta = $('sy-k-tpl-meta');
  if (!tpl) {
    editor.value = '';
    editor.readOnly = true;
    meta.textContent = '--';
    meta.className = 'badge badge-secondary shrink-0';
  } else {
    const key = kernelDraftKey(k.selectedTargetId, tpl.name);
    const hasDraft = key in k.drafts;
    editor.value = hasDraft ? k.drafts[key] : (tpl.content || '');
    editor.readOnly = !tpl.editable;
    if (tpl.editable) {
      meta.textContent = `可编辑 · 上限 ${typeof tpl.capacity === 'number' ? tpl.capacity.toLocaleString() : '--'} 字节`;
      meta.className = 'badge badge-ok shrink-0';
    } else {
      meta.textContent = '只读 · 不可修改';
      meta.className = 'badge badge-secondary shrink-0';
    }
  }
  updateKernelEditorFeedback();
}

function updateKernelEditorFeedback() {
  const k = state.kernel;
  const tpl = currentKernelTemplate();
  const editor = $('sy-k-tpl-editor');
  const val = editor ? editor.value : '';
  const check = validateKernelPrompt(val, tpl);

  const bar = $('sy-k-byte-bar');
  const byteText = $('sy-k-byte-text');
  const pct = check.cap > 0 ? Math.min(100, (check.bytes / check.cap) * 100) : 0;
  if (bar) {
    bar.style.width = `${pct.toFixed(1)}%`;
    bar.classList.toggle('kernel-byte-fill-crit', !check.ok && check.cap > 0 && check.bytes > check.cap);
    bar.classList.toggle('kernel-byte-fill-warn', check.cap > 0 && pct >= 85 && check.bytes <= check.cap);
  }
  if (byteText) {
    byteText.textContent = check.cap > 0
      ? `${check.bytes.toLocaleString()} / ${check.cap.toLocaleString()} 字节 (UTF-8, ${pct.toFixed(0)}%)`
      : `${check.bytes.toLocaleString()} 字节 (UTF-8)`;
  }

  const key = tpl ? kernelDraftKey(k.selectedTargetId, tpl.name) : '';
  const hasDraft = Boolean(tpl && key in k.drafts && k.drafts[key] !== (tpl.content || ''));
  if (tpl && key in k.drafts && k.drafts[key] === (tpl.content || '')) {
    delete k.drafts[key];
  }
  const dirtyBadge = $('sy-k-dirty-badge');
  if (dirtyBadge) dirtyBadge.hidden = !hasDraft;

  if (tpl?.editable && !check.ok && !k.resetAllPrompts) {
    renderKernelAlertBox('sy-k-tpl-validation', '提示词校验未通过', check.err, 'crit');
  } else {
    renderKernelAlertBox('sy-k-tpl-validation', '', '');
  }
  return { check, hasDraft };
}

function updateKernelActionAvailability() {
  const k = state.kernel;
  const insp = k.inspection;
  const busy = k.busy || !k.supported;
  const blockedByStale = Boolean(insp?.staleBackup && !insp.canAutoRebaseline);
  const ctxOk = Boolean(insp?.context?.supported);
  const modeValid = KERNEL_MODES.includes(k.selectedMode);
  const tpl = currentKernelTemplate();
  const editable = Boolean(tpl?.editable && insp);
  const editorVal = $('sy-k-tpl-editor')?.value || '';
  const check = validateKernelPrompt(editorVal, tpl);
  const key = tpl ? kernelDraftKey(k.selectedTargetId, tpl.name) : '';
  const hasDraft = Boolean(tpl && key in k.drafts && k.drafts[key] !== (tpl.content || ''));
  const backupAvail = Boolean(insp?.backupAvailable);

  $('sy-k-reload-btn').disabled = k.busy;
  $('sy-k-target-select').disabled = busy || k.targets.length === 0;
  $('sy-k-rebaseline-btn').disabled = busy || !(insp?.staleBackup && insp.canAutoRebaseline);
  for (const btn of document.querySelectorAll('#sy-k-mode-group [data-k-mode]')) {
    btn.disabled = busy || blockedByStale || !ctxOk;
  }
  $('sy-k-apply-mode-btn').disabled = busy || blockedByStale || !ctxOk || !modeValid;
  $('sy-k-tpl-select').disabled = busy || !insp?.templates?.length;
  $('sy-k-tpl-editor').disabled = busy || !editable || k.resetAllPrompts;
  $('sy-k-reset-toggle').disabled = busy || !backupAvail;
  $('sy-k-discard-btn').disabled = busy || !hasDraft;
  $('sy-k-clear-btn').disabled = busy || !editable || k.resetAllPrompts;
  const saveBtn = $('sy-k-save-tpl-btn');
  saveBtn.disabled = busy || blockedByStale || (
    k.resetAllPrompts
      ? !backupAvail
      : (!editable || !check.ok || !hasDraft)
  );
  if (!saveBtn.querySelector('.spinner')) {
    saveBtn.textContent = k.resetAllPrompts ? '重置全部提示词' : '应用提示词修改';
  }
  $('sy-k-restore-all-btn').disabled = busy || !backupAvail;
}

function clearTargetDrafts(targetId) {
  const prefix = `${targetId}\u0000`;
  for (const key of Object.keys(state.kernel.drafts)) {
    if (key.startsWith(prefix)) delete state.kernel.drafts[key];
  }
}

function applyKernelWithConfirm(payload, {
  title,
  descHtml,
  confirmLabel = '确认写入磁盘',
  confirmVariant = 'primary',
  onSuccess
}) {
  const k = state.kernel;
  if (k.busy || !k.inspection || !k.selectedTargetId) return;
  openConfirmDialog({
    title,
    descHtml,
    confirmLabel,
    confirmVariant,
    onConfirm: async () => {
      const btn = $('dlg-confirm');
      btn.disabled = true;
      btn.innerHTML = `${SPINNER_SVG}<span>写入中...</span>`;
      setKernelBusy(true, '写入磁盘中...');
      renderKernelAlertBox('sy-k-err', '', '');
      renderKernelAlertBox('sy-k-msg', '', '');
      try {
        const res = await callTool('app_customization_apply', {
          targetId: k.selectedTargetId,
          expectedHash: k.inspection.hash,
          ...payload
        });
        if (onSuccess) onSuccess(res);
        k.inspection = res;
        k.selectedMode = KERNEL_MODES.includes(res?.context?.mode) ? res.context.mode : '';
        k.resetAllPrompts = false;
        if ($('sy-k-reset-toggle')) $('sy-k-reset-toggle').checked = false;
        renderKernelInspection();
        const msg = res?.message || '修改已写入目标文件，重启 Antigravity 后生效。';
        renderKernelAlertBox('sy-k-msg', res?.restartRequired ? '写入成功（需重启生效）' : '写入成功', msg, 'info');
        showToast(msg, 'ok');
        await closeTopLayerDialog($('restart-dialog'));
        loadUnlockStatus(true);
      } catch (err) {
        if (isUnknownCustomizationToolError(err)) {
          await closeTopLayerDialog($('restart-dialog'));
          setKernelUnsupported('当前 MCP 服务端不支持 app_customization_apply 工具。');
          return;
        }
        setDialogError('写入失败', err.message);
        renderKernelAlertBox('sy-k-err', '内核修改失败', err.message, 'crit');
        btn.disabled = false;
        btn.textContent = '重试';
      } finally {
        setKernelBusy(false);
      }
    }
  });
}

// ============================================================================
// Event Wiring
// ============================================================================
function wireEvents() {
  // Sidebar Toggle & Mobile Drawer Backdrop / Escape
  $('btn-sidebar-toggle').addEventListener('click', toggleSidebar);
  $('sidebar-backdrop')?.addEventListener('click', closeMobileSidebar);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.mobileSidebarOpen) {
      closeMobileSidebar();
      $('btn-sidebar-toggle').focus();
    }
  });
  document.querySelector('.content-scroll')?.addEventListener('scroll', hideFloatingTip, { passive: true });
  window.addEventListener('scroll', hideFloatingTip, { passive: true });

  // Global Delegated Clicks
  document.addEventListener('click', async (e) => {
    const navBtn = e.target.closest('[data-nav]');
    if (navBtn) {
      switchNav(navBtn.dataset.nav);
      return;
    }
    const jumpBtn = e.target.closest('[data-jump]');
    if (jumpBtn) {
      switchNav(jumpBtn.dataset.jump);
      return;
    }

    // Heatmap cell click -> drill down into Usage Analytics
    const heatCell = e.target.closest('.heat-cell[data-date]:not(.out-span)');
    if (heatCell && heatCell.dataset.hasData === '1') {
      const dateStr = heatCell.dataset.date;
      state.analyticsRange = 'custom';
      state.analyticsStart = dateStr;
      state.analyticsEnd = dateStr;
      for (const t of document.querySelectorAll('#an-range-tabs [data-range]')) {
        t.setAttribute('aria-pressed', 'false');
      }
      switchNav('analytics', { skipLoad: true });
      loadAnalytics(false);
      showToast(`已切换至 ${dateStr} 当日分时明细`, 'info');
      return;
    }

    // Task Card Actions
    const jumpConv = e.target.closest('[data-jump-conv]');
    if (jumpConv) {
      await tryJumpToConversation(jumpConv.dataset.jumpConv, jumpConv.dataset.jumpTitle);
      return;
    }
    const openSess = e.target.closest('[data-open-session]');
    if (openSess) {
      const id = openSess.dataset.openSession;
      state.selectedSessionId = id;
      switchNav('sessions', { skipLoad: true });
      if (!state.tasks) await loadTasks();
      selectSession(id);
      return;
    }
    const markRead = e.target.closest('[data-mark-read]');
    if (markRead) {
      try {
        const res = await callTool('app_mark_task_read', {
          conversationId: markRead.dataset.markRead,
          updateTimeMs: Number(markRead.dataset.updateMs) || Date.now()
        });
        if (!res.success) throw new Error(res.error || '操作失败');
        showToast('已标为已读', 'ok');
        loadTasks(true);
      } catch (err) {
        showToast(`标记失败: ${err.message}`, 'error');
      }
      return;
    }

    // Sessions list item select
    const selSess = e.target.closest('[data-select-session]');
    if (selSess) {
      selectSession(selSess.dataset.selectSession);
      return;
    }

    // System Preset Radio Card (select target preset cleanly without mutating binary)
    const presetCard = e.target.closest('#sy-preset-group [role="radio"][data-preset]');
    if (presetCard) {
      const preset = normalizePresetKey(presetCard.dataset.preset);
      if (preset) {
        state.selectedPreset = preset;
        setPresetRadioSelection(preset);
      }
      return;
    }

    // Account Retry & Actions
    if (e.target.closest('[data-ac-retry]')) {
      const retryBtn = e.target.closest('[data-ac-retry]');
      await withButtonLoading(retryBtn, '检测中...', () => loadAccounts(true));
      return;
    }

    const acctBtn = e.target.closest('[data-acct-act]');
    if (acctBtn) {
      const act = acctBtn.dataset.acctAct;
      const id = acctBtn.dataset.acctId;
      if (act === 'alias') {
        state.editingAliasId = id;
        state.confirmDeleteId = null;
        renderAccounts(state.accountsData);
        const inp = $(`alias-input-${id}`);
        if (inp) { inp.focus(); inp.select(); }
      } else if (act === 'cancel-alias') {
        state.editingAliasId = null;
        renderAccounts(state.accountsData);
      } else if (act === 'save-alias') {
        try {
          const inp = $(`alias-input-${id}`);
          const res = await callTool('app_account_action', { action: 'alias', accountId: id, alias: inp ? inp.value : '' });
          if (!res.success) throw new Error(res.error || '保存备注失败');
          state.editingAliasId = null;
          showToast('备注已更新', 'ok');
          loadAccounts(false);
        } catch (err) {
          showToast(`更新备注失败: ${err.message}`, 'error');
        }
      } else if (act === 'delete') {
        if (state.confirmDeleteId !== id) {
          state.confirmDeleteId = id;
          renderAccounts(state.accountsData);
          if (state.confirmDeleteTimer) clearTimeout(state.confirmDeleteTimer);
          state.confirmDeleteTimer = setTimeout(() => {
            if (state.confirmDeleteId === id) {
              state.confirmDeleteId = null;
              if (state.accountsData) renderAccounts(state.accountsData);
            }
          }, 3500);
          return;
        }
        if (state.confirmDeleteTimer) {
          clearTimeout(state.confirmDeleteTimer);
          state.confirmDeleteTimer = null;
        }
        try {
          const res = await callTool('app_account_action', { action: 'delete', accountId: id });
          if (!res.success) throw new Error(res.error || '删除失败');
          state.confirmDeleteId = null;
          showToast('已删除账号快照', 'ok');
          loadAccounts(false);
        } catch (err) {
          showToast(`删除失败: ${err.message}`, 'error');
        }
      } else if (act === 'switch') {
        if (state.isSwitchingAccount) return;
        if (state.confirmDeleteTimer) {
          clearTimeout(state.confirmDeleteTimer);
          state.confirmDeleteTimer = null;
        }
        state.confirmDeleteId = null;
        state.isSwitchingAccount = true;
        renderAccounts(state.accountsData);
        try {
          const res = await callTool('app_account_action', { action: 'switch', accountId: id });
          if (res.success) {
            const target = res.account?.alias ? `${res.account.alias} (${res.account.email})` : (res.account?.email || id);
            openRestartDialog(target);
            loadAccounts(false);
          } else {
            showToast(res.error || '切换失败', 'error');
          }
        } catch (err) {
          showToast(`切换失败: ${err.message}`, 'error');
        } finally {
          state.isSwitchingAccount = false;
          if (state.accountsData) renderAccounts(state.accountsData);
        }
      }
    }
  });

  // Alias Inline Input Keyboard Shortcuts (Enter = Save, Escape = Cancel)
  $('ac-accounts-grid').addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const inp = e.target.closest('input[id^="alias-input-"]');
    if (!inp) return;
    const id = inp.id.slice('alias-input-'.length);
    if (e.key === 'Enter') {
      e.preventDefault();
      inp.closest('[data-acct-card], .acct-card, .card')?.querySelector('[data-acct-act="save-alias"]')?.click()
        || document.querySelector(`[data-acct-act="save-alias"][data-acct-id="${CSS.escape(id)}"]`)?.click();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      state.editingAliasId = null;
      if (state.accountsData) renderAccounts(state.accountsData);
    }
  });

  // Sortable Table Invoker Commands + Feature-Detected Click Fallback
  const modelTable = $('an-model-table');
  modelTable.addEventListener('command', (e) => {
    if (e.command === '--sort' && e.source) sortModelTable(e.source);
  });
  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    for (const btn of modelTable.tHead.querySelectorAll('button[command="--sort"]')) {
      btn.addEventListener('click', () => sortModelTable(btn));
    }
  }

  // Floating Tooltips & Timeline Crosshair
  document.addEventListener('mouseover', (e) => {
    const tlHit = e.target.closest('.tl-hit');
    if (tlHit) {
      const ch = $('tl-crosshair');
      const dot = $('tl-hover-dot');
      const cacheDot = $('tl-hover-cache-dot');
      if (ch && dot) {
        ch.setAttribute('x1', tlHit.dataset.cx);
        ch.setAttribute('x2', tlHit.dataset.cx);
        ch.setAttribute('opacity', '0.7');
        dot.setAttribute('cx', tlHit.dataset.cx);
        dot.setAttribute('cy', tlHit.dataset.cy);
        dot.setAttribute('opacity', '1');
      }
      if (cacheDot && tlHit.dataset.ccy) {
        cacheDot.setAttribute('cx', tlHit.dataset.cx);
        cacheDot.setAttribute('cy', tlHit.dataset.ccy);
        cacheDot.setAttribute('opacity', '1');
      }
      showTipForElement(tlHit);
      return;
    }
    const target = e.target.closest('[data-tip], [data-tip-json], [data-heat-tip], [data-nav-label]');
    if (target) showTipForElement(target);
  });

  document.addEventListener('mouseout', (e) => {
    const tlHit = e.target.closest('.tl-hit');
    if (tlHit) {
      const nextHit = e.relatedTarget?.closest?.('.tl-hit');
      if (!nextHit) {
        $('tl-crosshair')?.setAttribute('opacity', '0');
        $('tl-hover-dot')?.setAttribute('opacity', '0');
        $('tl-hover-cache-dot')?.setAttribute('opacity', '0');
        hideFloatingTip();
      }
      return;
    }
    const target = e.target.closest('[data-tip], [data-tip-json], [data-heat-tip], [data-nav-label]');
    if (target) {
      const nextTarget = e.relatedTarget?.closest?.('[data-tip], [data-tip-json], [data-heat-tip], [data-nav-label]');
      if (nextTarget !== target) hideFloatingTip();
    }
  });

  document.addEventListener('focusin', (e) => {
    const target = e.target.closest('[data-tip], [data-tip-json], [data-heat-tip], [data-nav-label]');
    if (target) showTipForElement(target);
  });

  document.addEventListener('focusout', (e) => {
    const target = e.target.closest('[data-tip], [data-tip-json], [data-heat-tip], [data-nav-label]');
    if (target) hideFloatingTip();
  });

  // Donut Hover Linkage (SVG & Legend)
  const handleDonutHover = (e) => {
    const item = e.target.closest('[data-donut-idx]');
    highlightDonutSegment(item ? item.dataset.donutIdx : null);
  };
  $('an-donut-svg').addEventListener('mouseover', handleDonutHover);
  $('an-donut-svg').addEventListener('mouseout', () => highlightDonutSegment(null));
  $('an-donut-legend').addEventListener('mouseover', handleDonutHover);
  $('an-donut-legend').addEventListener('mouseout', () => highlightDonutSegment(null));

  // Histogram Hover
  $('an-hist-bars').addEventListener('mouseover', (e) => {
    const bar = e.target.closest('.hist-bar[data-bidx]');
    if (!bar || !state.analytics?.chart?.buckets) return;
    const idx = Number(bar.dataset.bidx);
    const b = state.analytics.chart.buckets[idx];
    if (!b) return;
    for (const el of $('an-hist-bars').children) el.classList.remove('active');
    bar.classList.add('active');
    $('an-b-time').textContent = b.time || '--';
    $('an-b-total').textContent = b.compactTotal || b.fullTotal || '--';
    $('an-b-in').textContent = b.inputCompact || '--';
    $('an-b-out').textContent = b.outputCompact || '--';
    $('an-b-cache').textContent = b.cacheCompact || '--';
    $('an-b-cost').textContent = b.cost || '$0.00';
  });

  // Analytics Range ToggleGroup (Click + Arrow Keys)
  const selectRangeTab = (tab) => {
    for (const t of $('an-range-tabs').querySelectorAll('[data-range]')) {
      t.setAttribute('aria-pressed', String(t === tab));
    }
    state.analyticsRange = tab.dataset.range;
    state.analyticsStart = '';
    state.analyticsEnd = '';
    loadAnalytics(false);
  };
  $('an-range-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-range]');
    if (tab) selectRangeTab(tab);
  });
  $('an-range-tabs').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const tabs = [...$('an-range-tabs').querySelectorAll('[data-range]')];
    const idx = tabs.indexOf(document.activeElement);
    if (idx < 0) return;
    e.preventDefault();
    const next = tabs[(idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    next.focus();
    selectRangeTab(next);
  });

  // Single-Flow Range Calendar Popover
  const calPop = $('an-calendar-popover');
  const calBtn = $('an-custom-range-btn');
  let calYear = new Date().getFullYear();
  let calMonth = new Date().getMonth();
  let calPendingStart = '';
  let calHoverDate = '';

  const fmtDateKey = (d) => {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  const positionCal = () => {
    if (calPop.hidden) return;
    const rect = calBtn.getBoundingClientRect();
    const w = calPop.offsetWidth || 268;
    const h = calPop.offsetHeight || 310;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, rect.left));
    let top = rect.bottom + 6;
    if (top + h > window.innerHeight - 8 && rect.top - h - 6 >= 8) {
      top = rect.top - h - 6;
    }
    top = Math.max(8, Math.min(window.innerHeight - h - 8, top));
    calPop.style.left = `${Math.round(left)}px`;
    calPop.style.top = `${Math.round(top)}px`;
  };

  const updateCalStyles = () => {
    const todayStr = fmtDateKey(new Date());
    let s = '';
    let end = '';
    if (calPendingStart) {
      const h = calHoverDate || calPendingStart;
      [s, end] = calPendingStart <= h ? [calPendingStart, h] : [h, calPendingStart];
    } else if (state.analyticsStart && state.analyticsEnd) {
      [s, end] = [state.analyticsStart, state.analyticsEnd];
    }
    for (const cell of $('an-cal-grid').querySelectorAll('[data-cal-d]')) {
      const d = cell.dataset.calD;
      const inRange = Boolean(s && end && d >= s && d <= end);
      const isStart = Boolean(s && d === s);
      const isEnd = Boolean(end && d === end);
      cell.classList.toggle('is-today', d === todayStr);
      cell.classList.toggle('is-in-range', inRange);
      cell.classList.toggle('is-edge', isStart || isEnd);
      cell.classList.toggle('is-edge-start', isStart);
      cell.classList.toggle('is-edge-end', isEnd);
    }
  };

  const renderCal = () => {
    const now = new Date();
    const todayStr = fmtDateKey(now);
    const maxY = now.getFullYear();
    const maxM = now.getMonth();
    if (calYear > maxY || (calYear === maxY && calMonth > maxM)) {
      calYear = maxY;
      calMonth = maxM;
    }
    $('an-cal-month').textContent = `${calYear} 年 ${calMonth + 1} 月`;
    $('an-cal-next').disabled = calYear > maxY || (calYear === maxY && calMonth >= maxM);

    const firstWeekday = (new Date(calYear, calMonth, 1).getDay() + 6) % 7;
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    const pad = (n) => String(n).padStart(2, '0');
    const ym = `${calYear}-${pad(calMonth + 1)}`;
    const html = [];
    for (let i = 0; i < firstWeekday; i++) html.push('<span></span>');
    for (let day = 1; day <= daysInMonth; day++) {
      const dStr = `${ym}-${pad(day)}`;
      const isFuture = dStr > todayStr;
      html.push(`<button type="button" class="cal-cell" data-cal-d="${dStr}" ${isFuture ? 'disabled' : ''}>${day}</button>`);
    }
    $('an-cal-grid').innerHTML = html.join('');
    updateCalStyles();
  };

  const closeCal = () => {
    calPendingStart = '';
    calHoverDate = '';
    calPop.hidden = true;
    calBtn.setAttribute('aria-expanded', 'false');
  };

  const commitCalRange = (startStr, endStr) => {
    for (const t of $('an-range-tabs').querySelectorAll('[data-range]')) {
      t.setAttribute('aria-pressed', 'false');
    }
    state.analyticsRange = 'custom';
    state.analyticsStart = startStr <= endStr ? startStr : endStr;
    state.analyticsEnd = startStr <= endStr ? endStr : startStr;
    updateCustomRangeButtonLabel();
    closeCal();
    loadAnalytics(false);
  };

  calBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!calPop.hidden) {
      closeCal();
      return;
    }
    const anchor = (state.analyticsEnd || fmtDateKey(new Date())).split('-');
    calYear = Number(anchor[0]) || new Date().getFullYear();
    calMonth = (Number(anchor[1]) || (new Date().getMonth() + 1)) - 1;
    calPendingStart = '';
    calHoverDate = '';
    renderCal();
    calPop.hidden = false;
    calBtn.setAttribute('aria-expanded', 'true');
    positionCal();
  });

  $('an-cal-prev').addEventListener('click', (e) => {
    e.stopPropagation();
    calMonth -= 1;
    if (calMonth < 0) { calMonth = 11; calYear -= 1; }
    renderCal();
  });

  $('an-cal-next').addEventListener('click', (e) => {
    e.stopPropagation();
    const now = new Date();
    let nextM = calMonth + 1;
    let nextY = calYear;
    if (nextM > 11) { nextM = 0; nextY += 1; }
    if (nextY > now.getFullYear() || (nextY === now.getFullYear() && nextM > now.getMonth())) return;
    calMonth = nextM;
    calYear = nextY;
    renderCal();
  });

  $('an-cal-grid').addEventListener('click', (e) => {
    e.stopPropagation();
    const cell = e.target.closest('.cal-cell[data-cal-d]:not(:disabled)');
    if (!cell) return;
    const dStr = cell.dataset.calD;
    if (!calPendingStart) {
      calPendingStart = dStr;
      calHoverDate = dStr;
      updateCalStyles();
      return;
    }
    commitCalRange(calPendingStart, dStr);
  });

  $('an-cal-grid').addEventListener('mouseover', (e) => {
    if (!calPendingStart) return;
    const cell = e.target.closest('.cal-cell[data-cal-d]:not(:disabled)');
    if (cell && calHoverDate !== cell.dataset.calD) {
      calHoverDate = cell.dataset.calD;
      updateCalStyles();
    }
  });

  $('an-cal-grid').addEventListener('mouseleave', () => {
    if (calPendingStart && calHoverDate) {
      calHoverDate = '';
      updateCalStyles();
    }
  });

  calPop.addEventListener('click', (e) => {
    e.stopPropagation();
    const presetBtn = e.target.closest('[data-cal-preset]');
    if (!presetBtn) return;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let start = today;
    let end = today;
    const p = presetBtn.dataset.calPreset;
    if (p === 'yesterday') {
      start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
      end = start;
    } else if (p === '3d') {
      start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 2);
    } else if (p === '14d') {
      start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 13);
    } else if (p === 'month') {
      start = new Date(today.getFullYear(), today.getMonth(), 1);
    }
    commitCalRange(fmtDateKey(start), fmtDateKey(end));
  });

  document.addEventListener('click', (e) => {
    if (!calPop.hidden && !calPop.contains(e.target) && !calBtn.contains(e.target)) {
      closeCal();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !calPop.hidden) {
      closeCal();
      calBtn.focus();
    }
  });
  window.addEventListener('resize', () => {
    if (window.innerWidth > 860 && state.mobileSidebarOpen) {
      closeMobileSidebar();
    }
    hideFloatingTip();
    positionCal();
  });

  // Model Distribution Tabs
  const selectDistTab = (tab) => {
    const isTok = tab.dataset.dist === 'tokens';
    for (const t of $('an-model-tabs').querySelectorAll('[role="tab"]')) {
      t.setAttribute('aria-selected', String(t === tab));
    }
    $('panel-dist-tokens').hidden = !isTok;
    $('panel-dist-cost').hidden = isTok;
  };
  $('an-model-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[role="tab"][data-dist]');
    if (tab) selectDistTab(tab);
  });
  $('an-model-tabs').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const tabs = [...$('an-model-tabs').querySelectorAll('[role="tab"]')];
    const idx = tabs.indexOf(document.activeElement);
    if (idx < 0) return;
    e.preventDefault();
    const next = tabs[(idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    next.focus();
    selectDistTab(next);
  });

  // Topbar Global Refresh
  $('btn-global-refresh').addEventListener('click', async () => {
    const icon = $('refresh-icon');
    icon.classList.add('is-spinning');
    try {
      if (state.activeNav === 'overview') await Promise.all([loadHeatmap(true), loadTasks(true)]);
      else if (state.activeNav === 'tasks') await loadTasks(true);
      else if (state.activeNav === 'analytics') await loadAnalytics(true);
      else if (state.activeNav === 'accounts') await loadAccounts(true);
      else if (state.activeNav === 'sessions') {
        await loadTasks(true);
        if (state.selectedSessionId) await selectSession(state.selectedSessionId);
      } else if (state.activeNav === 'system') {
        await Promise.all([
          loadUnlockStatus(true),
          loadUpdateStatus(true),
          state.kernel.supported ? loadKernelTargets(true) : Promise.resolve()
        ]);
      }
    } finally {
      setTimeout(() => icon.classList.remove('is-spinning'), 250);
    }
  });

  // Tasks Toolbar Actions
  $('tm-refresh-btn').addEventListener('click', () =>
    withButtonLoading($('tm-refresh-btn'), '刷新中...', () => loadTasks(true))
  );
  $('tm-mark-all-btn').addEventListener('click', async () => {
    const btn = $('tm-mark-all-btn');
    const unread = state.tasks?.unread || [];
    if (unread.length === 0) return;
    await withButtonLoading(btn, '标记中...', async () => {
      try {
        const res = await callTool('app_mark_task_read', {
          all: true,
          items: unread.map(u => ({ id: u.id, updateTimeMs: u.updateTimeMs }))
        });
        if (!res.success) throw new Error(res.error || '批量标记失败');
        showToast(`已将 ${res.count || unread.length} 个会话标为已读`, 'ok');
        await loadTasks(true);
      } catch (err) {
        showToast(`批量标记失败: ${err.message}`, 'error');
      }
    });
    btn.disabled = (state.tasks?.unread || []).length === 0;
  });

  // Accounts Actions
  $('ac-refresh-btn').addEventListener('click', () =>
    withButtonLoading($('ac-refresh-btn'), '刷新中...', () => loadAccounts(true))
  );

  // Sessions Search & Copy
  $('se-search').addEventListener('input', (e) => {
    state.searchQuery = e.target.value || '';
    renderSessionsList();
  });
  $('se-reload-list').addEventListener('click', () =>
    withButtonLoading($('se-reload-list'), '刷新中...', () => loadTasks(true))
  );
  $('se-copy-jump-btn').addEventListener('click', () => {
    if (!state.selectedSessionId) return;
    const item = (state.tasks?.sessions || []).find(s => s.id === state.selectedSessionId);
    tryJumpToConversation(state.selectedSessionId, item?.title || state.selectedSessionId);
  });

  // System Unlock & Update Actions
  $('sy-preset-group').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const radios = [...$('sy-preset-group').querySelectorAll('[role="radio"]')];
    const idx = radios.indexOf(document.activeElement);
    if (idx < 0) return;
    e.preventDefault();
    const next = radios[(idx + (e.key === 'ArrowRight' ? 1 : -1) + radios.length) % radios.length];
    next.focus();
    next.click();
  });

  $('sy-copy-log').addEventListener('click', async () => {
    const ok = await copyText($('sy-log-box').textContent || '');
    showToast(ok ? '已复制执行日志' : '复制失败', ok ? 'ok' : 'error');
  });

  $('sy-recheck-btn').addEventListener('click', () =>
    withButtonLoading($('sy-recheck-btn'), '检测中...', () => loadUnlockStatus(true))
  );
  $('sy-unlock-btn').addEventListener('click', () =>
    withButtonLoading($('sy-unlock-btn'), '应用中...', async () => {
      $('sy-log-card').hidden = false;
      $('sy-log-box').textContent = '正在应用上下文设置...';
      try {
        const chosenPreset = normalizePresetKey(state.selectedPreset);
        if (chosenPreset && chosenPreset !== state.serverPreset) {
          await callTool('app_unlock_action', { action: 'preset', preset: chosenPreset });
          state.serverPreset = chosenPreset;
        }
        const res = await callTool('app_unlock_action', { action: 'unlock', target: 'all' });
        $('sy-log-box').textContent = res.output || res.message || JSON.stringify(res, null, 2);
        showToast(res.message || (res.success ? '设置已应用，重启 Antigravity 后生效' : '应用失败'), res.success ? 'ok' : 'error');
        await loadUnlockStatus(true, { syncSelection: true });
        if (state.kernel.loaded && state.kernel.selectedTargetId && state.kernel.supported) {
          inspectKernelTarget(state.kernel.selectedTargetId);
        }
      } catch (err) {
        $('sy-log-box').textContent = err.message;
        showToast(`应用异常: ${err.message}`, 'error');
      }
    })
  );

  $('sy-restore-btn').addEventListener('click', () => {
    openConfirmDialog({
      title: '确认恢复出厂设置',
      descHtml: '即将把已备份的桌面端 Language Server 与 CLI 二进制文件恢复为官方原厂备份（自定义上下文门禁将还原为 256K）。重启 Antigravity 后生效，是否继续？',
      confirmLabel: '确认还原',
      confirmVariant: 'destructive',
      onConfirm: async () => {
        $('dlg-confirm').disabled = true;
        await closeTopLayerDialog($('restart-dialog'));
        await withButtonLoading($('sy-restore-btn'), '还原中...', async () => {
          $('sy-log-card').hidden = false;
          $('sy-log-box').textContent = '正在还原官方原始二进制备份...';
          try {
            const res = await callTool('app_unlock_action', { action: 'restore', target: 'all' });
            $('sy-log-box').textContent = res.output || res.message || JSON.stringify(res, null, 2);
            showToast(res.message || (res.success ? '备份已还原' : '还原失败'), res.success ? 'ok' : 'error');
            await loadUnlockStatus(true, { syncSelection: true });
            if (state.kernel.loaded && state.kernel.selectedTargetId && state.kernel.supported) {
              inspectKernelTarget(state.kernel.selectedTargetId);
            }
          } catch (err) {
            $('sy-log-box').textContent = err.message;
            showToast(`还原异常: ${err.message}`, 'error');
          }
        });
      }
    });
  });

  // Kernel Inspector & Prompt Editor Listeners
  $('sy-k-reload-btn').addEventListener('click', () => loadKernelTargets(true));
  $('sy-k-target-select').addEventListener('change', (e) => {
    const id = e.target.value;
    if (!id || state.kernel.busy) return;
    state.kernel.selectedTargetId = id;
    state.kernel.selectedTemplate = '';
    state.kernel.selectedMode = '';
    inspectKernelTarget(id);
  });
  $('sy-k-rebaseline-btn').addEventListener('click', () => {
    const k = state.kernel;
    if (!k.inspection?.hash || !k.selectedTargetId) return;
    applyKernelWithConfirm(
      { rebaseline: true },
      {
        title: '重建备份基线',
        descHtml: `将为当前新版原厂目标 <strong class="mono">${esc(k.selectedTargetId)}</strong> 重新建立官方备份基线。此操作不会改写主程序，仅更新备份基准指纹。`,
        confirmLabel: '确认重建基线'
      }
    );
  });
  $('sy-k-mode-group').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-k-mode]');
    if (!btn || btn.disabled || state.kernel.busy) return;
    const mode = btn.dataset.kMode;
    if (!KERNEL_MODES.includes(mode)) return;
    state.kernel.selectedMode = mode;
    renderKernelModeButtons();
    updateKernelActionAvailability();
  });
  $('sy-k-mode-group').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const btns = [...$('sy-k-mode-group').querySelectorAll('[data-k-mode]:not(:disabled)')];
    const idx = btns.indexOf(document.activeElement);
    if (idx < 0 || btns.length === 0) return;
    e.preventDefault();
    const next = btns[(idx + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length];
    next.focus();
    next.click();
  });
  $('sy-k-apply-mode-btn').addEventListener('click', () => {
    const k = state.kernel;
    if (!KERNEL_MODES.includes(k.selectedMode)) return;
    applyKernelWithConfirm(
      { contextMode: k.selectedMode },
      {
        title: '应用单目标上下文模式',
        descHtml: `即将修改目标 <strong class="mono">${esc(k.selectedTargetId)}</strong> 的上下文门控为 <strong class="mono">${esc(k.selectedMode.toUpperCase())}</strong>，并在 macOS 上重新签名。重启 Antigravity 后生效。`,
        confirmLabel: '确认写入'
      }
    );
  });
  $('sy-k-tpl-select').addEventListener('change', (e) => {
    if (state.kernel.busy) return;
    state.kernel.selectedTemplate = e.target.value || '';
    renderKernelEditorContent();
    updateKernelActionAvailability();
  });
  $('sy-k-tpl-editor').addEventListener('input', () => {
    const k = state.kernel;
    const tpl = currentKernelTemplate();
    if (!tpl || !tpl.editable) return;
    k.drafts[kernelDraftKey(k.selectedTargetId, tpl.name)] = $('sy-k-tpl-editor').value;
    updateKernelEditorFeedback();
    updateKernelActionAvailability();
  });
  $('sy-k-reset-toggle').addEventListener('change', (e) => {
    state.kernel.resetAllPrompts = Boolean(e.target.checked);
    updateKernelEditorFeedback();
    updateKernelActionAvailability();
  });
  $('sy-k-discard-btn').addEventListener('click', () => {
    const k = state.kernel;
    const tpl = currentKernelTemplate();
    if (!tpl) return;
    delete k.drafts[kernelDraftKey(k.selectedTargetId, tpl.name)];
    renderKernelEditorContent();
    updateKernelActionAvailability();
  });
  $('sy-k-clear-btn').addEventListener('click', () => {
    const k = state.kernel;
    const tpl = currentKernelTemplate();
    if (!tpl || !tpl.editable || k.busy) return;
    k.drafts[kernelDraftKey(k.selectedTargetId, tpl.name)] = '';
    $('sy-k-tpl-editor').value = '';
    updateKernelEditorFeedback();
    updateKernelActionAvailability();
  });
  $('sy-k-save-tpl-btn').addEventListener('click', () => {
    const k = state.kernel;
    if (k.resetAllPrompts) {
      applyKernelWithConfirm(
        { restorePrompts: true },
        {
          title: '重置全部内置提示词为原厂内容',
          descHtml: `将把目标 <strong class="mono">${esc(k.selectedTargetId)}</strong> 的所有内置系统提示词恢复为备份原版内容，并丢弃该目标尚未保存的草稿。`,
          confirmLabel: '确认重置提示词',
          confirmVariant: 'destructive',
          onSuccess: () => clearTargetDrafts(k.selectedTargetId)
        }
      );
      return;
    }
    const tpl = currentKernelTemplate();
    if (!tpl || !tpl.editable) return;
    const content = $('sy-k-tpl-editor').value;
    const check = validateKernelPrompt(content, tpl);
    if (!check.ok) {
      updateKernelEditorFeedback();
      return;
    }
    const templates = { [tpl.name]: content };
    const savedName = tpl.name;
    applyKernelWithConfirm(
      { templates },
      {
        title: '写入内置提示词修改',
        descHtml: `即将把 <strong class="mono">${esc(savedName)}</strong> (${check.bytes.toLocaleString()} / ${check.cap.toLocaleString()} 字节) 写入目标 <strong class="mono">${esc(k.selectedTargetId)}</strong>。`,
        confirmLabel: '确认写入磁盘',
        onSuccess: () => {
          delete k.drafts[kernelDraftKey(k.selectedTargetId, savedName)];
        }
      }
    );
  });
  $('sy-k-restore-all-btn').addEventListener('click', () => {
    const k = state.kernel;
    applyKernelWithConfirm(
      { restoreAll: true },
      {
        title: '恢复目标完整原始备份',
        descHtml: `即将把目标 <strong class="mono">${esc(k.selectedTargetId)}</strong> 完整还原为官方原始备份文件，所有上下文门禁修改与自定义提示词都会被撤销。`,
        confirmLabel: '确认完整还原',
        confirmVariant: 'destructive',
        onSuccess: () => clearTargetDrafts(k.selectedTargetId)
      }
    );
  });

  $('sy-check-update').addEventListener('click', () =>
    withButtonLoading($('sy-check-update'), '检查中...', () => loadUpdateStatus(true))
  );
  $('sy-open-repo').addEventListener('click', () => {
    if (app.getHostCapabilities()?.openLinks) {
      app.openLink({ url: 'https://github.com/lbyxiaolizi/agy-context' });
    } else {
      window.open('https://github.com/lbyxiaolizi/agy-context', '_blank', 'noopener');
    }
  });
  $('sy-apply-update').addEventListener('click', () =>
    withButtonLoading($('sy-apply-update'), '升级中...', async () => {
      try {
        const res = await callTool('app_update_action', { action: 'apply' });
        showToast(res.message || '升级完成', 'ok');
        await loadUpdateStatus(true);
      } catch (err) {
        showToast(`升级失败: ${err.message}`, 'error');
      }
    })
  );

  // Shared AlertDialog (Light Dismiss Fallback + Smooth Top-Layer Exit)
  const dlg = $('restart-dialog');
  $('dlg-cancel').addEventListener('click', () => {
    clearRestartFallbackTimer();
    closeTopLayerDialog(dlg);
  });
  dlg.addEventListener('close', () => {
    clearRestartFallbackTimer();
    state.dialogConfirmHandler = null;
    state.dialogConfirmBusy = false;
  });
  dlg.addEventListener('cancel', (event) => {
    clearRestartFallbackTimer();
    if (!supportsTopLayerExit()) {
      event.preventDefault();
      closeTopLayerDialog(dlg);
    }
  });
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    dlg.addEventListener('click', (event) => {
      if (event.target !== dlg) return;
      const rect = dlg.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) closeTopLayerDialog(dlg);
    });
  }

  $('dlg-confirm').addEventListener('click', async () => {
    if (state.dialogConfirmBusy || typeof state.dialogConfirmHandler !== 'function') return;
    state.dialogConfirmBusy = true;
    try {
      await state.dialogConfirmHandler();
    } finally {
      state.dialogConfirmBusy = false;
    }
  });
}

// ============================================================================
// Bootstrap MCP App Connection (Register handlers BEFORE connect!)
// ============================================================================
app.ontoolinput = () => {};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (!sc) return;
  if (sc.version) {
    state.version = sc.version;
    $('rail-version').textContent = `v${sc.version}`;
  }
  const pushedPreset = normalizePresetKey(sc.preset?.preset ?? sc.preset);
  if (pushedPreset) {
    state.serverPreset = pushedPreset;
    if (!state.selectedPreset) {
      state.selectedPreset = pushedPreset;
      setPresetRadioSelection(pushedPreset);
    } else {
      syncPresetStatusUi();
    }
  }
  if (sc.heatmap) {
    state.heatmap = sc.heatmap;
    renderHeatmapView(sc.heatmap);
  }
  if (sc.tasks) {
    state.tasks = sc.tasks;
    renderTasksViews(sc.tasks);
  }
  if (sc.accounts) {
    state.accountsData = sc.accounts;
    renderAccounts(sc.accounts);
  }
  if (sc.unlockStatus) {
    state.unlockStatus = sc.unlockStatus;
    renderUnlockStatus(sc.unlockStatus);
  }
  if (sc.heatmap || sc.tasks || sc.accounts) {
    updateSyncClock();
  }
  if (sc.initialTab && NAV_META[sc.initialTab]) {
    switchNav(sc.initialTab);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

const GOOGLE_FONTS_FALLBACK_URL =
  'https://fonts.googleapis.com/css2?family=Google+Sans:ital,wght@0,400..700;1,400..700&family=Google+Sans+Code:ital,wght@0,300..800;1,300..800&family=Google+Sans+Flex:ROND,opsz,slnt,wdth,wght@0..100,6..144,-10..0,92..100,100..1000&family=Noto+Sans+SC:wght@400..700&display=swap';

function ensureGoogleFontsAsync() {
  const styleEl = $('agy-google-fonts');
  if (styleEl && styleEl.textContent && styleEl.textContent.includes('@font-face')) {
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = GOOGLE_FONTS_FALLBACK_URL;
  document.head.appendChild(link);
}

async function connectWithRetry(maxAttempts = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await app.connect(window.parent, window.parent, { initTimeoutMs: 8000 });
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, attempt === 1 ? 500 : 1500));
      }
    }
  }
  throw lastErr;
}

async function init() {
  wireEvents();
  ensureGoogleFontsAsync();
  await connectWithRetry(3);
  state.connected = true;
  applyHostContext(app.getHostContext());

  // Allow host-delivered ontoolresult warm snapshot to hydrate first without duplicate RPCs
  setTimeout(() => {
    if (!state.heatmap) loadHeatmap(false);
    if (!state.tasks) loadTasks();
    if (!state.accountsData) loadAccounts(false);
  }, 35);

  // Defer remote GitHub update check until well after first paint
  setTimeout(() => {
    if (!state.updateStatus) loadUpdateStatus();
  }, 1500);

  // Live polling for Multi-Task Monitor (5s on Tasks when enabled; 15s on Overview)
  let pollTick = 0;
  setInterval(() => {
    if (document.hidden) return;
    pollTick++;
    if (state.activeNav === 'tasks' && $('tm-autopoll-chk').checked) {
      loadTasks();
    } else if (state.activeNav === 'overview' && pollTick % 3 === 0) {
      loadTasks();
    }
  }, 5000);

  // Quota periodic refresh (30s)
  setInterval(() => {
    if (document.hidden) return;
    loadAccounts(false);
  }, 30000);
}

init().catch((err) => {
  showToast(`初始化连接失败: ${err.message}`, 'error');
});
