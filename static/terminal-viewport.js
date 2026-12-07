// Observe the window that owns the on-screen keyboard. An embedded terminal's
// own visualViewport only measures its iframe.
function observeTerminalViewport(inputFocused, onChange) {
  const mobile = matchMedia('(pointer: coarse), (max-width: 768px)');
  const coarsePointer = matchMedia('(pointer: coarse)');
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const browserTab = matchMedia('(display-mode: browser)');
  let layoutWidth = 0, restingHeight = 0, keyboardOpen = false;
  function sync() {
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0, left = viewport?.offsetLeft ?? 0;
    const width = viewport?.width ?? innerWidth, visualHeight = viewport?.height ?? innerHeight;
    const keyboard = navigator.virtualKeyboard?.boundingRect;
    // Keep the pre-input layout height through native keyboard resizes.
    if (innerWidth !== layoutWidth || (!inputFocused() && !keyboardOpen)) {
      layoutWidth = innerWidth;
      restingHeight = innerHeight;
    }
    restingHeight = Math.max(restingHeight, innerHeight);
    const visualLoss = innerHeight - visualHeight * (viewport?.scale || 1);
    const layoutLoss = navigator.maxTouchPoints > 0 || coarsePointer.matches ? restingHeight - innerHeight : 0;
    keyboardOpen = mobile.matches && (keyboard?.height > 0 || Math.max(visualLoss, layoutLoss) >= 100);
    // A bottom-aligned one-handed keyboard can cover just one end of the status row.
    const coversBottom = keyboard?.height > 0 && keyboard.bottom >= top + visualHeight - 1
      && keyboard.left < left + width && keyboard.right > left;
    const height = coversBottom ? Math.max(0, Math.min(visualHeight, keyboard.top - top)) : visualHeight;
    const coveredBottom = Math.max(0, innerHeight - top - height);
    // Safari's toolbar can move the row before the keyboard reaches its open threshold.
    const addressBarRow = mobile.matches && (keyboardOpen || (viewport?.scale ?? 1) === 1)
      && ios && browserTab.matches && !navigator.standalone
      && /Safari\//.test(navigator.userAgent) && !keyboard?.height && coveredBottom > 0;
    onChange({ keyboardOpen, addressBarRow, top, left, width, height, coveredBottom });
  }
  window.visualViewport?.addEventListener('resize', sync);
  window.visualViewport?.addEventListener('scroll', sync);
  window.addEventListener('resize', sync);
  navigator.virtualKeyboard?.addEventListener('geometrychange', sync);
  sync();
  return sync;
}

function setTerminalViewport(root, { keyboardOpen, addressBarRow = false, height, width, top = 0, left = 0, coveredBottom = 0 }, statusbar) {
  root.classList.toggle('keyboard-open', keyboardOpen);
  root.classList.toggle('address-bar-row', addressBarRow);
  root.classList.toggle('short-typing-viewport', keyboardOpen && !addressBarRow && height <= 350);
  root.style.setProperty('--viewport-top', top + 'px');
  root.style.setProperty('--viewport-left', left + 'px');
  root.style.setProperty('--viewport-width', width + 'px');
  root.style.setProperty('--viewport-height', height + 'px');
  root.style.setProperty('--covered-bottom', coveredBottom + 'px');
  if (statusbar) {
    // The personal terminal used a 100dvh body and reserved one measured row beside the address field.
    const inset = addressBarRow ? Math.max(0, coveredBottom - statusbar.offsetHeight) : 0;
    root.style.setProperty('--keyboard-inset', Math.round(inset) + 'px');
  }
}
