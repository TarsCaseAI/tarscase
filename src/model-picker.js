const modelPicker = (() => {
  const popover = $('modelPopover'),
    search = $('modelSearch'),
    list = $('modelList');
  const labels = {
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Med',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
    ultra: '极致',
  };
  const choices = new Map();
  let context,
    catalog,
    issue = '',
    active = -1;
  const key = (draft, engine) => draft + '/' + engine;

  function readDisplay(storageKey) {
    if (!storageKey) return null;
    try {
      const value = JSON.parse(localStorage.getItem(storageKey));
      return typeof value?.model === 'string' && typeof value.name === 'string' ? value : null;
    } catch {
      return null;
    }
  }
  function displayLabel(selected, item) {
    if (!context) return '';
    const choice = choices.get(context.key);
    let display = context.display;
    const confirmed = catalog && item && (!task || context.taskOptionsLoaded || choice);
    if (confirmed) {
      const name = item.name || item.id;
      if (display?.model !== item.id || display.name !== name || display.effort !== selected.effort) {
        display = context.display = { model: item.id, name, effort: selected.effort };
        try {
          if (context.storageKey) localStorage.setItem(context.storageKey, JSON.stringify(display));
        } catch { /* The preview also works without browser storage. */ }
      }
    }
    const model = choice?.model || task?.lastModel || display?.model || context.preview?.model || context.profile?.model;
    if (!model) return task?.lastModel === '' ? '引擎默认' : '';
    const known = display?.model === model ? display : null;
    const name = known?.name || (context.engine === 'codex' && /^gpt-\d/i.test(model)
      ? model.replace(/^gpt/i, 'GPT').replace(/-([a-z])/g, (_, letter) => '-' + letter.toUpperCase())
      : model);
    const effort = confirmed ? selected.effort
      : choice?.effort ?? known?.effort ?? (context.preview?.model === model ? context.preview.effort : null);
    return [name, labels[effort] || effort].filter(Boolean).join(' ');
  }

  function selectedId() {
    return (
      choices.get(context?.key)?.model ||
      task?.lastModel ||
      context?.saved?.model ||
      catalog?.model ||
      context?.profile?.model || context?.preview?.model
    );
  }
  function snapshot() {
    const model = selectedId();
    if (!model) return null;
    const choice = choices.get(context.key) || context.saved;
    const stored = choice?.model === model ? choice : null;
    const item = catalog?.models.find((m) => m.id === model);
    if (!item) return stored || { model, effort: null, tier: null };
    const effort =
      [stored?.effort, catalog.effort, item.defaultEffort].find((e) =>
        item.efforts.includes(e),
      ) || null;
    const tier = stored?.tier ?? catalog.tier ?? item.defaultTier;
    return {
      model,
      effort,
      tier:
        item.fastTier && (tier === item.fastTier || tier === 'fast')
          ? item.fastTier
          : context.engine === 'codex' || item.fastTier
            ? 'default'
            : null,
    };
  }
  function setActive(index, scroll = false) {
    list.children[active]?.classList.remove('active');
    const row = list.children[index];
    active = row ? index : -1;
    if (!row) return search.removeAttribute('aria-activedescendant');
    row.classList.add('active');
    search.setAttribute('aria-activedescendant', row.id);
    if (scroll) row.scrollIntoView({ block: 'nearest' });
  }
  function pick(item) {
    const old = snapshot();
    choices.set(context.key, {
      model: item.id,
      effort: item.efforts.includes(old?.effort)
        ? old.effort
        : item.defaultEffort || null,
      tier:
        item.fastTier && old?.tier === item.fastTier
          ? item.fastTier
          : 'default',
    });
    render();
    popover.hidePopover();
    $('modelSwitch').focus();
  }
  function render() {
    const selected = snapshot();
    const models = [...(catalog?.models || [])];
    let item = models.find((m) => m.id === selected?.model);
    if (selected && !item) {
      item = { id: selected.model, name: selected.model, efforts: [] };
      models.unshift(item);
    }
    const face = displayLabel(selected, item);
    $('activeModelName').textContent = face;
    $('modelSwitch').title = face ? '模型与推理设置 · ' + face : '模型与推理设置';
    const known = context?.display;
    $('selectedModel').textContent = item?.name || (known?.model === selected?.model && known?.name) || selected?.model || '选择模型';
    if (!popover.matches(':popover-open')) return;

    const query = search.value.trim().toLowerCase();
    const matches = models.filter((m) =>
      [m.name, m.id, m.alias, m.description].some((v) =>
        v?.toLowerCase().includes(query),
      ),
    );
    list.replaceChildren(
      ...matches.map((m, index) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'model-option';
        row.id = 'model-option-' + index;
        row.tabIndex = -1;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(m.id === selected?.model));
        const title = document.createElement('strong');
        title.textContent = m.name;
        row.append(title);
        if (m.description) {
          const description = document.createElement('small');
          description.textContent = m.description;
          row.append(description);
        }
        row.onpointermove = () => setActive(index);
        row.onclick = () => pick(m);
        return row;
      }),
    );
    setActive(matches.length ? 0 : -1);
    const status =
      issue ||
      (!$('modelChoices').hidden && (!catalog ? '正在读取模型…' : !matches.length ? '没有匹配的模型' : ''));
    $('modelStatus').hidden = !status;
    $('modelStatus').textContent = status;
    $('modelSetup').hidden = !issue;
    $('effortRow').hidden = !item?.efforts.length;
    $('effortLevels').replaceChildren(
      ...(item?.efforts || []).map((effort) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = labels[effort] || effort;
        b.setAttribute('aria-pressed', String(selected.effort === effort));
        b.onclick = () => {
          choices.set(context.key, { ...selected, effort });
          render();
          $('effortLevels').querySelector('[aria-pressed="true"]').focus();
        };
        return b;
      }),
    );
    $('speedRow').hidden = !item?.fastTier;
    $('fastSpeed').setAttribute(
      'aria-pressed',
      String(!!item?.fastTier && selected.tier === item.fastTier),
    );
    $('fastSpeed').onclick = () => {
      choices.set(context.key, {
        ...selected,
        tier: selected.tier === item.fastTier ? 'default' : item.fastTier,
      });
      render();
    };
  }
  async function select(profile, force = false) {
    const engine = $('runEngine').value;
    const nextKey = key(draftKey, engine);
    if (!force && context?.key === nextKey && context.profile === profile) return render();
    const storageKey = composerOwner && JSON.stringify(['model-display', composerOwner, nextKey, profile?.model || '']);
    const next = {
      key: nextKey, profile, engine,
      storageKey, display: readDisplay(storageKey),
      taskOptionsLoaded: context?.key === nextKey && context.taskOptionsLoaded,
      saved: context?.key === nextKey ? context.saved : null,
    };
    context = next;
    catalog = null;
    issue = profile?.ready ? '' : '请先配置本机引擎。';
    render();
    if (!profile?.ready) return;
    if (!next.display) {
      api.modelPreview(engine, task?.engine === engine ? task.id : undefined).then((preview) => {
        if (next !== context) return;
        next.preview = preview;
        render();
      }).catch(() => {});
    }
    try {
      next.catalogRequest = api.modelCatalog(engine, task?.id, project?.id);
      const data = await next.catalogRequest;
      if (next !== context) return;
      catalog = data;
    } catch (error) {
      if (next !== context) return;
      issue = errorText(error);
    }
    render();
  }
  function toggleChoices(open) {
    $('modelChoices').hidden = !open;
    $('chooseModel').setAttribute('aria-expanded', String(open));
  }
  $('chooseModel').onclick = () => {
    toggleChoices($('modelChoices').hidden);
    render();
    if (!$('modelChoices').hidden) search.focus();
  };
  popover.ontoggle = (event) => {
    if (event.newState !== 'open') return;
    search.value = '';
    toggleChoices(false);
    list.scrollTop = 0;
    if (issue && context?.profile?.ready) select(context.profile, true);
    else render();
  };
  search.oninput = () => {
    render();
    list.scrollTop = 0;
  };
  search.onkeydown = (event) => {
    if (!list.children.length || event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(
        Math.max(
          0,
          Math.min(
            list.children.length - 1,
            active + (event.key === 'ArrowDown' ? 1 : -1),
          ),
        ),
        true,
      );
    } else if (event.key === 'Enter') {
      event.preventDefault();
      list.children[active]?.click();
    }
  };
  $('modelSetup').onclick = () => {
    popover.hidePopover();
    action(() => engineSettings.open($('runEngine').value));
  };
  return {
    select,
    async forSend(saved) {
      if (saved && !choices.get(context?.key)) return saved.options;
      if (!selectedId())
        await context?.catalogRequest?.catch(() => {});
      return snapshot();
    },
    submitted(request) {
      if (context && task?.id === request.task) {
        choices.delete(context.key);
        context.saved = request.options;
      }
    },
    restore(options, lastModel) {
      if (!context) return;
      const changed = task && lastModel !== undefined && task.lastModel !== lastModel;
      if (changed) task.lastModel = lastModel;
      if (context.taskOptionsLoaded && !changed && options?.model === context.saved?.model &&
          options?.effort === context.saved?.effort && options?.tier === context.saved?.tier) return;
      context.taskOptionsLoaded = true;
      context.saved = options;
      render();
    },
    reset(engine) {
      if (task?.lastModel == null) choices.delete(key(draftKey, engine));
    },
  };
})();
