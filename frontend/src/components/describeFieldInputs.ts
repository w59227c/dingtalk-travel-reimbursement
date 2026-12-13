import type { DirectiveBinding } from 'vue'

// Element Plus places fallthrough attributes on the control wrapper, where inputs cannot read the error.
function describeFieldInputs(element: HTMLElement, { value, oldValue }: DirectiveBinding<string | undefined>): void {
  if (!value && !oldValue) return
  for (const input of element.querySelectorAll('input:not([type="hidden"]):not([type="file"]), textarea')) {
    const descriptions = new Set(input.getAttribute('aria-describedby')?.split(/\s+/u).filter(Boolean))
    if (oldValue) descriptions.delete(oldValue)
    if (value) {
      descriptions.add(value)
      input.setAttribute('aria-invalid', 'true')
    } else if (oldValue) input.removeAttribute('aria-invalid')
    if (descriptions.size) input.setAttribute('aria-describedby', [...descriptions].join(' '))
    else input.removeAttribute('aria-describedby')
  }
}

export const vDescribeFieldInputs = { mounted: describeFieldInputs, updated: describeFieldInputs }
