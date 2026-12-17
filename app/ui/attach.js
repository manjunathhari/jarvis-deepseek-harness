/**
 * Files in the message box (docs/uploads.md), on the PC orb and the phone.
 *
 * A paperclip button beside the box (and, on the PC, dropping a file on the window or
 * pasting a screenshot) adds files. Each one shows as a chip above the box, with a little
 * picture or an icon, its name and an ×, and starts sending at once, so Send is instant.
 * A big photo is shrunk here first (longest side 2048 px), which is all Dan's brain looks at.
 * The server answers every file with upload.done; a chip turns red with the reason if it fails.
 *
 * window.DanAttach.create({ form, input, invoke, dropTarget }) returns the box's attachments:
 *   onFrame(f)   give it every upload.done frame
 *   take()       waits for the files still sending; the chips of those that arrived (and clears the box)
 *   count()      files in the box now
 * window.DanAttach.chips(files) draws a sent message's file chips; thumbs from this device.
 */
(function () {
  const MAX_FILES = 10;
  const MAX_BYTES = 25 * 1024 * 1024;
  const MAX_SIDE = 2048;
  const SHRINK_OVER = 1_500_000;
  const THUMBS_KEY = 'dan.thumbs.v1';
  const MAX_THUMBS = 80;
  const ACCEPT = 'image/*,.pdf,.docx,.xlsx,.pptx,.txt,.md,.markdown,.csv,.tsv,.json,.log,.html,.htm,.xml,.yaml,.yml,.ini,.cfg,.srt,.vtt';

  const EXT_KIND = {
    image: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'heic'],
    pdf: ['pdf'],
    office: ['docx', 'pptx', 'xlsx'],
    text: ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'html', 'htm', 'xml', 'yaml', 'yml', 'ini', 'cfg', 'srt', 'vtt'],
  };
  /** What a file probably is, by its name (the server decides from its bytes). */
  function kindOf(name) {
    const ext = String(name).toLowerCase().split('.').pop();
    for (const [kind, list] of Object.entries(EXT_KIND)) if (list.includes(ext)) return kind;
    return 'other';
  }
  const ICON = { image: '🖼', pdf: '📕', office: '📄', text: '📝', other: '📎' };

  function sizeText(n) {
    return n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;
  }

  // ── this device's little pictures of the files it sent ───────────────────
  let thumbs = {};
  try { thumbs = JSON.parse(localStorage.getItem(THUMBS_KEY) || '{}') || {}; } catch { thumbs = {}; }
  function keepThumb(id, url) {
    if (!url) return;
    thumbs[id] = url;
    const ids = Object.keys(thumbs);
    for (const old of ids.slice(0, Math.max(0, ids.length - MAX_THUMBS))) delete thumbs[old];
    try { localStorage.setItem(THUMBS_KEY, JSON.stringify(thumbs)); } catch { /* full: the icon shows instead */ }
  }

  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => resolve({ img, url });
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('not a picture this device can open')); };
      img.src = url;
    });
  }

  function draw(img, side) {
    const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff'; // a transparent PNG made into a JPEG gets white, not black
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  function readBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
      r.onerror = () => reject(new Error('the file could not be read'));
      r.readAsDataURL(blob);
    });
  }

  /** The bytes to send: a picture shrunk when big, anything else as it is. Plus a thumb. */
  async function prepare(file) {
    let name = file.name || 'file';
    let mime = file.type || 'application/octet-stream';
    if (kindOf(name) === 'image' && !/gif$/i.test(mime)) {
      try {
        const { img, url } = await loadImage(file);
        const thumb = draw(img, 96).toDataURL('image/jpeg', 0.7);
        const big = Math.max(img.naturalWidth, img.naturalHeight) > MAX_SIDE || file.size > SHRINK_OVER;
        let data;
        if (big) {
          data = draw(img, MAX_SIDE).toDataURL('image/jpeg', 0.85).replace(/^data:[^,]*,/, '');
          name = name.replace(/\.[^.]*$/, '') + '.jpg';
          mime = 'image/jpeg';
        } else {
          data = await readBase64(file);
        }
        URL.revokeObjectURL(url);
        return { name, mime, data, thumb, preview: thumb };
      } catch { /* a format this device can't draw (HEIC on Windows): sent as it is */ }
    }
    return { name, mime, data: await readBase64(file), thumb: null };
  }

  function chipEl({ name, kind, thumb, size }) {
    const chip = document.createElement('span');
    chip.className = 'att-chip';
    chip.dataset.kind = kind;
    if (thumb) {
      const img = document.createElement('img');
      img.src = thumb; img.alt = '';
      chip.append(img);
    } else {
      const icon = document.createElement('span');
      icon.className = 'att-icon'; icon.textContent = ICON[kind] ?? ICON.other;
      chip.append(icon);
    }
    const label = document.createElement('span');
    label.className = 'att-name'; label.textContent = name; label.title = size ? `${name} · ${sizeText(size)}` : name;
    chip.append(label);
    return chip;
  }

  /** A sent message's chips, under its words. */
  function chips(files) {
    const box = document.createElement('div');
    box.className = 'att-sent';
    for (const f of files ?? []) box.append(chipEl({ name: f.name, kind: f.kind, thumb: thumbs[f.id] }));
    return box;
  }

  function create({ form, input, invoke, dropTarget }) {
    /** Files in the box: { key, name, kind, size, state: 'reading'|'sending'|'ok'|'failed', id?, error?, el, done: Promise } */
    let items = [];
    let seq = 0;
    /** upload.done frames that came before upload_file returned the id (a tiny file on a fast link). */
    const early = new Map();
    const tray = document.createElement('div');
    tray.className = 'att-tray';
    tray.hidden = true;
    form.parentNode.insertBefore(tray, form);

    const picker = document.createElement('input');
    picker.type = 'file'; picker.multiple = true; picker.accept = ACCEPT; picker.hidden = true;
    const clip = document.createElement('button');
    clip.type = 'button'; clip.className = 'att-clip'; clip.title = 'Attach files or pictures'; clip.setAttribute('aria-label', 'Attach files or pictures');
    clip.innerHTML = '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.4 11.1l-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8l8.5-8.5a3.7 3.7 0 0 1 5.2 5.2l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6l7.8-7.8"></path></svg>';
    form.insertBefore(clip, form.firstChild);
    form.append(picker);
    clip.addEventListener('click', () => picker.click());
    picker.addEventListener('change', () => { add([...picker.files]); picker.value = ''; });

    function redraw() {
      tray.hidden = items.length === 0;
      form.classList.toggle('has-files', items.length > 0);
    }

    function setState(item, state, error) {
      item.state = state;
      item.el.dataset.state = state;
      if (error) { item.error = error; item.el.title = error; item.el.querySelector('.att-name').title = error; }
    }

    function remove(item) {
      items = items.filter((x) => x !== item);
      item.el.remove();
      if (item.id && item.state === 'sending') invoke('upload_cancel', { uploadId: item.id }).catch(() => {});
      item.resolve?.();
      redraw();
    }

    function add(files) {
      for (const file of files) {
        if (items.length >= MAX_FILES) { flash(`At most ${MAX_FILES} files a message.`); break; }
        const kind = kindOf(file.name || '');
        const item = { key: ++seq, name: file.name || 'file', kind, size: file.size, state: 'reading' };
        item.el = chipEl(item);
        const x = document.createElement('button');
        x.type = 'button'; x.className = 'att-x'; x.textContent = '×'; x.setAttribute('aria-label', `Remove ${item.name}`);
        x.addEventListener('click', () => remove(item));
        item.el.append(x);
        tray.append(item.el);
        items.push(item);
        redraw();
        item.done = new Promise((resolve) => { item.resolve = resolve; });
        if (file.size > MAX_BYTES && kind !== 'image') { setState(item, 'failed', 'Files can be at most 25 MB.'); item.resolve(); continue; }
        setState(item, 'reading');
        prepare(file).then(async (p) => {
          if (!items.includes(item)) return;
          if (p.thumb) { item.thumb = p.thumb; const old = item.el.querySelector('.att-icon'); if (old) { const img = document.createElement('img'); img.src = p.thumb; img.alt = ''; old.replaceWith(img); } }
          if (p.data.length * 0.75 > MAX_BYTES) { setState(item, 'failed', 'Files can be at most 25 MB.'); item.resolve(); return; }
          if (p.name !== item.name) { item.name = p.name; item.el.querySelector('.att-name').textContent = p.name; }
          setState(item, 'sending');
          item.id = await invoke('upload_file', { name: p.name, mime: p.mime, data: p.data });
          if (early.has(item.id)) { onFrame(early.get(item.id)); early.delete(item.id); return; }
          // No answer at all (the link dropped mid-file): the chip says so instead of waiting for ever.
          setTimeout(() => { if (item.state === 'sending') { setState(item, 'failed', 'No answer from the server. Remove it and attach it again.'); item.resolve(); } }, 120_000);
        }).catch((error) => { setState(item, 'failed', String(error?.message ?? error)); item.resolve(); });
      }
    }

    function flash(text) {
      const note = document.createElement('span');
      note.className = 'att-note'; note.textContent = text;
      tray.append(note); tray.hidden = false;
      setTimeout(() => { note.remove(); redraw(); }, 3500);
    }

    function onFrame(f) {
      if (f?.type !== 'upload.done') return;
      const item = items.find((x) => x.id === f.uploadId);
      if (!item) { if (early.size < 20) early.set(f.uploadId, f); return; }
      if (f.ok) { setState(item, 'ok'); if (f.kind) { item.kind = f.kind; item.el.dataset.kind = f.kind; } }
      else setState(item, 'failed', f.error || 'The file did not arrive.');
      item.resolve();
    }

    // Dropping files on the window, and pasting a screenshot into the box (PC).
    const zone = dropTarget ?? null;
    if (zone) {
      zone.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types ?? [])].includes('Files')) { e.preventDefault(); zone.classList.add('att-drop'); } });
      zone.addEventListener('dragleave', (e) => { if (e.target === zone) zone.classList.remove('att-drop'); });
      zone.addEventListener('drop', (e) => {
        zone.classList.remove('att-drop');
        const files = [...(e.dataTransfer?.files ?? [])];
        if (files.length === 0) return;
        e.preventDefault();
        add(files);
        input?.focus();
      });
    }
    input?.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length === 0) return;
      e.preventDefault();
      add(files.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `pasted-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}${i ? `-${i}` : ''}.png`, { type: f.type || 'image/png' }))));
    });

    /** On Send: wait for the files still on their way, then hand over those that arrived. */
    async function take() {
      if (items.length === 0) return { ids: [], files: [], failed: [] };
      form.classList.add('att-waiting');
      await Promise.all(items.map((x) => x.done));
      form.classList.remove('att-waiting');
      const ok = items.filter((x) => x.state === 'ok' && x.id);
      const failed = items.filter((x) => x.state !== 'ok');
      for (const x of ok) keepThumb(x.id, x.thumb);
      const out = { ids: ok.map((x) => x.id), files: ok.map((x) => ({ id: x.id, name: x.name, kind: x.kind })), failed: failed.map((x) => `${x.name}: ${x.error ?? 'did not arrive'}`) };
      // Sent files leave the box; failed ones stay, red, until removed or tried again.
      for (const x of ok) x.el.remove();
      items = failed;
      redraw();
      return out;
    }

    return { add, onFrame, take, count: () => items.length, pending: () => items.some((x) => x.state === 'reading' || x.state === 'sending') };
  }

  window.DanAttach = { create, chips, kindOf };
})();
