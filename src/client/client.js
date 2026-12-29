// Boost + Teamwork — DSH Client module.
// Registers: (1) a sidebar entry + main panel "Boost + Teamwork" showing run state from
// /api/boost-teamwork/state; (2) a chat composer-dock status card subscribed to the session.
window.__ModuleLoader__.load({
  id: 'dsh-boost-teamwork',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const PANEL_ID = 'boost-teamwork';

    function useRuns() {
      const [runs, setRuns] = React.useState([]);
      const [error, setError] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const r = await fetch('/api/boost-teamwork/state', { credentials: 'same-origin' });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const j = await r.json();
            if (alive) { setRuns(j.runs || []); setError(null); }
          } catch (e) { if (alive) setError(String(e && e.message || e)); }
        };
        load();
        const t = setInterval(load, 3000);
        return () => { alive = false; clearInterval(t); };
      }, []);
      return { runs, error };
    }

    const S = {
      page: { height: '100%', overflow: 'auto', padding: '16px 20px', color: 'var(--dsw-alias-label-primary, #222)', fontSize: '13px' },
      title: { fontSize: '16px', fontWeight: 600, margin: '0 0 4px' },
      sub: { color: 'var(--dsw-alias-label-secondary, #888)', margin: '0 0 14px', fontSize: '12px' },
      card: { border: '1px solid var(--dsw-alias-border-primary, #ddd)', borderRadius: '10px', padding: '10px 12px', marginBottom: '10px', background: 'var(--dsw-alias-bg-panel, transparent)' },
      row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      badge: { fontSize: '11px', padding: '1px 8px', borderRadius: '999px', background: 'var(--dsw-alias-bg-secondary, #eee)', color: 'var(--dsw-alias-label-secondary, #555)' },
      state: { fontFamily: 'var(--dsw-alias-font-mono, monospace)', fontSize: '12px' },
      milestone: { display: 'flex', gap: '10px', alignItems: 'center', padding: '3px 0', fontSize: '12px' },
      dot: (state) => ({ width: '8px', height: '8px', borderRadius: '50%', background: state === 'approved' || state === 'completed' ? 'var(--dsw-alias-status-success, #2a8) ' : state === 'rejected' || state === 'aborted' ? 'var(--dsw-alias-status-danger, #d33)' : 'var(--dsw-alias-label-secondary, #aaa)' }),
    };

    function fmtTime(ts) { if (!ts) return ''; try { return new Date(ts).toLocaleTimeString(); } catch { return ''; } }

    function RunCard({ r }) {
      const d = r.detail || {};
      return h('div', { style: S.card },
        h('div', { style: S.row },
          h('strong', null, r.mode === 'boost' ? 'Boost' : 'Teamwork'), ' ',
          h('span', { style: { ...S.state, fontWeight: 600 } }, r.state), ' ',
          h('span', { style: S.badge }, r.id), ' ',
          h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #888)' } }, 'next: ' + r.next)
        ),
        r.mode === 'boost'
          ? h('div', { style: { fontSize: '12px', marginTop: '6px' } },
              'route=' + (d.route || '-') + ' round=' + (d.round || 0) + ' improvements=' + (d.improvements || 0) + ' activations=' + (d.activations || 0),
              d.humanReason ? h('span', { style: { color: 'var(--dsw-alias-status-warning, #c80)' } }, ' · needs human: ' + d.humanReason) : null)
          : h('div', { style: { marginTop: '6px' } },
              h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #666)' } },
                'path=' + (d.executionPath || 'general') + ' mode=' + (d.integrityMode || 'development') + ' gen=' + (d.generation || 0) + ' spawn=' + (d.spawnCount || 0) + '/' + ' activations=' + (d.activations || 0)),
              d.worktree ? h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #888)' } }, 'worktree: ' + d.worktree.branch + ' @ ' + d.worktree.path) : null,
              ...(d.milestones || []).map((m) => h('div', { key: m.id, style: S.milestone },
                h('span', { style: S.dot(m.state) }), h('span', { style: { minWidth: '60px' } }, m.id), h('span', null, m.title), h('span', { style: { color: 'var(--dsw-alias-label-secondary, #888)' } }, m.state))),
              d.humanReason ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-status-warning, #c80)' } }, 'needs human: ' + d.humanReason) : null)
      );
    }

    function OrchestrationPage() {
      const { runs, error } = useRuns();
      return h('div', { 'data-boost-teamwork': 'page', style: S.page },
        h('h2', { style: S.title }, 'Boost + Teamwork 编排'),
        h('p', { style: S.sub }, '持久化运行状态（只读，每 3 秒刷新）。通过 /boost 或 /teamwork 创建新运行。'),
        error ? h('div', { style: { color: 'var(--dsw-alias-status-danger, #d33)', marginBottom: '8px' } }, '状态读取失败：' + error) : null,
        runs.length === 0 ? h('div', { style: S.sub }, '暂无运行。') : runs.map((r) => h(RunCard, { key: r.id, r }))
      );
    }

    function Dock() {
      const { runs } = useRuns();
      if (!runs || runs.length === 0) return null;
      const active = runs.filter((r) => !['completed', 'aborted'].includes(r.state));
      if (active.length === 0) return null;
      return h('div', { 'data-boost-teamwork': 'dock', style: { ...S.row, fontSize: '12px', padding: '2px 8px', color: 'var(--dsw-alias-label-secondary, #666)', cursor: 'pointer' } },
        h('span', null, '⚡ 编排中：'),
        ...active.slice(0, 3).map((r) => h('span', { key: r.id, style: S.badge }, (r.mode === 'boost' ? 'B' : 'T') + ':' + r.state)));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'boost-teamwork', order: 40,
        }, Dock));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_ID,
        }, OrchestrationPage));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => 'Boost + Teamwork',
        }, () => h('span', { 'aria-hidden': true, style: { fontSize: '14px' } }, '⚡')));
      },
    };
  },
});
