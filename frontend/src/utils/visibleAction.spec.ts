import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { keepActionVisible } from './visibleAction'

function retryInScroller(top: number) {
  const scroller = document.createElement('div')
  scroller.className = 'feedback'
  const retry = document.createElement('button')
  scroller.append(retry)
  document.body.append(scroller)
  Object.defineProperty(scroller, 'clientHeight', { value: 100 })
  scroller.scrollTop = 66
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 200, 100))
  let actionTop = top
  vi.spyOn(retry, 'getBoundingClientRect')
    .mockImplementation(() => new DOMRect(0, actionTop - (scroller.scrollTop - 66), 80, 36))
  let reveal: (() => void) | undefined
  retry.addEventListener('click', event => { reveal = keepActionVisible(event, '.feedback') })
  retry.focus()
  retry.click()
  return {
    retry,
    scroller,
    replaceError: async () => {
      const patch = nextTick(() => {
        actionTop += 80
        scroller.scrollTop += 20
      })
      reveal?.()
      await patch
      await nextTick()
    },
  }
}

afterEach(() => { document.body.replaceChildren() })

describe('keepActionVisible', () => {
  it.each([150, 180])('reveals the active retry from y=%s after the browser anchors the new message', async (top) => {
    const { retry, scroller, replaceError } = retryInScroller(top)
    await replaceError()
    expect(retry.getBoundingClientRect().bottom).toBe(200)
    expect(scroller.scrollTop).toBeGreaterThan(86)
    expect(document.activeElement).toBe(retry)
  })

  it('preserves a scroll the user made while the retry was pending', async () => {
    const { scroller, replaceError } = retryInScroller(180)
    scroller.scrollTop = 78
    await replaceError()
    expect(scroller.scrollTop).toBe(98)
  })
})
