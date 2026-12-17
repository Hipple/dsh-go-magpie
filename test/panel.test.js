import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const caps = {
  locale: 'zh-CN',
  components: ['tabs', 'form', 'number', 'select', 'segmented', 'textField', 'toggle', 'actions', 'list', 'keyValue', 'callout', 'text', 'codeBlock'],
}

function stubContext() {
  const panels = []
  const cleanups = []
  const ctx = {
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    inject(deps, fn) {
      assert.deepEqual(deps, ['dshGo'])
      fn({ dshGo: { panel(id, definition) { panels.push({ id, definition }) } } })
    },
  }
  return { ctx, panels, cleanups }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-panel-'))
  const settingsPath = join(dir, 'settings.json')
  // 隔离宿主环境：测试假设没装 magpie，不要读到主机上真实安装的 ~/.local/bin/magpie。
  const savedHome = process.env.MAGPIE_HOME
  process.env.MAGPIE_HOME = dir
  const { ctx, panels, cleanups } = stubContext()
  apply(ctx, { settingsPath, autoStart: false })
  const panel = panels[0]
  const dispose = () => {
    for (const cleanup of cleanups) cleanup()
    if (savedHome === undefined) delete process.env.MAGPIE_HOME
    else process.env.MAGPIE_HOME = savedHome
    rmSync(dir, { recursive: true, force: true })
  }
  return { panel, settingsPath, dispose }
}

const values = {
  'data.form.startMode': 'web',
  'data.form.proxyMode': 'always',
  'data.form.proxy': 'http://127.0.0.1:7890',
  'data.form.autoStart': false,
  'data.form.gatewayPort': 4000,
  'data.form.webPort': 4001,
  'data.form.webKey': 'k'.repeat(20),
}

test('清单里声明的面板 id 与注册的一致，data 推一份带完整 form 的快照', () => {
  const { panel, dispose } = setup()
  try {
    assert.equal(panel.id, 'magpie')
    const emitted = []
    const off = panel.definition.data({}, data => emitted.push(data))
    assert.deepEqual(Object.keys(emitted[0].form).sort(), ['autoStart', 'gatewayPort', 'proxy', 'proxyMode', 'startMode', 'webKey', 'webPort'])
    assert.equal(emitted[0].form.proxyMode, 'off')
    assert.equal(emitted[0].form.proxy, '')
    off()
  } finally {
    dispose()
  }
})

test('保存：校验、落盘，并回 patch + refresh + toast（内容随设置同步）', () => {
  const { panel, settingsPath, dispose } = setup()
  try {
    const effects = panel.definition.actions.save({}, { value: { values } })
    assert.deepEqual(effects.map(effect => effect.type), ['patch', 'refresh', 'toast'])
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')), {
      startMode: 'web', proxyMode: 'always', proxy: 'http://127.0.0.1:7890', autoStart: false,
      gatewayPort: 4000, webPort: 4001, webKey: 'k'.repeat(20),
    })
    assert.equal(effects[0].data.form.gatewayPort, 4000)
    // 保存后视图应立刻按新设置渲染：出现 web 端口与 key 字段
    const view = JSON.stringify(panel.definition.view({}, caps))
    assert.ok(view.includes('data.form.webPort'))
    assert.ok(view.includes('data.form.webKey'))
    assert.ok(view.includes('data.form.proxy'))
  } finally {
    dispose()
  }
})

test('保存坏值只回提示，不写盘', () => {
  const { panel, settingsPath, dispose } = setup()
  try {
    const samePort = panel.definition.actions.save({}, { value: { values: { ...values, 'data.form.webPort': 4000 } } })
    assert.equal(samePort.type, undefined)
    assert.match(samePort.toast, /不能相同/)
    const noProxy = panel.definition.actions.save({}, { value: { values: { ...values, 'data.form.proxy': '' } } })
    assert.match(noProxy.toast, /没填代理地址/)
    assert.equal(existsSync(settingsPath), false)
  } finally {
    dispose()
  }
})

test('onChange 只回 patch + refresh，并让字段显隐立刻变化', () => {
  const { panel, dispose } = setup()
  try {
    const effects = panel.definition.actions.change({}, { value: { bind: 'data.form.startMode', value: 'web' } })
    assert.deepEqual(effects.map(effect => effect.type), ['patch', 'refresh'])
    assert.ok(JSON.stringify(panel.definition.view({}, caps)).includes('data.form.webPort'))
    const proxy = panel.definition.actions.change({}, { value: { bind: 'data.form.proxyMode', value: 'always' } })
    assert.deepEqual(proxy.map(effect => effect.type), ['patch', 'refresh'])
    assert.ok(JSON.stringify(panel.definition.view({}, caps)).includes('data.form.proxy'))
  } finally {
    dispose()
  }
})

test('复制网页地址只在网页版模式给，并带 key', () => {
  const { panel, dispose } = setup()
  try {
    // 默认就是网页版：可直接复制，且带 key
    const copied = panel.definition.actions.copyWeb()
    assert.match(copied.copy, /^http:\/\/127\.0\.0\.1:3430(\/\?k=[A-Za-z0-9._~-]+)?$/)
    panel.definition.actions.save({}, { value: { values } })
    assert.match(panel.definition.actions.copyWeb().copy, /^http:\/\/127\.0\.0\.1:4001\/\?k=k{20}$/)
    assert.equal(panel.definition.actions.copyGateway().copy, 'http://127.0.0.1:4000')
    // 切回仅网关后不再提供网页地址
    panel.definition.actions.save({}, { value: { values: { ...values, 'data.form.startMode': 'serve' } } })
    assert.match(panel.definition.actions.copyWeb().toast, /不是网页版/)
  } finally {
    dispose()
  }
})


test('每次进入页签都重新推一份最新数据（不依赖视图缓存）', () => {
  const { panel, dispose } = setup()
  try {
    const first = []
    const off1 = panel.definition.data({}, data => first.push(data))
    off1()
    assert.equal(first[0].form.startMode, 'web')
    panel.definition.actions.save({}, { value: { values } })
    const second = []
    const off2 = panel.definition.data({}, data => second.push(data))
    off2()
    assert.equal(second[0].form.startMode, 'web')
    assert.equal(second[0].gatewayUrl, 'http://127.0.0.1:4000')
    assert.equal(second[0].webUrlText, 'http://127.0.0.1:4001/?k=' + 'k'.repeat(20))
  } finally {
    dispose()
  }
})






test('查看状态按钮把结果写进日志并请求刷新', () => {
  const { panel, dispose } = setup()
  try {
    const effects = panel.definition.actions.status({}, {})
    assert.deepEqual(effects.map(effect => effect.type), ['toast', 'refresh'])
    const emitted = []
    const off = panel.definition.data({}, data => emitted.push(data))
    off()
    assert.match(emitted[0].logTail, /查看状态/)
    assert.match(emitted[0].logTail, /magpie/)
  } finally {
    dispose()
  }
})

test('启停动作在不可用时只回提示', () => {
  const { panel, dispose } = setup()
  try {
    // 没安装、也没在跑：启动只回 toast
    const start = panel.definition.actions.start({}, {})
    assert.equal(Array.isArray(start), false)
    assert.match(start.toast, /还没装好|正在安装|已经在运行/)
    const stop = panel.definition.actions.stop({}, {})
    assert.match(stop.toast, /没有由本插件启动/)
    const toggle = panel.definition.actions.toggle({}, {})
    assert.equal(Array.isArray(toggle), false)
    assert.match(toggle.toast, /还没装好|正在安装|已经在运行/)
  } finally {
    dispose()
  }
})

test('更新动作已注册；未安装或非 Linux 时只回提示', () => {
  const { panel, dispose } = setup()
  try {
    assert.equal(typeof panel.definition.actions.update, 'function')
    const update = panel.definition.actions.update({}, {})
    assert.equal(Array.isArray(update), false)
    assert.match(update.toast, /仅支持 Linux 主机|还没装好/)
  } finally {
    dispose()
  }
})
