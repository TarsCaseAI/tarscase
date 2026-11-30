const chatImages = (() => {
  const drafts = new Map();
  let current = 'new:chat',
    draftUrls = [];
  const files = () => drafts.get(current) || [];
  function picture(file, urls, index) {
    const url = URL.createObjectURL(file);
    urls.push(url);
    const img = document.createElement('img');
    img.src = url;
    img.alt = '截图 ' + (index + 1);
    const button = document.createElement('button');
    button.type = 'button';
    button.title = '查看原图';
    button.append(img);
    button.onclick = () => {
      $('fullImage').src = url;
      $('imageViewer').showModal();
    };
    return button;
  }
  function draw() {
    draftUrls.forEach(URL.revokeObjectURL);
    draftUrls = [];
    $('draftImages').replaceChildren(
      ...files().map((file, index) => {
        const item = document.createElement('div');
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '×';
        remove.title = '移除截图 ' + (index + 1);
        remove.setAttribute('aria-label', remove.title);
        remove.onclick = () => {
          if (busy) return;
          drafts.set(
            current,
            files().filter((_, i) => i !== index),
          );
          draw();
        };
        item.append(picture(file, draftUrls, index), remove);
        return item;
      }),
    );
    $('draftImages').hidden = !files().length;
    controls();
  }
  function add(incoming) {
    if ($('composerAdd').disabled || !incoming.length) return;
    if (
      incoming.some(
        (f) => !['image/png', 'image/jpeg', 'image/webp'].includes(f.type),
      )
    ) {
      showError('支持 PNG、JPEG 和 WebP 图片。');
      return;
    }
    const next = [...files(), ...incoming];
    if (
      next.length > 4 ||
      next.reduce((sum, f) => sum + f.size, 0) > 16 * 1024 * 1024
    ) {
      showError('每条消息最多 4 张图片，合计不超过 16 MiB。');
      return;
    }
    drafts.set(current, next);
    draw();
  }
  $('prompt').addEventListener('paste', (event) => {
    const images = Array.from(event.clipboardData?.items || [])
      .filter((i) => i.kind === 'file' && i.type.startsWith('image/'))
      .map((i) => i.getAsFile())
      .filter(Boolean);
    if (!images.length) return;
    event.preventDefault();
    add(images);
  });
  $('composerAdd').onclick = async () => {
    const draft = current;
    try {
      const handles = await window.showOpenFilePicker({
        startIn: 'downloads',
        multiple: true,
        types: [
          {
            description: '图片',
            accept: {
              'image/png': ['.png'],
              'image/jpeg': ['.jpg', '.jpeg'],
              'image/webp': ['.webp'],
            },
          },
        ],
      });
      const selected = await Promise.all(
        handles.map((handle) => handle.getFile()),
      );
      if (current === draft) add(selected);
    } catch (error) {
      if (error.name !== 'AbortError' && current === draft) showError(error);
    } finally {
      if (current === draft) $('prompt').focus();
    }
  };
  $('closeImage').onclick = () => $('imageViewer').close();
  $('imageViewer').onclose = () => $('fullImage').removeAttribute('src');
  async function history(container, task, run, urls) {
    const items = await api.runImages(task, run);
    if (!container.isConnected) return;
    container.replaceChildren(
      ...items.map((item, index) =>
        picture(new Blob([item.bytes], { type: item.mime }), urls, index),
      ),
    );
  }
  return {
    count: () => files().length,
    bytes: () =>
      Promise.all(
        files().map(async (f) => new Uint8Array(await f.arrayBuffer())),
      ),
    select(key) {
      current = key;
      draw();
    },
    move(key) {
      if (files().length) drafts.set(key, files());
      drafts.delete(current);
    },
    clear() {
      drafts.delete(current);
      draw();
    },
    history,
  };
})();
