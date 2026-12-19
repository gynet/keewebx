// Standalone functions for both Selenium executeScript and ordinary Safari.
export function activateControl(control) {
    if (control.disabled) throw new Error('Control is disabled');
    control.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rect = control.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    if (!control.contains(hit)) throw new Error('Control is obscured or outside the viewport');
    control.click();
}

export function importSample(data) {
    const input = document.querySelector('#open-file-input');
    const file = new File([Uint8Array.from(atob(data), ch => ch.charCodeAt(0))], 'KDBX4.1.kdbx',
        { type: 'application/octet-stream' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
}

export function fillInput(control, text) {
    control.value = text;
    control.dispatchEvent(new Event('input', { bubbles: true }));
    control.blur();
}
