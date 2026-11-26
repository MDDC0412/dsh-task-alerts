/**
 * dsh-task-alerts — browser half.
 *
 * Two surfaces, both plain React over the host's `--dsw-alias-*` theme tokens:
 *
 *  - a bell beside the Session title (the official
 *    `conversation.session.header.actions` list seat) that arms or disarms the
 *    reminder for that one conversation;
 *  - a settings page (the official `settings.section` list seat) holding the
 *    SMTP settings and a test send.
 *
 * All state lives on the Host and is read through this plugin's own `/api`
 * endpoints, so two windows agree and a reload changes nothing.
 */

window.__ModuleLoader__.load({
  id: 'dsh-task-alerts',
  factory: require => {
    const React = require('react')
    const h = React.createElement

    const CSS = [
      '.dta-btn{width:calc(26px + var(--dsh-content-font-delta,0px));height:calc(26px + var(--dsh-content-font-delta,0px));display:inline-flex;align-items:center;justify-content:center;padding:5px;border:0;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer}',
      '.dta-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dta-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.dta-btn[data-on="true"]{color:var(--dsw-alias-brand-primary)}',
      '.dta-btn svg{width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}',
      '.dta-page{display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary);font-size:13px}',
      '.dta-head{display:flex;flex-direction:column;gap:4px}',
      '.dta-title{font-size:14px;font-weight:500;line-height:20px;margin:0}',
      '.dta-sub{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);margin:0;max-width:620px}',
      '.dta-fields{display:grid;grid-template-columns:88px minmax(0,1fr);gap:8px 12px;align-items:center;max-width:520px}',
      '.dta-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dta-input{width:100%;box-sizing:border-box;font:inherit;font-size:13px;padding:6px 9px;border-radius:var(--dsw-radius-sm);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.dta-input:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}',
      '.dta-check{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dta-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.dta-primary{font:inherit;font-size:12px;padding:6px 14px;border-radius:var(--dsw-radius-sm);border:1px solid var(--dsw-alias-button-primary-fill);background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);cursor:pointer}',
      '.dta-primary:hover:not(:disabled){border-color:var(--dsw-alias-button-primary-hover);background:var(--dsw-alias-button-primary-hover);color:var(--dsw-alias-label-primary)}',
      '.dta-primary:disabled{opacity:.5;cursor:default}',
      '.dta-secondary{font:inherit;font-size:12px;padding:6px 12px;border-radius:var(--dsw-radius-sm);border:1px solid var(--dsw-alias-border-l1);background:0 0;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dta-secondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dta-secondary:disabled{opacity:.5;cursor:default}',
      '.dta-note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);margin:0;max-width:620px;overflow-wrap:anywhere}',
      '.dta-msg{font-size:12px;line-height:18px;margin:0}',
      '.dta-msg[data-kind="error"]{color:var(--dsw-alias-state-error-primary)}',
      '.dta-msg[data-kind="ok"]{color:var(--dsw-alias-brand-primary)}',
      '.dta-bell{display:block}',
    ].join('')

    /** Bell glyph; a slash marks the disarmed state. */
    function Bell({ on, className }) {
      return h('svg', { viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true, className: className },
        h('path', {
          d: 'M6 9a6 6 0 1 1 12 0c0 3.2.7 5 1.4 6H4.6C5.3 14 6 12.2 6 9Z',
          stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M9.8 18.4a2.3 2.3 0 0 0 4.4 0',
          stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round',
        }),
        on ? null : h('path', {
          d: 'M4.6 4.6 19.4 19.4',
          stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round',
        }),
      )
    }

    /** Label + control row for the settings grid. */
    function Field({ label, children }) {
      return h(React.Fragment, null,
        h('div', { className: 'dta-label' }, label),
        h('div', null, children),
      )
    }

    /**
     * Header toggle for one Session.
     * @param {{ sessionId: string, call: Function }} props Session id plus the injected caller.
     */
    function WatchToggle({ sessionId, call }) {
      const [state, setState] = React.useState({ watched: false, mailConfigured: false })
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        let cancelled = false
        call('get', { sessionId }).then(
          value => { if (!cancelled) setState({ watched: value.watched, mailConfigured: value.mailConfigured }) },
          () => {},
        )
        return () => { cancelled = true }
      }, [sessionId, call])

      const toggle = () => {
        if (busy) return
        setBusy(true)
        call('set', { sessionId, watched: !state.watched }).then(
          value => setState(current => ({ ...current, watched: value.watched })),
          () => {},
        ).then(() => setBusy(false))
      }

      const label = state.watched
        ? '这条对话已开启邮件提醒，点击关闭'
        : (state.mailConfigured
          ? '任务停下时发邮件提醒我'
          : '开启邮件提醒（还没配置邮箱，请到 设置 → 任务提醒 填写）')

      return h('button', {
        type: 'button',
        className: 'dta-btn',
        'data-on': String(state.watched),
        title: label,
        'aria-label': label,
        'aria-pressed': state.watched,
        disabled: busy,
        onClick: toggle,
      }, h(Bell, { on: state.watched, className: 'dta-bell' }))
    }

    /**
     * The settings page: SMTP transport, recipients, test send.
     * @param {{ call: Function }} props the injected caller.
     */
    function MailSettings({ call }) {
      const [state, setState] = React.useState({
        host: '', port: 465, secure: true, user: '', from: '', to: '', hasPassword: false, password: '', lastError: '',
      })
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      const update = patch => setState(current => ({ ...current, ...patch }))

      React.useEffect(() => {
        let cancelled = false
        call('mail').then(value => {
          if (cancelled) return
          setState({
            host: value.host, port: value.port, secure: value.secure, user: value.user,
            from: value.from, to: value.to, hasPassword: value.hasPassword, password: '',
            lastError: value.lastError || '',
          })
        }, error => {
          if (cancelled) return
          setState(current => ({ ...current, lastError: String(error && error.message ? error.message : error) }))
        })
        return () => { cancelled = true }
      }, [call])

      const save = () => {
        setBusy(true)
        setNotice(null)
        call('mail-set', {
          host: state.host, port: Number(state.port), secure: state.secure, user: state.user,
          from: state.from, to: state.to, password: state.password,
        }).then(() => {
          update({ hasPassword: state.hasPassword || state.password !== '', password: '' })
          setNotice({ kind: 'ok', text: '已保存。勾选过提醒的对话会在任务停下时发到这些邮箱。' })
        }, error => {
          setNotice({ kind: 'error', text: '保存失败：' + String(error && error.message ? error.message : error) })
        }).then(() => setBusy(false))
      }

      const test = () => {
        setBusy(true)
        setNotice(null)
        call('test').then(() => {
          setNotice({ kind: 'ok', text: '测试邮件已发出，请查收。' })
        }, error => {
          setNotice({ kind: 'error', text: '发送失败：' + String(error && error.message ? error.message : error) })
        }).then(() => setBusy(false))
      }

      return h('div', { className: 'dta-page' },
        h('div', { className: 'dta-head' },
          h('h2', { className: 'dta-title' }, '任务提醒'),
          h('p', { className: 'dta-sub' }, '勾选某条对话后，DSH 在该对话的任务结束、被中断、或开始等你回答/批准时，会往这里配置的邮箱发一封提醒邮件。'),
        ),
        h('div', { className: 'dta-fields' },
          h(Field, { label: 'SMTP 服务器' },
            h('input', {
              className: 'dta-input', type: 'text', placeholder: '例如 smtp.qq.com', value: state.host,
              onChange: event => update({ host: event.target.value }),
            }),
          ),
          h(Field, { label: '端口' },
            h('input', {
              className: 'dta-input', type: 'number', min: 1, max: 65535, value: state.port,
              onChange: event => update({ port: event.target.value }),
            }),
          ),
          h(Field, { label: '加密' },
            h('label', { className: 'dta-check' },
              h('input', {
                type: 'checkbox', checked: state.secure,
                onChange: event => update({ secure: event.target.checked }),
              }),
              'SSL/TLS 直连（465）；关闭则用 587 + STARTTLS',
            ),
          ),
          h(Field, { label: '账号' },
            h('input', {
              className: 'dta-input', type: 'text', placeholder: '通常是完整邮箱地址', value: state.user,
              onChange: event => update({ user: event.target.value }),
            }),
          ),
          h(Field, { label: '密码 / 授权码' },
            h('input', {
              className: 'dta-input', type: 'password', value: state.password,
              placeholder: state.hasPassword ? '已保存，留空则不修改' : '邮箱授权码',
              onChange: event => update({ password: event.target.value }),
            }),
          ),
          h(Field, { label: '发件人' },
            h('input', {
              className: 'dta-input', type: 'text', placeholder: '留空则使用账号', value: state.from,
              onChange: event => update({ from: event.target.value }),
            }),
          ),
          h(Field, { label: '收件人' },
            h('input', {
              className: 'dta-input', type: 'text', placeholder: '多个邮箱用逗号分隔', value: state.to,
              onChange: event => update({ to: event.target.value }),
            }),
          ),
        ),
        h('div', { className: 'dta-actions' },
          h('button', { className: 'dta-primary', type: 'button', disabled: busy, onClick: save }, '保存'),
          h('button', { className: 'dta-secondary', type: 'button', disabled: busy, onClick: test }, '发送测试邮件'),
        ),
        notice === null ? null : h('p', { className: 'dta-msg', 'data-kind': notice.kind }, notice.text),
        state.lastError === '' ? null : h('p', { className: 'dta-msg', 'data-kind': 'error' }, '上次发送失败：' + state.lastError),
        h('p', { className: 'dta-note' }, '密码保存在 DSH 的凭据存储里（也可以用环境变量 DSH_TASK_ALERTS_SMTP_PASSWORD），不会写进配置文件，也不会显示在页面上。'),
        h('p', { className: 'dta-note' }, '提醒以“任务的最后动静”为准：一轮结束（完成、停止、出错、长度用尽），或在等你回答/批准时，各发一封，同一轮不会重复。'),
      )
    }

    function apply(ctx) {
      const style = document.createElement('style')
      style.dataset.dshTaskAlerts = ''
      style.textContent = CSS
      document.head.appendChild(style)

      /**
       * One Host call, unwrapping the shared RPC envelope. Created once so the
       * registered components receive a stable identity and their effects do
       * not re-run on every render.
       * @param {string} endpoint name after `task-alerts/`.
       * @param {object} [payload] request payload.
       * @returns {Promise<unknown>} the business value.
       */
      function call(endpoint, payload) {
        const connection = ctx.get('connection')
        if (connection === undefined || connection === null) {
          return Promise.reject(new Error('当前界面没有可用的连接'))
        }
        return connection.rpc.call('/api', 'task-alerts/' + endpoint, payload || {}).then(response => {
          if (!response || response.ok !== true) {
            throw new Error(response && response.error && response.error.message ? response.error.message : '请求失败')
          }
          return response.value
        })
      }
      const face = { call }

      ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'task-alerts',
          order: 120,
          inject: () => face,
        }, WatchToggle),
      )

      ctx.slots.inject('settings.section', () =>
        ctx.slots.register({
          name: 'settings.section',
          id: 'task-alerts',
          order: 40,
          label: () => '任务提醒',
          inject: () => face,
        }, MailSettings),
      )

      ctx.effect(() => () => {
        style.remove()
      })
    }

    return { apply, inject: ['slots', 'connection'] }
  },
})