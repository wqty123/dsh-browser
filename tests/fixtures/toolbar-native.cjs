const assert = require('node:assert/strict')
const { app } = require('electron')
app.on('window-all-closed', () => {})

async function until(check, label) {
  const deadline = Date.now() + 5000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

app.whenReady().then(async () => {
  const { windowFor } = await import('../../lib/browser-electron/host-windows.js')
  const win = windowFor('toolbar-regression')
  const header = win.toolbarView.webContents
  const overlay = win.overlayView.webContents
  win.window.show()
  await until(() => !header.isLoading() && !overlay.isLoading(), 'both renderer documents')
  await header.executeJavaScript(`window.bridge.post('find-open', {})`)
  await until(() => win.overlayView.getVisible() && win.overlayView.getBounds().height > 1, 'Find opens from a hidden native view')
  assert.equal(win.toolbarView.getBounds().height, 64)
  assert.equal(win.overlayView.getBounds().width, 356)
  assert.equal(win.overlayView.getBounds().y, 64)
  assert.ok(win.overlayView.getBounds().x > 0, 'page beside Find is outside the native input region')
  assert.equal(await overlay.executeJavaScript(`document.activeElement.id`), 'findinput')
  await header.executeJavaScript(`window.bridge.post('find-close', {})`)
  await until(() => !win.overlayView.getVisible(), 'Find closes')
  const target = 'https://history.example/selected'
  header.send('tabs', { tabs: [], history: [{ title: 'History result', url: target }] })
  await header.executeJavaScript(`(() => {const a=document.getElementById('addr');a.focus();a.value='history';a.dispatchEvent(new Event('input'))})()`)
  await until(() => win.overlayView.getVisible(), 'suggestions open from a hidden native view')
  await until(() => overlay.executeJavaScript(`document.querySelectorAll('#suggest .srow').length === 1`), 'suggestion relay')
  await overlay.executeJavaScript(`document.querySelector('#suggest .srow').dispatchEvent(new MouseEvent('mousedown'))`)
  await until(() => header.executeJavaScript(`document.getElementById('addr').value === ${JSON.stringify(target)} && document.activeElement.id !== 'addr'`), 'selection updates and blurs the real address')
  win.window.close()
  await until(() => header.isDestroyed() && overlay.isDestroyed(), 'native close releases both UI renderers')
  console.log('NATIVE_TOOLBAR_OK')
  app.quit()
}).catch(error => {
  console.error(error)
  app.exit(1)
})
