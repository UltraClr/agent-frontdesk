import type { EngineStatus } from '../../shared/contract.js';
import { messageOf } from '../../shared/guards.js';
import { request } from './api.js';
import { say, t } from './i18n.js';
import { escape, hydrateIcons, icon } from './renderers.js';

// What a park report says came back wrong (desktop-automation.ts, parkIssues).
const parkIssues: Record<string, string> = {
  placement: '窗口位置没还原',
  'z-order': '层叠顺序没还原',
  foreground: '前台没还原',
  held: '前台被占得太久',
};

/** What each engine says about its own desktop: connected, the controls its profile no longer finds, and the last park. */
export class HealthDialog {
  private readonly dialog = document.createElement('dialog');
  private loading = false;
  private view?: Record<string, EngineStatus>;

  constructor(private readonly agent: (id: string) => { label?: string } | undefined) {
    this.dialog.className = 'health-dialog';
    this.dialog.addEventListener('close', () => { this.view = undefined; });
    this.dialog.addEventListener('click', event => {
      const target = event.target as Element;
      if (target.closest('[data-health-close]')) this.dialog.close();
      if (target.closest('[data-health-refresh]')) void this.refresh();
    });
    document.body.append(this.dialog);
  }

  open() {
    if (this.dialog.open) return;
    this.dialog.innerHTML = `<header class="dialog-heading"><h2 id="health-title">${t('引擎体检')}</h2>
      <div class="inbox-controls"><button type="button" class="icon-button" data-health-refresh aria-label="${t('重新检测')}">${icon('refresh-cw')}</button>
      <button type="button" class="icon-button" data-health-close aria-label="${t('关闭')}">${icon('x')}</button></div></header>
      <p class="inbox-status" role="status"></p><div class="health-content"></div>`;
    this.dialog.setAttribute('aria-labelledby', 'health-title');
    hydrateIcons(this.dialog);
    this.dialog.showModal();
    this.render();
    void this.refresh();
  }

  private async refresh() {
    if (this.loading) return;
    this.loading = true;
    const status = this.dialog.querySelector<HTMLElement>('.inbox-status');
    if (status) status.textContent = t('正在检查每个引擎…');
    try {
      this.view = await request<Record<string, EngineStatus>>('/api/status');
      if (status) status.textContent = '';
    } catch (err) {
      if (status) status.textContent = say(messageOf(err));
    } finally { this.loading = false; }
    this.render();
  }

  private row(id: string, state: EngineStatus) {
    const provider = this.agent(id);
    const stale = (state.stale || []).map(String).filter(Boolean);
    const parked = (state.park?.issues || []).map(issue => parkIssues[issue] || issue);
    // A status that has never checked the controls says nothing about them: that is not a pass.
    const unknown = state.checked === false;
    const tone = !state.connected ? 'negative' : stale.length || parked.length ? 'warning' : 'positive';
    // "Healthy" is a claim about the controls, so it is only made once they were checked.
    const mark = !state.connected ? t('未连接') : stale.length || parked.length ? t('可用，但有隐患')
      : state.checked ? t('正常') : t('已连接');
    const controls = state.checked === undefined ? '' : unknown
      ? `<p>${escape(t('界面还没检查过（用过这个引擎后会自动检查）'))}</p>`
      : stale.length
        ? `<p>${escape(t('这些控件只能按名字或位置找到：{controls}', { controls: stale.map(name => say(name)).join('、') }))}</p>`
        : `<p>${escape(t('界面与配置全部对得上'))}</p>`;
    return `<li class="health-item"><div class="health-heading"><strong>${escape(provider?.label || id)}</strong>
      <span class="group-state-pill" data-tone="${tone}">${escape(mark)}</span></div>
      ${state.error ? `<p>${escape(say(state.error))}</p>` : ''}
      ${controls}
      ${parked.length ? `<p>${escape(t('上次操作后：{issues}', { issues: parked.map(issue => t(issue)).join('、') }))}</p>` : ''}
      ${state.park?.command ? `<p>${escape(t('上次操作：{command}', { command: state.park.command }))}</p>` : ''}
    </li>`;
  }

  private render() {
    const content = this.dialog.querySelector<HTMLElement>('.health-content');
    if (!content) return;
    const view = this.view;
    if (!view) { content.innerHTML = ''; return; }
    const ids = Object.keys(view);
    content.innerHTML = ids.length ? `<ul>${ids.flatMap(id => view[id] ? [this.row(id, view[id])] : []).join('')}</ul>`
      : `<p class="health-empty">${escape(t('还没有可检查的引擎'))}</p>`;
  }
}
