// Boost + Teamwork — DSH Client module (S0 minimal).
// Registers a composer dock decoration so the bundle's browser half is verifiably live.
window.__ModuleLoader__.load({
  id: 'dsh-boost-teamwork',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    function Dock() {
      return h('div', {
        'data-boost-teamwork': 'dock',
        style: {
          display: 'inline-flex', alignItems: 'center', gap: '6px',
          fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #888)',
          padding: '2px 8px', userSelect: 'none',
        },
      }, 'Boost + Teamwork');
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'boost-teamwork', order: 40,
        }, Dock));
      },
    };
  },
});
