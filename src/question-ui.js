const questionView = (() => {
  const form = $('questionBox'), container = $('questionFields'), submit = $('sendAnswer');
  let current, readers = [];

  function fieldControl(field, index) {
    const group = document.createElement('fieldset');
    const title = document.createElement('legend');
    title.textContent = field.title;
    group.append(title);
    const choices = new Map();
    function radio(label, value, description) {
      const line = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'question-' + index;
      const text = document.createElement('span');
      text.textContent = label;
      if (description) {
        const detail = document.createElement('small');
        detail.textContent = description;
        text.append(detail);
      }
      line.append(input, text);
      group.append(line);
      choices.set(input, value);
      return input;
    }
    for (const option of field.options) radio(option.label, option.value, option.description);
    let typed, other;
    if (!field.options.length || field.otherKey) {
      if (field.otherKey) other = radio('其他回答', null);
      typed = document.createElement('input');
      typed.type = field.secret ? 'password' : 'text';
      typed.autocomplete = 'off';
      typed.maxLength = field.maxLength;
      typed.minLength = field.minLength;
      typed.placeholder = field.otherKey ? '输入其他回答' : '输入回答';
      typed.setAttribute('aria-label', field.title + ' · ' + typed.placeholder);
      typed.oninput = () => { if (other) other.checked = true; };
      group.append(typed);
    }
    container.append(group);
    return () => {
      if (typed && (!other || other.checked)) {
        if (typed.value.trim() && typed.validity.valid) return [field.otherKey || field.key, typed.value];
        return null;
      }
      for (const [input, value] of choices) if (input.checked) return [field.key, value];
      return null;
    };
  }

  function answers() {
    const entries = readers.map(read => read());
    if (entries.some((entry, i) => !entry && current.question.fields[i].required)) return null;
    const answered = entries.filter(Boolean);
    return answered.length ? Object.fromEntries(answered) : null;
  }
  function update() {
    submit.disabled = !answers();
  }
  function respond(values) {
    const { taskId, run, question } = current;
    return action(async () => {
      try {
        const followUp = !!question.followUp;
        const options = followUp && values ? await modelPicker.forSend() : null;
        await api.answerQuestion(taskId, run, question.id, values, followUp, permissionMode(), options);
      } finally {
        if (task?.id === taskId) await refreshOutput();
      }
    });
  }
  form.oninput = form.onchange = update;
  form.onsubmit = event => {
    event.preventDefault();
    const values = answers();
    if (values) respond(values);
  };
  $('skipQuestion').onclick = () => respond(null);

  return {
    render(taskId, run, question) {
      const same = question && current?.taskId === taskId && current.question.id === question.id;
      form.hidden = !question;
      current = question && { taskId, run, question };
      if (!same) {
        $('questionTitle').textContent = question?.title || '';
        $('questionTitle').hidden = !question?.title;
        container.replaceChildren();
        readers = question?.fields.map(fieldControl) || [];
      }
      if (!question) return;
      submit.textContent = question.followUp ? '作为新消息发送' : '提交回答';
      update();
    },
  };
})();
