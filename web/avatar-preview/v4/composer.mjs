// Native maxlength counts UTF-16 units and silently cuts pasted drafts.
// Count Unicode code points without splitting supplementary characters.
export const MESSAGE_LIMIT = 8000;
export function tooLong(value) {
  if (value.length <= MESSAGE_LIMIT) return false;
  let points = 0;
  for (const _ of value) if (++points > MESSAGE_LIMIT) return true;
  return false;
}

export function sendsOnEnter(event, composing) {
  return event.key === 'Enter' && !event.shiftKey && !event.defaultPrevented &&
    !composing && !event.isComposing && event.keyCode !== 229 && event.which !== 229;
}

export function bindComposer(input, stage, limit) {
  const form = input.form;
  let composing = false;
  function size() {
    if (!input.offsetWidth) return;
    // Measure a single row in unscaled CSS pixels. Preserve the native scroll
    // position while the editor shrinks for layout and grows back immediately.
    const top = input.scrollTop;
    const line = parseFloat(getComputedStyle(input).lineHeight);
    input.style.height = 'var(--hit)';
    const overflow = input.scrollHeight - input.clientHeight;
    const rows = Math.min(4, Math.max(1, Math.floor(stage.clientHeight * .13 / line)));
    const growth = Math.max(0, Math.min(Math.round(rows * line), overflow));
    stage.style.setProperty('--draft-growth', growth + 'px');
    input.style.removeProperty('height');
    if (input.scrollTop !== top) input.scrollTop = top;
  }
  function sync() {
    const over = tooLong(input.value);
    limit.hidden = !over;
    stage.toggleAttribute('data-draft-limit', over);
    if (over) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    size();
    return !over;
  }
  input.addEventListener('input', sync);
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; sync(); });
  input.addEventListener('keydown', event => {
    if (!sendsOnEnter(event, composing)) return;
    event.preventDefault();
    if (!event.repeat) form.requestSubmit();
  });
  form.addEventListener('submit', event => {
    if (!composing && sync()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!composing) input.focus();
  }, true);
  let previousWidth, previousHeight;
  const observer = new ResizeObserver(() => {
    const width = input.offsetWidth, height = stage.clientHeight;
    if (width === previousWidth && height === previousHeight) return;
    previousWidth = width;
    previousHeight = height;
    size();
  });
  observer.observe(input, {box:'border-box'});
  observer.observe(stage);
  sync();
  return { sync };
}
