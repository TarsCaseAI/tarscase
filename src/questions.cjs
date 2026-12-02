// Codex uses the Lody form schema for both blocking questions and async messages.
function readQuestionForm(request) {
  const schema = request.requestedSchema;
  if (request.mode !== 'form' || schema?.type !== 'object' || !schema.properties) return null;
  const fields = [];
  const alternatives = new Map();
  const async = request._meta?.codex?.delivery === 'async';
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!key || ['__proto__', 'prototype', 'constructor'].includes(key) || prop.type !== 'string') return null;
    const meta = prop._meta?.lody?.elicitation;
    if (meta?.version === 1 && meta.customAnswerFor) {
      if (alternatives.has(meta.customAnswerFor)) return null;
      alternatives.set(meta.customAnswerFor, { key, secret: !!meta.secret });
      continue;
    }
    if (prop.format || prop.pattern || prop.anyOf) return null;
    const options = prop.oneOf?.map(item => ({ value: item.const, label: item.title || item.const,
      description: item.description || '' })) || prop.enum?.map(value => ({ value, label: value })) || [];
    if (options.some(item => typeof item.value !== 'string')) return null;
    fields.push({ key, title: prop.description || prop.title || key, options, secret: !!meta?.secret,
      required: schema.required?.includes(key) || false,
      minLength: prop.minLength ?? 0, maxLength: prop.maxLength ?? 64000 });
  }
  for (const field of fields) {
    const other = alternatives.get(field.key);
    if (!other) continue;
    if (!field.options.length) return null;
    field.otherKey = other.key;
    field.secret ||= other.secret;
    field.required ||= !async;
    alternatives.delete(field.key);
  }
  if (!fields.length || alternatives.size) return null;
  const title = async || request._meta?.lody?.elicitation?.version === 1 ? '' : request.message;
  return { fields, async, title };
}

function readAnswers(form, values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw Error('无效的回答。');
  const remaining = new Set(Object.keys(values));
  const content = {};
  const lines = [];
  for (const field of form.fields) {
    const custom = field.otherKey && remaining.has(field.otherKey);
    const key = custom ? field.otherKey : field.key;
    if (!remaining.delete(key)) {
      if (field.required) throw Error('请回答必填问题。');
      continue;
    }
    const value = values[key];
    if (typeof value !== 'string' || !value.trim()) throw Error('请填写回答。');
    const option = field.options.find(item => item.value === value);
    if (!custom && field.options.length && !option) throw Error('请选择有效选项。');
    if (value.length > field.maxLength || value.length < field.minLength) throw Error('回答长度超出范围。');
    content[key] = value;
    lines.push(field.title + '\n' + (custom ? value : option?.label ?? value));
  }
  if (remaining.size || !lines.length) throw Error('请核对回答。');
  return { content, text: lines.join('\n\n') };
}

module.exports = { readQuestionForm, readAnswers };
