import { getNextFormPasswordInput, setInputText } from './form-fill';
import { findUnambiguousLoginInput, isFillable } from './desktop-form-target';
import {
    ContentScriptMessage,
    ContentScriptMessageAutoFill,
    ContentScriptReturn
} from 'common/content-script-interface';

declare global {
    interface Window {
        kwAutofillInstalled: boolean;
    }
}

if (!window.kwAutofillInstalled) {
    window.kwAutofillInstalled = true;
    let automatic: { id: string; input: HTMLInputElement; password?: HTMLInputElement } | undefined;

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (sender.id !== chrome.runtime.id) {
            return;
        }

        const response = run(message as ContentScriptMessage);
        if (response) {
            sendResponse(response);
        }

        function run(message: ContentScriptMessage): ContentScriptReturn | undefined {
            if (location.href !== message.url) {
                return;
            }
            switch (message.action) {
                case 'auto-fill':
                    autoFill(message);
                    break;
                case 'get-next-auto-fill-command':
                    return getNextAutoFillCommand(!!message.wholeForm);
            }
        }

        function getNextAutoFillCommand(wholeForm: boolean) {
            automatic = undefined;
            let input = <HTMLInputElement>document.activeElement;
            let autoSelected = false;
            if (wholeForm && input?.tagName === 'INPUT' && input.type === 'password') {
                // A login picked in the popup fills the form from its username.
                const login = findUnambiguousLoginInput(input);
                if (login && login !== input && login.form === input.form) {
                    login.focus();
                    input = login;
                }
            }
            if (input?.tagName !== 'INPUT') {
                if (input?.tagName === 'IFRAME') return;
                const found = findUnambiguousLoginInput();
                if (!found) {
                    return;
                }
                found.focus();
                if (document.activeElement !== found) return;
                input = found;
                autoSelected = true;
            }

            const password = input.type === 'password' ? undefined : getNextFormPasswordInput(input);
            const nextCommand = input.type === 'password' ? 'submit-password'
                : password ? 'submit-username-password' : 'submit-username';
            if (autoSelected) {
                // A later command after navigation must not match a target selected in the old document.
                const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
                automatic = { id, input, password };
                return { nextCommand, autoTarget: automatic.id };
            }
            return { nextCommand };
        }

        function autoFill(arg: ContentScriptMessageAutoFill) {
            const { text, password, submit } = arg;

            let input = <HTMLInputElement | undefined>document.activeElement;
            if (!input) {
                return;
            }

            if (!text) {
                return;
            }

            const target = arg.autoTarget !== undefined ? automatic : undefined;
            if (arg.autoTarget !== undefined) {
                if (target?.id !== arg.autoTarget) return;
                automatic = undefined;
                if (input !== target.input || !isFillable(input) || (password &&
                    (!target.password || !isFillable(target.password) || getNextFormPasswordInput(input) !== target.password))) return;
            }
            setInputText(input, text);

            const form = input.form;

            if (password) {
                input = getNextFormPasswordInput(input);
                if (!input || (target && (input !== target.password || !isFillable(input)))) {
                    return;
                }

                input.focus();
                setInputText(input, password);
            }

            if (form && submit) {
                submitForm(form);
            }
        }

        function submitForm(form: HTMLFormElement) {
            const submitButton = <HTMLInputElement | undefined>(
                form.querySelector('input[type=submit],button[type=submit]')
            );
            if (typeof form.requestSubmit === 'function') {
                // eslint-disable-next-line @typescript-eslint/no-unsafe-call
                form.requestSubmit(submitButton);
            } else if (submitButton) {
                submitButton.click();
            } else {
                const btn = document.createElement('input');
                btn.type = 'submit';
                btn.hidden = true;
                form.appendChild(btn);
                btn.click();
                form.removeChild(btn);
            }
        }
    });
}

export {};
