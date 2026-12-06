// Roving-focus keyboard support for custom radio groups. Callers own the
// checked state and the tabindex of each button; this only moves focus and
// activates the next option, matching native radio behavior.
export const setupRovingRadioGroup = (buttons: HTMLElement[]): void => {
  buttons.forEach((button, index) => {
    button.addEventListener('keydown', (event: KeyboardEvent) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
        return;
      }
      event.preventDefault();
      let next = index;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        next = (index + 1) % buttons.length;
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        next = (index - 1 + buttons.length) % buttons.length;
      } else if (event.key === 'End') {
        next = buttons.length - 1;
      }
      const target = buttons[next];
      if (!target) return;
      target.focus();
      target.click();
    });
  });
};
