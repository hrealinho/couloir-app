import { esc } from './format';
import { isNative, nativeShare } from './native';

export const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

export function haptic(ms = 10) {
  navigator.vibrate?.(ms);
}

let toastTimer: any;
export function toast(msg: string, opts: { ms?: number; action?: string; onAction?: () => void } = {}) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>${opts.action ? `<button>${esc(opts.action)}</button>` : ''}`;
  if (opts.action) t.querySelector('button')!.onclick = () => { hide(); opts.onAction?.(); };
  t.classList.add('show');
  clearTimeout(toastTimer);
  const hide = () => t.classList.remove('show');
  toastTimer = setTimeout(hide, opts.ms ?? (opts.action ? 8000 : 2800));
}

// Small modal dialogs (the browser's prompt/confirm look out of place in an installed app).
function modal(html: string, focus?: string): Promise<HTMLElement & { close: () => void }> {
  const wrap = document.createElement('div');
  wrap.className = 'modal-wrap';
  wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(wrap);
  requestAnimationFrame(() => wrap.classList.add('show'));
  const el = wrap as any;
  el.close = () => {
    wrap.classList.remove('show');
    setTimeout(() => wrap.remove(), 200);
  };
  if (focus) setTimeout(() => (wrap.querySelector(focus) as HTMLInputElement)?.select?.(), 60);
  return Promise.resolve(el);
}

export async function ask(title: string, value = '', ok = 'Save'): Promise<string | null> {
  const m = await modal(
    `<h3>${esc(title)}</h3><form><input class="modal-input" value="${esc(value)}" enterkeyhint="done">
     <div class="modal-btns"><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">${esc(ok)}</button></div></form>`,
    'input',
  );
  return new Promise((resolve) => {
    const input = m.querySelector('input') as HTMLInputElement;
    m.querySelector('form')!.onsubmit = (e) => { e.preventDefault(); m.close(); resolve(input.value.trim() || value); };
    (m.querySelector('[data-x]') as HTMLElement).onclick = () => { m.close(); resolve(null); };
    m.onclick = (e) => { if (e.target === m) { m.close(); resolve(null); } };
  });
}

// Multi-line text (notes). Resolves the text (may be empty) or null on cancel.
export async function askText(title: string, value = '', placeholder = ''): Promise<string | null> {
  const m = await modal(
    `<h3>${esc(title)}</h3><form><textarea class="modal-input modal-text" rows="7" placeholder="${esc(placeholder)}">${esc(value)}</textarea>
     <div class="modal-btns"><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">Save</button></div></form>`,
  );
  const ta = m.querySelector('textarea') as HTMLTextAreaElement;
  setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 60);
  return new Promise((resolve) => {
    m.querySelector('form')!.onsubmit = (e) => { e.preventDefault(); m.close(); resolve(ta.value.trim()); };
    (m.querySelector('[data-x]') as HTMLElement).onclick = () => { m.close(); resolve(null); };
  });
}

export async function confirmDialog(title: string, body = '', ok = 'Delete', danger = true): Promise<boolean> {
  const m = await modal(
    `<h3>${esc(title)}</h3>${body ? `<p>${esc(body)}</p>` : ''}
     <div class="modal-btns"><button class="btn" data-x>Cancel</button><button class="btn ${danger ? 'danger-fill' : 'primary'}" data-ok>${esc(ok)}</button></div>`,
  );
  return new Promise((resolve) => {
    (m.querySelector('[data-x]') as HTMLElement).onclick = () => { m.close(); resolve(false); };
    (m.querySelector('[data-ok]') as HTMLElement).onclick = () => { m.close(); resolve(true); };
    m.onclick = (e) => { if (e.target === m) { m.close(); resolve(false); } };
  });
}

// Pick one option from a list (or a grid of tiles). Resolves null on cancel.
export interface PickOption<T> { value: T; label: string; icon?: string; sub?: string; selected?: boolean }
export async function pick<T>(title: string, options: PickOption<T>[], grid = false): Promise<T | null> {
  const m = await modal(
    `<h3>${esc(title)}</h3>
     <div class="${grid ? 'pick-grid' : 'pick-list'}">${options.map((o, i) =>
       `<button class="pick ${o.selected ? 'on' : ''}" data-i="${i}">${o.icon ? `<span class="pick-icon">${o.icon}</span>` : ''}<span class="pick-text"><span class="pick-label">${esc(o.label)}</span>${o.sub ? `<span class="pick-sub">${esc(o.sub)}</span>` : ''}</span></button>`).join('')}</div>
     <div class="modal-btns"><button class="btn" data-x>Cancel</button></div>`,
  );
  return new Promise((resolve) => {
    m.querySelectorAll<HTMLElement>('[data-i]').forEach((b) => (b.onclick = () => { m.close(); resolve(options[+b.dataset.i!].value); }));
    (m.querySelector('[data-x]') as HTMLElement).onclick = () => { m.close(); resolve(null); };
    m.onclick = (e) => { if (e.target === m) { m.close(); resolve(null); } };
  });
}

export async function shareOrDownload(blob: Blob, name: string) {
  if (isNative) {
    try {
      await nativeShare(blob, name);
    } catch (e: any) {
      if (!/cancel/i.test(String(e?.message))) toast('Couldn’t share: ' + (e?.message || e));
    }
    return;
  }
  const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
  // On phones the share sheet is the natural way out ("Save to Files", AirDrop, email…).
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return;
    } catch (e: any) {
      if (e?.name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let t: any;
  return (...a: A) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function throttle<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let last = 0, t: any;
  return (...a: A) => {
    const now = Date.now();
    clearTimeout(t);
    if (now - last >= ms) { last = now; fn(...a); } else t = setTimeout(() => { last = Date.now(); fn(...a); }, ms);
  };
}
