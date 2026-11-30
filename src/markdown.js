const conversationMarkdown = (() => {
  const md = window.markdownit({ html: false, breaks: true });
  // Markdown images in synchronized transcripts are text. User attachments
  // use the separate, account-scoped image viewer.
  md.renderer.rules.image = (tokens, index) =>
    md.utils.escapeHtml(tokens[index].content || '图片');
  const safeLink = md.validateLink.bind(md);
  md.validateLink = (href) => /^https?:\/\//i.test(href) && safeLink(href);

  function codeBlock(pre) {
    const code = pre.querySelector('code');
    const block = document.createElement('div');
    block.className = 'markdown-code';
    const bar = document.createElement('div');
    bar.className = 'code-bar';
    const language = document.createElement('span');
    language.textContent = (code.className || '').replace(/^language-/, '');
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = '复制代码';
    copy.setAttribute('aria-live', 'polite');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(code.textContent);
        copy.textContent = '已复制';
      } catch {
        copy.textContent = '复制失败，重试';
      }
      setTimeout(() => {
        copy.textContent = '复制代码';
      }, 1800);
    };
    bar.append(language, copy);
    pre.replaceWith(block);
    block.append(bar, pre);
  }
  function render(target, source) {
    const template = document.createElement('template');
    template.innerHTML = md.render(source);
    for (const pre of template.content.querySelectorAll('pre')) codeBlock(pre);
    for (const link of template.content.querySelectorAll('a[href]')) {
      link.onclick = (event) => {
        event.preventDefault();
        api.openWebLink(link.href).catch(showError);
      };
    }
    target.replaceChildren(template.content);
  }
  return { render };
})();
