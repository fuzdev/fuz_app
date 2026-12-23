/**
 * Reactive form state for controlling when field errors appear and focusing invalid fields.
 *
 * A field's errors show once it is blurred, or once the submit handler calls
 * `FormState.attempt`, rather than from the first keystroke.
 *
 * The `FormState.form` attachment also handles the Enter key: in an `<input>`
 * followed by another it moves focus to that one, past any `<button>`,
 * `<select>`, or `<textarea>` between. In the last `<input>` it submits the form
 * (`requestSubmit`), so Enter in a login form's password field logs in, even when
 * the form's button is `type="button"`, as `PendingButton` is. Disabled and
 * `type="hidden"` inputs don't count, and an Enter that commits IME composition is
 * left alone.
 *
 * While a submit is in flight, make the fields `readonly` rather than `disabled`
 * (and the button `aria-disabled`, guarding the handler against re-entry) —
 * disabling the focused element drops focus to `<body>`. Enter still advances
 * through and submits from `readonly` inputs.
 *
 * The type parameter names the form's fields, so `focus`, `show`, `touch`,
 * and `is_touched` reject a misspelled field at compile time.
 *
 * Every input, textarea, and select of the form must have a `name`. In dev the
 * `focusout` listener throws when one without it loses focus, and in production
 * that field is never marked touched.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 *   const form_state = new FormState<'username'>();
 *   let username = $state.raw('');
 *   const username_valid = $derived(is(Username, username));
 *   const can_submit = $derived(username.trim() && username_valid);
 *
 *   const handle_submit = async () => {
 *     form_state.attempt();
 *     if (!can_submit) {
 *       if (!username.trim() || !username_valid) form_state.focus('username');
 *       return;
 *     }
 *     // submit...
 *   };
 * </script>
 *
 * <form {@attach form_state.form()} onsubmit={(e) => { e.preventDefault(); void handle_submit(); }}>
 *   <input name="username" bind:value={username} />
 *   {#if form_state.show('username') && username && !username_valid}
 *     <p>error message</p>
 *   {/if}
 *   <button type="button" onclick={handle_submit}>submit</button>
 * </form>
 * ```
 *
 * @module
 */

import type { Attachment } from 'svelte/attachments';
import { DEV } from 'esm-env';
import { on } from 'svelte/events';
import { SvelteSet } from 'svelte/reactivity';

/** Inputs Enter moves between. Disabled and `type="hidden"` ones are skipped. */
const ENTER_INPUT_SELECTOR = 'input:not(:disabled):not([type=hidden])';

const FORM_INPUT_SELECTOR = 'input, textarea, select';

export class FormState<TField extends string = string> {
	readonly #touched: SvelteSet<string> = new SvelteSet();
	#form: HTMLFormElement | null = null;
	#attempted = $state.raw(false);

	/** Whether `attempt` was called since the last `reset`. */
	get attempted(): boolean {
		return this.#attempted;
	}

	/**
	 * Creates the form's attachment, which handles the Enter key and marks a field
	 * touched, by its `name`, when it loses focus. One `FormState` serves one form.
	 *
	 * @throws Error in DEV when called while already attached
	 */
	form(): Attachment<HTMLFormElement> {
		if (DEV && this.#form) {
			throw new Error('FormState: form() called while already attached to a form.');
		}
		return (form) => {
			this.#form = form;
			const keydown_cleanup = on(form, 'keydown', (e) => {
				if (e.key !== 'Enter') return;
				// an IME composing text commits it with Enter — not a submit; Safari
				// reports that Enter with `isComposing` false but `keyCode` 229 — the
				// deprecated field is the only signal there
				// eslint-disable-next-line @typescript-eslint/no-deprecated
				if (e.isComposing || e.keyCode === 229) return;
				if (!(e.target instanceof HTMLInputElement)) return;

				const inputs = Array.from(form.querySelectorAll<HTMLInputElement>(ENTER_INPUT_SELECTOR));
				const index = inputs.indexOf(e.target);
				if (index < 0) return;

				e.preventDefault();
				const next_input = inputs[index + 1];
				if (next_input) {
					next_input.focus();
				} else {
					form.requestSubmit();
				}
			});
			const focusout_cleanup = on(form, 'focusout', (e) => {
				const target = e.target;
				if (target instanceof HTMLElement && target.matches(FORM_INPUT_SELECTOR)) {
					const name = (target as HTMLInputElement).name;
					if (DEV && !name) {
						throw new Error(
							'FormState: input missing name attribute. All inputs in a FormState form must have a name.'
						);
					}
					if (name) {
						this.#touched.add(name);
					}
				}
			});
			return () => {
				keydown_cleanup();
				focusout_cleanup();
				this.#form = null;
			};
		};
	}

	/** Whether a field was blurred, or marked by `touch`, since the last `reset`. */
	is_touched(field: TField): boolean {
		return this.#touched.has(field);
	}

	/**
	 * Whether to show a field's validation errors: it `is_touched`, or the form was
	 * `attempted`.
	 */
	show(field: TField): boolean {
		return this.#touched.has(field) || this.#attempted;
	}

	/** Marks a field as touched without a blur. */
	touch(field: TField): void {
		this.#touched.add(field);
	}

	/**
	 * Focuses the form's first element with this `name`. Without one, or before the form is
	 * attached, it does nothing, with a warning in DEV.
	 */
	focus(field: TField): void {
		if (DEV && !this.#form) {
			console.warn('FormState: focus() called before form() attachment is active.');
			return;
		}
		const el = this.#form?.querySelector<HTMLElement>(`[name="${field}"]`);
		if (DEV && !el) {
			console.warn(
				`FormState: no element found with name="${
					field
				}". Check for typos in the name attribute or form_state.focus() call.`
			);
			return;
		}
		el?.focus({ focusVisible: true });
	}

	/** Records a submit attempt, so `show` is true for every field until `reset`. */
	attempt(): void {
		this.#attempted = true;
	}

	/** Clears the touched fields and the attempt. */
	reset(): void {
		this.#touched.clear();
		this.#attempted = false;
	}
}
