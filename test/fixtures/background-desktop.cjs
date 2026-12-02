// Run the real Electron entry point twice against an isolated account and CLI.
const { app, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const root = process.env.TARSCASE_TEST_ROOT;
const mode = process.env.TARSCASE_TEST_MODE;
const seed = !!process.env.TARSCASE_TEST_SEED;
if (seed) app.setPath('userData', process.env.TARSCASE_PROFILE);
const src = path.join(
  process.env.TARSCASE_TEST_APP_ASAR || path.resolve(__dirname, '../..'),
  'src',
);
const file = (name) => path.join(root, name);
if (!seed && process.send && mode === 'approve' && !process.env.TARSCASE_TEST_PREVIOUS_ASAR) {
  const { Notification } = require('electron');
  Notification.isSupported = () => true;
  Notification.prototype.show = function () {
    if (this.body === '需要授权') this.emit('click');
  };
}
if (!seed && (mode === 'approve' || mode === 'tray')) {
  const { Tray } = require('electron');
  const setMenu = Tray.prototype.setContextMenu;
  Tray.prototype.setContextMenu = function (menu) {
    setMenu.call(this, menu);
    fs.appendFileSync(file('tray-owners'), process.pid + '\n');
    function onMarker(name, action) {
      fs.watchFile(file(name), { persistent: false, interval: 50 }, stat => {
        if (!stat.size) return;
        fs.unwatchFile(file(name));
        try { action(); }
        catch (error) { fs.writeFileSync(file('failure.txt'), error.stack); }
      });
    }
    onMarker('tray-click', () => this.emit('click'));
    if (mode === 'tray') {
      for (const [marker, label] of [
        ['menu-open', '打开 tarscase'], ['devtools', '打开开发者工具'], ['quit', '退出 tarscase'],
      ]) onMarker(marker, () => {
        const item = menu.items.find(item => item.label === label);
        assert.ok(item, 'Missing tray action: ' + label);
        item.click();
      });
    }
  };
}
if (!seed && mode === 'finish') {
  require('electron').Tray.prototype.setContextMenu = () => { throw Error('Tray unavailable'); };
}
const { Workspace } = require(path.join(src, 'workspace.cjs'));
const { Accounts } = require(path.join(src, 'accounts.cjs'));
const engines = require(path.join(src, 'engines.cjs'));
Accounts.prototype.verify = async function () {};
engines.command = () => ({
  file: process.execPath,
  prefix: [file('engine.cjs')],
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
});
if (!process.send)
  app.whenReady().then(() => {
    const store = new Workspace(process.env.TARSCASE_PROFILE);
    if (!store.getSetting('oauth.session'))
      store.setSetting(
        'oauth.session',
        safeStorage
          .encryptString(
            JSON.stringify({
              account: { provider: 'github', id: '123', name: 'test' },
              token: 'test',
            }),
          )
          .toString('base64'),
      );
    store.close();
    if (seed) return app.quit();
    fs.writeFileSync(
      file('engine.cjs'),
      `
    const fs=require('node:fs'),path=require('node:path');
    const send=m=>console.log(JSON.stringify(m));
    require('node:readline').createInterface({input:process.stdin}).on('line', line=>{
      const m=JSON.parse(line);
      if(m.type==='user'){
        const root=process.env.TARSCASE_TEST_ROOT;
        if(process.env.TARSCASE_TEST_MODE!=='approve') fs.appendFileSync(path.join(root,'effects'),'once\\n');
        if(process.env.TARSCASE_TEST_MODE==='finish'){
          const plan = {type:'tool_use',id:'plan',name:'TodoWrite',input:{todos:[{content:'检查后台任务',status:'completed'}]}};
          send({type:'assistant',message:{content:[plan]}});
          const timer=setInterval(()=>{if(fs.existsSync(path.join(root,'continue-engine'))){
            clearInterval(timer);send({type:'result',result:'finished with desktop closed'});
          }},50);
          return;
        }
        send({type:'assistant',message:{content:[{type:'tool_use',id:'one',name:'Write',input:{file_path:'example.txt'}}]}});
        if(process.env.TARSCASE_TEST_MODE==='bench')fs.writeFileSync(path.join(root,'approval-at'),String(Date.now()));
        send({type:'control_request',request_id:'approve',request:{subtype:'can_use_tool',tool_use_id:'one',tool_name:'Write',input:{file_path:'example.txt'}}});
      }else if(m.response?.response?.behavior==='allow'){
        fs.appendFileSync(path.join(process.env.TARSCASE_TEST_ROOT,'effects'),'once\\n');
        send({type:'user',message:{content:[{type:'tool_result',tool_use_id:'one'}]}});
        send({type:'result',result:'finished'});
      }
    });
  `,
    );
  });
let trayTestStarted = false;
app.on('browser-window-created', (_, win) => {
  if (mode === 'tray') {
    if (trayTestStarted) return;
    trayTestStarted = true;
  }
  win.webContents.once('did-finish-load', async () => {
    try {
      assert.ok(
        process.send,
        'the workspace window still belongs to the task host',
      );
      const js = (text) => win.webContents.executeJavaScript(text);
      const until = async (get) => {
        for (let i = 0; i < 180; i++) {
          const v = await get();
          if (v) return v;
          await delay(70);
        }
        throw Error('window state did not update');
      };
      await until(() => win.isVisible());
      if (mode === 'tray') {
        await until(() => js("!busy && !$('workspaceMain').hidden"));
        await js("document.getElementById('prompt').value = '托盘草稿'");
        app.once('will-quit', () => fs.writeFileSync(file('desktop-quit'), '1'));
        win.close();
        assert.ok(!win.isDestroyed() && !win.isVisible(), 'Close must hide the original main window');
        fs.writeFileSync(file('closed'), '1');
        await until(() => win.isVisible());
        assert.equal(await js("document.getElementById('prompt').value"), '托盘草稿');
        const created = require('node:events').once(app, 'browser-window-created');
        await js("api.createChat('独立窗口','claude').then(task => api.openConversationWindow('tarscase://conversation/' + task.id))");
        const [, conversation] = await created;
        await until(() => conversation.isVisible());
        win.minimize();
        await until(() => win.isMinimized());
        fs.writeFileSync(file('menu-open'), '1');
        await until(() => !win.isMinimized() && win.isVisible());
        conversation.close();
        await until(() => conversation.isDestroyed());
        win.close();
        fs.writeFileSync(file('devtools'), '1');
        await until(() => win.isVisible() && win.webContents.isDevToolsOpened());
        fs.writeFileSync(file('verified'), '1');
        fs.writeFileSync(file('quit'), '1');
        return;
      }
      if (mode === 'bench') {
        let peak = 0;
        const sample = () => {
          peak = Math.max(
            peak,
            app
              .getAppMetrics()
              .reduce((sum, p) => sum + p.memory.workingSetSize, 0),
          );
        };
        const timer = setInterval(sample, 40);
        try {
          await until(() =>
            js(
              "!busy && task?.id && chats.length === 10000 && !$('details').hidden",
            ),
          );
          const firstScreenMs =
            Date.now() - Number(process.env.TARSCASE_BENCH_START);
          await js("api.run(task.id,'benchmark',[],crypto.randomUUID(),'ask')");
          await js('refreshOutput()');
          await until(() => js("!$('approvalBox').hidden"));
          const approvalVisibleMs =
            Date.now() - Number(fs.readFileSync(file('approval-at'), 'utf8'));
          await js("$('allowApproval').click()");
          await until(() =>
            js("api.output(task.id).then(r=>r.run.state==='done')"),
          );
          sample();
          fs.writeFileSync(
            file('bench.json'),
            JSON.stringify({
              firstScreenMs,
              approvalVisibleMs,
              desktopPeakWorkingSetMiB: Math.round(peak / 1024),
            }),
          );
          app.quit();
          return;
        } finally {
          clearInterval(timer);
        }
      }
      if (!fs.existsSync(file('closed'))) {
        await until(() => js("!busy && !$('workspaceMain').hidden"));
        const task = await js("api.createChat('reconnect','claude')");
        const id = JSON.stringify(task.id);
        const checkNotice = mode === 'approve' && !process.env.TARSCASE_TEST_PREVIOUS_ASAR;
        if (checkNotice) await js("api.setTaskFlag(" + id + ", 'unread', true)");
        const png =
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzQAAAABJRU5ErkJggg==';
        const images =
          mode === 'approve'
            ? "[Uint8Array.from(atob('" + png + "'),c=>c.charCodeAt(0))]"
            : '[]';
        const run = await js(
          'api.run(' +
            id +
            ",'write'," +
            images +
            ",crypto.randomUUID(),'ask')",
        );
        const approval =
          mode === 'finish'
            ? null
            : await until(() =>
                js('api.output(' + id + ').then(r=>r.approval)'),
              );
        if (checkNotice)
          await until(() => js("!busy && task?.id === " + id + " && !task.unread && !$('approvalBox').hidden"));
        if (mode === 'crash')
          await js('api.run(' + id + ",'queued',[],crypto.randomUUID(),'ask')");
        fs.writeFileSync(
          file('state'),
          JSON.stringify({
            id: task.id,
            run,
            approval: approval?.id,
            pid: process.pid,
          }),
        );
        app.once('will-quit', () => fs.writeFileSync(file('closed'), '1'));
      } else {
        const state = JSON.parse(fs.readFileSync(file('state')));
        assert.notEqual(process.pid, state.pid);
        if (process.env.TARSCASE_TEST_PREVIOUS_ASAR && await js("!!$('continueAccount')")) {
          await until(() => js("!$('workspaceMain').hidden || $('continueAccount').checkVisibility()"));
          await js("if ($('continueAccount').checkVisibility()) $('continueAccount').click()");
        }
        await until(() =>
          js(
            "document.getElementById('detailTitle').textContent==='reconnect'",
          ),
        );
        const id = JSON.stringify(state.id);
        const output = await js('api.output(' + id + ')');
        if (mode === 'finish') {
          assert.equal(output.run.state, 'done');
          await until(() =>
            js(
              "document.querySelector('.conversation-turn .reply')?.textContent.includes('finished with desktop closed')",
            ),
          );
          if (!process.env.TARSCASE_TEST_PREVIOUS_ASAR) {
            const plan = await js("document.querySelector('.turn-plan:not([hidden]) summary')?.textContent");
            assert.match(plan, /检查后台任务.*1\/1/);
          }
        } else if (mode === 'crash') {
          assert.equal(output.run.state, 'interrupted');
          assert.match(output.run.detail, /待核实/);
          assert.equal(output.approval, undefined);
          assert.equal(output.pending.length, 1);
          assert.equal((await js('api.history(' + id + ')')).length, 1);
          await assert.rejects(
            js(
              'api.answerApproval(' +
                [state.id, state.run, state.approval, true]
                  .map(JSON.stringify)
                  .join(',') +
                ')',
            ),
          );
        } else {
          await until(() =>
            js("!document.getElementById('approvalBox').hidden"),
          );
          assert.equal(output.approval.id, state.approval);
          assert.equal(output.latestId, state.run);
          const images = await js(
            'api.runImages(' + id + ',' + JSON.stringify(state.run) + ')',
          );
          assert.equal(images[0].mime, 'image/png');
          assert.deepEqual(
            Array.from(images[0].bytes.slice(0, 4)),
            [137, 80, 78, 71],
          );
          await js("document.getElementById('allowApproval').click()");
          await until(() =>
            js('api.output(' + id + ').then(r=>r.run.state==="done")'),
          );
          const history = await js('api.timeline(' + id + ')');
          assert.equal(history.length, 1);
          assert.deepEqual(
            history[0].tools.map((x) => [x.approval, x.status]),
            [['allowed', 'completed']],
          );
          assert.equal(history[0].reply, 'finished');
          if (!process.env.TARSCASE_TEST_PREVIOUS_ASAR) {
            await until(() => js("timelineView.prompts()[0] === 'write' && document.querySelector('.turn-tools .tool-completed') !== null"));
            const recall = key => js(`$('prompt').dispatchEvent(new KeyboardEvent('keydown', {key: ${JSON.stringify(key)}, cancelable: true})); $('prompt').value`);
            assert.equal(await recall('ArrowUp'), 'write');
            assert.equal(await recall('ArrowDown'), '');
            await js("$('prompt').value = '保留草稿'; $('prompt').dispatchEvent(new Event('input'))");
            assert.equal(await recall('ArrowUp'), '保留草稿');
            for (const mode of ['failed', 'all']) {
              await js(`$('toolDisplay').value = ${JSON.stringify(mode)}; $('toolDisplay').dispatchEvent(new Event('change'))`);
              assert.equal(await js("getComputedStyle(document.querySelector('.turn-tools')).display === 'none'"), mode === 'failed');
              assert.equal(await js("localStorage.getItem('tarscase:toolDisplay')"), mode);
            }
          }
          await assert.rejects(
            js(
              'api.answerApproval(' +
                [state.id, state.run, state.approval, true]
                  .map(JSON.stringify)
                  .join(',') +
                ')',
            ),
          );
        }
        fs.writeFileSync(file('verified'), '1');
      }
      if (mode === 'finish') win.close();
      else app.quit();
    } catch (e) {
      fs.writeFileSync(file('failure.txt'), e.stack || e.message);
      app.exit(1);
    }
  });
});
if (!seed) require(path.join(src, 'main.cjs'));
