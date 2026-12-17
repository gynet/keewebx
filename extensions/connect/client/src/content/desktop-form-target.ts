import { getNextFormPasswordInput, isVisible } from './form-fill';

export function isFillable(input: HTMLInputElement): boolean {
    if (input.matches(':disabled') || input.readOnly || input.closest('[inert], [aria-hidden="true"]') || !isVisible(input)) return false;
    const bounds = input.getBoundingClientRect();
    if (!bounds.width || !bounds.height || bounds.right <= 0 || bounds.bottom <= 0 ||
        bounds.left >= window.innerWidth || bounds.top >= window.innerHeight ||
        getComputedStyle(input).visibility !== 'visible') return false;
    for (let node: HTMLElement | null = input; node; node = node.parentElement) {
        if (getComputedStyle(node).opacity === '0') return false;
    }
    return true;
}

/** With no field focused, choose a login only when its password target is unambiguous. */
export function findUnambiguousLoginInput(password?: HTMLInputElement): HTMLInputElement | undefined {
    const candidates = password ? [password] : [...document.querySelectorAll<HTMLInputElement>('input[type=password]')]
        .filter(input => isFillable(input) && !input.autocomplete.split(/\s+/).includes('new-password'));
    if (candidates.length !== 1) return;
    const pass = candidates[0];
    const inputs = pass.form ? Array.from(pass.form.elements).filter((element): element is HTMLInputElement => element instanceof HTMLInputElement)
        : [...document.querySelectorAll('input')];
    for (let ix = inputs.indexOf(pass) - 1; ix >= 0; ix--) {
        const candidate = inputs[ix];
        if (candidate.form === pass.form && ['text', 'email', 'tel'].includes(candidate.type) &&
            isFillable(candidate) && getNextFormPasswordInput(candidate) === pass) {
            return candidate;
        }
    }
    return pass;
}
