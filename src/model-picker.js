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

  function selectedId() {
    return (
      choices.get(context?.key)?.model ||
      catalog?.model ||
      context?.profile?.model
    );
  }
  function snapshot() {
    const model = selectedId();
    if (!model) return null;
    const stored = choices.get(context.key);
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
    const name = item?.name || '默认模型';
    const face = [name, labels[selected?.effort] || selected?.effort]
      .filter(Boolean)
      .join(' ');
    $('activeModelName').textContent = face;
    $('modelSwitch').title = '选择模型 · ' + face;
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
      (!catalog ? '正在读取模型…' : !matches.length ? '没有匹配的模型' : '');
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
    if (!force && context?.key === nextKey && context.profile === profile)
      return;
    const next = { key: nextKey, profile, engine };
    context = next;
    catalog = null;
    issue = profile?.ready ? '' : '请先配置本机引擎。';
    render();
    if (!profile?.ready) return;
    try {
      const data = await api.modelCatalog(engine, task?.id, project?.id);
      if (next !== context) return;
      catalog = data;
    } catch (error) {
      if (next !== context) return;
      issue = errorText(error);
    }
    render();
  }
  popover.ontoggle = (event) => {
    if (event.newState !== 'open') return;
    search.value = '';
    list.scrollTop = 0;
    if (issue && context?.profile?.ready) select(context.profile, true);
    else render();
    search.focus();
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
    snapshot,
    move(id, options) {
      if (options) choices.set(key(id, context.engine), options);
      choices.delete(context.key);
    },
    restore(options) {
      if (options && context && !choices.has(context.key)) {
        choices.set(context.key, options);
        render();
      }
    },
    reset(engine) {
      choices.set(key(draftKey, engine), null);
    },
  };
})();
